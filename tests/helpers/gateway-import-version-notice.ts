import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { open } from "node:fs/promises";
import { createServer } from "node:http";
import { isDeepStrictEqual } from "node:util";

// The broken descriptor is local to the CLI child. Forward only the exact,
// already-terminal replay to the real OCC. An unexpected generated-ID POST is
// counted but never forwarded, even when running the regression on its parent.
export async function verifyGatewayVersionNotice(
  options: {
    occ: string;
    root: string;
    relativeTmpdir?: string;
    archive: string;
    namespaceId: string;
    url: string;
    keyPath: string;
    verifierPath: string;
    sourceVersion: string;
  },
  requestId: string,
  checkId: string,
): Promise<void> {
  const origin = new URL(options.url);
  assert.ok(origin.protocol === "http:" && origin.hostname === "127.0.0.1");
  const path = "/namespaces/" + options.namespaceId + "/agents/import-version-checks";
  let requests = 0;
  let permitReplay = false;
  let replayed = false;
  const observer = createServer(async (req, res) => {
    requests++;
    try {
      if (!permitReplay || req.method !== "POST" || req.url !== path) {
        res.destroy();
        return;
      }
      let body = "";
      for await (const chunk of req) {
        body += chunk.toString();
        if (body.length > 1024) {
          res.destroy();
          return;
        }
      }
      const key = req.headers["x-api-key"];
      if (
        typeof key !== "string" ||
        !isDeepStrictEqual(JSON.parse(body), { requestId, backupVersion: options.sourceVersion })
      ) {
        res.destroy();
        return;
      }
      const response = await fetch(new URL(path, origin), {
        method: "POST",
        headers: { "content-type": "application/json", "x-api-key": key },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(15000),
      });
      const text = await response.text();
      const data = JSON.parse(text).data;
      replayed =
        response.status === 202 &&
        data?.checkId === checkId &&
        data.status === "failed" &&
        data.failure === "commissioning";
      res.writeHead(response.status, { "content-type": "application/json" }).end(text);
    } catch {
      res.destroy();
    }
  });
  const stderr = await open("/dev/null", "r");
  try {
    observer.listen(0, "127.0.0.1");
    await once(observer, "listening");
    const addr = observer.address();
    assert.ok(addr && typeof addr !== "string");
    const invoke = async (extra: string[]) => {
      const cli = spawn(
        options.occ,
        [
          "--namespace",
          options.namespaceId,
          "--url",
          "http://127.0.0.1:" + addr.port,
          "--timeout-seconds",
          "240",
          "-o",
          "json",
          "agent",
          "import",
          "--check-target-version",
          "--archive",
          options.archive,
          ...extra,
        ],
        {
          cwd: options.root,
          env: {
            PATH: options.verifierPath,
            OCC_SERVICE_KEY_FILE: options.keyPath,
            ...(options.relativeTmpdir && { TMPDIR: options.relativeTmpdir }),
          },
          stdio: ["ignore", "pipe", stderr.fd],
          timeout: 260000,
        },
      );
      let output = false;
      cli.stdout!.on("data", () => {
        output = true;
      });
      const [code, signal] = await once(cli, "close");
      assert.ok(
        code === 1 && signal === null && !output,
        "expected ordinary CLI failure without a comparison",
      );
    };
    await invoke([]);
    assert.equal(requests, 0, "generated ID must not leave the CLI if its recovery notice failed");
    permitReplay = true;
    await invoke(["--version-request-id", requestId]);
    assert.equal(requests, 1, "explicit ID must submit exactly one replay");
    assert.ok(replayed, "explicit ID must recover the exact real terminal result");
  } finally {
    try {
      if (observer.listening) {
        const closed = once(observer, "close");
        observer.close();
        observer.closeAllConnections();
        await closed;
      }
    } finally {
      await stderr.close();
    }
  }
}
