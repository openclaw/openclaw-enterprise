// Check installed guards under Restricted. This probe never installs or removes a guard.
// Each caller is independently identified through the same private proxy as its probes.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual, parseArgs } from "node:util";
import {
  PSA_PREFIX,
  SERVICE_ACCOUNT_RE,
  STOCK_RULE_MESSAGES,
  extractUniqueAuditId,
  guardObjectName,
  isPlainObject,
  isValidManagedNamespace,
  ordinaryRestrictedPodSpec,
  parseJsonObject,
  requestUnixJson,
  validateStockTenantAndPins,
  vapDenialMessage,
  verifyPrivateSocket,
} from "../../deploy/runtime/strands-box/admission/common.ts";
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

const usage =
  "Usage: node tests/fixtures/verify-stock-box-restricted.ts --site <bootstrap.site.json> --creator <service-account>";
const dry = "?dryRun=All&fieldValidation=Strict";
const registration = "/apis/admissionregistration.k8s.io/v1/";
const rules = {
  pod: STOCK_RULE_MESSAGES.ordinaryIsolation,
  tenant: STOCK_RULE_MESSAGES.tenant,
  scheduling: STOCK_RULE_MESSAGES.scheduling,
};
let stage = "inputs";
let diagnostic = "";
function check(valid: unknown): asserts valid {
  if (!valid) {
    throw new Error("probe refused");
  }
}
function obj(value: unknown): Obj {
  check(isPlainObject(value));
  return value as Obj;
}
function str(value: unknown): string {
  check(typeof value === "string" && value.length > 0);
  return value;
}

function denial(
  reply: Reply,
  resource: string,
  name: string,
  sources: readonly string[],
  allowBareMessage = true,
) {
  const { code, data } = reply;
  const message = str(data.message);
  const prefix = `${resource} "${name}" is forbidden: `;
  const local = message.startsWith(prefix) ? message.slice(prefix.length) : message;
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
    (candidate) =>
      message === `${prefix}${candidate}` || (allowBareMessage && message === candidate),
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
  const { values, positionals } = parseArgs({
    options: {
      site: { type: "string" },
      creator: { type: "string" },
      help: { type: "boolean", short: "h" },
    },
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(usage + "\n");
    return;
  }
  check(positionals.length === 0 && values.site && values.creator);
  const env = process.env;
  const set = env.OCE_STOCK_ADMISSION_SET;
  check(set === undefined || set === "reserve" || set === "both");
  const both = set === "both";
  const rawTenant = parseJsonObject(str(env.OCE_STOCK_TENANT_ADMISSION), "invalid tenant");
  const rawPins = parseJsonObject(str(env.OCE_STOCK_ADMISSION_PINS), "invalid pins");
  check(SERVICE_ACCOUNT_RE.test(values.creator));
  const { tenant, pins } = validateStockTenantAndPins({
    tenant: rawTenant,
    pins: rawPins,
    creator: values.creator,
  });
  const name = tenant.namespaceName;
  const proxyUser = str(env.OCE_STOCK_CHECK_CALLER);
  const creator = { name: values.creator, uid: pins.creatorUid };
  const operator = { name: pins.operator, uid: pins.operatorUid };
  check(
    !["system:anonymous", "system:kube-scheduler", creator.name, operator.name].includes(proxyUser),
  );
  const site = obj(JSON.parse(await readFile(values.site, "utf8")));
  const stock = obj(site.stockBox);
  const image = str(stock.companionImage);
  const selector = str(pins.nodeSelectorKey);
  check(
    stock.phase === "bootstrap" &&
      stock.policyVersion === tenant.policyVersion &&
      sha256ImageReferenceProblem(image) === undefined &&
      obj(obj(site.runtime).nodeSelector)[selector] === pins.nodeSelectorValue,
  );
  const socketPath = str(env.OCE_STOCK_CHECK_SOCKET);
  await verifyPrivateSocket(socketPath);

  const requests: Probe[] = [];
  const seenAuditIds = new Set<string>();
  async function api(
    method: "GET" | "POST" | "PUT",
    path: string,
    actor?: Actor,
    body?: Obj,
  ): Promise<Reply> {
    check((method === "GET") === (actor === undefined && body === undefined));
    const fullPath = path + (method === "GET" ? "" : dry);
    const { code, data, auditIds } = await requestUnixJson(socketPath, {
      method,
      path: fullPath,
      body,
      impersonate: actor,
      timeoutMs: 10_000,
    });
    const reply: Reply = { code, data: data as Obj };
    if (method !== "GET" && path.startsWith("/api/v1/")) {
      const auditID = extractUniqueAuditId(auditIds, seenAuditIds, stage);
      reply.probe = { auditID, method, requestURI: fullPath, code };
      requests.push(reply.probe);
    }
    return reply;
  }

  const nsPath = "/api/v1/namespaces/" + name;
  const membership = str(pins.gatewayMembership);
  function namespace(reply: Reply, expectedEnforce: string) {
    check(
      reply.code === 200 &&
        isValidManagedNamespace(reply.data, {
          tenant,
          gatewayMembership: membership,
          expectedEnforce,
        }),
    );
    return str(obj(reply.data.metadata).resourceVersion);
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
          const current = guardObjectName(role, reserve);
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
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name: podName, namespace: name },
    spec: ordinaryRestrictedPodSpec(image),
  };
  const pods = nsPath + "/pods";
  function guardDenial(
    reply: Reply,
    resource: string,
    target: string,
    role: "" | "-tenant" | "-scheduling",
    rule: string,
  ) {
    const sources = (both ? [false, true] : [set === "reserve"]).map((reserve) =>
      vapDenialMessage(guardObjectName(role, reserve), rule),
    );
    denial(reply, resource, target, sources);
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
  const hooked = structuredClone(pod);
  (hooked.spec.containers[0] as Obj).lifecycle = { preStop: { exec: { command: ["/bin/true"] } } };
  guardDenial(await api("POST", pods, creator, hooked), "pods", podName, "", rules.pod);
  stage = "native Restricted";
  const unsafe = structuredClone(pod);
  unsafe.spec.containers[0]!.securityContext.allowPrivilegeEscalation = true;
  const native = await api("POST", pods, creator, unsafe);
  denial(
    native,
    "pods",
    podName,
    [
      'violates PodSecurity "restricted:v1.36": allowPrivilegeEscalation != false (container "ordinary" must set securityContext.allowPrivilegeEscalation=false)',
    ],
    false,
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
  obj(obj(next.metadata).labels)[PSA_PREFIX + "enforce"] = "baseline";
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
