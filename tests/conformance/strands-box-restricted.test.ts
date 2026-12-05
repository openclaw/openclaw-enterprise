import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../fixtures/verify-stock-box-restricted.ts", import.meta.url));
const id = "ns_11111111-1111-4111-8111-111111111111";
const name = "oce-" + createHash("sha256").update(id).digest("hex").slice(0, 15);
const proxyUser = "probe-user";
const actor = "system:serviceaccount:kube-system:replicaset-controller";
const tenant = {
  namespaceId: id,
  namespaceName: name,
  namespaceUid: "22222222-2222-4222-8222-222222222222",
  policyVersion: "v1.36",
};
const pins = {
  creatorUid: "33333333-3333-4333-8333-333333333333",
  operator: "system:serviceaccount:kube-system:transition",
  operatorUid: "44444444-4444-4444-8444-444444444444",
  gatewayMembership: "123456789abc",
  nodeSelectorKey: "example.org.node-restriction.kubernetes.io/stock",
  nodeSelectorValue: "qualified",
};
const site = {
  stockBox: {
    phase: "bootstrap",
    policyVersion: "v1.36",
    companionImage: "registry.example.invalid/box@sha256:" + "c".repeat(64),
  },
  runtime: { nodeSelector: { [pins.nodeSelectorKey]: pins.nodeSelectorValue } },
};
const psa = "pod-security.kubernetes.io/";
const nsPath = "/api/v1/namespaces/" + name;
const dry = "?dryRun=All&fieldValidation=Strict";
const rules = {
  pod: "Ordinary Pods must use approved Linux isolation and RuntimeDefault profiles",
  scheduling: "Only the trusted scheduler may bind, without legacy security annotations",
  tenant: "Keep the managed tenant pinned and reserve PSA transitions for its operator",
};
const labels: Record<string, string> = {
  "app.kubernetes.io/managed-by": "openclaw-enterprise",
  "openclaw.dev/namespace": id,
  "openclaw.dev/gateway-namespace": id,
  "openclaw-enterprise.io/gateway": pins.gatewayMembership,
};
for (const k of ["enforce", "audit", "warn"]) {
  labels[psa + k] = "restricted";
  labels[psa + k + "-version"] = "v1.36";
}
const namespace = {
  kind: "Namespace",
  apiVersion: "v1",
  metadata: {
    name,
    uid: tenant.namespaceUid,
    resourceVersion: "17",
    labels,
    annotations: { "openclaw.dev/namespace-id": id },
  },
  status: { phase: "Active" },
};

