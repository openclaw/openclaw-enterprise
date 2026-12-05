import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:https";
import { fileURLToPath } from "node:url";
import { selfSigned } from "../../helpers/certificates.ts";

export const gmailProbePath = "/fixture/fixtures/runtime-image-startup/gmail.ts";
export const gmailContainerArgs = [
  "--add-host=www.googleapis.com:127.0.0.1",
  "--add-host=gmail.googleapis.com:127.0.0.1",
  "-v",
  fileURLToPath(import.meta.url) + ":" + gmailProbePath + ":ro",
  "-v",
  fileURLToPath(new URL("../../helpers/certificates.ts", import.meta.url)) +
    ":/fixture/helpers/certificates.ts:ro",
];

// The two exercised methods from the Gmail v1 Discovery document pinned by
// scripts/google-operation-map. Omit unrelated parameters, scopes and schemas.
const userId = { type: "string", location: "path", required: true };
const collection = "gmail/v1/users/{userId}/messages";
const scopes = ["https://www.googleapis.com/auth/gmail.readonly"];
const methods = {
  list: {
    id: "gmail.users.messages.list",
    httpMethod: "GET",
    path: collection,
    scopes,
    parameters: { userId, maxResults: { type: "integer", location: "query" } },
  },
  get: {
    id: "gmail.users.messages.get",
    httpMethod: "GET",
    path: collection + "/{id}",
    scopes,
    parameters: { userId, id: userId, format: { type: "string", location: "query" } },
  },
};
const discovery = {
  kind: "discovery#restDescription",
  name: "gmail",
  version: "v1",
  rootUrl: "https://gmail.googleapis.com/",
  servicePath: "",
  parameters: { fields: { type: "string", location: "query" } },
  resources: { users: { resources: { messages: { methods } } } },
};

// Both hosts resolve to this offline container. Observe the actual HTTP requests
// before any Proxy substitution. The receiver makes no authorization decisions.
export async function probeGmail(run: (command: string) => Promise<string>, expectedHash: string) {
  const { cert, key, certPath } = await selfSigned("/tmp", {
    subjectAltName: "DNS:www.googleapis.com,DNS:gmail.googleapis.com",
  });
  process.env.SSL_CERT_FILE = certPath;
  const id = randomBytes(8).toString("hex");
  const list = { messages: [{ id }], resultSizeEstimate: 1 };
  const calls: string[] = [];
  const server = createServer({ cert, key }, (request, response) => {
    const url = new URL(request.url!, "https://" + request.headers.host);
    assert.equal(request.method, "GET");
    response.setHeader("content-type", "application/json");
    if (url.href === "https://www.googleapis.com/discovery/v1/apis/gmail/v1/rest") {
      assert.ok(!request.headers.authorization && !request.headers.cookie);
      assert.ok(!JSON.stringify(request.headers).includes("openshell:resolve:"));
      calls.push("discovery");
      response.end(JSON.stringify(discovery));
      return;
    }
    assert.equal(url.hostname, "gmail.googleapis.com");
    assert.equal(
      createHash("sha256")
        .update(request.headers.authorization ?? "")
        .digest("hex"),
      expectedHash,
    );
    if (url.pathname === "/gmail/v1/users/me/messages") {
      assert.equal(url.searchParams.get("fields"), "messages(id),resultSizeEstimate");
      assert.equal(url.searchParams.get("maxResults"), "1");
      calls.push("list");
      response.end(JSON.stringify(list));
      return;
    }
    assert.equal(url.pathname, "/gmail/v1/users/me/messages/" + id);
    assert.equal(url.searchParams.get("fields"), "id");
    assert.equal(url.searchParams.get("format"), "minimal");
    calls.push("get");
    response.end(JSON.stringify({ id }));
  });
  server.listen(443, "127.0.0.1");
  await once(server, "listening");
  try {
    const command = "gog --json --no-input api call gmail v1 gmail.users.messages.";
    const listed: unknown = JSON.parse(
      await run(
        command +
          `list --no-cache --params '{"userId":"me","maxResults":1,"fields":"messages(id),resultSizeEstimate"}' 2>/dev/null`,
      ),
    );
    assert.deepEqual(listed, list);
    const params = { userId: "me", id: listed.messages[0]!.id, format: "minimal", fields: "id" };
    const read: unknown = JSON.parse(
      await run(command + "get --no-cache --params '" + JSON.stringify(params) + "' 2>/dev/null"),
    );
    assert.deepEqual(read, { id });
    assert.deepEqual(calls, ["discovery", "list", "discovery", "get"]);
  } finally {
    server.close();
  }
}
