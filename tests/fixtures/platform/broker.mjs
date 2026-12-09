import { createServer, request } from "node:https";
import { createServer as http } from "node:http";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const sa = "/var/run/secrets/kubernetes.io/serviceaccount/";
const audience = "test-platform-broker";
const credentials = new Map();
const settings = () => JSON.parse(readFileSync("/tmp/settings", "utf8"));
const status = { issued: 0, identities: [], rejected: 0, expired: 0 };
const record = () => writeFileSync("/tmp/status", JSON.stringify(status));
const review = (token) =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        host: "kubernetes.default.svc",
        path: "/apis/authentication.k8s.io/v1/tokenreviews",
        method: "POST",
        ca: readFileSync(sa + "ca.crt"),
        headers: {
          authorization: "Bearer " + readFileSync(sa + "token", "utf8"),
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
    "/tmp/key",
    "-out",
    "/tmp/ca",
    "-days",
    "1",
    "-subj",
    "/CN=broker.test",
    "-addext",
    "subjectAltName=DNS:broker.test",
  ],
  { stdio: "ignore" },
);
record();
createServer({ key: readFileSync("/tmp/key"), cert: readFileSync("/tmp/ca") }, async (req, res) => {
  try {
    const token = req.headers.authorization?.slice(7);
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
      record();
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
    const value = randomUUID();
    const expires = Date.now() + 12000;
    credentials.set(value, { expires, agent: s.agent, uid });
    status.issued++;
    record();
    res.end(JSON.stringify({ value, expires }));
  } catch {
    res.writeHead(503).end();
  }
}).listen(8443);
http((req, res) => {
  const credential = credentials.get(req.headers.authorization?.slice(7));
  if (!credential || Date.now() >= credential.expires) {
    if (credential) {
      status.expired++;
      record();
    }
    res.writeHead(403).end();
    return;
  }
  if (!existsSync("/tmp/settings") || credential.agent !== settings().agent) {
    res.writeHead(403).end();
    return;
  }
  const receipt = randomUUID();
  status.last = { agent: credential.agent, uid: credential.uid, receipt };
  record();
  res.end(receipt);
}).listen(8080);
