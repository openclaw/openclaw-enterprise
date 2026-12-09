import {
  GatewayClientRequestError,
  GatewayClientRequestTimeoutError,
} from "@openclaw/gateway-client";
import type { WorkspaceFileName } from "@openclaw-enterprise/contracts";
import { asRecord, isNonEmptyString } from "@openclaw-enterprise/utils";
import {
  ControllerWorkspaceFileUnknownOutcomeError,
  type ControllerWorkspaceFileData,
  isAllowedWorkspaceFileName,
  type ControllerWorkspaceFileReadRequest,
  type ControllerWorkspaceFileReadResult,
  type ControllerWorkspaceFilesAccess,
  type ControllerWorkspaceFileWriteRequest,
  type ControllerWorkspaceFileWriteResult,
} from "./contracts.ts";
import {
  createWorkspaceFilesConnections,
  type GatewayHello,
  type WorkspaceFilesConnection,
  type WorkspaceFilesConnections,
} from "./workspace-files-connections.ts";

export const NATIVE_WORKSPACE_FILE_CONTENT_MAX_BYTES = 16 * 1024;

export interface NativeWorkspaceFilesTarget {
  readonly url: string;
  readonly nativeAgentId: string;
  readonly apiKey: string;
  // Composition can follow an unambiguous native sole roster without listing Agents.
  readonly preferSoleNativeAgent?: true;
}

export type NativeWorkspaceFilesTargetResolver = (
  request: ControllerWorkspaceFileReadRequest | ControllerWorkspaceFileWriteRequest,
) => Promise<NativeWorkspaceFilesTarget | undefined> | NativeWorkspaceFilesTarget | undefined;

export interface NativeWorkspaceFilesAccess extends ControllerWorkspaceFilesAccess {
  /** Close the Gateway connections kept for reuse. The creator owns this call. */
  close(): Promise<void>;
}

export function createNativeWorkspaceFilesAccess(
  resolveTarget: NativeWorkspaceFilesTargetResolver,
): NativeWorkspaceFilesAccess {
  const connections = createWorkspaceFilesConnections();
  return {
    read: async (request) => {
      if (!isAllowedWorkspaceFileName(request.filename)) {
        return { status: "unavailable" };
      }
      const result = await requestNativeWorkspaceFile(request, resolveTarget, connections, "read");
      if (result.status !== "ok") {
        return result;
      }
      return normalizeReadResponse(request.filename, result.payload);
    },
    write: async (request) => {
      if (
        !isAllowedWorkspaceFileName(request.filename) ||
        !validWorkspaceFileContent(request.content)
      ) {
        return { status: "unavailable" };
      }
      const result = await requestNativeWorkspaceFile(request, resolveTarget, connections, "write");
      if (result.status !== "ok") {
        return { status: "unavailable" };
      }
      const normalized = normalizeWriteResponse(request.filename, result.payload);
      if (normalized.status !== "ok") {
        throw new ControllerWorkspaceFileUnknownOutcomeError(
          "The native gateway returned an invalid workspace file write acknowledgement.",
        );
      }
      return normalized;
    },
    close: () => connections.close(),
  };
}

type WorkspaceFileOperation = "read" | "write";

type NativeRequestResult =
  | { readonly status: "ok"; readonly payload: unknown }
  | { readonly status: "missing" | "unavailable" };

