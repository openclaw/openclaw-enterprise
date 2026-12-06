// Check installed guards under Restricted. This probe never installs or removes a guard.
// Each caller is independently identified through the same private proxy as its probes.
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { request } from "node:http";
import { dirname, isAbsolute } from "node:path";
import { text } from "node:stream/consumers";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { sha256ImageReferenceProblem } from "../../packages/occ/src/image-reference.ts";

type Obj = Record<string, unknown>;
type Actor = { name: string; uid: string };
type Probe = {
  auditID: string;
  requestURI: string;
  method: string;
  code: number;
  denial?: string;
  requiredFailures?: Obj[];
};
type Reply = { code: number; data: Obj; probe?: Probe };
const psa = "pod-security.kubernetes.io/";
const dry = "?dryRun=All&fieldValidation=Strict";
const registration = "/apis/admissionregistration.k8s.io/v1/";
const rules = {
  pod: "Ordinary Pods must use approved Linux isolation and RuntimeDefault profiles",
  tenant: "Keep the managed tenant pinned and reserve PSA transitions for its operator",
  scheduling: "Only the trusted scheduler may bind, without legacy security annotations",
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sa = /^system:serviceaccount:[a-z0-9-]+:[a-z0-9.-]+$/;
let stage = "inputs";
let diagnostic = "";
function check(valid: unknown): asserts valid {
  if (!valid) {
    throw new Error("probe refused");
  }
}
function obj(value: unknown): Obj {
  check(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Obj;
}
function str(value: unknown): string {
  check(typeof value === "string" && value.length > 0);
  return value;
}
function fields(input: unknown, keys: string[]) {
  const raw = obj(input);
  check(Object.keys(raw).length === keys.length);
  return Object.fromEntries(keys.map((key) => [key, str(raw[key])])) as Record<string, string>;
}

function denial(reply: Reply, resource: string, name: string, ...sources: string[]) {
  const { code, data } = reply;
  const message = str(data.message);
  const local = message.replace(`${resource} "${name}" is forbidden: `, "");
  diagnostic =
    code === 404 && data.reason === "NotFound"
      ? "missing target"
      : code === 403 && local.startsWith('User "')
        ? "authorization"
        : local.startsWith('admission webhook "')
          ? "foreign webhook"
          : local.startsWith("violates PodSecurity ")
            ? "native PSA"
            : "unexpected status";
  check(
    data.kind === "Status" &&
      data.apiVersion === "v1" &&
      data.status === "Failure" &&
      data.code === code &&
      ((code === 422 && data.reason === "Invalid") ||
        (code === 403 && data.reason === "Forbidden")),
  );
  const source = sources.find(
    (s) => message === s || message === `${resource} "${name}" is forbidden: ${s}`,
  );
  check(source && reply.probe);
  reply.probe.denial = source;
  const details = obj(data.details ?? {});
  if (details.name !== undefined) {
    check(details.name === name);
  }
  const causes = details.causes ?? [];
  check(Array.isArray(causes) && causes.every((cause: unknown) => obj(cause).message === source));
  diagnostic = "";
}

async function run() {
  const { values } = parseArgs({
    options: { site: { type: "string" }, creator: { type: "string" } },
  });
  check(process.argv.length === 6 && values.site && values.creator);
  const env = process.env;
  const set = env.OCE_STOCK_ADMISSION_SET;
  check(set === undefined || set === "reserve" || set === "both");
  const both = set === "both";
  const tenant = fields(JSON.parse(str(env.OCE_STOCK_TENANT_ADMISSION)), [
    "namespaceId",
    "namespaceName",
    "namespaceUid",
    "policyVersion",
  ]);
  const pins = fields(JSON.parse(str(env.OCE_STOCK_ADMISSION_PINS)), [
    "creatorUid",
    "operator",
    "operatorUid",
    "gatewayMembership",
    "nodeSelectorKey",
    "nodeSelectorValue",
  ]);
  const name = str(tenant.namespaceName);
  const id = str(tenant.namespaceId);
  const proxyUser = str(env.OCE_STOCK_CHECK_CALLER);
  const creator = { name: values.creator, uid: str(pins.creatorUid) };
  const operator = { name: str(pins.operator), uid: str(pins.operatorUid) };
  check(
    !["system:anonymous", "system:kube-scheduler", creator.name, operator.name].includes(proxyUser),
  );
  check(
    id.startsWith("ns_") &&
      uuid.test(id.slice(3)) &&
      name === "oce-" + createHash("sha256").update(id).digest("hex").slice(0, 15) &&
      uuid.test(str(tenant.namespaceUid)) &&
      tenant.policyVersion === "v1.36" &&
      sa.test(creator.name) &&
      sa.test(operator.name) &&
      creator.name !== operator.name &&
      uuid.test(creator.uid) &&
      uuid.test(operator.uid) &&
      creator.uid !== operator.uid &&
      /^[a-f0-9]{12}$/.test(str(pins.gatewayMembership)),
  );
  const site = obj(JSON.parse(await readFile(values.site, "utf8")));
  const stock = obj(site.stockBox);
  const image = str(stock.companionImage);
  const selector = str(pins.nodeSelectorKey);
  check(
    stock.phase === "bootstrap" &&
      stock.policyVersion === tenant.policyVersion &&
      sha256ImageReferenceProblem(image) === undefined &&
      /^(?:[a-z0-9.-]+\.)?node-restriction\.kubernetes\.io\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(
        selector,
      ) &&
      obj(obj(site.runtime).nodeSelector)[selector] === pins.nodeSelectorValue,
  );
  const socketPath = str(env.OCE_STOCK_CHECK_SOCKET);
  check(isAbsolute(socketPath) && (await realpath(socketPath)) === socketPath);
  const dir = await lstat(dirname(socketPath));
  const socket = await lstat(socketPath);
  check(
    dir.isDirectory() &&
      dir.uid === process.getuid!() &&
      (dir.mode & 0o077) === 0 &&
      socket.isSocket() &&
      socket.uid === process.getuid!(),
  );

  const requests: Probe[] = [];
  async function api(
    method: "GET" | "POST" | "PUT",
    path: string,
    actor?: Actor,
    body?: Obj,
  ): Promise<Reply> {
    check((method === "GET") === (actor === undefined && body === undefined));
    return new Promise((resolve, reject) => {
      const req = request(
        {
          socketPath,
          method,
          path: path + (method === "GET" ? "" : dry),
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            ...(actor && { "Impersonate-User": actor.name, "Impersonate-Uid": actor.uid }),
          },
        },
        (res) => {
          text(res)
            .then((raw) => {
              const code = res.statusCode;
              check(code && raw.length <= 1_048_576);
              const reply: Reply = { code, data: obj(JSON.parse(raw)) };
              if (method !== "GET" && path.startsWith("/api/v1/")) {
                const auditID = str(res.headers["audit-id"]);
                check(uuid.test(auditID) && !requests.some((probe) => probe.auditID === auditID));
                reply.probe = { auditID, method, requestURI: path + dry, code };
                requests.push(reply.probe);
              }
              resolve(reply);
            })
            .catch(reject);
        },
      );
      req.setTimeout(10000, () => req.destroy(new Error("timeout")));
      req.on("error", reject);
      req.end(body && JSON.stringify(body));
    });
  }
  const nsPath = "/api/v1/namespaces/" + name;
  const guard = (role: string, reserve: boolean) =>
    "oce-strands-box" + role + (reserve ? "-reserve" : "");
  const membership = str(pins.gatewayMembership);
  function namespace(reply: Reply, expected: string) {
    const n = reply.data;
    check(
      reply.code === 200 &&
        n.kind === "Namespace" &&
        n.apiVersion === "v1" &&
        obj(n.status).phase === "Active",
    );
    const m = obj(n.metadata);
    const l = obj(m.labels);
    const annotations = obj(m.annotations);
    check(
      m.uid === tenant.namespaceUid &&
        m.name === name &&
        !("deletionTimestamp" in m) &&
        l["app.kubernetes.io/managed-by"] === "openclaw-enterprise" &&
        l["openclaw.dev/namespace"] === id &&
        l["openclaw.dev/gateway-namespace"] === id &&
        l["openclaw-enterprise.io/gateway"] === membership &&
        annotations["openclaw.dev/namespace-id"] === id &&
        !("openclaw.dev/namespace-lifecycle" in annotations),
    );
    for (const key of ["enforce", "audit", "warn"]) {
      check(
        l[psa + key] === (key === "enforce" ? expected : "restricted") &&
          l[psa + key + "-version"] === "v1.36",
      );
    }
    return str(m.resourceVersion);
  }
  const primaryActions = ["Deny", "Audit"];
  async function inventory() {
    const objects = [];
    const failures = new Map<string, Obj>();
    for (const [role, message] of [
      ["", rules.pod],
      ["-tenant", rules.tenant],
      ["-scheduling", rules.scheduling],
    ] as const) {
      for (const [plural, kind] of [
        ["validatingadmissionpolicies", "ValidatingAdmissionPolicy"],
        ["validatingadmissionpolicybindings", "ValidatingAdmissionPolicyBinding"],
      ] as const) {
        for (const reserve of [false, true]) {
          const current = guard(role, reserve);
          const live = await api("GET", registration + plural + "/" + current);
          if (!both && reserve !== (set === "reserve")) {
            check(
              live.code === 404 &&
                live.data.kind === "Status" &&
                live.data.status === "Failure" &&
                live.data.code === 404 &&
                live.data.reason === "NotFound" &&
                obj(live.data.details).name === current,
            );
            continue;
          }
          const meta = obj(live.data.metadata);
          const spec = obj(live.data.spec);
          check(
            live.code === 200 &&
              live.data.kind === kind &&
              meta.name === current &&
              !meta.deletionTimestamp,
          );
          const audit = both && !reserve;
          if (kind === "ValidatingAdmissionPolicy") {
            check(spec.failurePolicy === "Fail");
            if (audit) {
              const validations = spec.validations;
              check(Array.isArray(validations));
              const matches = (entry: unknown) => obj(entry).message === message;
              check(validations.filter(matches).length === 1);
              failures.set(role, {
                policy: current,
                binding: current,
                message,
                expressionIndex: validations.findIndex(matches),
                validationActions: primaryActions,
              });
            }
          } else {
            check(spec.policyName === current);
            const denyOnly = isDeepStrictEqual(spec.validationActions, ["Deny"]);
            const denyAndAudit = isDeepStrictEqual(spec.validationActions, primaryActions);
            // A primary-only rehearsal can also use the plain renderer output.
            check(reserve ? denyOnly : denyAndAudit || (!both && denyOnly));
          }
          objects.push({
            kind,
            name: current,
            uid: str(meta.uid),
            resourceVersion: str(meta.resourceVersion),
          });
        }
      }
    }
    return { objects, failures };
  }
  stage = "version";
  const version = await api("GET", "/version");
  check(version.code === 200 && /^v1\.36\./.test(str(version.data.gitVersion)));
  stage = "restricted namespace";
  const before = await api("GET", nsPath);
  const rv = namespace(before, "restricted");
  stage = "guard inventory";
  const snap = await inventory();
  // The proxy caller already has narrow Binding + Namespace rights. Never
  // delegate them to the ReplicaSet controller to run this probe.
  for (const actor of [undefined, creator, operator]) {
    stage =
      actor === creator
        ? "creator identity"
        : actor === operator
          ? "operator identity"
          : "proxy identity";
    const who = await api("POST", "/apis/authentication.k8s.io/v1/selfsubjectreviews", actor, {
      apiVersion: "authentication.k8s.io/v1",
      kind: "SelfSubjectReview",
    });
    check(who.code === 201 && who.data.kind === "SelfSubjectReview");
    const identity = obj(obj(who.data.status).userInfo);
    check(
      identity.username === (actor?.name ?? proxyUser) && (!actor || identity.uid === actor.uid),
    );
  }

  const podName = "stock-check-" + randomUUID();
  const container = {
    name: "ordinary",
    image,
    command: ["/bin/true"],
    securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ["ALL"] } },
  };
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: podName, namespace: name },
    spec: {
      hostUsers: false,
      automountServiceAccountToken: false,
      securityContext: {
        runAsNonRoot: true,
        runAsUser: 1000,
        seccompProfile: { type: "RuntimeDefault" },
      },
      containers: [container],
    },
  };
  const pods = nsPath + "/pods";
  function guardDenial(reply: Reply, resource: string, target: string, role: string, rule: string) {
    const sources = (both ? [false, true] : [set === "reserve"]).map((reserve) => {
      const policy = guard(role, reserve);
      return `ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: ${rule}`;
    });
    denial(reply, resource, target, ...sources);
    if (both) {
      // The Status reports only the first denial. Require a separate, attributed
      // primary decision in the matching API server audit event before cutover.
      const failure = snap.failures.get(role);
      check(reply.probe && failure);
      reply.probe.requiredFailures = [failure];
    }
  }
  stage = "ordinary pod positive";
  const approved = await api("POST", pods, creator, pod);
  const returned = obj(approved.data.spec);
  check(
    approved.code === 201 &&
      approved.data.kind === "Pod" &&
      obj(approved.data.metadata).name === podName &&
      obj(approved.data.metadata).namespace === name &&
      !returned.runtimeClassName &&
      Array.isArray(returned.containers) &&
      returned.containers.length === 1 &&
      obj(returned.containers[0]).image === image,
  );
  stage = "ordinary preStop";
  const hooked = {
    ...pod,
    spec: {
      ...pod.spec,
      containers: [{ ...container, lifecycle: { preStop: { exec: { command: ["/bin/true"] } } } }],
    },
  };
  guardDenial(await api("POST", pods, creator, hooked), "pods", podName, "", rules.pod);
  stage = "native Restricted";
  const unsafe = structuredClone(pod);
  unsafe.spec.containers[0]!.securityContext.allowPrivilegeEscalation = true;
  const native = await api("POST", pods, creator, unsafe);
  denial(
    native,
    "pods",
    podName,
    'violates PodSecurity "restricted:v1.36": allowPrivilegeEscalation != false (container "ordinary" must set securityContext.allowPrivilegeEscalation=false)',
  );
  check(native.code === 403);
  const binding = {
    apiVersion: "v1",
    kind: "Binding",
    metadata: { name: podName, namespace: name },
    target: { apiVersion: "v1", kind: "Node", name: "stock-probe.invalid" },
  };
  for (const [route, resource] of [
    [nsPath + "/bindings", "bindings"],
    [pods + "/" + podName + "/binding", "pods"],
  ] as const) {
    stage = "scheduling " + resource;
    guardDenial(
      await api("POST", route, undefined, binding),
      resource,
      podName,
      "-scheduling",
      rules.scheduling,
    );
  }
  const next = structuredClone(before.data);
  obj(obj(next.metadata).labels)[psa + "enforce"] = "baseline";
  stage = "nonoperator transition";
  guardDenial(
    await api("PUT", nsPath, undefined, next),
    "namespaces",
    name,
    "-tenant",
    rules.tenant,
  );
  stage = "operator transition";
  namespace(await api("PUT", nsPath, operator, next), "baseline");
  stage = "final Restricted namespace";
  check(namespace(await api("GET", nsPath), "restricted") === rv);
  stage = "final guard inventory";
  check(isDeepStrictEqual(await inventory(), snap));
  console.log(
    JSON.stringify({
      result: "requires-audit-review",
      set: set ?? "primary",
      namespaceUid: tenant.namespaceUid,
      namespaceResourceVersion: rv,
      inventory: snap.objects,
      requests,
      bindingPaths: 2,
      nativeRestricted: true,
      operatorControl: true,
    }),
  );
}
if (import.meta.main) {
  try {
    await run();
  } catch {
    console.error(
      "Restricted probe refused at " + stage + (diagnostic ? " (" + diagnostic + ")" : ""),
    );
    process.exitCode = 1;
  }
}
