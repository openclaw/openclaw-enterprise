import assert from "node:assert/strict";
import { verify, type KeyObject } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:https";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import type { TestContext } from "node:test";
import type { OAuthClientAuthMethod } from "../../packages/contracts/src/index.ts";
import {
  fetchOAuthTokenEndpoint,
  revalidateOAuthTokenEndpoint,
} from "../../apps/controller/src/connections/oauth-issuer.ts";
import type { OAuthTransportOptions } from "../../apps/controller/src/connections/mcp-discovery.ts";
import { caAndLeaf } from "./certificates.ts";
import { temporaryDirectory } from "./temporary-directory.ts";

/** Inject controlled DNS or issuer responses while still running OCC's production verifier. */
export function oauthIssuerWithTransport(options: OAuthTransportOptions) {
  return {
    revalidate: (
      version: Parameters<typeof revalidateOAuthTokenEndpoint>[0],
      signal: AbortSignal,
    ) => revalidateOAuthTokenEndpoint(version, signal, options),
    fetchToken: (
      version: Parameters<typeof fetchOAuthTokenEndpoint>[0],
      request: Parameters<typeof fetchOAuthTokenEndpoint>[1],
    ) => fetchOAuthTokenEndpoint(version, request, options),
  };
}

/** Fixed metadata fixture for unrelated CRUD tests; proposed endpoints never define the answer. */
export function fixtureOAuthIssuer(
  template: { issuer: string; authorizationUrl: string; tokenUrl: string; revocationUrl?: string },
  methods: readonly OAuthClientAuthMethod[] = ["client_secret_basic"],
  fetchToken?: (url: string, init?: RequestInit) => Promise<Response>,
) {
  const issuer = new URL(template.issuer);
  const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname.replace(/\/$/, "");
  const discovery = `${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`;
  return oauthIssuerWithTransport({
    resolveHost: async () => [{ address: "1.1.1.1", family: 4 }],
    async fetchMetadata(value, init) {
      if (String(value) === template.tokenUrl && fetchToken) {
        return fetchToken(template.tokenUrl, init);
      }
      if (String(value) !== discovery) {
        return new Response(null, { status: 404 });
      }
      return Response.json({
        issuer: template.issuer,
        authorization_endpoint: template.authorizationUrl,
        token_endpoint: template.tokenUrl,
        ...(template.revocationUrl && { revocation_endpoint: template.revocationUrl }),
        response_types_supported: ["code"],
        token_endpoint_auth_methods_supported: methods,
      });
    },
  });
}

export interface ControlledTokenRequest {
  readonly url: string;
  readonly authorization: string | undefined;
  readonly parameters: URLSearchParams;
}

/** Signing Clients call their approved HTTPS endpoint without a test transport. */
export async function loopbackOAuthIssuer(t: TestContext) {
  return controlledOAuthIssuer(
    t,
    await caAndLeaf(await temporaryDirectory(t, "jwt-issuer-"), {
      caName: "JWT test CA",
      commonName: "127.0.0.1",
      subjectAltName: "IP:127.0.0.1",
    }),
  );
}

/** Verify the actual assertion. Each issuer checks its own identity and scope requirements. */
export function verifiedJwtClaims(
  parameters: URLSearchParams,
  publicKey: KeyObject,
): Record<string, unknown> | undefined {
  const [header, payload, signature] = (parameters.get("assertion") ?? "").split(".");
  if (
    parameters.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer" ||
    !header ||
    !payload ||
    !signature ||
    !verify(
      "sha256",
      Buffer.from(header + "." + payload),
      publicKey,
      Buffer.from(signature, "base64url"),
    )
  ) {
    return undefined;
  }
  return JSON.parse(Buffer.from(payload, "base64url").toString());
}

/** Use loopback TLS material when another process (such as the Gateway) must reach the issuer. */
export async function controlledOAuthIssuer(
  t: TestContext,
  loopbackTls?: { caPath: string; certPath: string; keyPath: string },
) {
  const issuerHost = loopbackTls ? "127.0.0.1" : "issuer.oauth.test";
  const tokenHost = loopbackTls ? "127.0.0.1" : "token.oauth.test";
  const material =
    loopbackTls ??
    (await caAndLeaf(await temporaryDirectory(t, "oauth-issuer-"), {
      caName: "Disposable OAuth issuer test CA",
      commonName: "issuer.oauth.test",
      subjectAltName: "DNS:issuer.oauth.test,DNS:token.oauth.test",
    }));
  const previous = getCACertificates("default");
  const trusted = [...previous, await readFile(material.caPath, "utf8")];
  setDefaultCACertificates(trusted);
  t.after(() => setDefaultCACertificates(previous));
  const requests: ControlledTokenRequest[] = [];
  const discoveryRequests: string[] = [];
  let authorize: ((url: URL) => Response) | undefined;
  type Reply = Response | "disconnect";
  let answerToken: (request: ControlledTokenRequest) => Promise<Reply> | Reply = () =>
    Response.json({ error: "invalid_grant" }, { status: 400 });
  const server = createServer(
    { key: await readFile(material.keyPath), cert: await readFile(material.certPath) },
    async (request, response) => {
      const host = request.headers.host ?? "";
      if (request.method === "GET" && host === new URL(issuer).host && authorize) {
        const url = new URL(request.url ?? "/", issuer);
        if (url.pathname === "/authorize") {
          const result = authorize(url);
          response.writeHead(result.status, Object.fromEntries(result.headers));
          response.end(await result.text());
          return;
        }
      }
      if (request.method !== "POST") {
        discoveryRequests.push(request.url ?? "");
        response.writeHead(404).end();
        return;
      }
      let body = "";
      for await (const chunk of request) {
        body += chunk.toString();
      }
      const entry = {
        url: "https://" + host + request.url,
        authorization: request.headers.authorization,
        parameters: new URLSearchParams(body),
      };
      requests.push(entry);
      if (host !== new URL(tokenUrl).host || !request.url?.startsWith("/token")) {
        response.writeHead(404).end();
        return;
      }
      const result = await answerToken(entry);
      if (result === "disconnect") {
        // The issuer received the entire POST but the caller cannot know whether it succeeded.
        response.destroy();
        return;
      }
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(await result.text());
    },
  );
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const issuer = `https://${issuerHost}:${address.port}`;
  const authorizationUrl = `${issuer}/authorize`;
  const tokenUrl = `https://${tokenHost}:${address.port}/token`;
  const operations = oauthIssuerWithTransport({
    resolveHost: async (host) => {
      assert.ok(host === issuerHost || host === tokenHost);
      return [{ address: "127.0.0.1", family: 4 }];
    },
  });
  return {
    issuer,
    authorizationUrl,
    tokenUrl,
    operations,
    requests,
    discoveryRequests,
    setAuthorizationHandler(handler: (url: URL) => Response) {
      authorize = handler;
    },

    trustCertificate: (trust: boolean) => setDefaultCACertificates(trust ? trusted : previous),
    setTokenHandler(handler: typeof answerToken) {
      answerToken = handler;
    },
  };
}
