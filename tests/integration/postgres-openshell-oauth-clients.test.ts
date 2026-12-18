import assert from "node:assert/strict";
import { createHash, randomUUID, verify } from "node:crypto";
import test, { type TestContext } from "node:test";

import {
  openShellProviderName,
  openShellSourceCredentialEnvironment,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import { GrpcOpenShellGatewayClient } from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import {
  jwtBearerClientInstance,
  ActivationPendingError,
  CredentialDeploymentFailedError,
  DependencyUnavailableError,
} from "../../packages/occ/src/index.ts";
import { controlledOAuthIssuer, type ControlledTokenRequest } from "../helpers/oauth-issuer.ts";
import {
  sharedRsaKeyPair,
  sharedRsaPrivateKeyPem,
} from "../fixtures/repository-credentials/shared-keys.ts";
import type { JwtBearerClientSecretInstance } from "../../packages/contracts/src/index.ts";
import { createSourceWorkspace } from "../helpers/openshell-token-service.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import {
  checkWorkspaceMembership,
  createPostgresOpenShellTokenService,
} from "../helpers/postgres-openshell-token-service.ts";
import { waitFor } from "../helpers/wait-for.ts";

const publicOrigin = "https://occ-connections.test";
type ConfidentialMethod = "client_secret_basic" | "client_secret_post";

function required(name: string): string {
  const path = process.env[`OCC_TEST_OPENSHELL_TOKEN_SERVICE_${name}`];
  assert.ok(path, `Missing OpenShell OAuth input ${name}`);
  return path;
}

function authenticates(
  request: ControlledTokenRequest,
  method: ConfidentialMethod | "none",
  clientId: string,
  secret: string | undefined,
) {
  if (method === "client_secret_basic") {
    return (
      request.authorization ===
        `Basic ${Buffer.from(`${clientId}:${secret}`).toString("base64")}` &&
      !request.parameters.has("client_secret")
    );
  }
  return (
    request.authorization === undefined &&
    request.parameters.get("client_id") === clientId &&
    (method === "none"
      ? !request.parameters.has("client_secret")
      : request.parameters.get("client_secret") === secret)
  );
}

function registerTestClient(
  issuer: Awaited<ReturnType<typeof controlledOAuthIssuer>>,
  method: ConfidentialMethod | "none",
  clientId: string = randomUUID(),
) {
  let secret = method === "none" ? undefined : randomUUID();
  const privateValues = new Set<string>(secret ? [secret] : []);
  const grants = new Map<string, { access: string; refresh: string; renewed: boolean }>();
  const codes = new Map<string, string>();
  issuer.setAuthorizationHandler((url) => {
    const args = url.searchParams;
    if (
      args.get("client_id") !== clientId ||
      !args.get("redirect_uri")?.startsWith(`${publicOrigin}/oauth/callback/`) ||
      args.get("code_challenge_method") !== "S256" ||
      !args.get("code_challenge") ||
      !args.get("state")
    ) {
      return new Response(null, { status: 400 });
    }
    const code = randomUUID();
    codes.set(code, args.get("code_challenge")!);
    const redirect = new URL(args.get("redirect_uri")!);
    redirect.search = new URLSearchParams({
      code,
      iss: issuer.issuer,
      state: args.get("state")!,
    }).toString();
    return Response.redirect(redirect);
  });
  // Each code starts a separate chain. Spent refresh grants and the old Client secret stop working.
  issuer.setTokenHandler((request) => {
    if (!authenticates(request, method, clientId, secret)) {
      return Response.json({ error: "invalid_client" }, { status: 401 });
    }
    const args = request.parameters;
    const code = args.get("code") ?? "";
    const challenge = createHash("sha256")
      .update(args.get("code_verifier") ?? "")
      .digest("base64url");
    let chain: string | undefined;
    if (args.get("grant_type") === "authorization_code" && codes.get(code) === challenge) {
      codes.delete(code);
      chain = code;
    } else if (args.get("grant_type") === "refresh_token") {
      chain = [...grants].find(([, grant]) => grant.refresh === args.get("refresh_token"))?.[0];
    }
    if (chain === undefined) {
      return Response.json({ error: "invalid_grant" }, { status: 400 });
    }
    const grant = {
      access: randomUUID(),
      refresh: randomUUID(),
      renewed: args.get("grant_type") === "refresh_token",
    };
    grants.set(chain, grant);
    privateValues.add(grant.access);
    privateValues.add(grant.refresh);
    return Response.json({
      access_token: grant.access,
      refresh_token: grant.refresh,
      token_type: "Bearer",
      expires_in: method === "client_secret_post" && !grant.renewed ? 315 : 3600,
      scope: "read",
    });
  });

  return {
    clientId,
    method,
    get secret() {
      return secret;
    },
    replaceSecret() {
      secret = randomUUID();
      privateValues.add(secret);
      return secret;
    },
    grants,
    privateValues,
  };
}

const options = {
  skip:
    process.env.OCC_TEST_OPENSHELL_TOKEN_SERVICE_RENEWABLE === "1"
      ? false
      : "requires a disposable PostgreSQL database, loopback OpenShell Gateway and trusted issuer",
  timeout: 180_000,
};

