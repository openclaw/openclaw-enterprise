import { request as httpRequest } from "node:http";
import type { IncomingMessage } from "node:http";
import type { Socket } from "node:net";

import type { ActiveObserverAttach, DockerObserverAttach } from "./observer-runtime.ts";

interface InspectedAttachStream {
  readonly readiness?: Buffer;
  readonly completeFrameBytes: number;
}

function inspectAttachStream(
  input: Buffer,
  bounds: Readonly<{ maximumStdoutBytes: number; maximumStderrBytes: number }>,
  eof: boolean,
): InspectedAttachStream {
  const maximumRawBytes = bounds.maximumStdoutBytes + bounds.maximumStderrBytes + 8192;
  if (input.length > maximumRawBytes) {
    throw new Error("Docker observer attach stream exceeded its raw byte limit.");
  }

  const stdoutChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let readinessPrefixEnd: number | undefined;
  let stderrBytes = 0;
  let offset = 0;

  while (offset < input.length) {
    if (input.length - offset < 8) {
      if (eof) {
        throw new Error("Docker observer attach frame header is truncated.");
      }
      break;
    }

    const stream = input[offset];
    const length = input.readUInt32BE(offset + 4);
    if (input.length - offset - 8 < length) {
      if (eof) {
        throw new Error("Docker observer attach frame payload is truncated.");
      }
      break;
    }

    const payload = input.subarray(offset + 8, offset + 8 + length);
    offset += 8 + length;

    if (stream === 1) {
      stdoutBytes += length;
      if (stdoutBytes > bounds.maximumStdoutBytes) {
        throw new Error("Docker observer stdout exceeded its byte limit.");
      }
      stdoutChunks.push(payload);
      if (readinessPrefixEnd === undefined && Buffer.concat(stdoutChunks).includes(10)) {
        readinessPrefixEnd = offset;
      }
    } else if (stream === 2) {
      stderrBytes += length;
      if (stderrBytes > bounds.maximumStderrBytes) {
        throw new Error("Docker observer stderr exceeded its byte limit.");
      }
    } else {
      throw new Error("Docker observer attach stream identifier is unsupported.");
    }
  }

  return {
    ...(readinessPrefixEnd === undefined
      ? {}
      : { readiness: Buffer.from(input.subarray(0, readinessPrefixEnd)) }),
    completeFrameBytes: offset,
  };
}

export function createDockerObserverAttach(socketPath: string): DockerObserverAttach {
  if (socketPath.length === 0) {
    throw new Error("Docker observer attach socket path is required.");
  }
  return async (_containerId, bounds, signal): Promise<Readonly<ActiveObserverAttach>> => {
    signal.throwIfAborted();
    if (
      !Number.isSafeInteger(bounds.maximumStdoutBytes) ||
      bounds.maximumStdoutBytes < 1 ||
      !Number.isSafeInteger(bounds.maximumStderrBytes) ||
      bounds.maximumStderrBytes < 1
    ) {
      throw new Error("Docker observer attach bounds are invalid.");
    }
    const path =
      "/containers/" +
      encodeURIComponent(_containerId) +
      "/attach?stream=true&stdin=false&stdout=true&stderr=true";
    const upgraded = await new Promise<{ response: IncomingMessage; socket: Socket; head: Buffer }>(
      (resolve, reject) => {
        const request = httpRequest({
          socketPath,
          method: "POST",
          path,
          signal,
          headers: { Connection: "Upgrade", Upgrade: "tcp" },
        });
        request.once("response", (response) => {
          response.resume();
          reject(new Error("Docker observer attach did not upgrade the connection."));
        });
        request.once("upgrade", (response, socket, head) => {
          const connection = response.headers.connection;
          const upgrade = response.headers.upgrade;
          const contentType = response.headers["content-type"];
          const dockerUpgrade =
            typeof upgrade === "string" &&
            upgrade.toLowerCase() === "tcp" &&
            contentType === "application/vnd.docker.multiplexed-stream";
          const podmanUpgrade =
            typeof upgrade === "string" &&
            upgrade.toLowerCase() === "application/vnd.docker.raw-stream" &&
            contentType === "tcp";
          if (
            response.statusCode !== 101 ||
            typeof connection !== "string" ||
            connection.toLowerCase() !== "upgrade" ||
            (!dockerUpgrade && !podmanUpgrade)
          ) {
            socket.destroy();
            reject(
              new Error(
                `Docker observer attach returned an invalid HTTP upgrade (status=${response.statusCode ?? 0}; connection=${typeof connection === "string" ? connection.toLowerCase() : "missing"}; upgrade=${typeof upgrade === "string" ? upgrade.toLowerCase() : "missing"}; content-type=${typeof contentType === "string" ? contentType.toLowerCase() : "missing"}).`,
              ),
            );
            return;
          }
          resolve({ response, socket, head });
        });
        request.once("error", reject);
        request.end();
      },
    );
    let buffered = Buffer.from(upgraded.head);
    let settled = false;
    let readinessSettled = false;
    let resolveReadiness!: (value: Buffer) => void;
    let rejectReadiness!: (reason: unknown) => void;
    let resolveCompletion!: (value: Buffer) => void;
    let rejectCompletion!: (reason: unknown) => void;

    const readiness = new Promise<Buffer>((resolve, reject) => {
      resolveReadiness = resolve;
      rejectReadiness = reject;
    });
    const completion = new Promise<Buffer>((resolve, reject) => {
      resolveCompletion = resolve;
      rejectCompletion = reject;
    });

    const fail = (reason: unknown): void => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener("abort", onSignalAbort);
      upgraded.socket.destroy();
      if (!readinessSettled) {
        rejectReadiness(reason);
      }
      rejectCompletion(reason);
    };

    const inspect = (eof: boolean): void => {
      if (settled) {
        return;
      }
      try {
        const observed = inspectAttachStream(buffered, bounds, eof);
        if (!readinessSettled && observed.readiness !== undefined) {
          readinessSettled = true;
          resolveReadiness(observed.readiness);
        }
        if (eof) {
          if (!readinessSettled) {
            fail(new Error("Docker observer attach ended before readiness."));
            return;
          }
          settled = true;
          signal.removeEventListener("abort", onSignalAbort);
          resolveCompletion(Buffer.from(buffered));
        }
      } catch (error) {
        fail(error);
      }
    };

    const onSignalAbort = (): void => fail(signal.reason);
    signal.addEventListener("abort", onSignalAbort, { once: true });
    upgraded.socket.on("data", (chunk: Buffer | string) => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      buffered = Buffer.concat([buffered, bytes]);
      inspect(false);
    });
    upgraded.socket.once("end", () => inspect(true));
    upgraded.socket.once("error", fail);
    upgraded.socket.once("close", (hadError) => {
      if (!settled && !hadError) {
        fail(new Error("Docker observer attach closed before clean EOF."));
      }
    });

    inspect(false);

    return Object.freeze({
      readiness,
      completion,
      abort: fail,
    });
  };
}