async function exercise(fault: string, primary = false) {
  const dir = await mkdtemp(join(tmpdir(), "restricted-"));
  const socket = join(dir, "api.sock");
  const file = join(dir, "site.json");
  await writeFile(file, JSON.stringify(site), { mode: 0o600 });
  const suffix = primary ? "" : "-reserve";
  let nsReads = 0;
  const visits: string[] = [];
  const errors: unknown[] = [];
  const server = createServer(async (req, res) => {
    try {
      const send = (code: number, data: unknown) => {
        res.writeHead(code, { "content-type": "application/json" });
        res.end(JSON.stringify(data));
      };
      const path = req.url!;
      if (req.method === "GET") {
        assert.equal(req.headers["impersonate-user"], undefined);
        if (path === "/version") {
          return send(200, { gitVersion: "v1.36.1" });
        }
        if (path === nsPath) {
          const ns = structuredClone(namespace);
          nsReads++;
          if (fault === "label") {
            delete ns.metadata.labels[psa + "warn-version"];
          }
          if (fault === "uid") {
            ns.metadata.uid = "55555555-5555-4555-8555-555555555555";
          }
          if (fault === "drift" && nsReads > 1) {
            ns.metadata.resourceVersion = "18";
          }
          return send(200, ns);
        }
        const found =
          /^\/apis\/admissionregistration.k8s.io\/v1\/(validatingadmissionpolicies|validatingadmissionpolicybindings)\/(oce-strands-box(?:-tenant|-scheduling)?(?:-reserve)?)$/.exec(
            path,
          );
        assert.ok(found);
        const key = found[2]!;
        if (key.endsWith("-reserve") === primary && fault !== "overlap") {
          return send(404, {
            apiVersion: "v1",
            kind: "Status",
            status: "Failure",
            reason: "NotFound",
            code: 404,
            details: { name: key },
          });
        }
        const policy = found[1] === "validatingadmissionpolicies";
        return send(200, {
          kind: policy ? "ValidatingAdmissionPolicy" : "ValidatingAdmissionPolicyBinding",
          metadata: { name: key, uid: "uid-" + key, resourceVersion: "2" },
          spec: policy
            ? { failurePolicy: "Fail" }
            : { policyName: key, validationActions: ["Deny"] },
        });
      }
      assert.ok(path.endsWith(dry));
      const url = path.slice(0, -dry.length);
      const user = req.headers["impersonate-user"];
      const uid = req.headers["impersonate-uid"];
      assert.ok(
        (user === undefined && uid === undefined) ||
          (user === actor && uid === pins.creatorUid) ||
          (user === pins.operator && uid === pins.operatorUid),
      );
      const body = JSON.parse(await text(req));
      if (url === "/apis/authentication.k8s.io/v1/selfsubjectreviews") {
        assert.equal(req.method, "POST");
        assert.equal(body.kind, "SelfSubjectReview");
        return send(201, {
          kind: "SelfSubjectReview",
          status: {
            userInfo: {
              username: user ?? proxyUser,
              uid: fault === "identity" ? "unrelated" : uid,
            },
          },
        });
      }
      function reject(resource: string, rule: keyof typeof rules) {
        const guard = "oce-strands-box" + (rule === "pod" ? "" : "-" + rule) + suffix;
        const bind = fault === "mixed" ? "other-binding" : guard;
        const source = `ValidatingAdmissionPolicy '${guard}' with binding '${bind}' denied request: ${rules[rule]}`;
        const msg =
          fault === "quotation"
            ? 'admission webhook "unrelated" denied the request: ' + source
            : source;
        return send(422, {
          apiVersion: "v1",
          kind: "Status",
          status: "Failure",
          code: fault === "status" ? 403 : 422,
          reason: "Invalid",
          message: `${resource} "${body.metadata.name}" is forbidden: ${msg}`,
          details: {
            name: body.metadata.name,
            causes: [
              { message: fault === "evaluation" ? "failed to evaluate expression" : source },
            ],
          },
        });
      }
      if (url === nsPath) {
        assert.equal(req.method, "PUT");
        const expected = structuredClone(namespace);
        expected.metadata.labels[psa + "enforce"] = "baseline";
        assert.deepEqual(body, expected);
        if (user === undefined) {
          visits.push("namespace-denied");
          return reject("namespaces", "tenant");
        }
        visits.push("namespace-approved");
        return send(200, fault === "operator" ? namespace : body);
      }
      assert.equal(req.method, "POST");
      if (url === nsPath + "/pods") {
        assert.equal(user, actor);
        const c = body.spec.containers[0];
        if (c.lifecycle) {
          visits.push("preStop");
          assert.deepEqual(c.lifecycle, { preStop: { exec: { command: ["/bin/true"] } } });
          return reject("pods", "pod");
        }
        if (c.securityContext.allowPrivilegeEscalation) {
          visits.push("native");
          const reason =
            'violates PodSecurity "restricted:v1.36": allowPrivilegeEscalation != false (container "ordinary" must set securityContext.allowPrivilegeEscalation=false)';
          return send(403, {
            apiVersion: "v1",
            kind: "Status",
            status: "Failure",
            reason: "Forbidden",
            code: 403,
            message:
              `pods "${body.metadata.name}" is forbidden: ` +
              (fault === "psa-quote" ? 'admission webhook "foreign" denied the request: ' : "") +
              reason,
          });
        }
        visits.push("ordinary");
        assert.equal(c.image, site.stockBox.companionImage);
        return send(201, body);
      }
      assert.equal(user, undefined);
      const legacy = url === nsPath + "/bindings";
      assert.ok(legacy || url === nsPath + "/pods/" + body.metadata.name + "/binding");
      visits.push(legacy ? "bindings" : "pods/binding");
      assert.equal(body.kind, "Binding");
      if (!legacy && fault === "missing") {
        return send(404, {
          apiVersion: "v1",
          kind: "Status",
          status: "Failure",
          code: 404,
          reason: "NotFound",
          message: "pods not found",
        });
      }
      if (legacy && fault === "rbac") {
        return send(403, {
          apiVersion: "v1",
          kind: "Status",
          status: "Failure",
          code: 403,
          reason: "Forbidden",
          message: 'User "other" cannot create resource "bindings"',
        });
      }
      return reject(legacy ? "bindings" : "pods", "scheduling");
    } catch (err) {
      errors.push(err);
      res.writeHead(500);
      res.end("{}");
    }
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socket, resolve);
    });
    const env: NodeJS.ProcessEnv = {
      OCE_STOCK_CHECK_CALLER: proxyUser,
      OCE_STOCK_CHECK_SOCKET: socket,
      OCE_STOCK_TENANT_ADMISSION: JSON.stringify(tenant),
      OCE_STOCK_ADMISSION_PINS: JSON.stringify(pins),
    };
    if (!primary) {
      env.OCE_STOCK_ADMISSION_SET = fault === "both" ? "both" : "reserve";
    }
    const child = spawn(process.execPath, [cli, "--site", file, "--creator", actor], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const [out, err, exit] = await Promise.all([
      text(child.stdout),
      text(child.stderr),
      new Promise<number | null>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", resolve);
      }),
    ]);
    assert.deepEqual(errors, []);
    return { out, err, exit, visits };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(dir, { force: true, recursive: true });
  }
}
for (const lane of ["primary", "reserve"]) {
  test(`Restricted ${lane} gate checks both Binding paths and only dry-run mutations`, async () => {
    const result = await exercise("", lane === "primary");
    assert.equal(result.exit, 0, result.err);
    assert.equal(JSON.parse(result.out).set, lane);
    assert.deepEqual(result.visits, [
      "ordinary",
      "preStop",
      "native",
      "bindings",
      "pods/binding",
      "namespace-denied",
      "namespace-approved",
    ]);
  });
}
for (const [fault, stage] of Object.entries({
  both: "inputs",
  label: "restricted namespace",
  uid: "restricted namespace",
  overlap: "single-set inventory",
  identity: "creator identity",
  mixed: "ordinary preStop",
  quotation: "ordinary preStop",
  status: "ordinary preStop",
  evaluation: "ordinary preStop",
  "psa-quote": "native Restricted",
  missing: "scheduling pods",
  rbac: "scheduling bindings",
  operator: "operator transition",
  drift: "final Restricted namespace",
})) {
  test(`Restricted gate closes on ${fault}`, async () => {
    const r = await exercise(fault);
    assert.equal(r.exit, 1);
    assert.equal(r.out, "");
    assert.ok(r.err.trim().startsWith("Restricted probe refused at " + stage), r.err);
    if (fault === "missing") {
      assert.match(r.err, /missing target/);
    }
    if (fault === "rbac") {
      assert.match(r.err, /authorization/);
    }
    if (fault === "quotation" || fault === "psa-quote") {
      assert.match(r.err, /foreign webhook/);
    }
  });
}