async function createFixture(t: TestContext, { operatorTls = true } = {}) {
  const issuer = await controlledOAuthIssuer(t, {
    caPath: required("CA_FILE"),
    certPath: required("ISSUER_CERT_FILE"),
    keyPath: required("ISSUER_KEY_FILE"),
  });
  const setup = await createPostgresOpenShellTokenService(t, {
    publicOrigin,
    ...(operatorTls && { operatorTls }),
  });
  const { client, namespaceId } = setup;
  assert.ok(client instanceof GrpcOpenShellGatewayClient);
  const base = `/namespaces/${namespaceId}`;
  return {
    ...setup,
    issuer,
    client,
    base,
    sourcePath: `${base}/credential-sources`,
    signal: t.signal,
  };
}

type Fixture = Awaited<ReturnType<typeof createFixture>>;

test(
  "OpenShell renews a non-Google JWT Bearer grant with a Workspace signing key",
  options,
  async (t) => {
    const fixture = await createFixture(t, { operatorTls: false });
    const {
      owner,
      state,
      namespaceId,
      controller,
      issuer,
      workspace,
      verifier,
      inject,
      sourcePath,
      signal,
    } = fixture;
    const namespace = await state.read((view) => view.namespaces.findNamespace(namespaceId));
    assert.ok(namespace);
    // Exercise the Google preset's claim shape and an opaque issuer with a subject.
    for (const subject of [undefined, "daily-summary"]) {
      const template: JwtBearerClientSecretInstance["template"] = {
        templateId: randomUUID(),
        version: 1,
        type: "oauth2",
        mode: "manual",
        grantType: "jwt_bearer",
        tokenUrl: issuer.tokenUrl,
        audience: issuer.tokenUrl,
        scopePlacement: "jwt",
        subjectMode: subject ? "client" : "omit",
        scopes: ["reports.read", "reports.write"],
        destinations: [
          { host: "reports.example.test", port: 443, path: "/reports", methods: ["POST"] },
        ],
      };
      const registration = {
        kind: "oauth2-signing" as const,
        id: randomUUID(),
        namespaceId,
        tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
        issuer: subject ? "reporting-service" : "service@example.test",
        ...(subject && { subject }),
        template,
        connectionTemplateId: template.templateId,
        connectionTemplateVersion: template.version,
        allowedTokenUrls: [issuer.tokenUrl],
      };
      const key = sharedRsaPrivateKeyPem("reporting").toString();
      const prepare = (settings: typeof registration) =>
        owner.prepareClientSecret(settings, key, signal, namespace);
      // Don't silently change the approved claims to fit the Gateway.
      await assert.rejects(
        prepare({ ...registration, template: { ...template, audience: "urn:reports" } }),
        /audience/,
      );
      await assert.rejects(
        prepare({ ...registration, template: { ...template, scopePlacement: "form" } }),
        /audience/,
      );
      // A malformed PEM must fail before OCC commits a reservation for a possible write.
      await assert.rejects(
        owner.prepareClientSecret(registration, "bad-pem", signal, namespace),
        /signing key/,
      );
      const settings = {
        type: template.type,
        grantType: template.grantType,
        mode: template.mode,
        scopes: template.scopes,
        destinations: template.destinations,
        tokenUrl: template.tokenUrl,
        audience: template.audience,
        scopePlacement: template.scopePlacement,
        subjectMode: template.subjectMode,
      };
      const created = await inject("POST", "/connection-templates", {
        ...settings,
        displayName: "Reporting " + randomUUID(),
      });
      assert.equal(created.statusCode, 201, created.body);
      const connectionTemplateId: string = created.json().data.id;
      const signed = await inject("POST", "/credential-clients", {
        namespaceId,
        connectionTemplateId,
        connectionTemplateVersion: 1,
        kind: registration.kind,
        issuer: registration.issuer,
        ...(subject && { subject }),
        privateKey: key,
        displayName: "Report signing",
      });
      assert.equal(signed.statusCode, 201, signed.body);
      const clientId: string = signed.json().data.id;
      const clientPath = "/credential-clients/" + clientId;
      const saved = await state.read((view) => view.credentialClients.find(clientId));
      assert.ok(saved?.kind === "oauth2-signing");
      const signer = jwtBearerClientInstance(saved);
      let publicKey = sharedRsaKeyPair("reporting").publicKey;
      const tokens = new Set<string>();
      let loseInitialReply = subject === undefined;
      issuer.setTokenHandler(({ parameters }) => {
        const [header, payload, signature] = (parameters.get("assertion") ?? "").split(".");
        if (
          parameters.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer" ||
          parameters.has("scope") ||
          !payload ||
          !signature ||
          !verify(
            "sha256",
            Buffer.from(header + "." + payload),
            publicKey,
            Buffer.from(signature, "base64url"),
          )
        ) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString());
        if (
          claims.iss !== signer.issuer ||
          claims.sub !== subject ||
          claims.aud !== issuer.tokenUrl ||
          claims.scope !== "reports.read reports.write"
        ) {
          return Response.json({ error: "invalid_grant" }, { status: 400 });
        }
        const token = randomUUID();
        tokens.add(token);
        if (loseInitialReply) {
          return "disconnect";
        }
        return Response.json({ access_token: token, token_type: "Bearer", expires_in: 3600 });
      });
      try {
        await assert.rejects(
          owner.updateClientSecret({ ...signer, issuer: "another-account" }, key, signal),
          /no longer matches/,
        );
        const enroll = () =>
          inject("POST", sourcePath, {
            type: "oauth2-jwt-bearer",
            name: "Report token",
            clientId,
            connectionTemplateId,
          });
        if (loseInitialReply) {
          // The issuer accepted the assertion, but its reply never reached the Gateway.
          // A registering Source must block delivery yet remain removable before reenrollment.
          const interrupted = await enroll();
          assert.ok([409, 503].includes(interrupted.statusCode), interrupted.body);
          assert.ok(tokens.size > 0);
          await checkPendingSource(fixture, true);
          tokens.clear();
          loseInitialReply = false;
        }
        const source = await enroll();
        assert.equal(source.statusCode, 201, source.body);
        const sourceId: string = source.json().data.id;
        const name = openShellProviderName(sourceId);
        const output = openShellSourceCredentialEnvironment(sourceId);
        const force = async () => {
          const result = await inject("POST", sourcePath + "/" + sourceId + "/rotate");
          assert.equal(result.statusCode, 200, result.body);
        };
        try {
          const read = async () =>
            (await verifier.getProviderCredential(workspace, name, output, signal)).value;
          const initial = await read();
          assert.ok(tokens.has(initial));
          const replacement = sharedRsaPrivateKeyPem("replacement").toString();
          await assert.rejects(owner.updateClientSecret(signer, replacement, signal), {
            code: "grant_refused",
          });
          await force();
          const renewed = await read();
          assert.ok(renewed !== initial && tokens.has(renewed));
          publicKey = sharedRsaKeyPair("replacement").publicKey;
          const rotated = await inject("POST", clientPath + "/rotate", {
            kind: registration.kind,
            privateKey: replacement,
          });
          assert.equal(rotated.statusCode, 200, rotated.body);
          // Force the Gateway, not the OCC verifier, to use the rotated key.
          tokens.clear();
          await force();
          assert.ok(tokens.has(await read()));
        } finally {
          await deleteSource(fixture, sourceId);
        }
      } finally {
        const deleted = await inject("DELETE", clientPath);
        assert.equal(deleted.statusCode, 204, deleted.body);
        assert.deepEqual(await controller.cleanupCredentialClients(), []);
        const retired = await inject("DELETE", "/connection-templates/" + connectionTemplateId);
        assert.equal(retired.statusCode, 204, retired.body);
      }
    }
  },
);

