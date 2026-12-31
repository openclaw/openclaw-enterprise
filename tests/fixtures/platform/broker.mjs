import { createServer, request } from "node:https";
import { createServer as http } from "node:http";
import { createHash, randomUUID, X509Certificate } from "node:crypto";
import { readFileSync, mkdirSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const sa = "/var/run/secrets/kubernetes.io/serviceaccount/";
const audience = "test-platform-broker";
const credentials = new Map();
const settings = () => JSON.parse(readFileSync("/tmp/broker/settings", "utf8"));
const status = { issued: 0, identities: [], rejected: 0, expired: 0 };
// Expose only the fixture's counters and receipt to the local test observer.
http((_req, res) => res.end(JSON.stringify(status))).listen(9080, "127.0.0.1");
mkdirSync("/tmp/broker", { mode: 0o700 });
const review = (token) =>
  new Promise((resolve, reject) => {
    // Reopen the fixed kubelet projection for every HTTPS authentication.
    const projectedToken = readFileSync(sa + "token", "utf8");
    if (projectedToken.length > 16384 || !/^eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+$/.test(projectedToken)) {
      reject(new Error("Invalid projected token."));
      return;
    }
    const claims = JSON.parse(
      Buffer.from(projectedToken.split(".")[1], "base64url").toString("utf8"),
    );
    if (
      !Array.isArray(claims.aud) ||
      !claims.aud.some((audience) => audience === "https://kubernetes.default.svc.cluster.local") ||
      !(claims.exp > Date.now() / 1000)
    ) {
      reject(new Error("Invalid Kubernetes API audience or expiry."));
      return;
    }
    const req = request(
      {
        host: "kubernetes.default.svc",
        path: "/apis/authentication.k8s.io/v1/tokenreviews",
        method: "POST",
        ca: new X509Certificate(readFileSync(sa + "ca.crt")).toString(),
        headers: {
          "content-type": "application/json",
        },
      },
      (res) => {
        let data = "";
        res.on("data", (c) => (data += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(data).status);
          } catch {
            reject(new Error());
          }
        });
      },
    );
    req.on("error", reject);
    req.setTimeout(2000, () => req.destroy());
    req.setHeader("Authorization", "Bearer " + projectedToken);
    req.end(
      JSON.stringify({
        apiVersion: "authentication.k8s.io/v1",
        kind: "TokenReview",
        spec: { token, audiences: [audience] },
      }),
    );
  });
execFileSync(
  "openssl",
  [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-keyout",
    "/tmp/broker/key",
    "-out",
    "/tmp/broker/ca",
    "-days",
    "1",
    "-subj",
    "/CN=broker.test",
    "-addext",
    "subjectAltName=DNS:broker.test",
  ],
  { stdio: "ignore" },
);
createServer(
  { key: readFileSync("/tmp/broker/key"), cert: readFileSync("/tmp/broker/ca") },
  async (req, res) => {
    try {
      const token = /^Bearer (eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+)$/.exec(
        req.headers.authorization ?? "",
      )?.[1];
      if (!token || req.method !== "GET" || req.url !== "/") {
        res.writeHead(403).end();
        return;
      }
      const identity = await review(token);
      const s = settings();
      const user = identity?.user;
      const uid = user?.extra?.["authentication.kubernetes.io/pod-uid"]?.[0];
      if (
        !identity?.authenticated ||
        !identity.audiences.includes(audience) ||
        !uid ||
        user.username !== s.username ||
        s.mode === "deny"
      ) {
        status.rejected++;
        res.writeHead(403).end();
        return;
      }
      if (s.mode === "pause") {
        res.writeHead(503).end();
        return;
      }
      const fingerprint = createHash("sha256").update(token).digest("hex");
      if (!status.identities.includes(fingerprint)) {
        status.identities.push(fingerprint);
      }
      const value = "test-issued-" + randomUUID();
      const expires = Date.now() + 12000;
      credentials.set(value, { expires, agent: s.agent, uid });
      status.issued++;
      res.end(JSON.stringify({ value, expires }));
    } catch {
      res.writeHead(503).end();
    }
  },
).listen(8443);
http((req, res) => {
  const credential = credentials.get(
    /^Bearer (test-issued-[a-f0-9-]{36})$/.exec(req.headers.authorization ?? "")?.[1],
  );
  if (!credential || Date.now() >= credential.expires) {
    if (credential) {
      status.expired++;
    }
    res.writeHead(403).end();
    return;
  }
  if (!existsSync("/tmp/broker/settings") || credential.agent !== settings().agent) {
    res.writeHead(403).end();
    return;
  }
  const receipt = randomUUID();
  status.last = { agent: credential.agent, uid: credential.uid, receipt };
  res.end(receipt);
}).listen(8080);
