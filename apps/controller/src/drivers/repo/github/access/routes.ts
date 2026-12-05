import type { Denied, RequestHead, RequestPlan } from "../../access/backend-contracts.ts";
import type { ServiceLimits } from "../../access/service-contracts.ts";
import { gitResponsePolicy } from "./response.ts";
import { classifyGitRoute, type Route } from "./routes/classification.ts";
import { allowsReceivePackInput } from "./routes/receive-pack.ts";

function requestHeaders(head: RequestHead, selected: Route) {
  const headers: Record<string, string> = {
    "user-agent": "openclaw-enterprise-repository-credentials",
    "accept-encoding": "identity",
    accept: head.headers.accept ?? "*/*",
  };
  if (head.headers["git-protocol"] === "version=2") {
    headers["git-protocol"] = "version=2";
  }
  if (selected.kind !== "git-discovery") {
    headers["content-type"] =
      selected.kind === "git-fetch"
        ? "application/x-git-upload-pack-request"
        : "application/x-git-receive-pack-request";
  }
  return Object.freeze(headers);
}

export function createGitRoutePolicy(
  options: Readonly<{
    repository: string;
    gitOrigin: string;
    limits: ServiceLimits;
    pushRefAllowlist: readonly string[];
  }>,
) {
  const { repository, gitOrigin, limits, pushRefAllowlist } = options;
  const receivePackInput = allowsReceivePackInput(pushRefAllowlist);
  const route = (head: RequestHead) =>
    classifyGitRoute(head, { repository, targetBytes: limits.targetBytes });
  function plan(head: RequestHead): RequestPlan | Denied {
    const selected = route(head);
    if (
      !selected ||
      (head.method === "GET" &&
        (head.framing.kind === "chunked" || (head.framing.bytes ?? 0) > 0)) ||
      (head.contentEncoding === "gzip" && head.method !== "POST")
    ) {
      return Object.freeze({ kind: "denied", status: 400, code: "unsupported-request" });
    }
    const uploadPack = selected.kind === "git-fetch";
    const push = selected.kind === "git-push";
    const input = {
      "git-fetch": limits.gitFetchInputBytes,
      "git-push": limits.gitPushInputBytes,
      "git-discovery": 1,
    }[selected.kind];
    if ((head.framing.bytes ?? 0) > input) {
      return Object.freeze({ kind: "denied", status: 413, code: "limit-exceeded" });
    }
    return Object.freeze({
      origin: gitOrigin,
      method: head.method,
      target: selected.target,
      category: selected.kind,
      effect: selected.effect,
      requestHeaders: requestHeaders(head, selected),
      limits: Object.freeze({
        inputWireBytes: input,
        inputDecodedBytes: input,
        responseBytes: uploadPack ? limits.gitFetchResponseBytes : limits.gitResponseBytes,
        totalMs: uploadPack ? limits.gitFetchExchangeMs : limits.exchangeMs,
        inputMs: push ? limits.exchangeMs : limits.inputMs,
        firstHeaderMs: uploadPack ? limits.gitFetchFirstHeaderMs : limits.firstHeaderMs,
        stallMs: uploadPack ? limits.gitFetchStallMs : limits.stallMs,
        connectMs: limits.connectMs,
      }),
      responsePolicy: gitResponsePolicy,
      // Buffer the complete pack before requesting a one-use permit. A push must
      // also match the admitted ref before the Worker can authorize the send.
      bindRequestDigest: true,
      ...(uploadPack ? { inputPolicy: () => true } : {}),
      ...(push ? { inputPolicy: receivePackInput } : {}),
    }) as RequestPlan;
  }
  return { route, plan };
}