async function createTemplate({ inject, issuer }: Fixture, namespaceId?: string) {
  const template = await inject("POST", "/connection-templates", {
    grantType: "authorization_code",
    mode: "manual",
    namespaceId,
    displayName: "Controlled OAuth issuer",
    issuer: issuer.issuer,
    authorizationUrl: issuer.authorizationUrl,
    tokenUrl: issuer.tokenUrl,
    scopes: ["read"],
    destinations: [{ host: "api.example.test", port: 443, path: "/resource" }],
  });
  assert.equal(template.statusCode, 201, template.body);
  const id: string = template.json().data.id;
  return id;
}

async function expectConfidentialRegistrationDenied(
  { controller, principal, issuer, namespaceId }: Fixture,
  scope: "installation" | "namespace",
) {
  // HTTP hides the reason behind a generic 503. Check that OCC rejects the scope itself.
  await assert.rejects(
    controller.createCredentialClient(principal.id, {
      kind: "oauth2",
      ...(scope === "namespace" && { namespaceId }),
      displayName: "Confidential OAuth Client",
      issuer: issuer.issuer,
      allowedTokenUrls: [issuer.tokenUrl],
      tokenEndpointAuthMethod: "client_secret_post",
      clientId: randomUUID(),
      clientSecret: randomUUID(),
    }),
    {
      name: DependencyUnavailableError.name,
      message: `The selected TokenService does not support this oauth2 registration at ${scope} scope.`,
    },
  );
}

async function registerConfidentialClient(fixture: Fixture, method: ConfidentialMethod) {
  const { issuer, inject, namespaceId, base, state, workspaceId } = fixture;
  const protocol = registerTestClient(issuer, method);
  const allowedTokenUrls = [issuer.tokenUrl, issuer.tokenUrl + "/second"];
  const created = await inject("POST", "/credential-clients", {
    kind: "oauth2",
    issuer: issuer.issuer,
    allowedTokenUrls,
    namespaceId,
    displayName: `Controlled ${method}`,
    clientId: protocol.clientId,
    tokenEndpointAuthMethod: method,
    clientSecret: protocol.secret,
  });
  assert.equal(created.statusCode, 201, created.body);
  // Registration works before the first Template and needs no discovery.
  const templateId = await createTemplate(fixture, namespaceId);
  const id: string = created.json().data.id;
  const stored = await state.read((view) => view.credentialClients.find(id));
  assert.ok(stored);
  assert.equal(stored.backendRef?.workspaceId, workspaceId);
  assert.ok(stored.backendRef?.secretId);

  const visible = [created.body];
  for (const path of [
    "/credential-clients",
    `${base}/connections/oauth-clients?connectionTemplateId=${templateId}`,
  ]) {
    const response = await inject("GET", path);
    assert.equal(response.statusCode, 200, response.body);
    assert.ok(response.json().data.some((entry: { id: string }) => entry.id === id));
    visible.push(response.body);
  }
  return {
    id,
    templateId,
    protocol,
    allowedTokenUrls,
    backendRef: stored.backendRef,
    visible,
  };
}

