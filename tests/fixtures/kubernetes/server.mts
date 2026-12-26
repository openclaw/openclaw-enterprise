import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { hostname } from "node:os";

// A failed deployment is retired before the test can exec into it. Only its Pods
// should fail readiness and leave evidence on the shared workspace for recovery.
const marker = "/home/node/workspace/.fixture-unready";
const ready = !existsSync(marker) || !hostname().startsWith(`${readFileSync(marker, "utf8")}-`);
if (!ready) {
  writeFileSync("/home/node/workspace/failed-candidate.txt", "preserved");
}

const server = createServer((request, response) => {
  if (request.url !== "/readyz") {
    response.writeHead(404, { "content-type": "application/json" });
    response.end(JSON.stringify({ error: "Not found" }));
    return;
  }

  response.writeHead(ready ? 200 : 503, { "content-type": "application/json" });
  response.end(JSON.stringify({ ready }));
});

server.listen(8080, "0.0.0.0");

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close());
}
