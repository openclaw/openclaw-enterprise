// A single guard set under Restricted. This probe never installs or removes a guard.
// Each caller is independently identified through the same private proxy as its probes.
import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { request } from "node:http";
import { dirname, isAbsolute } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";

type Obj = Record<string, unknown>;
type Actor = { name: string; uid: string };
type Reply = { code: number; data: Obj };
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

function denial(reply: Reply, resource: string, name: string, source: string) {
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
  check(message === source || message === `${resource} "${name}" is forbidden: ${source}`);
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
  check(set === undefined || set === "reserve");
  const suffix = set === "reserve" ? "-reserve" : "";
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
      /^[a-z0-9._:/-]+@sha256:[a-f0-9]{64}$/.test(image) &&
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
              resolve({ code, data: obj(JSON.parse(raw)) });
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
  const guard = (role: string) => "oce-strands-box" + role + suffix;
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
  async function inventory() {
    const result: string[] = [];
    for (const role of ["", "-tenant", "-scheduling"]) {
      for (const [plural, kind] of [
        ["validatingadmissionpolicies", "ValidatingAdmissionPolicy"],
        ["validatingadmissionpolicybindings", "ValidatingAdmissionPolicyBinding"],
      ] as const) {
        const current = guard(role);
        const other = "oce-strands-box" + role + (suffix ? "" : "-reserve");
        const path = registration + plural + "/";
        const live = await api("GET", path + current);
        const meta = obj(live.data.metadata);
        const spec = obj(live.data.spec);
        check(
          live.code === 200 &&
            live.data.kind === kind &&
            meta.name === current &&
            !meta.deletionTimestamp,
        );
        if (kind === "ValidatingAdmissionPolicy") {
          check(spec.failurePolicy === "Fail");
        } else {
          check(
            spec.policyName === current &&
              Array.isArray(spec.validationActions) &&
              spec.validationActions.length === 1 &&
              spec.validationActions[0] === "Deny",
          );
        }
        result.push(str(meta.uid), str(meta.resourceVersion));
        const absent = await api("GET", path + other);
        check(
          absent.code === 404 &&
            absent.data.kind === "Status" &&
            absent.data.status === "Failure" &&
            absent.data.code === 404 &&
            absent.data.reason === "NotFound" &&
            obj(absent.data.details).name === other,
        );
      }
    }
    return result.join("/");
  }
  stage = "version";
  const version = await api("GET", "/version");
  check(version.code === 200 && /^v1\.36\./.test(str(version.data.gitVersion)));
  stage = "restricted namespace";
  const before = await api("GET", nsPath);
  const rv = namespace(before, "restricted");
  stage = "single-set inventory";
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
  const source = (role: string, rule: string) =>
    `ValidatingAdmissionPolicy '${guard(role)}' with binding '${guard(role)}' denied request: ${rule}`;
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
  denial(await api("POST", pods, creator, hooked), "pods", podName, source("", rules.pod));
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
    denial(
      await api("POST", route, undefined, binding),
      resource,
      podName,
      source("-scheduling", rules.scheduling),
    );
  }
  const next = structuredClone(before.data);
  obj(obj(next.metadata).labels)[psa + "enforce"] = "baseline";
  stage = "nonoperator transition";
  denial(
    await api("PUT", nsPath, undefined, next),
    "namespaces",
    name,
    source("-tenant", rules.tenant),
  );
  stage = "operator transition";
  namespace(await api("PUT", nsPath, operator, next), "baseline");
  stage = "final Restricted namespace";
  check(namespace(await api("GET", nsPath), "restricted") === rv);
  stage = "final single-set inventory";
  check((await inventory()) === snap);
  console.log(
    JSON.stringify({
      result: "restricted-dry-run",
      set: set ?? "primary",
      namespaceUid: tenant.namespaceUid,
      pod: guard(""),
      scheduling: guard("-scheduling"),
      tenant: guard("-tenant"),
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