type Registration = Awaited<ReturnType<typeof registerConfidentialClient>>;
type Enrollment = Pick<Registration, "id" | "templateId" | "protocol">;

async function consent(
  { inject, base }: Pick<Fixture, "inject" | "base">,
  { templateId, id }: Pick<Registration, "templateId" | "id">,
) {
  const start = await inject("POST", `${base}/connections`, {
    connectionTemplateId: templateId,
    oauthClientId: id,
  });
  assert.equal(start.statusCode, 201, start.body);
  const redirect = await fetch(start.json().data.authorizationUrl, { redirect: "manual" });
  assert.equal(redirect.status, 302);
  const callback = new URL(redirect.headers.get("location")!);
  const code = callback.searchParams.get("code")!;
  const result = await inject("GET", callback.pathname + callback.search);
  assert.equal(result.statusCode, 303, result.body);
  const location = new URL(String(result.headers.location), publicOrigin);
  return { location, code };
}

async function countSourceBindings({ pool, namespaceId }: Fixture, id: string) {
  const bindings = await pool.query(
    "SELECT 1 FROM occ.iam_access_bindings WHERE namespace_id=$1 AND resource_kind='credential_source' AND resource_id=$2",
    [namespaceId, id],
  );
  return bindings.rowCount;
}

async function deleteSource(
  { inject, sourcePath, client, workspace, signal }: Fixture,
  id: string,
) {
  const path = `${sourcePath}/${id}`;
  const deleted = await inject("DELETE", path);
  assert.equal(deleted.statusCode, 204, deleted.body);
  assert.equal((await inject("GET", path)).statusCode, 404);
  const name = openShellProviderName(id);
  const key = openShellSourceCredentialEnvironment(id);
  assert.equal(await client.getProvider(workspace, name, signal), undefined);
  assert.equal(await client.getProviderProfile(workspace, name, signal), undefined);
  assert.equal(await client.getProviderRefreshStatus(workspace, name, key, signal), undefined);
}

async function checkUnpublishedSource(fixture: Fixture, location: URL, refreshConfigured: boolean) {
  assert.equal(location.searchParams.get("connection"), "failed", location.search);
  return checkPendingSource(fixture, refreshConfigured);
}

async function checkPendingSource(fixture: Fixture, refreshConfigured: boolean) {
  const { state, namespaceId, inject, sourcePath, owner, client, workspace, signal } = fixture;
  const sources = await state.read((view) =>
    view.credentialSources.listCredentialSources(namespaceId),
  );
  assert.equal(sources.length, 1);
  const pending = sources[0]!;
  assert.ok(pending.tokenServiceInstanceId);
  const source = {
    sourceRef: { kind: "credential_source" as const, id: pending.id, namespaceId },
    tokenServiceInstanceId: pending.tokenServiceInstanceId,
  };
  assert.equal(pending.state, "registering");
  const listed = await inject("GET", sourcePath + "/" + pending.id);
  assert.equal(listed.statusCode, 200, listed.body);
  assert.equal(listed.json().data.state, "registering");
  assert.equal(listed.body.includes("backendRef"), false);
  assert.equal(await countSourceBindings(fixture, pending.id), 0);

  // A configured Gateway grant is insufficient for delivery until OCC publishes the Source.
  const name = openShellProviderName(pending.id);
  const key = openShellSourceCredentialEnvironment(pending.id);
  const refresh = await client.getProviderRefreshStatus(workspace, name, key, signal);
  assert.equal(refresh !== undefined, refreshConfigured);
  await assert.rejects(owner.resolveNativeProvider(source, signal), /does not match/);
  await assert.rejects(owner.resolveCredential(source, signal), /does not match/);

  await deleteSource(fixture, pending.id);
  return pending.id;
}

async function interruptRefreshSetup(t: TestContext, fixture: Fixture, registration: Registration) {
  const { client } = fixture;
  const configure = client.configureProviderRefresh.bind(client);
  // Cover both an unsent write and a successful write whose reply never reaches OCC.
  for (const afterWrite of [false, true]) {
    const broken = t.mock.method(
      client,
      "configureProviderRefresh",
      async (...args: Parameters<typeof configure>) => {
        if (afterWrite) {
          await configure(...args);
        }
        throw new Error("Interrupted account enrollment");
      },
    );
    try {
      const { location } = await consent(fixture, registration);
      assert.equal(broken.mock.callCount(), 1);
      await checkUnpublishedSource(fixture, location, afterWrite);
    } finally {
      broken.mock.restore();
    }
  }
}

