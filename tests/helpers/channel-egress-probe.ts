import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { getCACertificates } from "node:tls";
import { isDeepStrictEqual } from "node:util";
import { asRecord, isNonEmptyString } from "../../packages/utils/src/index.ts";

function records(value: unknown) {
  return Array.isArray(value) ? value.map(asRecord) : [];
}

// The candidate can wait for a free listener and then for activation after the
// Gateway Pod changes. PostgreSQL can schedule up to five minutes for each.
export function queuedGatewayWait(startedAt: number) {
  const deploymentMs = 240_000;
  const maxBackoffMs = 300_000;
  const timeoutMs = deploymentMs + 2 * maxBackoffMs;
  let previousPoll = startedAt;
  let scheduledUntil = startedAt;
  let activeMs = 0;

  return {
    timeoutMs,
    expired(now: number, nextAttemptAt: number | null) {
      // Only the previous observation can explain time already spent in the
      // queue. A repeated timestamp must not extend the wait on every poll.
      activeMs += Math.max(0, now - Math.max(previousPoll, scheduledUntil));
      previousPoll = now;
      scheduledUntil = nextAttemptAt !== null && nextAttemptAt > now ? nextAttemptAt : now;
      return activeMs >= deploymentMs || now - startedAt >= timeoutMs;
    },
  };
}

export function observeRetriedGateway(
  pods: readonly Record<string, unknown>[],
  expectedBinding: unknown,
) {
  let current: Record<string, unknown> | undefined;
  // A deleting Pod can still report Ready. Neither observation establishes traffic.
  const podUids: string[] = [];
  const controllerUids: string[] = [];
  let ready = 0;
  let deleting = 0;
  let readyWithoutDeletion = 0;
  let knownBindings = 0;
  let matches = 0;
  let unknownReady = 0;
  let unknownDeletion = 0;
  let multipleReady = 0;
  let multipleControllers = 0;
  for (const pod of pods) {
    const metadata = asRecord(pod.metadata);
    const podUid = metadata?.uid;
    if (isNonEmptyString(podUid)) {
      podUids.push(podUid);
    }
    const controllers = records(metadata?.ownerReferences).filter(
      (ref) => ref?.controller === true,
    );
    const controllerUid = controllers[0]?.uid;
    if (controllers.length > 1) {
      multipleControllers++;
    } else if (isNonEmptyString(controllerUid)) {
      controllerUids.push(controllerUid);
    }

    const binding = asRecord(metadata?.labels)?.["openclaw.dev/channel-egress-binding"];
    if (isNonEmptyString(binding)) {
      knownBindings++;
      if (binding === expectedBinding) {
        matches++;
      }
    }

    const timestamp = metadata?.deletionTimestamp;
    const nondeleting = metadata !== undefined && (timestamp === undefined || timestamp === null);
    if (typeof timestamp === "string" && Number.isFinite(Date.parse(timestamp))) {
      deleting++;
    } else if (!nondeleting) {
      unknownDeletion++;
    }
    const status = asRecord(pod.status);
    if (nondeleting) {
      current = pod;
    }
    const conditions = records(status?.conditions).filter((c) => c?.type === "Ready");
    if (conditions.length > 1) {
      multipleReady++;
    } else if (conditions[0]?.status === "True") {
      ready++;
      if (nondeleting) {
        readyWithoutDeletion++;
      }
    } else if (
      conditions[0]?.status !== "False" &&
      !(conditions.length === 0 && status?.phase === "Pending")
    ) {
      unknownReady++;
    }
  }

  // The test runner can publish the message and both assertion operands.
  const distinct = (ids: string[]) => `${new Set(ids).size} distinct of ${ids.length} known`;
  const binding = isNonEmptyString(expectedBinding)
    ? `Earlier binding ID matched ${matches} of ${knownBindings} known Pod labels`
    : `Earlier binding ID unavailable (${knownBindings} known Pod labels)`;
  const details = [
    `Expected one retried Gateway Pod, found ${pods.length}.`,
    `Ready ${ready}, deleting ${deleting}, Ready without deletion ${readyWithoutDeletion}.`,
    `${binding}. Pod UIDs ${distinct(podUids)}. Controller UIDs ${distinct(controllerUids)}.`,
  ];
  if (unknownReady || unknownDeletion || multipleReady || multipleControllers) {
    details.push(
      `Unknown Ready ${unknownReady}, unknown deletion ${unknownDeletion}, ` +
        `multiple Ready conditions ${multipleReady}, multiple controllers ${multipleControllers}.`,
    );
  }
  const message = details.join(" ");
  const phase = asRecord(current?.status)?.phase;
  assert.ok(
    unknownReady === 0 &&
      unknownDeletion === 0 &&
      multipleReady === 0 &&
      multipleControllers === 0 &&
      ready === readyWithoutDeletion &&
      ready <= 1 &&
      deleting <= 1 &&
      pods.length - deleting <= 1 &&
      new Set(podUids).size === pods.length &&
      controllerUids.length === pods.length &&
      (!current || phase === "Running" || (ready === 0 && phase === "Pending")),
    `Ambiguous Gateway replacement. ${message}`,
  );
  assert.ok(
    isNonEmptyString(expectedBinding) && matches === pods.length,
    `Missing or conflicting Gateway binding. ${message}`,
  );
  // A retiring predecessor blocks probing, but not validation of the new Pod's addresses.
  const readyCurrent = ready === 1 ? current : undefined;
  return {
    details: message,
    readyCurrent,
    current,
    target: pods.length === 1 ? readyCurrent : undefined,
  };
}

