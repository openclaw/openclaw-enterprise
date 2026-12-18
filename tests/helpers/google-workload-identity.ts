import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

// Only the issuer endpoints are simulated. The Google SDK reads a projected
// subject token, exchanges it and builds both HTTP requests.
export async function googleWorkloadIdentity(t: TestContext, email: string) {
  const directory = await mkdtemp(join(tmpdir(), "google-workload-"));
  const subject = randomUUID();
  const federated = randomUUID();
  const tokens: string[] = [];
  let permitted = true;
  const audience =
    "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/test/providers/cluster";
  const adc = join(directory, "credentials.json");
  const file = join(directory, "token");
  const previous = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  const project = process.env.GOOGLE_CLOUD_PROJECT;
  process.env.GOOGLE_CLOUD_PROJECT = "123456";
  t.after(async () => {
    if (project === undefined) {
      delete process.env.GOOGLE_CLOUD_PROJECT;
    } else {
      process.env.GOOGLE_CLOUD_PROJECT = project;
    }
    if (previous === undefined) {
      delete process.env.GOOGLE_APPLICATION_CREDENTIALS;
    } else {
      process.env.GOOGLE_APPLICATION_CREDENTIALS = previous;
    }
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(file, subject);
  await writeFile(
    adc,
    JSON.stringify({
      type: "external_account",
      audience,
      subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
      token_url: "https://sts.googleapis.com/v1/token",
      credential_source: { file },
    }),
  );
  process.env.GOOGLE_APPLICATION_CREDENTIALS = adc;
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) {
      body += String(chunk);
    }
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/token") {
      const data = new URLSearchParams(body);
      assert.equal(data.get("subject_token"), subject);
      assert.equal(data.get("audience"), audience);
      res.end(JSON.stringify({ access_token: federated, token_type: "Bearer", expires_in: 3600 }));
      return;
    }
    assert.equal(req.headers.authorization, "Bearer " + federated);
    assert.deepEqual(JSON.parse(body).scope, ["https://www.googleapis.com/auth/cloud-platform"]);
    if (
      !permitted ||
      req.url !== "/v1/projects/-/serviceAccounts/" + email + ":generateAccessToken"
    ) {
      res.writeHead(403).end(JSON.stringify({ error: { message: "Impersonation denied" } }));
      return;
    }
    const accessToken = randomUUID();
    tokens.push(accessToken);
    res.end(
      JSON.stringify({ accessToken, expireTime: new Date(Date.now() + 3600000).toISOString() }),
    );
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.mock.method(https, "request", (input: string | URL, options: http.RequestOptions) => {
    const url = new URL(input);
    assert.ok(["sts.googleapis.com", "iamcredentials.googleapis.com"].includes(url.hostname));
    return http.request({
      host: "127.0.0.1",
      port: address.port,
      path: url.pathname,
      method: options.method,
      headers: options.headers,
    });
  });
  return {
    subject,
    federated,
    tokens,
    deny() {
      permitted = false;
    },
    allow() {
      permitted = true;
    },
  };
}