async function rollBackPublication(t: TestContext, fixture: Fixture, registration: Registration) {
  const { controller } = fixture;
  const complete = controller.completeNamespaceConnection.bind(controller);
  let candidate: { id: string; state: string } | undefined;
  // The real callback publishes the Source and grants owner access in the audit transaction.
  // Fail only after the audit factory sees the proposed ready Source.
  const failAudit: typeof complete = (principal, input, audit, holdSession) =>
    complete(
      principal,
      input,
      (source) => {
        assert.ok(audit);
        audit(source);
        candidate = { id: source.id, state: source.state };
        throw new Error("Interrupted consent audit");
      },
      holdSession,
    );
  const broken = t.mock.method(controller, "completeNamespaceConnection", failAudit);
  try {
    const { location } = await consent(fixture, registration);
    const id = await checkUnpublishedSource(fixture, location, true);
    assert.deepEqual(
      candidate,
      { id, state: "ready" },
      "The audit failure must interrupt publication of this Source.",
    );
  } finally {
    broken.mock.restore();
  }
}

async function signOutBeforePublication(
  t: TestContext,
  fixture: Fixture,
  registration: Registration,
) {
  // Local sign-out waits for the callback. A replica sharing the database and the
  // fixture's signing secret can revoke the initiating session while enrollment runs.
  const peer = await createPostgresAgentApp(t, {
    label: "openshell-consent-peer",
    authSecret: fixture.authSecret,
    appOptions: { publicOrigin },
  });
  const create = fixture.owner.createSource.bind(fixture.owner);
  let signedOutSourceId: string | undefined;
  const signOut: typeof create = async (...args) => {
    const source = await create(...args);
    const response = await peer.inject("POST", "/api/auth/sign-out", {});
    assert.equal(response.statusCode, 200, response.body);
    signedOutSourceId = source.id;
    return source;
  };
  const interrupted = t.mock.method(fixture.owner, "createSource", signOut);
  try {
    // Use the peer's session on the original API, leaving its administrator signed in for cleanup.
    const { location } = await consent(
      {
        base: fixture.base,
        inject: (method, url, body) => peer.inject(method, url, body, fixture.app),
      },
      registration,
    );
    assert.equal(location.searchParams.get("reason"), "session_required", location.search);
    const id = await checkUnpublishedSource(fixture, location, true);
    assert.equal(signedOutSourceId, id, "The peer must sign out after enrolling this Source.");
  } finally {
    interrupted.mock.restore();
  }
}

async function enrollAccount(fixture: Fixture, registration: Enrollment) {
  const { client, workspace, verifier, signal } = fixture;
  const { method, grants } = registration.protocol;
  const { location, code } = await consent(fixture, registration);
  assert.equal(location.searchParams.get("connection"), "connected", location.search);
  const sourceId = location.searchParams.get("sourceId");
  assert.ok(sourceId);
  if (method === "client_secret_post") {
    // The initial 315s grant enters the Gateway's five-minute refresh window on its own.
    // Watch only the independent issuer until the one-minute Gateway sweep spends it.
    await waitFor(
      "the Gateway to renew without a read or manual rotation",
      () => (grants.get(code)?.renewed ? true : undefined),
      { timeoutMs: 120_000, intervalMs: 250 },
    );
  }
  const name = openShellProviderName(sourceId);
  const provider = await client.getProvider(workspace, name, signal);
  assert.ok(provider?.id);
  assert.equal(await countSourceBindings(fixture, sourceId), 1);
  const credential = openShellSourceCredentialEnvironment(sourceId);
  assert.ok(
    (await verifier.getProviderCredential(workspace, name, credential, signal)).value ===
      grants.get(code)?.access,
    "The account Provider must hold this code exchange's access credential.",
  );
  const refresh = await client.getProviderRefreshStatus(workspace, name, credential, signal);
  assert.ok(refresh);
  return {
    id: sourceId,
    code,
    name,
    credential,
    providerId: provider.id,
    secretNames: refresh.workspaceSecretNames,
  };
}

type EnrolledAccount = Awaited<ReturnType<typeof enrollAccount>>;

async function connectAccount(fixture: Fixture, registration: Registration) {
  const { client, workspace, signal } = fixture;
  const account = await enrollAccount(fixture, registration);
  const secretName = account.secretNames.client_secret;
  assert.ok(secretName);
  const registered = await client.getSecret(workspace, secretName, signal);
  assert.equal(registered?.id, registration.backendRef.secretId);
  assert.deepEqual(registered?.allowedEndpoints, registration.allowedTokenUrls);
  return { ...account, secretName };
}

type Account = Awaited<ReturnType<typeof connectAccount>>;

async function rotateClientSecret({ inject, state }: Fixture, registration: Registration) {
  const { id, protocol, visible, backendRef } = registration;
  const nextSecret = protocol.replaceSecret();
  const rotated = await inject("POST", `/credential-clients/${id}/rotate`, {
    kind: "oauth2",
    clientSecret: nextSecret,
  });
  assert.equal(rotated.statusCode, 200, rotated.body);
  visible.push(rotated.body);
  assert.deepEqual(
    (await state.read((view) => view.credentialClients.find(id)))?.backendRef,
    backendRef,
  );
}

