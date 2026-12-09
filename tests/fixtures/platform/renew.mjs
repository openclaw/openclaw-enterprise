import { get } from "node:https";
import { readFileSync, writeFileSync, renameSync, rmSync, existsSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

const directory = "/run/tickets/";
const cache = directory + "credential";
let expires = 0;
const renew = () =>
  new Promise((resolve, reject) => {
    const request = get(
      {
        hostname: process.env.BROKER_IP,
        port: 8443,
        servername: "broker.test",
        ca: readFileSync("/run/config/ca"),
        headers: { authorization: "Bearer " + readFileSync("/run/identity/token", "utf8") },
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