async function requestNativeWorkspaceFile(
  request: ControllerWorkspaceFileReadRequest | ControllerWorkspaceFileWriteRequest,
  resolveTarget: NativeWorkspaceFilesTargetResolver,
  connections: WorkspaceFilesConnections,
  operation: WorkspaceFileOperation,
): Promise<NativeRequestResult> {
  // A reused socket that drops before a write is sent, or during an idempotent read, gets one
  // fresh retry. Retries re-resolve the current target (picking up any rotated key) and never
  // replace a newer pooled slot installed while the first attempt was in flight. Once onSent
  // fires for a write, it never retries.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (remainingDeadlineMs(request.deadline) === undefined || request.signal.aborted) {
      return { status: "unavailable" };
    }
    let target: NativeWorkspaceFilesTarget | undefined;
    try {
      target = normalizeTarget(await resolveTarget(request));
    } catch {
      return { status: "unavailable" };
    }
    if (
      target === undefined ||
      request.signal.aborted ||
      remainingDeadlineMs(request.deadline) === undefined
    ) {
      return { status: "unavailable" };
    }
    let requestSent = false;
    let connection: WorkspaceFilesConnection | undefined;
    try {
      const helloTimeoutMs = remainingDeadlineMs(request.deadline);
      if (helloTimeoutMs === undefined || request.signal.aborted) {
        return { status: "unavailable" };
      }
      connection = connections.acquire(
        {
          namespaceId: request.revision.namespaceId,
          agentId: request.revision.agentId,
          revisionId: request.revision.id,
          url: target.url,
          apiKey: target.apiKey,
        },
        { allowReplace: attempt === 0 },
      );
      const hello = await waitForHello(connection.hello, request, helloTimeoutMs);
      if (!hasGrant(hello, operation)) {
        return { status: "unavailable" };
      }
      const defaults = hello.snapshot.sessionDefaults;
      const nativeAgentId =
        target.preferSoleNativeAgent === true &&
        defaults?.ownership === "sole" &&
        defaults.selectionRequired === false &&
        isNonEmptyString(defaults.defaultAgentId)
          ? defaults.defaultAgentId
          : target.nativeAgentId;
      const requestTimeoutMs = remainingDeadlineMs(request.deadline);
      if (requestTimeoutMs === undefined || request.signal.aborted) {
        return { status: "unavailable" };
      }
      const params =
        operation === "read"
          ? { agentId: nativeAgentId, name: request.filename }
          : {
              agentId: nativeAgentId,
              name: request.filename,
              content: (request as ControllerWorkspaceFileWriteRequest).content,
            };
      const payload = await connection.request(
        operation === "read" ? "agents.files.get" : "agents.files.set",
        params,
        {
          signal: request.signal,
          timeoutMs: requestTimeoutMs,
          onSent: () => {
            requestSent = true;
          },
        },
      );
      return { status: "ok", payload };
    } catch (error) {
      if (operation === "write" && writeOutcomeUnknown(error, requestSent)) {
        throw new ControllerWorkspaceFileUnknownOutcomeError(undefined, { cause: error });
      }
      if (operation === "read" && isMissingFileError(error)) {
        return { status: "missing" };
      }
      const canRetryDeadReusedConnection =
        attempt === 0 &&
        connection !== undefined &&
        connection.reused &&
        (operation === "read" || !requestSent) &&
        !request.signal.aborted &&
        !(error instanceof GatewayClientRequestError) &&
        !(error instanceof GatewayClientRequestTimeoutError) &&
        remainingDeadlineMs(request.deadline) !== undefined;
      if (canRetryDeadReusedConnection) {
        // connection.request() already retired the failed connection without interrupting siblings.
        continue;
      }
      return { status: "unavailable" };
    } finally {
      connection?.release();
    }
  }
  return { status: "unavailable" };
}

function waitForHello(
  connected: Promise<GatewayHello>,
  request: ControllerWorkspaceFileReadRequest | ControllerWorkspaceFileWriteRequest,
  timeoutMs: number,
): Promise<GatewayHello> {
  if (request.signal.aborted) {
    connected.catch(() => undefined);
    return Promise.reject(new Error("workspace file request aborted"));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = <T>(callback: (value: T) => void, value: T) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      request.signal.removeEventListener("abort", abort);
      callback(value);
    };
    const abort = () => finish(reject, new Error("workspace file request aborted"));
    const timeout = setTimeout(
      () => finish(reject, new Error("workspace file gateway connect timed out")),
      timeoutMs,
    );
    timeout.unref?.();
    request.signal.addEventListener("abort", abort, { once: true });
    connected.then(
      (hello) => finish(resolve, hello),
      (error) => finish(reject, error),
    );
  });
}