async function rotateAccount(fixture: Fixture, registration: Enrollment, account: EnrolledAccount) {
  const { inject, sourcePath, client, workspace, verifier, signal } = fixture;
  const { grants } = registration.protocol;
  const visible: string[] = [];
  for (let round = 0; round < 2; round++) {
    const previous = grants.get(account.code)?.access;
    const rotated = await inject("POST", `${sourcePath}/${account.id}/rotate`);
    assert.equal(rotated.statusCode, 200, rotated.body);
    visible.push(rotated.body);
    assert.ok(
      grants.get(account.code)?.access !== previous,
      "The issuer must actually rotate this account grant.",
    );
    assert.equal(
      (await client.getProvider(workspace, account.name, signal))?.id,
      account.providerId,
    );
    assert.ok(
      (await verifier.getProviderCredential(workspace, account.name, account.credential, signal))
        .value === grants.get(account.code)?.access,
      "The same native Provider must hold the credential returned by the issuer.",
    );
  }
  return visible;
}

async function rejectRefreshRedirect({ issuer, inject, sourcePath }: Fixture, account: Account) {
  // A second URL on the Client does not authorize following a redirect from
  // the endpoint selected at consent. The issuer records every incoming path.
  const before = issuer.requests.length;
  issuer.setTokenHandler(() => Response.redirect(issuer.tokenUrl + "/second", 307));
  const denied = await inject("POST", sourcePath + "/" + account.id + "/rotate");
  assert.ok(denied.statusCode >= 400 || denied.json().data.state === "failed", denied.body);
  assert.ok(issuer.requests.length > before);
  assert.ok(
    issuer.requests
      .slice(before)
      .every(
        (request) =>
          request.url === issuer.tokenUrl &&
          request.parameters.get("grant_type") === "refresh_token",
      ),
  );
}

async function checkAccountCustody(
  { pool, namespaceId }: Fixture,
  registration: Enrollment,
  account: EnrolledAccount,
) {
  const {
    id,
    protocol: { privateValues },
  } = registration;
  // Inspect the live records before cleanup can erase evidence of duplicate custody.
  const persisted = await pool.query(
    `SELECT to_jsonb(source) AS source, to_jsonb(client) AS client,
       EXISTS (SELECT 1 FROM occ.connection_token_custody
               WHERE namespace_id=source.namespace_id AND credential_source_id=source.id) AS has_occ_grant
     FROM occ.credential_sources source JOIN occ.oauth_clients client ON client.id=$2
     WHERE source.namespace_id=$1 AND source.id=$3`,
    [namespaceId, id, account.id],
  );
  assert.equal(persisted.rowCount, 1);
  assert.equal(persisted.rows[0].source.state, "ready");
  assert.equal(persisted.rows[0].source.oauth_client_id, id);
  assert.equal(persisted.rows[0].has_occ_grant, false);
  const records = JSON.stringify(persisted.rows);
  for (const value of privateValues) {
    assert.ok(
      !records.includes(value),
      "OCC must not retain usable Client or account credentials.",
    );
  }
}

async function retireAccount(fixture: Fixture, registration: Registration, account: Account) {
  const { client, workspace, signal } = fixture;
  await deleteSource(fixture, account.id);
  assert.equal(
    (await client.getSecret(workspace, account.secretName, signal))?.id,
    registration.backendRef.secretId,
    "Removing an account must preserve the Client's shared secret.",
  );
}

async function checkPublicRecords({ pool, namespaceId }: Fixture, registration: Registration) {
  const {
    id,
    visible,
    protocol: { privateValues },
    backendRef,
  } = registration;
  const audit = await pool.query(
    "SELECT details FROM occ.audit_events WHERE namespace_id=$1 OR details->>'credentialClientId'=$2",
    [namespaceId, id],
  );
  visible.push(JSON.stringify(audit.rows));
  const responses = visible.join("\n");
  assert.ok(!responses.includes("backendRef") && !responses.includes("tokenServiceInstanceId"));
  for (const value of [...privateValues, ...Object.values(backendRef)]) {
    assert.ok(
      !responses.includes(value),
      "Private material and store references must stay out of API responses and audit.",
    );
  }
}

async function retireClient(
  fixture: Fixture,
  { id, templateId }: Registration,
  secretName: string,
) {
  const { inject, controller, client, workspace, signal, pool } = fixture;
  assert.equal((await inject("DELETE", `/credential-clients/${id}`)).statusCode, 204);
  assert.deepEqual(await controller.cleanupCredentialClients(), []);
  assert.equal(await client.getSecret(workspace, secretName, signal), undefined);
  assert.equal(
    (await pool.query("SELECT id FROM occ.oauth_clients WHERE id=$1", [id])).rowCount,
    0,
  );
  assert.equal((await inject("DELETE", `/connection-templates/${templateId}`)).statusCode, 204);
}

