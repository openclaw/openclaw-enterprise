import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";

// The regular sample suppresses duplicates. This second service deliberately
// keeps publishing on every poll once the test arms it for retirement.
export default function register(api) {
  if (api.registrationMode !== "full") {
    return;
  }
  api.registerService({
    id: api.id,
    apiVersion: 2,
    async start({ scheduler }) {
      let delivered = false;
      scheduler.schedule({
        id: "write-during-stop",
        delayMs: 0,
        everyMs: 1000,
        async run() {
          const armed = existsSync("/tmp/arm-retirement-write");
          if (!armed && (delivered || !existsSync("/tmp/prepare-retirement-write"))) {
            return;
          }
          const { plugins } = api.runtime.config.current();
          const main = plugins?.entries?.["file-transfer"]?.config?.workspaces?.main;
          if (!main?.nodeId || !main.remoteRoot) {
            return;
          }
          const { nodes } = await api.runtime.nodes.list({ connected: true });
          if (!nodes.some((node) => node.nodeId === main.nodeId)) {
            return;
          }
          const body = Buffer.from(armed ? "pending" : "initial");
          const path = join(
            main.remoteRoot,
            "media/inbound/openclaw-staged-example/retirement.bin",
          );
          const sha256 = createHash("sha256").update(body).digest("hex");
          const reply = await api.runtime.nodes.invoke({
            nodeId: main.nodeId,
            command: "file.write",
            params: {
              path,
              contentBase64: body.toString("base64"),
              expectedSha256: sha256,
              overwrite: true,
              createParents: true,
              followSymlinks: false,
              rejectHardlinks: true,
            },
            timeoutMs: 30000,
            signal: scheduler.signal,
          });
          delivered = reply?.ok && reply.payload?.ok && reply.payload.sha256 === sha256;
        },
      });
    },
  });
}