function normalizeTarget(
  target: NativeWorkspaceFilesTarget | undefined,
): NativeWorkspaceFilesTarget | undefined {
  if (target === undefined) {
    return undefined;
  }
  let parsed: URL;
  try {
    parsed = new URL(target.url);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "wss:") {
    return undefined;
  }
  if (!isNonEmptyString(target.nativeAgentId) || !isNonEmptyString(target.apiKey)) {
    return undefined;
  }
  return target;
}

function hasGrant(hello: GatewayHello, operation: WorkspaceFileOperation): boolean {
  if (hello.auth?.role !== "operator") {
    return false;
  }
  const scopes = Array.isArray(hello.auth.scopes) ? new Set(hello.auth.scopes) : new Set<string>();
  if (scopes.has("operator.admin")) {
    return true;
  }
  return operation === "read" && scopes.has("operator.read");
}

function normalizeReadResponse(
  filename: WorkspaceFileName,
  payload: unknown,
): ControllerWorkspaceFileReadResult {
  const envelope = asRecord(payload);
  const nativeFile = asRecord(envelope?.file);
  if (envelope?.missing === true || nativeFile?.missing === true) {
    if (
      (envelope?.name !== undefined && envelope.name !== filename) ||
      (nativeFile?.name !== undefined && nativeFile.name !== filename)
    ) {
      return { status: "unavailable" };
    }
    return { status: "missing" };
  }
  if (nativeFile?.name !== filename || typeof nativeFile.content !== "string") {
    return { status: "unavailable" };
  }
  if (!validWorkspaceFileContent(nativeFile.content)) {
    return { status: "unavailable" };
  }
  const size = safeSize(nativeFile.size);
  const response: ControllerWorkspaceFileData = {
    name: filename,
    content: nativeFile.content,
    ...(size === undefined ? {} : { size }),
  };
  return { status: "ok", file: response };
}

function normalizeWriteResponse(
  filename: WorkspaceFileName,
  payload: unknown,
): ControllerWorkspaceFileWriteResult {
  const file = asRecord(asRecord(payload)?.file);
  if (file?.name !== filename) {
    return { status: "unavailable" };
  }
  const size = safeSize(file.size);
  return { status: "ok", file: { name: filename, ...(size === undefined ? {} : { size }) } };
}

function isMissingFileError(error: unknown): boolean {
  if (!(error instanceof GatewayClientRequestError)) {
    return false;
  }
  const code = error.gatewayCode || error.code;
  if (code === "NOT_FOUND" || code === "ENOENT") {
    return true;
  }
  const details = asRecord(error.details);
  return details?.missing === true || details?.fileMissing === true;
}

function writeOutcomeUnknown(error: unknown, requestSent: boolean): boolean {
  if (error instanceof GatewayClientRequestError) {
    return false;
  }
  if (error instanceof GatewayClientRequestTimeoutError) {
    return error.requestSent || requestSent;
  }
  return requestSent;
}

function remainingDeadlineMs(deadline: Date): number | undefined {
  const remaining = deadline.getTime() - Date.now();
  return Number.isFinite(remaining) && remaining > 0
    ? Math.max(1, Math.floor(remaining))
    : undefined;
}

function validWorkspaceFileContent(value: string): boolean {
  const isWellFormed = (String.prototype as unknown as { isWellFormed: (this: string) => boolean })
    .isWellFormed;
  return (
    Buffer.byteLength(value, "utf8") <= NATIVE_WORKSPACE_FILE_CONTENT_MAX_BYTES &&
    !value.includes("\u0000") &&
    isWellFormed.call(value)
  );
}

function safeSize(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? (value as number) : undefined;
}
