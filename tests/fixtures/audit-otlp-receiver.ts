// This file runs in a disposable Node Pod. Only authenticated OTLP requests can
// produce receipts. Never log headers, incoming values, payloads or parser errors.
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:https";
import { join } from "node:path";

interface LogRecord {
  eventName: string;
  attributes: { key: string; value: { stringValue: string } }[];
}

interface Envelope {
  resourceLogs: { scopeLogs: { logRecords: LogRecord[] }[] }[];
}

const [directory, host, port] = process.argv.slice(2);
if (!directory || !host || !port) {
  throw new Error("Missing fixture configuration");
}
const file = (name: string) => readFileSync(join(directory, name), "utf8");
const digests = [file("first"), file("second")];
const server = createServer({ key: file("tls.key"), cert: file("tls.crt") }, async (req, res) => {
  try {
    const generation = digests.indexOf(hash("sha256", req.headers.authorization ?? "")) + 1;
    if (
      !generation ||
      req.method !== "POST" ||
      req.url !== "/v1/logs" ||
      req.headers["content-type"] !== "application/json"
    ) {
      res.writeHead(401).end();
      console.log("rejected");
      return;
    }
    let body = "";
    req.setEncoding("utf8");
    for await (const chunk of req) {
      body += chunk;
      if (body.length > 131072) {
        throw new Error("Oversized batch");
      }
    }
    const envelope = JSON.parse(body) as Envelope;
    const records = envelope.resourceLogs.flatMap((resource) =>
      resource.scopeLogs.flatMap((scope) => scope.logRecords),
    );
    if (!records.length) {
      throw new Error("Empty batch");
    }
    for (const record of records) {
      const id = record.attributes.find(({ key }) => key === "audit.event.id")?.value.stringValue;
      if (record.eventName !== "occ.audit.metadata" || !id) {
        throw new Error("Missing event identity");
      }
      console.log(`200 ${generation} ${hash("sha256", id)}`);
    }
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  } catch {
    console.log("rejected");
    res.writeHead(400).end();
  }
});
server.listen(Number(port), host);
