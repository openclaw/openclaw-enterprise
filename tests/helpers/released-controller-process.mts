// Runs inside the selected controller image; all product modules come from /app.
// Passive Compute covers namespace queue settlement, not real workload execution.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

import type { ControllerOptions } from "../../packages/occ/src/index.ts";
import type { ConnectionTemplate } from "../../packages/contracts/src/index.ts";
import type { ErrorResponse } from "../../packages/contracts/src/api/common.ts";
import type {
  CredentialSourceListResponse,
  NamespaceResponse,
} from "../../packages/contracts/src/api/resources.ts";
import type { PreparedAuthAccount } from "../../apps/controller/src/auth/index.ts";
import { controllerIAMConfiguration, defaultUsersIAM } from "./default-users-iam.ts";
import { createReadyComputeDriver } from "./development.ts";

type NamespaceId = NamespaceResponse["data"]["id"];
type ProcessRequest =
  | { op: "stop" }
  | ({ id: string } & (
      | { op: "namespace" | "connection" | "read"; namespaceId: NamespaceId }
      | { op: "member-controls"; namespaceId: NamespaceId; outsideId: NamespaceId }
      | { op: "work"; name: string }
    ));

function liveCookie(header: string | string[] | undefined): string {
  const cookies = Array.isArray(header) ? header : header === undefined ? [] : [header];
  const cookie = cookies
    .filter((value) => !/Max-Age=0(?:;|$)/i.test(value))
    .map((value) => value.split(";", 1)[0])
    .join("; ");
  assert.ok(cookie, "Password sign-in must issue a live session cookie.");
  return cookie;
}

// Computed specifiers keep these runtime imports inside the selected image.
// The relative type queries are erased by the image's Node.
const controllerPath = "/app/apps/controller/src";
const { createFastifyApp }: typeof import("../../apps/controller/src/index.ts") = await import(
  `${controllerPath}/index.ts`
);
const controllerAuth: typeof import("../../apps/controller/src/auth/index.ts") = await import(
  `${controllerPath}/auth/index.ts`
);
const {
  resolveApprovedHarness,
}: typeof import("../../apps/controller/src/composition/production-harness.ts") = await import(
  `${controllerPath}/composition/production-harness.ts`
);
const { createControllerWorker }: typeof import("../../apps/controller/src/worker.ts") =
  await import(`${controllerPath}/worker.ts`);
const occPackage = "/app/packages/occ";
const iamPackage = "/app/packages/iam";
const contractsPackage = "/app/packages/contracts";
const {
  PostgresPlatformState,
  OpenClawController,
}: typeof import("../../packages/occ/src/index.ts") = await import(`${occPackage}/src/index.ts`);
const { NativeIAMDriver }: typeof import("../../packages/iam/src/index.ts") = await import(
  `${iamPackage}/src/index.ts`
);
const { Pool }: typeof import("pg") = createRequire(`${occPackage}/package.json`)("pg");
const databaseUrl = process.env.OCC_DATABASE_URL;
assert.ok(databaseUrl, "The image must receive its disposable database URL.");
const pool = new Pool({ connectionString: databaseUrl });
const state = new PostgresPlatformState(pool);
const installation = await state.loadInstallation();
assert.ok(installation, "The selected image must load the bootstrapped Installation.");
const configuredIAM = process.env.OCC_TEST_CONTROLLER_IAM;
const policy = defaultUsersIAM();
if (configuredIAM === "legacy") {
  // This fixture is mounted from the candidate checkout even in the old image.
  for (const role of policy.roles) {
    role.permissions = role.permissions.filter((permission) => permission !== "agent:interact");
  }
}
const writesConnection = process.env.OCC_TEST_CONTROLLER_ROLE === "candidate" && !configuredIAM;
const baseURL = process.env.OCC_AUTH_BASE_URL;
const agentDomain = process.env.OCC_AGENT_NATIVE_ADMIN_DOMAIN;
assert.ok(
  baseURL && agentDomain,
  "The image must receive its selected browser origin and Agent domain.",
);
const issuer = "https://issuer.example.test";
const tokenUrl = issuer + "/token";
const { origin: publicOrigin, host } = new URL(baseURL);
const consentCode = randomUUID();
// Use the candidate's own OAuth operations. Only the remote issuer is synthetic.
const transport: import("../../apps/controller/src/connections/mcp-discovery.ts").OAuthTransportOptions =
  {
    resolveHost: async () => [{ address: "1.1.1.1", family: 4 }],
    async fetchMetadata(input, init) {
      if (String(input) === issuer + "/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer,
          authorization_endpoint: issuer + "/authorize",
          token_endpoint: tokenUrl,
          response_types_supported: ["code"],
          token_endpoint_auth_methods_supported: ["none"],
        });
      }
      assert.equal(String(input), tokenUrl);
      const params = new URLSearchParams(String(init?.body));
      assert.equal(params.get("grant_type"), "authorization_code");
      assert.ok(params.get("code") === consentCode);
      return Response.json({
        access_token: randomUUID(),
        refresh_token: randomUUID(),
        token_type: "Bearer",
        expires_in: 3600,
        scope: "read",
      });
    },
  };
