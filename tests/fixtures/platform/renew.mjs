import { X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { isIPv4 } from "node:net";
import { readFileSync, writeFileSync, renameSync, rmSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// As PID 1, exit on kubelet shutdown even when another container still runs.
process.on("SIGTERM", () => process.exit(0));

// Only a literal fixture Pod IP is valid. TLS also authenticates broker.test
// against the public certificate pinned in the immutable fixture ConfigMap.
const broker = process.env.BROKER_IP;
if (!isIPv4(broker)) {
  throw new Error("Expected the broker Pod address.");
}
const directory = "/run/tickets/";
const cache = directory + "credential";
let expires = 0;
const renew = () =>
  new Promise((resolve, reject) => {
    // Reopen the fixed kubelet projection for every HTTPS authentication.
    const projectedToken = readFileSync("/run/identity/token", "utf8");
    if (projectedToken.length > 16384 || !/^eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+$/.test(projectedToken)) {
      reject(new Error("Invalid projected token."));
      return;
    }
    const claims = JSON.parse(
      Buffer.from(projectedToken.split(".")[1], "base64url").toString("utf8"),
    );
    if (
      !Array.isArray(claims.aud) ||
      claims.aud.length !== 1 ||
      claims.aud[0] !== "test-platform-broker" ||
      !(claims.exp > Date.now() / 1000)
    ) {
      reject(new Error("Invalid broker audience or expiry."));
      return;
    }
    const request = httpsRequest(
      {
        hostname: broker,
        port: 8443,
        servername: "broker.test",
        ca: new X509Certificate(readFileSync("/run/config/ca")).toString(),
        timeout: 2000,
      },
      (res) => {
        let data = "";
        res.on("data", (chunk) => (data += chunk));
        res.on("end", () => resolve({ status: res.statusCode, data }));
        res.on("error", reject);
      },
    );
    request.on("timeout", () => request.destroy());
    request.on("error", reject);
    request.setHeader("Authorization", "Bearer " + projectedToken);
    request.end();
  });
rmSync(directory + "stall", { force: true });
while (true) {
  if (!existsSync(directory + "stall")) {
    try {
      const response = await renew();
      if (response.status === 403) {
        expires = 0;
      }
      if (response.status === 200) {
        const credential = JSON.parse(response.data);
        expires = credential.expires;
        writeFileSync(cache + ".next", credential.value, { mode: 0o640 });
        renameSync(cache + ".next", cache);
      }
    } catch {
      // Temporary unavailability cannot extend the last credential.
    }
    if (Date.now() >= expires) {
      rmSync(cache, { force: true });
    }
  }
  await delay(1000);
}
