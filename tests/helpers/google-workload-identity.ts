import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm, writeFile } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import type { TestContext } from "node:test";
import { setEnvironment } from "./environment.ts";

// The SDK talks to simulated Google endpoints. IAM accepts a metadata token
// even for the node, so the fixture cannot mask a missing OCC identity check.
export async function googleWorkloadIdentity(t: TestContext, email: string, file: string) {
  const subjects: string[] = [];
  const federated = randomUUID();
  let expectedBearer = federated;
  const tokens: string[] = [];
  let permitted = true;
  const provider = "projects/123456/locations/global/workloadIdentityPools/test/providers/cluster";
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
      assert.equal(data.get("subject_token_type"), "urn:ietf:params:oauth:token-type:jwt");
      assert.equal(data.get("subject_token"), subjects.at(-1));
      exchanges.push(String(data.get("audience")));
      res.end(JSON.stringify({ access_token: federated, token_type: "Bearer", expires_in: 3600 }));
      return;
    }
    assert.equal(req.headers.authorization, "Bearer " + expectedBearer);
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
    OCC_GOOGLE_WORKLOAD_IDENTITY_PROVIDER: provider,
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
    subjects,
    federated,
    tokens,
    audience: "//iam.googleapis.com/" + provider,
    exchanges,
    gke,
    useGke() {
      expectedBearer = gke.token;
      setEnvironment(t, { OCC_GOOGLE_WORKLOAD_IDENTITY_PROVIDER: undefined });
    },
    removeProjection: () => rm(file),
    projectToken() {
      const token = randomUUID();
      subjects.push(token);
      return writeFile(file, token);
    },
    deny() {
      permitted = false;
    },
    allow() {
      permitted = true;
    },
  };
}
