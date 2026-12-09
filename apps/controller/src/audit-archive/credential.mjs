import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { request } from "node:https";

const secretName = "openclaw-enterprise-audit-archive-read";
const tokenDirectory = "/var/run/secrets/kubernetes.io/serviceaccount";
const release = process.env.OCC_HELM_RELEASE;
const host = process.env.KUBERNETES_SERVICE_HOST;
const port = process.env.KUBERNETES_SERVICE_PORT_HTTPS ?? "443";
if (!release || !host || !/^\d+$/u.test(port)) {
  throw new Error("Archive credential setup is unavailable.");
}
const [token, namespace, ca] = await Promise.all([
  readFile(`${tokenDirectory}/token`, "utf8"),
  readFile(`${tokenDirectory}/namespace`, "utf8"),
  readFile(`${tokenDirectory}/ca.crt`),
]);
const path = `/api/v1/namespaces/${encodeURIComponent(namespace.trim())}/secrets`;
function call(method, suffix, body) {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = request(
      {
        hostname: host,
        port: Number(port),
        path: `${path}${suffix}`,
        method,
        ca,
        timeout: 5000,
        headers: {
          authorization: `Bearer ${token.trim()}`,
          ...(bytes
            ? { "content-type": "application/merge-patch+json", "content-length": bytes.length }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on("data", (chunk) => {
          size += chunk.length;
          if (size > 16384) {
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () =>
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }),
        );
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", reject);
    req.end(bytes);
  });
}
function valid(body) {
  const value = JSON.parse(body);
  return (
    value.metadata?.labels?.["app.kubernetes.io/instance"] === release &&
    value.metadata?.labels?.["app.kubernetes.io/component"] === "audit-archive" &&
    typeof value.data?.credential === "string" &&
    Buffer.from(value.data.credential, "base64").length >= 32
  );
}
try {
  let result = await call("GET", `/${secretName}`);
  if (result.status !== 200) {
    throw new Error();
  }
  const current = JSON.parse(result.body);
  if (
    current.metadata?.labels?.["app.kubernetes.io/instance"] !== release ||
    current.metadata?.labels?.["app.kubernetes.io/component"] !== "audit-archive"
  ) {
    throw new Error();
  }
  if (!current.data?.credential) {
    const generated = Buffer.from(randomBytes(48).toString("base64url")).toString("base64");
    result = await call("PATCH", `/${secretName}`, {
      metadata: { resourceVersion: current.metadata.resourceVersion },
      data: { credential: generated },
    });
    if (result.status === 409) {
      result = await call("GET", `/${secretName}`);
    }
  }
  if (result.status !== 200 || !valid(result.body)) {
    throw new Error();
  }
} catch {
  throw new Error("Archive credential setup failed; inspect the credential Job status.");
}
