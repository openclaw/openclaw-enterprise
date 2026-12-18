import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setEnvironment } from "./environment.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

// The SDK talks to simulated Google endpoints. IAM accepts a metadata token
// even for the node, so the fixture cannot mask a missing OCC identity check.
export async function googleWorkloadIdentity(t: TestContext, email: string) {
  const directory = await temporaryDirectory(t, "google-workload-");
  const subject = randomUUID();
  const federated = randomUUID();
  const tokens: string[] = [];
  let permitted = true;
  const audience =
    "//iam.googleapis.com/projects/123456/locations/global/workloadIdentityPools/test/providers/cluster";
  const adc = join(directory, "credentials.json");
  const file = join(directory, "token");
  const config = {
    type: "external_account",
    audience,
    subject_token_type: "urn:ietf:params:oauth:token-type:jwt",
    token_url: "https://sts.googleapis.com/v1/token",
    credential_source: { file },
  };
  const contents = JSON.stringify(config);
  await writeFile(file, subject);
  await writeFile(adc, contents);
  const exchanges: string[] = [];
  const gke = {
    pool: "research.svc.id.goog",
    node: "123456-compute@developer.gserviceaccount.com",
    email: "",
    token: randomUUID(),
    tokenRequests: 0,
  };
  const server = http.createServer(async (req, res) => {
    if (req.url?.startsWith("/computeMetadata/v1/")) {
      assert.equal(req.headers["metadata-flavor"], "Google");
      res.setHeader("Metadata-Flavor", "Google");
      const path = req.url.split("?")[0];
      if (path === "/computeMetadata/v1/project/project-id") {
        res.end("research");
      } else if (path === "/computeMetadata/v1/instance/service-accounts/default/email") {
        res.end(gke.email);
      } else {
        assert.equal(path, "/computeMetadata/v1/instance/service-accounts/default/token");
        gke.tokenRequests++;
        res.end(
          JSON.stringify({ access_token: gke.token, token_type: "Bearer", expires_in: 3600 }),
        );
      }
      return;
    }
    let body = "";
    for await (const chunk of req) {
      body += String(chunk);
    }
    res.setHeader("content-type", "application/json");
    if (req.url === "/v1/token") {
      const data = new URLSearchParams(body);
      assert.equal(data.get("subject_token"), subject);
      exchanges.push(String(data.get("audience")));
      res.end(JSON.stringify({ access_token: federated, token_type: "Bearer", expires_in: 3600 }));
      return;
    }
    assert.equal(
      req.headers.authorization,
      "Bearer " + (gke.tokenRequests ? gke.token : federated),
    );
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
  setEnvironment(t, {
    GOOGLE_APPLICATION_CREDENTIALS: adc,
    OCC_GOOGLE_CREDENTIALS_SHA256: createHash("sha256").update(contents).digest("hex"),
    GCE_METADATA_HOST: "127.0.0.1:" + address.port,
    GCE_METADATA_IP: undefined,
  });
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
    audience,
    exchanges,
    gke,
    useGke() {
      setEnvironment(t, {
        GOOGLE_APPLICATION_CREDENTIALS: undefined,
        OCC_GOOGLE_CREDENTIALS_SHA256: undefined,
      });
    },
    replaceProjection: () =>
      writeFile(adc, JSON.stringify({ ...config, audience: audience + "-other" })),
    removeProjection: () => rm(adc),
    restoreProjection: () => writeFile(adc, contents),
    deny() {
      permitted = false;
    },
    allow() {
      permitted = true;
    },
  };
}