async function fixtureIssuer() {
  const {
    oauthIssuerOperations: ops,
  }: typeof import("../../apps/controller/src/connections/oauth-issuer.ts") = await import(
    `${controllerPath}/connections/oauth-issuer.ts`
  );
  const verify = "verifyTemplate" in ops ? ops.verifyTemplate : undefined;
  const owner: ControllerOptions["oauthIssuer"] = {
    revalidate: (v, signal) => ops.revalidate(v, signal, transport),
    fetchToken: (v, request) => ops.fetchToken(v, request, transport),
    ...(typeof verify === "function"
      ? { verifyTemplate: (v: unknown, signal: AbortSignal) => verify(v, signal, transport) }
      : {}),
  };
  return owner;
}
const controller = new OpenClawController(installation, {
  state,
  ...(configuredIAM
    ? {
        iamConfiguration: controllerIAMConfiguration({
          ...policy,
          roleBindings: [
            {
              group: "default-user",
              role: "agent_creator",
              scope: { namespace: "Compatibility allowed" },
            },
          ],
        }),
      }
    : {}),
  ...(writesConnection ? { oauthIssuer: await fixtureIssuer() } : {}),
});
// As in production API startup, initialize the ceiling before starting a worker.
// Older images predate the Installation network policy.
await controller.initializeSandboxNetworkPolicyCeiling?.();
const iamDriver = new NativeIAMDriver(state, { id: "compatibility-iam" });
controller.registerDriver(iamDriver);
controller.selectDriver("iam", iamDriver.id);
const provisionAuthAccount = configuredIAM
  ? controllerAuth.createPostgresAuthAccountProvisioner?.({
      state,
      installationId: installation.id,
    })
  : undefined;