async function exerciseConfidentialClient(
  t: TestContext,
  fixture: Fixture,
  method: ConfidentialMethod,
) {
  const registration = await registerConfidentialClient(fixture, method);
  if (method === "client_secret_basic") {
    await interruptRefreshSetup(t, fixture, registration);
    await rollBackPublication(t, fixture, registration);
    await signOutBeforePublication(t, fixture, registration);
  }

  const first = await connectAccount(fixture, registration);
  const accounts = [first];
  if (method === "client_secret_basic") {
    await checkWorkspaceMembership(t, fixture, {
      sourceRef: { kind: "credential_source", namespaceId: fixture.namespaceId, id: first.id },
      tokenServiceInstanceId: fixture.controller.currentTokenServiceInstanceId(),
    });
    // Two accounts share one Client secret but must rotate their grants independently.
    const second = await connectAccount(fixture, registration);
    assert.equal(second.secretName, first.secretName);
    assert.notEqual(second.providerId, first.providerId);
    accounts.push(second);
  }
  assert.equal(
    (await fixture.inject("DELETE", `/credential-clients/${registration.id}`)).statusCode,
    409,
  );
  await rotateClientSecret(fixture, registration);
  for (const account of accounts) {
    registration.visible.push(...(await rotateAccount(fixture, registration, account)));
    if (method === "client_secret_post") {
      await rejectRefreshRedirect(fixture, account);
    }
    await checkAccountCustody(fixture, registration, account);
    await retireAccount(fixture, registration, account);
  }
  await checkPublicRecords(fixture, registration);
  await retireClient(fixture, registration, first.secretName);
}

async function secondNamespace(t: TestContext, fixture: Fixture): Promise<Fixture> {
  const { inject, controller, principal, occSecretStorage, backend } = fixture;
  const created = await inject("POST", "/namespaces", {
    name: "Another OAuth Namespace " + randomUUID(),
  });
  assert.equal(created.statusCode, 201, created.body);
  const namespaceId: string = created.json().data.id;
  const workspace = occSecretStorage.addNamespace(namespaceId);
  await controller.handleNamespaceLifecycle(principal.id, namespaceId, "ready");
  const { client, workspaceId } = await createSourceWorkspace(
    t,
    backend.client,
    workspace,
    namespaceId,
  );
  assert.ok(client instanceof GrpcOpenShellGatewayClient);
  const base = `/namespaces/${namespaceId}`;
  return {
    ...fixture,
    namespaceId,
    workspace,
    workspaceId,
    client,
    base,
    sourcePath: base + "/credential-sources",
  };
}

async function registerPublicClient(
  { inject, issuer, state }: Fixture,
  allowedTokenUrls: string[],
  namespaceId?: string,
) {
  const clientId = randomUUID();
  const created = await inject("POST", "/credential-clients", {
    kind: "oauth2",
    issuer: issuer.issuer,
    allowedTokenUrls,
    namespaceId,
    displayName: "Public " + clientId,
    clientId,
    tokenEndpointAuthMethod: "none",
  });
  assert.equal(created.statusCode, 201, created.body);
  const id: string = created.json().data.id;
  const stored = await state.read((view) => view.credentialClients.find(id));
  assert.ok(stored);
  assert.equal(stored.namespaceId, namespaceId);
  assert.equal(stored.tokenServiceInstanceId, undefined);
  assert.equal(stored.registrationRef, undefined);
  assert.equal(stored.backendRef, undefined);
  return { id, clientId };
}

async function exercisePublicClient(fixture: Fixture, registration: Enrollment) {
  const { controller, namespaceId, owner, signal } = fixture;
  const account = await enrollAccount(fixture, registration);
  assert.deepEqual(account.secretNames, {});
  const source = {
    sourceRef: { kind: "credential_source" as const, namespaceId, id: account.id },
    tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
  };
  // Native attachment needs no export. Only the separate test verifier can inspect the value.
  assert.equal((await owner.resolveNativeProvider(source, signal)).id, account.providerId);
  await assert.rejects(owner.resolveCredential(source, signal), /operatorTls/);
  await rotateAccount(fixture, registration, account);
  await checkAccountCustody(fixture, registration, account);
  return account;
}

test(
  "OpenShell renews public OAuth grants in each Namespace without operator access or a Client Secret",
  options,
  async (t) => {
    const first = await createFixture(t, { operatorTls: false });
    await expectConfidentialRegistrationDenied(first, "namespace");
    const { inject, issuer, namespaceId } = first;
    const otherUrl = issuer.tokenUrl + "/other";
    const shared = await registerPublicClient(first, [otherUrl, issuer.tokenUrl]);
    const local = await registerPublicClient(first, [issuer.tokenUrl], namespaceId);
    const wrongEndpoint = await registerPublicClient(first, [otherUrl]);
    const templateId = await createTemplate(first);
    const second = await secondNamespace(t, first);

    async function choices({ base }: Fixture) {
      const result = await inject(
        "GET",
        base + "/connections/oauth-clients?connectionTemplateId=" + templateId,
      );
      assert.equal(result.statusCode, 200, result.body);
      return new Set(result.json().data.map((entry: { id: string }) => entry.id));
    }
    assert.deepEqual(await choices(first), new Set([shared.id, local.id]));
    assert.deepEqual(await choices(second), new Set([shared.id]));
    // Direct consent must enforce the same scope and exact URL as the picker.
    for (const oauthClientId of [local.id, wrongEndpoint.id, "ccr_" + randomUUID()]) {
      const denied = await inject("POST", second.base + "/connections", {
        connectionTemplateId: templateId,
        oauthClientId,
      });
      assert.equal(denied.statusCode, 409, denied.body);
      assert.match(denied.body, /correct the connection template/);
    }

    // The issuer accepts only the selected Client and checks PKCE on exchange.
    const localAccount = await exercisePublicClient(first, {
      id: local.id,
      templateId,
      protocol: registerTestClient(issuer, "none", local.clientId),
    });
    const installation = {
      id: shared.id,
      templateId,
      protocol: registerTestClient(issuer, "none", shared.clientId),
    };
    const left = await exercisePublicClient(first, installation);
    const right = await exercisePublicClient(second, installation);
    assert.notEqual(left.providerId, right.providerId);
    assert.equal(await first.client.getProvider(first.workspace, right.name, t.signal), undefined);
    assert.equal(await second.client.getProvider(second.workspace, left.name, t.signal), undefined);
    assert.ok(issuer.requests.every((request) => request.url === issuer.tokenUrl));

    await deleteSource(first, localAccount.id);
    await deleteSource(first, left.id);
    assert.equal((await inject("DELETE", "/credential-clients/" + shared.id)).statusCode, 409);
    await deleteSource(second, right.id);
    for (const { id } of [local, shared, wrongEndpoint]) {
      assert.equal((await inject("DELETE", "/credential-clients/" + id)).statusCode, 204);
    }
    assert.equal((await inject("DELETE", "/connection-templates/" + templateId)).statusCode, 204);
  },
);