// A controller name can survive replacement. Check the UID at every hop.
export function gatewayController(
  object: Record<string, unknown>,
  kind: "Deployment" | "ReplicaSet" | "Service",
) {
  const owners = records(asRecord(object.metadata)?.ownerReferences).filter(
    (ref) => ref?.controller === true,
  );
  const owner = owners[0];
  assert.ok(
    owners.length === 1 &&
      owner?.kind === kind &&
      owner.apiVersion === (kind === "Service" ? "v1" : "apps/v1") &&
      isNonEmptyString(owner.name) &&
      isNonEmptyString(owner.uid),
    "Missing or ambiguous Gateway controller.",
  );
  return { name: owner.name, uid: owner.uid };
}

// Read every slice. A terminating endpoint can still serve, even with ready=false.
// The same Pod may have become Ready since the list. Only the caller can decide
// whether both observations agree and it is safe to probe.
export function gatewayServes(
  slices: Record<string, unknown>[],
  service: { name: string; uid: string; namespace: string },
  current: Record<string, unknown> | undefined,
  recheck?: () => Promise<ReturnType<typeof observeRetriedGateway>>,
): boolean | Promise<boolean> {
  const pod = asRecord(current?.metadata);
  const status = asRecord(current?.status);
  const addresses = [status?.podIP, ...records(status?.podIPs).map((ip) => ip?.ip)];
  // Only the pre-probe wait can confirm an IP assigned between the two lists.
  const refresh =
    recheck &&
    status?.phase === "Pending" &&
    status.podIP === undefined &&
    (status.podIPs === undefined || (Array.isArray(status.podIPs) && status.podIPs.length === 0));
  let found = false;
  for (const slice of slices) {
    const metadata = asRecord(slice.metadata);
    const owner = gatewayController(slice, "Service");
    assert.ok(
      metadata?.namespace === service.namespace &&
        asRecord(metadata.labels)?.["kubernetes.io/service-name"] === service.name &&
        metadata.deletionTimestamp == null &&
        owner.name === service.name &&
        owner.uid === service.uid,
      "Unexpected Gateway Service endpoints or owner.",
    );
    // Discovery can serialize an empty placeholder slice with a null list.
    if (
      slice.apiVersion === "discovery.k8s.io/v1" &&
      slice.kind === "EndpointSlice" &&
      slice.endpoints === null
    ) {
      continue;
    }
    assert.ok(Array.isArray(slice.endpoints), "Missing Gateway endpoint list.");
    for (const endpoint of records(slice.endpoints)) {
      const conditions = asRecord(endpoint?.conditions);
      if (conditions?.ready === false && conditions.serving === false) {
        continue;
      }
      const ref = asRecord(endpoint?.targetRef);
      assert.ok(
        pod &&
          conditions?.ready === true &&
          (conditions.serving === undefined || conditions.serving === true) &&
          (conditions.terminating === undefined || conditions.terminating === false) &&
          ref?.kind === "Pod" &&
          ref.namespace === service.namespace &&
          ref.name === pod.name &&
          ref.uid === pod.uid &&
          Array.isArray(endpoint?.addresses) &&
          endpoint.addresses.length > 0 &&
          endpoint.addresses.every(
            (address) => isNonEmptyString(address) && (refresh || addresses.includes(address)),
          ),
        "Gateway Service has a conflicting or ambiguous target.",
      );
      found = true;
    }
  }
  if (found && refresh) {
    return recheck().then(({ readyCurrent: ready }) => {
      const latest = asRecord(ready?.metadata);
      assert.ok(
        current &&
          ready &&
          pod?.namespace === service.namespace &&
          latest?.namespace === service.namespace &&
          latest.name === pod.name &&
          latest.uid === pod.uid &&
          isDeepStrictEqual(
            gatewayController(ready, "ReplicaSet"),
            gatewayController(current, "ReplicaSet"),
          ),
        "Gateway Pod changed during endpoint convergence.",
      );
      // Revalidate every original endpoint strictly. This cannot promote the Pending Pod.
      return gatewayServes(slices, service, ready);
    });
  }
  return found;
}