if (configuredIAM) {
  assert.ok(
    provisionAuthAccount,
    "Configured IAM requires the image's PostgreSQL account provisioner.",
  );
}
const auth = await controllerAuth.createPostgresControllerAuth({
  mode: "development",
  installationId: installation.id,
  baseURL,
  agentDomain,
  secret: "local-compatibility-session-secret-32-bytes",
  pool,
});
const computeDriver = createReadyComputeDriver("compatibility-compute", {
  async stopRevision() {
    throw new Error("Unexpected revision stop in namespace-only proof");
  },
});
controller.registerDriver(computeDriver);
controller.selectDriver("compute", computeDriver.id);
if (writesConnection) {
  const { createTestSecretDriver } = await import("./secret-driver.ts");
  const secretDriver = createTestSecretDriver();
  controller.registerDriver(secretDriver);
  controller.selectDriver("secret", secretDriver.id);
  // This helper also runs against candidate images built before the token manager rename.
  type TokenManager =
    typeof import("../../apps/controller/src/backends/token-service/oauth-connection.ts").RenewableAccessTokens;
  const backend: { RenewableAccessTokens?: TokenManager; OAuthAccountTokens?: TokenManager } =
    await import(`${controllerPath}/backends/token-service/oauth-connection.ts`);
  const RenewableAccessTokens = backend.RenewableAccessTokens ?? backend.OAuthAccountTokens;
  assert.ok(RenewableAccessTokens);
  // The selected candidate image can predate the move into the occ directory.
  const driver = `${controllerPath}/drivers/token-service/occ/driver.ts`;
  const {
    OCCTokenServiceDriver,
  }: typeof import("../../apps/controller/src/drivers/token-service/occ/driver.ts") = await import(
    existsSync(driver) ? driver : `${controllerPath}/drivers/token-service/occ.ts`
  );
  const id = "compatibility-token-service";
  const instanceId = await controller.activateTokenServiceInstance(id, randomUUID());
  const owner = new OCCTokenServiceDriver(
    id,
    installation.id,
    secretDriver,
    instanceId,
    state,
    undefined,
    new RenewableAccessTokens(
      state,
      secretDriver,
      controller.resolveConnectionClient.bind(controller),
    ),
  );
  controller.registerDriver(owner);
  controller.selectDriver("token_service", id);
}
if (configuredIAM) {
  // This is the same configured-policy write the production composition makes at startup.
  await controller.applyIAMConfiguration();
}
const worker = createControllerWorker({
  pool,
  computeDriver,
  pollIntervalMs: 25,
  emit: (event) => console.log(JSON.stringify({ workerEvent: event })),
});
await worker.start();
const app = createFastifyApp({
  ...(provisionAuthAccount ? { provisionAuthAccount } : {}),
  controller,
  iamDriver,
  computeDriver,
  resolveHarness: resolveApprovedHarness,
  auditSink: state.auditSink,
  auth,
  publicOrigin,
  development: { enabled: false },
});
const inputLines = createInterface({ input: process.stdin });
try {
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { host },
    payload: { email: "postgres-admin@openclaw.local", password: "postgres-development-password" },
  });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = liveCookie(login.headers["set-cookie"]);
  const headers = { host, origin: baseURL, cookie };
  const session = await app.inject({ method: "GET", url: "/api/auth/session", headers });
  assert.equal(session.statusCode, 200, session.body);
  const { data: sessionData } = session.json<{
    data: { user: Pick<PreparedAuthAccount, "id"> } | null;
  }>();
  assert.ok(sessionData, "Password sign-in must produce an authenticated session.");
  const accountId = sessionData.user.id;
  assert.equal(typeof accountId, "string");
  assert.ok(accountId.length > 0, "The authenticated session must identify an account.");
  console.log(JSON.stringify({ ready: true, pid: process.pid, accountId }));
  for await (const line of inputLines) {
    // The host sends only these requests over the container's private stdin.
    const input: ProcessRequest = JSON.parse(line);
    if (input.op === "stop") {
      break;
    }
    if (input.op === "namespace") {
      const result = await app.inject({
        method: "GET",
        url: `/namespaces/${input.namespaceId}`,
        headers,
      });
      if (result.statusCode === 200) {
        assert.equal(result.json<NamespaceResponse>().data.id, input.namespaceId);
      }
      console.log(
        JSON.stringify({
          response: input.id,
          namespaceId: input.namespaceId,
          status: result.statusCode,
          errorCode: result.json<Partial<ErrorResponse>>().error?.code ?? null,
        }),
      );
    } else if (input.op === "member-controls") {
      // Provision through the account API: configured default membership must be applied
      // by the real account transaction, not a fixture-written Group membership.
      const credentials = {
        email: "compatibility-member@example.com",
        password: "local-compatibility-member-password",
      };
      const created = await app.inject({
        method: "POST",
        url: "/api/auth/accounts",
        headers,
        payload: credentials,
      });
      assert.equal(created.statusCode, 201, created.body);
      const signedIn = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        headers: { host },
        payload: credentials,
      });
      assert.equal(signedIn.statusCode, 200, signedIn.body);
      const memberCookie = liveCookie(signedIn.headers["set-cookie"]);
      const results = [];
      for (const namespaceId of [input.namespaceId, input.outsideId]) {
        const result = await app.inject({
          method: "GET",
          url: `/namespaces/${namespaceId}`,
          headers: { ...headers, cookie: memberCookie },
        });
        results.push({
          namespaceId,
          status: result.statusCode,
          errorCode: result.json<Partial<ErrorResponse>>().error?.code ?? null,
        });
      }
      console.log(
        JSON.stringify({
          response: input.id,
          accountId: created.json<{ data: Pick<PreparedAuthAccount, "id"> }>().data.id,
          results,
        }),
      );
    } else if (input.op === "connection") {
      const { occApiRoutes }: typeof import("../../packages/contracts/src/api/routes.ts") =
        await import(`${contractsPackage}/src/api/routes.ts`);
      // Use the selected image's contract, including releases before OAuth metadata was nested.
      const createTemplate = occApiRoutes.find((r) => r.operationId === "createConnectionTemplate");
      assert.ok(createTemplate);
      const manual = createTemplate.schema.body.anyOf.find(
        (c) =>
          "oauthMetadata" in c.properties &&
          "authorizationUrl" in c.properties.oauthMetadata.properties,
      );
      const nested =
        manual && "oauthMetadata" in manual.properties && manual.properties.oauthMetadata;
      const fields = {
        issuer,
        authorizationUrl: issuer + "/authorize",
        tokenUrl,
        scopes: ["read"],
      };
      const template = await app.inject({
        method: "POST",
        url: "/connection-templates",
        headers,
        payload: {
          namespaceId: input.namespaceId,
          displayName: "Compatibility",
          ...(nested
            ? {
                mode: "oauth",
                oauthMetadata: {
                  setup: "manual",
                  ...fields,
                  ...("grantType" in nested.properties && { grantType: "authorization_code" }),
                },
              }
            : { mode: "manual", ...fields }),
          destinations: [{ host: "api.example.test", port: 443, path: "/" }],
        },
      });
      assert.equal(template.statusCode, 201, "Create connection template");
      const data = template.json<{ data: ConnectionTemplate }>().data;
      // Read the candidate's client schema before registering. Some releases verify
      // the endpoint through issuer metadata and reject the newer URL list.
      const route = occApiRoutes.find((r) => r.operationId === "createCredentialClient");
      assert.ok(route);
      const client = route.schema.body.anyOf.find((c) => c.properties.kind.const === "oauth2");
      assert.ok(client);
      const registration = await app.inject({
        method: "POST",
        url: "/credential-clients",
        headers,
        payload: {
          kind: "oauth2",
          ...(Object.hasOwn(client.properties, "allowedTokenUrls")
            ? { allowedTokenUrls: [tokenUrl] }
            : {}),
          namespaceId: input.namespaceId,
          issuer,
          displayName: "Compatibility client",
          clientId: "compatibility-public-client",
          tokenEndpointAuthMethod: "none",
        },
      });
      assert.equal(registration.statusCode, 201, "Register credential client");
      const oauthClientId = registration.json<{ data: { id: string } }>().data.id;
      const started = await app.inject({
        method: "POST",
        url: `/namespaces/${input.namespaceId}/connections`,
        headers,
        payload: { connectionTemplateId: data.id, oauthClientId },
      });
      assert.equal(started.statusCode, 201, "Start connection");
      const authorization = new URL(
        started.json<{ data: { authorizationUrl: string } }>().data.authorizationUrl,
      );
      const stateParam = authorization.searchParams.get("state");
      const redirectUri = authorization.searchParams.get("redirect_uri");
      assert.ok(stateParam && redirectUri);
      const callbackUrl = new URL(redirectUri);
      assert.equal(callbackUrl.origin, publicOrigin);
      callbackUrl.search = new URLSearchParams({
        state: stateParam,
        code: consentCode,
        iss: issuer,
      }).toString();
      const callback = await app.inject({
        method: "GET",
        url: callbackUrl.pathname + callbackUrl.search,
        headers: { host, cookie },
      });
      assert.equal(callback.statusCode, 303, "Complete connection");
      assert.equal(typeof callback.headers.location, "string");
      const location = new URL(String(callback.headers.location), publicOrigin);
      assert.equal(location.origin, publicOrigin);
      assert.equal(location.searchParams.get("connection"), "connected", "Publish connection");
      const sourceId = location.searchParams.get("sourceId");
      assert.ok(sourceId);
      const current = await app.inject({
        method: "GET",
        url: `/namespaces/${input.namespaceId}/credential-sources`,
        headers,
      });
      assert.equal(current.statusCode, 200, "List saved credential sources");
      const listedSourceIds = current.json<CredentialSourceListResponse>().data.map(({ id }) => id);
      assert.ok(listedSourceIds.includes(sourceId));
      console.log(
        JSON.stringify({
          response: input.id,
          status: 201,
          readStatus: current.statusCode,
          sourceId,
          listedSourceIds,
        }),
      );
    } else if (input.op === "work") {
      const write = await app.inject({
        method: "POST",
        url: "/namespaces",
        headers,
        payload: { name: input.name },
      });
      assert.equal(write.statusCode, 201, write.body);
      const id = write.json<NamespaceResponse>().data.id;
      let status: NamespaceResponse["data"]["status"] | undefined;
      for (let i = 0; i < 200; i++) {
        const result = await app.inject({ method: "GET", url: `/namespaces/${id}`, headers });
        assert.equal(result.statusCode, 200, result.body);
        status = result.json<NamespaceResponse>().data.status;
        if (status === "ready") {
          break;
        }
        await delay(25);
      }
      assert.equal(status, "ready");
      console.log(
        JSON.stringify({ response: input.id, status: 201, namespaceId: id, workerSettled: true }),
      );
    } else {
      assert.equal(input.op, "read");
      const result = await app.inject({
        method: "GET",
        url: `/namespaces/${input.namespaceId}/credential-sources`,
        headers,
      });
      console.log(
        JSON.stringify({
          response: input.id,
          status: result.statusCode,
          errorCode: result.json<Partial<ErrorResponse>>().error?.code ?? null,
          listedSourceIds:
            result.statusCode === 200
              ? result.json<CredentialSourceListResponse>().data.map(({ id }) => id)
              : [],
        }),
      );
    }
  }
} finally {
  inputLines.close();
  process.stdin.pause();
  await app.close();
  await worker.stop();
  console.log(JSON.stringify({ shutdown: true }));
}