test(
  "OpenShell renews confidential OAuth Template grants and reuses the registered Client secret",
  options,
  async (t) => {
    const fixture = await createFixture(t);
    await expectConfidentialRegistrationDenied(fixture, "installation");
    await exerciseConfidentialClient(t, fixture, "client_secret_basic");
    await exerciseConfidentialClient(t, fixture, "client_secret_post");
    const { issuer, occSecretStorage } = fixture;
    assert.deepEqual(issuer.discoveryRequests, []);
    assert.ok(issuer.requests.every((request) => request.url === issuer.tokenUrl));
    assert.equal(occSecretStorage.secrets.size, 0);
    assert.equal(occSecretStorage.calls.createNamespacedSecret, 0);
  },
);

test(
  "OpenShell requires reconnection for delivery after the issuer rejects a refresh grant",
  options,
  async (t) => {
    const fixture = await createFixture(t);
    const { controller, inject, issuer, namespaceId, owner, signal, sourcePath } = fixture;
    const registration = await registerConfidentialClient(fixture, "client_secret_basic");
    const account = await connectAccount(fixture, registration);
    const instance = {
      sourceRef: { kind: "credential_source", namespaceId, id: account.id },
      tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
    } as const;
    const path = `${sourcePath}/${account.id}`;

    // Rotate explicitly to exercise both responses without waiting for the Gateway's retry timer.
    async function checkFailedRefresh(action: "retry" | "reauthorize") {
      const rejected = await inject("POST", path + "/rotate");
      assert.equal(rejected.statusCode, 503, rejected.body);
      const source = await inject("GET", path);
      assert.equal(source.statusCode, 200, source.body);
      const refresh = source.json().data.status.refresh;
      assert.equal(refresh.state, "failed");
      assert.equal(refresh.recoveryAction, action);
    }

    issuer.setTokenHandler(() => new Response(null, { status: 503 }));
    await checkFailedRefresh("retry");
    await assert.rejects(owner.resolveNativeProvider(instance, signal), ActivationPendingError);

    issuer.setTokenHandler(() => Response.json({ error: "invalid_grant" }, { status: 400 }));
    await checkFailedRefresh("reauthorize");
    await assert.rejects(owner.resolveNativeProvider(instance, signal), {
      name: CredentialDeploymentFailedError.name,
      code: "OAUTH_RECONNECT_REQUIRED",
    });
    const provider = await owner.resolveNativeProvider(instance, signal, "withdrawal");
    assert.equal(provider.id, account.providerId);
    await retireAccount(fixture, registration, account);
    await retireClient(fixture, registration, account.secretName);
  },
);

test("OpenShell retires an OAuth Source while its Workspace is terminating", options, async (t) => {
  const fixture = await createFixture(t);
  const { client, controller, namespaceId, owner, workspace, signal } = fixture;
  const registration = await registerConfidentialClient(fixture, "client_secret_basic");
  const account = await connectAccount(fixture, registration);

  // OpenShell marks the Workspace terminating before reporting the remaining resources.
  await assert.rejects(client.deleteWorkspace(workspace, signal), { code: 9 });
  const phase = (await client.getWorkspace(workspace, signal))?.phase;
  assert.ok(phase === "WORKSPACE_PHASE_TERMINATING" || phase === 2);

  const instance = {
    sourceRef: { kind: "credential_source", namespaceId, id: account.id },
    tokenServiceInstanceId: controller.currentTokenServiceInstanceId(),
  } as const;
  await assert.rejects(owner.resolveNativeProvider(instance, signal), /Workspace/);
  const provider = await owner.resolveNativeProvider(instance, signal, "withdrawal");
  assert.equal(provider.id, account.providerId);

  await retireAccount(fixture, registration, account);
  await retireClient(fixture, registration, account.secretName);
  await client.deleteWorkspace(workspace, signal);
  assert.equal(await client.getWorkspace(workspace, signal), undefined);
});