const entered = "channel-probe: entered\n";
const inputReceived = "channel-probe: input received\n";
const requestStarted = "channel-probe: request started\n";
const resultWritten = "\nchannel-probe: result written\n";

const probe = String.raw`
process.stdout.write(${JSON.stringify(entered)});
const http = require('node:http');
const tls = require('node:tls');
const [proxy, target, port, servername, caSize, size, method] = process.argv.slice(1);
const expected = Number(size);
let bytes = 0;
const chunks = [];
const finish = (result) => {
  process.stdout.write(JSON.stringify(result) + ${JSON.stringify(resultWritten)}, () => process.exit(0));
};
const timer = setTimeout(() => finish({ error: 'PROBE_TIMEOUT' }), 12000);
process.stdin.on('data', (chunk) => {
  bytes += chunk.length;
  chunks.push(chunk);
  if (bytes !== expected) return;
  process.stdin.pause();
  process.stdout.write(${JSON.stringify(inputReceived)});
  const input = Buffer.concat(chunks);
  const ca = input.subarray(0, Number(caSize)).toString('utf8');
  const headerJson = input.subarray(Number(caSize)).toString('utf8');
  const endpoint = new URL(proxy);
  const authority = target + ':' + port;
  const request = http.request({ host: endpoint.hostname, port: endpoint.port, method,
    path: method === 'CONNECT' ? authority : 'https://' + authority + '/',
    headers: { ...JSON.parse(headerJson), host: authority } });
  request.on('response', (response) => { response.destroy(); finish({ status: response.statusCode, tlsVerified: false }); });
  request.on('connect', (response, socket, head) => {
    if (response.statusCode !== 200) { socket.destroy(); finish({ status: response.statusCode, tlsVerified: false }); return; }
    if (head.length) socket.unshift(head);
    const connection = tls.connect({ socket, servername, ca, rejectUnauthorized: true }, () => {
      clearTimeout(timer);
      const tlsVerified = connection.authorized;
      connection.destroy();
      finish({ status: response.statusCode, tlsVerified });
    });
    connection.on('error', (error) => finish({ status: response.statusCode, error: error.code || 'TLS_ERROR' }));
  });
  request.on('error', (error) => finish({ error: error.code || 'CONNECT_ERROR' }));
  request.end();
  process.stdout.write(${JSON.stringify(requestStarted)});
});
`;

/** Execute a real CONNECT and verified TLS handshake from the selected Gateway. */
export async function probeChannelConnect(
  namespace: string,
  pod: string,
  proxy: string,
  target: string,
  options: {
    serverName?: string;
    port?: number;
    method?: "CONNECT" | "GET";
    headers?: Readonly<Record<string, string>>;
  } = {},
) {
  assert.ok(process.env.OCC_TEST_KUBERNETES_KUBECONFIG && process.env.OCC_TEST_KUBERNETES_CONTEXT);
  // Public host trust roots belong only to this observation process. Production
  // workload trust and certificate verification are unchanged.
  const ca = Buffer.from(
    [...new Set([...getCACertificates("default"), ...getCACertificates("system")])].join("\n"),
  );
  assert.ok(ca.length > 0 && ca.length < 1_000_000);
  // Keep credential-bearing headers on stdin with the CA, outside the exec arguments.
  const input = Buffer.concat([ca, Buffer.from(JSON.stringify(options.headers ?? {}))]);
  const child = spawn(
    process.env.OCC_KUBECTL_BIN ?? "kubectl",
    [
      "--kubeconfig",
      process.env.OCC_TEST_KUBERNETES_KUBECONFIG,
      "--context",
      process.env.OCC_TEST_KUBERNETES_CONTEXT,
      "exec",
      "-i",
      pod,
      "--namespace",
      namespace,
      "--",
      "node",
      "-e",
      probe,
      proxy,
      target,
      String(options.port ?? 443),
      options.serverName ?? target,
      String(ca.length),
      String(input.length),
      options.method ?? "CONNECT",
    ],
    { stdio: ["pipe", "pipe", "pipe"] },
  );
  const chunks: Buffer[] = [];
  let bytes = 0;
  child.stdout.on("data", (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 4_096) {
      child.kill("SIGKILL");
    } else {
      chunks.push(chunk);
    }
  });
  child.stderr.resume();
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  try {
    const [code, signal]: unknown[] = await once(child, "close").catch(() => {
      throw new Error(`Gateway CONNECT probe in ${pod} encountered a kubectl process error.`);
    });
    let output = Buffer.concat(chunks).toString("utf8");
    let progress: string | undefined;
    for (const [marker, label] of [
      [entered, "probe started"],
      [inputReceived, "input read"],
      [requestStarted, "request submitted locally"],
    ] as const) {
      if (!output.startsWith(marker)) {
        break;
      }
      progress = label;
      output = output.slice(marker.length);
    }
    const resultObserved =
      progress !== undefined &&
      output.length > resultWritten.length &&
      output.endsWith(resultWritten);
    // Throw at the awaited call site so the stack identifies which real request failed.
    // Report only fixed observations. Exec stderr and result bytes may contain credentials.
    const observations = `${progress ?? "no entry marker"}, ${resultObserved ? "result marker received" : "no result marker"}`;
    assert.equal(
      code,
      0,
      `Gateway CONNECT probe in ${pod} failed (${signal ?? `exit ${code}`}). Probe output showed ${observations}.`,
    );
    const invalidResult = `Gateway CONNECT probe in ${pod} returned an invalid result (${observations}).`;
    assert.ok(bytes <= 4_096 && resultObserved, invalidResult);
    let result;
    try {
      result = asRecord(JSON.parse(output.slice(0, -resultWritten.length)));
    } catch {
      throw new Error(invalidResult);
    }
    assert.ok(result, invalidResult);
    return result;
  } finally {
    clearTimeout(timer);
  }
}
