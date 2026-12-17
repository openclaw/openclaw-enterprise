import assert from "node:assert/strict";
import { createHash, randomUUID, verify } from "node:crypto";
import test from "node:test";
import {
  ConfigurationValidationError,
  type CredentialProxyDriver,
  type JwtBearerClientSecretInstance,
} from "../../packages/contracts/src/index.ts";
import {
  DependencyUnavailableError,
  GitHubInstallationChangedError,
  GitHubRepositoryDiscoveryError,
  InMemoryPlatformState,
  OpenClawController,
  ScopeViolationError,
  SecretBackendMissingError,
} from "../../packages/occ/src/index.ts";
import { createBootstrapAdministratorSeed, NativeIAMDriver } from "../../packages/iam/src/index.ts";
import {
  bindGitHubApp,
  installTokenServiceDriver,
} from "../../apps/controller/src/composition/token-service.ts";
import { createGitHubDiscovery } from "../../apps/controller/src/connections/github-app-discovery.ts";
import {
  KubernetesSecretDriver,
  SecretBackendUnavailableError,
  SecretOwnershipError,
} from "../../apps/controller/src/drivers/secret/kubernetes/index.ts";
import { createGitHubAppSourceIssuer } from "../../apps/controller/src/connections/github-app-issuer.ts";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { createSystemClock } from "../../apps/controller/src/drivers/repo/access/clock.ts";
import { startupDependencyFailure } from "../../apps/controller/src/startup-failure.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import {
  createCredentialProxyInstallationConfiguration,
  createInstallationDriverConfiguration as installation,
} from "../helpers/installation-driver-configuration.ts";
import { loadInstallationFile } from "../helpers/installation-file.ts";
import { registerAndSelectDrivers } from "../helpers/development.ts";
import { createDevelopmentIAMState } from "../helpers/development-iam-state.ts";
import {
  FakeSecretCoreV1Api,
  useInstallationSecretDriver,
} from "../helpers/kubernetes-secret-core.ts";
import { testPool } from "../helpers/postgres-database.mjs";
import {
  fixtureAppId,
  fixtureInstallationId,
  startGitHubFixture,
  type GitHubFixture,
} from "../fixtures/repository-credentials/github.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import { caAndLeaf } from "../helpers/certificates.ts";
import { controlledOAuthIssuer } from "../helpers/oauth-issuer.ts";
import {
  sharedRsaKeyPair,
  sharedRsaPrivateKeyPem,
} from "../fixtures/repository-credentials/shared-keys.ts";

test("secret-driver-startup constructs the bundled KubernetesSecretDriver from Installation YAML", async (t) => {
  const drivers = await loadInstallationFile(t, installation());
  assert.ok(drivers);

  assert.ok(drivers.installation.drivers.secret);
  const { definition, ...selection } = drivers.installation.drivers.secret;
  assert.equal(definition, KubernetesSecretDriver);
  assert.deepEqual(selection, {
    id: "secret-kubernetes",
    implementation: "occ/kubernetes-secret",
    configuration: { authentication: { mode: "inCluster" } },
    startupConfiguration: { authentication: { mode: "inCluster" } },
  });
  assert.ok(drivers.secretDriver instanceof KubernetesSecretDriver);
  assert.equal(drivers.secretDriver.capability, "secret");
  assert.equal(drivers.secretDriver.id, "secret-kubernetes");
  assert.equal(drivers.secretDriver.implementation, "occ/kubernetes-secret");

  const pool = testPool(t, { connectionString: "postgresql://127.0.0.1:1/occ" });
  assert.doesNotThrow(() =>
    createControllerWorker({
      pool,
      mode: "production",
      drivers,
      emit: () => {},
    }),
  );
});

test("secret-driver-startup requires storage for OCC and validates the selected SecretDriver", async (t) => {
  const missing = installation();
  Reflect.deleteProperty(missing.drivers, "secret");
  await assert.rejects(loadInstallationFile(t, missing), /drivers\.secret/);

  const occ = createCredentialProxyInstallationConfiguration();
  Reflect.deleteProperty(occ.drivers, "secret");
  await assert.rejects(loadInstallationFile(t, occ), /drivers\.secret is required/);

  await assert.rejects(
    loadInstallationFile(t, installation(), { environment: { OCC_CHART_SECRET_STORE: "false" } }),
    /Kubernetes Secret Driver requires installation\.provisionSecretStore/,
  );

  const packageSelection = installation();
  Object.assign(packageSelection.drivers.secret, { package: "@example/secret-driver" });
  await assert.rejects(
    loadInstallationFile(t, packageSelection),
    /drivers\.secret contains unsupported option package/,
  );

  const invalid = installation();
  Object.assign(invalid.drivers.secret.configuration, {
    authentication: {
      mode: "kubeconfig",
      kubeconfigPath: "relative",
      context: "default",
    },
  });
  await assert.rejects(loadInstallationFile(t, invalid), (error) => {
    assert.ok(error instanceof ConfigurationValidationError);
    assert.deepEqual(error.error.details, [
      {
        path: "/authentication/kubeconfigPath",
        code: "INVALID_FORMAT",
        message: "Dedicated kubeconfig path must be absolute.",
      },
    ]);
    assert.doesNotMatch(JSON.stringify(error.error.details), /relative/);
    return true;
  });
});

test("TokenService startup checks the identity marker in the selected Secret Driver", async (t) => {
  const core = new FakeSecretCoreV1Api();
  const state = new InMemoryPlatformState();
  const createdAt = new Date().toISOString();
  const installation = { id: `ins_${randomUUID()}`, name: "TokenService startup", createdAt };
  await state.transact((unit) => unit.installations.createInstallation(installation));
  let deliveredCredential: string | undefined;
  let initialDrivers: Awaited<ReturnType<typeof loadInstallationFile>>;
  const notify: NonNullable<CredentialProxyDriver["notifyCredentialUpdated"]> = async (
    _notification,
    resolveCredential,
  ) => {
    deliveredCredential = (await resolveCredential()).credential;
  };

  async function start(secretId: string, role: "api" | "worker" = "api") {
    const base = createCredentialProxyInstallationConfiguration();
    base.drivers.secret.id = secretId;
    const configuration = {
      ...base,
      drivers: { ...base.drivers, token_service: { id: "occ", configuration: {} } },
    };
    const drivers = await loadInstallationFile(t, configuration, { processRole: role });
    assert.ok(drivers);
    assert.ok(drivers.secretDriver instanceof KubernetesSecretDriver);
    // Substitute only the Core API transport; ownership checks remain in the real Driver.
    Reflect.set(drivers.secretDriver, "client", Promise.resolve(core));
    const proxy = drivers.credentialDeliveryRegistration?.require("credential_proxy");
    assert.ok(proxy);
    if (initialDrivers === undefined && role === "api") {
      initialDrivers = drivers;
    }
    // Control only the delivery boundary; production composition must bind this registered Proxy
    // before the controller has selected its Sandbox or delivery capability.
    assert.equal(Reflect.set(proxy, "notifyCredentialUpdated", notify), true);
    const controller = new OpenClawController(installation, { state });
    await installTokenServiceDriver(controller, drivers, state, { role });
    return controller;
  }

  // Worker startup must never initialize private custody using its read/delete role.
  await assert.rejects(start("secret-a", "worker"), (error) => {
    assert.ok(error instanceof SecretBackendMissingError);
    assert.deepEqual(startupDependencyFailure(error), {
      code: "TOKEN_SERVICE_STORE_MARKER_MISSING",
      reason: "Check API startup and confirm the Worker reads the same Secret store.",
    });
    return true;
  });
  core.readSecretFailureCodes.push(403);
  await assert.rejects(start("secret-a", "worker"), (error) => {
    assert.ok(error instanceof SecretBackendUnavailableError);
    assert.equal(startupDependencyFailure(error), undefined);
    return true;
  });
  assert.equal(startupDependencyFailure(new SecretBackendMissingError()), undefined);
  assert.equal(core.secrets.size, 0);
  const initial = await start("secret-a");
  const initialInstance = initial.currentTokenServiceInstanceId();
  // An API restart can reuse the same loaded native registration and replace its resolver.
  assert.ok(initialDrivers);
  const restartedApi = new OpenClawController(installation, { state });
  await installTokenServiceDriver(restartedApi, initialDrivers, state);
  assert.equal(restartedApi.currentTokenServiceInstanceId(), initialInstance);
  const worker = await start("secret-a", "worker");
  assert.equal(worker.currentTokenServiceInstanceId(), initialInstance);
  assert.equal(core.secrets.size, 1);

  const namespaceId = `ns_${randomUUID()}`;
  await state.transact((unit) =>
    unit.namespaces.createNamespace({
      id: namespaceId,
      name: "Source owner",
      status: "provisioning",
      createdAt,
    }),
  );
  await state.transact((unit) =>
    unit.namespaces.transitionNamespaceStatus(namespaceId, "provisioning", "ready"),
  );
  const owner = initial.selectedDriver("token_service");
  const missingClientOperation = Object.create(owner);
  Object.defineProperties(missingClientOperation, {
    id: { value: "missing-client-operation" },
    registerClientSecret: { value: undefined },
  });
  assert.throws(() => initial.registerDriver(missingClientOperation), /capability contract/);
  const unsupportedClientScope = Object.create(owner);
  Object.defineProperties(unsupportedClientScope, {
    id: { value: "unsupported-client-scope" },
    clientScopes: { value: { "github-app": ["project"] } },
  });
  assert.throws(() => initial.registerDriver(unsupportedClientScope), /capability contract/);
  assert.deepEqual(owner.clientScopes, {
    "oauth2-public": ["installation", "namespace"],
    oauth2: ["installation", "namespace"],
    "github-app": ["installation", "namespace"],
    "oauth2-signing": ["installation", "namespace"],
  });
  const client = {
    kind: "oauth2" as const,
    namespaceId,
    id: `ccr_${randomUUID()}`,
    tokenServiceInstanceId: initialInstance,
    issuer: "https://issuer.example.org",
  };
  const firstClientSecret = randomUUID();
  await owner.registerClientSecret(
    { ...client, allowedTokenUrls: ["https://issuer.example.org/token"] },
    firstClientSecret,
    AbortSignal.timeout(5_000),
  );
  assert.equal(
    await owner.resolveClientSecret(client, AbortSignal.timeout(5_000)),
    firstClientSecret,
  );

  // TokenService custody is scoped to the exact selected owner, Namespace and issuer.
  await assert.rejects(
    owner.resolveClientSecret(
      { ...client, issuer: "https://other.example.org" },
      AbortSignal.timeout(5_000),
    ),
    SecretBackendUnavailableError,
  );
  const { namespaceId: _namespace, ...unscopedClient } = client;
  await assert.rejects(
    owner.resolveClientSecret(unscopedClient, AbortSignal.timeout(5_000)),
    SecretBackendUnavailableError,
  );
  await assert.rejects(
    owner.resolveClientSecret(
      { ...client, tokenServiceInstanceId: randomUUID() },
      AbortSignal.timeout(5_000),
    ),
    ScopeViolationError,
  );
  const nextClientSecret = randomUUID();
  await owner.updateClientSecret(client, nextClientSecret, AbortSignal.timeout(5_000));
  assert.equal(
    await owner.resolveClientSecret(client, AbortSignal.timeout(5_000)),
    nextClientSecret,
  );
  // The chart gives the Worker get and delete, but no update on Installation Secrets.
  const updates = core.calls.replaceNamespacedSecret;
  const cleanup = worker.selectedDriver("token_service");
  await cleanup.removeClientSecret(client, AbortSignal.timeout(5_000));
  assert.equal(core.calls.replaceNamespacedSecret, updates);
  await assert.rejects(
    owner.resolveClientSecret(client, AbortSignal.timeout(5_000)),
    SecretBackendUnavailableError,
  );
  const source = await owner.createSource(
    {
      type: "static",
      namespaceId,
      name: "Active source",
      lifecycleConfig: { settings: {} },
      secret: randomUUID(),
      config: {},
    },
    AbortSignal.timeout(5_000),
  );
  const sourceInstance = {
    sourceRef: { kind: "credential_source" as const, namespaceId, id: source.id },
    tokenServiceInstanceId: initialInstance,
  };
  const refreshedCredential = randomUUID();
  await owner.updateSource(
    sourceInstance,
    { secret: refreshedCredential },
    AbortSignal.timeout(5_000),
  );
  assert.equal(deliveredCredential, refreshedCredential);

  // A new private owner can establish its own marker, but live source custody
  // still prevents selecting a replacement TokenService instance.
  await assert.rejects(start("secret-b"), /still has registrations/);
  // Kubernetes can start deleting a value while the catalog still shows a ready Source.
  const previous = [...core.secrets].find(([, value]) =>
    value.metadata.annotations?.["openclaw.dev/private-secret-id"]?.includes(
      JSON.stringify(source.id),
    ),
  );
  assert.ok(previous);
  previous[1].metadata.deletionTimestamp = new Date();
  await assert.rejects(
    owner.resolveCredential(sourceInstance, AbortSignal.timeout(5_000)),
    /being deleted/,
  );

  // Once the backend object disappears, retirement must not create a replacement.
  await state.transact(({ credentialSources }) =>
    credentialSources.markCredentialSourceDeleting(namespaceId, source.id),
  );
  core.secrets.delete(previous[0]);
  const creates = core.calls.createNamespacedSecret;
  await owner.removeSource(sourceInstance, AbortSignal.timeout(5_000));
  assert.equal(core.calls.createNamespacedSecret, creates);

  const replacement = await start("secret-b");
  assert.notEqual(replacement.currentTokenServiceInstanceId(), initialInstance);
  assert.equal(
    (await start("secret-b")).currentTokenServiceInstanceId(),
    replacement.currentTokenServiceInstanceId(),
  );
  assert.equal(core.secrets.size, 2);
  const ownerKey = "openclaw.dev/secret-driver-id";
  const markers = [...core.secrets.values()].map((secret) => secret.metadata.annotations);
  assert.deepEqual(markers.map((marker) => marker?.[ownerKey]).sort(), ["secret-a", "secret-b"]);

  // A restart must refuse a marker at the right address if its live owner changed.
  const marker = markers.find((entry) => entry?.[ownerKey] === "secret-b");
  assert.ok(marker);
  marker[ownerKey] = "secret-a";
  await assert.rejects(start("secret-b", "worker"), SecretOwnershipError);
});

async function signingOwner(gh?: GitHubFixture) {
  const state = new InMemoryPlatformState();
  const installation = {
    id: `ins_${randomUUID()}`,
    name: "Signing Client",
    createdAt: new Date().toISOString(),
  };
  await state.transact((unit) => unit.installations.createInstallation(installation));
  const controller = new OpenClawController(installation, { state });
  const { core, driver } = useInstallationSecretDriver(controller);
  const instanceId = await controller.activateTokenServiceInstance("occ", randomUUID());
  const options = gh ? { apiOrigin: gh.origin, ca: gh.tls.ca } : {};
  const owner = new OCCTokenServiceDriver(
    "occ",
    installation.id,
    driver,
    instanceId,
    state,
    undefined,
    undefined,
    options,
  );
  return { owner, core, controller, instanceId, options };
}

test("JWT Bearer signs a new grant for each exchange at the approved TLS endpoint", async (t) => {
  const { owner, core, instanceId } = await signingOwner();
  const provider = await controlledOAuthIssuer(
    t,
    await caAndLeaf(await temporaryDirectory(t, "jwt-issuer-"), {
      caName: "JWT test CA",
      commonName: "127.0.0.1",
      subjectAltName: "IP:127.0.0.1",
    }),
  );
  let { publicKey } = sharedRsaKeyPair("reporting");
  const privateKey = sharedRsaPrivateKeyPem("reporting").toString();
  const template = {
    type: "oauth2",
    grantType: "jwt_bearer",
    mode: "manual",
    scopePlacement: "form",
    subjectMode: "client",
    templateId: randomUUID(),
    version: 2,
    tokenUrl: provider.tokenUrl,
    audience: "urn:example:accounts",
    scopes: ["reports.read", "reports.write"],
    destinations: [
      { host: "reports.example.test", port: 443, path: "/reports", methods: ["POST"] },
    ],
  } satisfies JwtBearerClientSecretInstance["template"];
  const client = {
    id: randomUUID(),
    kind: "oauth2-signing",
    tokenServiceInstanceId: instanceId,
    template,
    namespaceId: randomUUID(),
    issuer: "issuer-1",
    subject: "service-2",
    keyId: "key-3",
    connectionTemplateId: template.templateId,
    connectionTemplateVersion: template.version,
  } satisfies JwtBearerClientSecretInstance;
  const registration = { ...client, allowedTokenUrls: [template.tokenUrl] };
  await assert.rejects(
    owner.registerClientSecret({ ...registration, allowedTokenUrls: [] }, privateKey, t.signal),
    ScopeViolationError,
  );
  await assert.rejects(
    owner.registerClientSecret(registration, "invalid-key", t.signal),
    /signing key/,
  );
  assert.equal(core.secrets.size, 0);
  await owner.registerClientSecret(registration, privateKey, t.signal);
  const issue = () => owner.issueJwtBearerToken(client, t.signal);
  // Neither a new Template version nor a changed audience can use the stored key.
  for (const changed of [
    { version: 3 },
    { audience: "urn:other" },
    { scopePlacement: "jwt" as const },
    { subjectMode: "omit" as const },
    { tokenUrl: provider.tokenUrl + "/other" },
    { scopes: ["admin"] },
    { destinations: [{ ...template.destinations[0]!, host: "other.example.test" }] },
  ]) {
    const unapproved = { ...client, template: { ...template, ...changed } };
    await assert.rejects(
      owner.issueJwtBearerToken(unapproved, t.signal),
      SecretBackendUnavailableError,
    );
    await assert.rejects(
      owner.updateClientSecret(unapproved, privateKey, t.signal),
      SecretBackendUnavailableError,
    );
  }
  await assert.rejects(
    Reflect.apply(owner.resolveClientSecret, owner, [client, t.signal]),
    ScopeViolationError,
  );
  assert.equal(provider.requests.length, 0);

  const tokens = {
    access_token: randomUUID(),
    expires_in: 600,
    token_type: "Bearer",
    refresh_token: randomUUID(),
  };
  provider.setTokenHandler(({ parameters }) => {
    const [header, payload, signature] = parameters.get("assertion")!.split(".");
    if (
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
    return Response.json(tokens);
  });
  const first = await issue();
  const next = await issue();
  assert.deepEqual(next.grantedScopes, template.scopes);
  assert.equal(first.accessToken, tokens.access_token);
  assert.ok(Date.parse(first.nextRefreshAt) < Date.parse(first.expiresAt));
  assert.equal("refreshToken" in first, false);
  assert.notEqual(next.version, first.version);
  const jwtIds = new Set<string>();
  for (const { authorization, url, parameters } of provider.requests) {
    assert.equal(url, template.tokenUrl);
    assert.equal(authorization, undefined);
    assert.equal(parameters.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    assert.equal(parameters.get("scope"), "reports.read reports.write");
    assert.deepEqual([...parameters.keys()].sort(), ["assertion", "grant_type", "scope"]);
    const [header, payload, signature] = parameters.get("assertion")!.split(".");
    assert.ok(header && payload && signature);
    assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString()), {
      alg: "RS256",
      typ: "JWT",
      kid: "key-3",
    });
    const { iat, exp, jti, ...claims } = JSON.parse(Buffer.from(payload, "base64url").toString());
    assert.deepEqual(claims, { iss: "issuer-1", sub: "service-2", aud: "urn:example:accounts" });
    assert.equal(exp - iat, 300);
    jwtIds.add(jti);
  }
  assert.equal(jwtIds.size, 2);
  // A well-formed key that the issuer rejects must not replace the working key.
  const otherKey = sharedRsaPrivateKeyPem("replacement").toString();
  await assert.rejects(owner.updateClientSecret(client, otherKey, t.signal), {
    code: "grant_refused",
  });
  assert.equal((await issue()).accessToken, tokens.access_token);
  publicKey = sharedRsaKeyPair("replacement").publicKey;
  await owner.updateClientSecret(client, otherKey, t.signal);
  assert.equal((await issue()).accessToken, tokens.access_token);

  provider.setTokenHandler(() => Response.json({ ...tokens, scope: "reports.read admin" }));
  await assert.rejects(issue(), { code: "grant_scope_mismatch" });
  await assert.rejects(owner.updateClientSecret(client, otherKey, t.signal), {
    code: "grant_scope_mismatch",
  });
  provider.setTokenHandler(() => Response.json({ ...tokens, expires_in: undefined }));
  await assert.rejects(issue(), { code: "invalid_access_token" });
  provider.setTokenHandler(() => Response.redirect(provider.tokenUrl + "/redirect", 307));
  await assert.rejects(issue(), /unsupported OAuth response/);
  assert.ok(provider.requests.every(({ url }) => url === provider.tokenUrl));

  await owner.removeClientSecret(client, t.signal);
  assert.equal(core.secrets.size, 0);
  await assert.rejects(issue(), SecretBackendUnavailableError);

  // A different service can use the same claim settings as Google at its own HTTPS URL.
  const { subject: _subject, keyId: _keyId, namespaceId, ...signer } = client;
  const service = {
    ...signer,
    id: randomUUID(),
    connectionTemplateVersion: 3,
    template: {
      ...template,
      version: 3,
      subjectMode: "omit" as const,
      scopePlacement: "jwt" as const,
    },
  };
  const serviceRegistration = { ...service, allowedTokenUrls: [template.tokenUrl] };
  await assert.rejects(
    owner.registerClientSecret(
      { ...serviceRegistration, subject: "unexpected" },
      privateKey,
      t.signal,
    ),
    /Template approval/,
  );
  await owner.registerClientSecret(serviceRegistration, privateKey, t.signal);
  // Installation custody cannot be reinterpreted as a Namespace registration.
  await assert.rejects(
    owner.issueJwtBearerToken({ ...service, namespaceId }, t.signal),
    SecretBackendUnavailableError,
  );
  provider.setTokenHandler(() => Response.json(tokens));
  await owner.issueJwtBearerToken(service, t.signal);
  const form = provider.requests.at(-1)!.parameters;
  assert.equal(form.has("scope"), false);
  const claims = JSON.parse(
    Buffer.from(form.get("assertion")!.split(".")[1]!, "base64url").toString(),
  );
  assert.equal(claims.scope, "reports.read reports.write");
  assert.equal(claims.aud, template.audience);
  assert.equal("sub" in claims, false);
  await owner.removeClientSecret(service, t.signal);
});

test("OCC verifies the configured GitHub App before storing or rotating the Client key", async (t) => {
  const gh = await startGitHubFixture(t, { clock: createSystemClock() });
  const { owner, core, controller, instanceId, options } = await signingOwner(gh);
  const admin = createBootstrapAdministratorSeed(
    controller.installation.id,
    "https://identity.example.org",
    { id: "admin" },
  );
  const actor = admin.principal.id;
  const iam = new NativeIAMDriver({
    loadNativeIAMState: async () => createDevelopmentIAMState(admin),
  });
  registerAndSelectDrivers(controller, [iam, owner]);
  const registry = {
    version: 1 as const,
    backendId: "github",
    providerInstanceId: "github-fixture",
    appId: fixtureAppId,
    githubInstallationId: fixtureInstallationId,
    maximumDurationSeconds: 3600,
    repositories: [],
  };
  const githubApp = { registry, repositoryNetworkPolicyCeiling: [] };
  bindGitHubApp(controller, owner, githubApp, options);
  const register = (privateKey: string) =>
    controller.createCredentialClient(actor, {
      kind: "github-app",
      displayName: "Repository App",
      appId: fixtureAppId,
      privateKey,
    });
  await assert.rejects(register(randomUUID()), ScopeViolationError);
  assert.equal(gh.trace.length, 0);
  assert.equal(core.secrets.size, 0);

  const firstKey = gh.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const client = await register(firstKey);
  const rotate = (privateKey: string) =>
    controller.rotateCredentialClient(actor, client.id, { kind: "github-app", privateKey });
  assert.deepEqual(
    gh.trace.map(({ method, target }) => ({ method, target })),
    [{ method: "GET", target: "/app" }],
  );
  assert.equal(gh.issuesOfTokens.length, 0, "App verification must not mint an installation token");
  assert.equal(core.secrets.size, 1);

  // Compare only the fixture-owned private-store digest; assertion output never contains a key.
  const privateDigest = () => {
    const [secret] = core.secrets.values();
    assert.ok(secret?.data);
    const [encoded] = Object.values(secret.data);
    assert.ok(typeof encoded === "string");
    return createHash("sha256").update(encoded).digest("hex");
  };
  const firstDigest = privateDigest();
  const next = sharedRsaKeyPair("github-app-client-replacement");
  const nextKey = next.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  // Even another trusted endpoint that accepts this key must never receive the Client's JWT.
  const other = await startGitHubFixture(t, {
    clock: createSystemClock(),
    keyPair: next,
    tls: gh.tls,
  });
  bindGitHubApp(controller, owner, githubApp, { apiOrigin: other.origin, ca: other.tls.ca });
  await assert.rejects(rotate(nextKey), ScopeViolationError);
  assert.equal(other.trace.length, 0);

  bindGitHubApp(controller, owner, githubApp, { apiOrigin: gh.origin });
  const requestsBeforeUntrusted = gh.trace.length;
  await assert.rejects(rotate(nextKey), ScopeViolationError);
  assert.equal(
    gh.trace.length,
    requestsBeforeUntrusted,
    "an untrusted peer cannot receive the JWT",
  );
  assert.ok(privateDigest() === firstDigest, "failed TLS verification must preserve custody");

  bindGitHubApp(controller, owner, githubApp, options);
  // A valid RSA key for another App must reach GitHub verification and leave current custody intact.
  const requestsBeforeWrongKey = gh.trace.length;
  await assert.rejects(rotate(nextKey), ScopeViolationError);
  assert.equal(gh.trace.length, requestsBeforeWrongKey + 1);
  assert.deepEqual(
    { method: gh.trace.at(-1)?.method, target: gh.trace.at(-1)?.target },
    { method: "GET", target: "/app" },
  );
  assert.ok(
    privateDigest() === firstDigest,
    "an unauthorized signature must preserve the prior key",
  );

  gh.setAppPublicKey(next.publicKey);
  gh.setAppIdentityId(Number(fixtureAppId) + 1);
  await assert.rejects(rotate(nextKey), ScopeViolationError);
  assert.ok(privateDigest() === firstDigest, "a mismatched App must preserve the prior key");

  gh.setAppIdentityId(Number(fixtureAppId));
  await rotate(nextKey);
  assert.ok(privateDigest() !== firstDigest, "rotation replaces the current private reference");
  assert.equal(gh.issuesOfTokens.length, 0);

  // The OAuth resolution operation must never disclose a GitHub App signing key.
  await assert.rejects(
    Reflect.apply(owner.resolveClientSecret, owner, [
      { ...client, tokenServiceInstanceId: instanceId },
      t.signal,
    ]),
    ScopeViolationError,
  );
  await controller.deleteCredentialClient(actor, client.id);
  assert.deepEqual(await controller.cleanupCredentialClients(), []);
  assert.equal(core.secrets.size, 0);
});

async function githubDiscovery(gh: GitHubFixture) {
  const { owner, core, instanceId, options } = await signingOwner(gh);
  const discovery = createGitHubDiscovery(
    createGitHubAppSourceIssuer(options),
    owner.signClientAssertion.bind(owner),
  );
  const client = {
    kind: "github-app" as const,
    id: `ccr_${randomUUID()}`,
    tokenServiceInstanceId: instanceId,
    appId: fixtureAppId,
  };
  return { owner, core, client, discovery };
}

test("GitHub discovery pages with the stored OCC key and distinguishes lost access from an incomplete listing", async (t) => {
  let unsafeLink = false;
  const gh = await startGitHubFixture(t, {
    clock: createSystemClock(),
    discoveryLink: (link) =>
      unsafeLink ? link.replace("/installation/repositories", "/app/installations") : link,
  });
  const { owner, client, core, discovery } = await githubDiscovery(gh);
  const first = gh.installations[0]!;
  for (let i = 2; i <= 21; i++) {
    gh.installations.push({
      ...first,
      id: first.id + i,
      target_id: i,
      account: { ...first.account, id: i, login: `account-${i}` },
    });
  }
  const privateKey = gh.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const preview = await discovery.listGitHubInstallations(
    { appId: fixtureAppId, privateKey },
    t.signal,
  );
  assert.equal(preview.installations.at(-1)?.accountLogin, "account-21");
  assert.equal(core.secrets.size, 0);
  const approved = preview.installations[0]!;
  const saved = { ...client, origin: gh.origin, allowedTokenUrls: [approved.tokenUrl] };
  await owner.registerClientSecret(saved, privateKey, t.signal);
  const checked = gh.trace.length;
  await assert.rejects(
    discovery.listGitHubInstallations({ ...saved, origin: "https://other.invalid" }, t.signal),
    DependencyUnavailableError,
  );
  assert.equal(gh.trace.length, checked, "never sign against a changed GitHub origin");
  const repositories = Array.from({ length: 21 }, (_, i) => ({
    repositoryId: String(i + 1),
    repository: `fixture/repo-${i}`,
  }));
  gh.setRepositories([...repositories, { repositoryId: "55", repository: "fixture/.github" }]);
  const read = () => discovery.listGitHubRepositories(saved, approved, t.signal);
  assert.deepEqual((await read()).repositories, repositories);
  assert.deepEqual(gh.issuesOfTokens[0]?.permissions, { metadata: "read" });
  assert.equal(gh.issuesOfTokens[0]?.repositoryIds, "installation");
  assert.equal(gh.tokenState()[0]?.revoked, true);

  // A bad next link must not turn the first page into evidence of removal.
  unsafeLink = true;
  const start = gh.trace.length;
  await assert.rejects(read, DependencyUnavailableError);
  assert.ok(
    !gh.trace.slice(start).some(({ target }) => target?.startsWith("/app/installations?")),
    "do not send a repository token to the path supplied in the Link header",
  );
  assert.equal(gh.tokenState().at(-1)?.revoked, true);
  unsafeLink = false;

  // The first repository moved to another public account. GitHub can list a
  // replacement for the second while its exact path still resolves to the
  // approved ID. Even a failed revoke can report only the confirmed transfer.
  const moved = repositories[0]!;
  const retained = repositories[1]!;
  const assigned = [moved, retained];
  gh.redirectRepository(moved.repository, moved.repositoryId, {
    id: Number(moved.repositoryId),
    full_name: "elsewhere/project",
    owner: { id: 42, login: "elsewhere", type: "Organization" },
  });
  const replacement = [{ ...retained, repositoryId: "99" }];
  const check = () => discovery.listGitHubRepositories(saved, approved, t.signal, assigned);
  gh.setRepositories(replacement);
  gh.setRepositoriesAfterPage([retained]);
  gh.setRevokeStatus(503);
  await assert.rejects(check, (error) => {
    assert.ok(error instanceof GitHubRepositoryDiscoveryError);
    assert.equal(error.reason, "cleanup");
    assert.deepEqual(error.removed, [moved]);
    return true;
  });
  gh.setRevokeStatus(204);
  gh.setRepositories(replacement);
  assert.deepEqual((await check()).repositories, replacement);
  assert.equal(gh.tokenState().at(-1)?.revoked, true);

  // A redirect alone cannot prove a move if the numeric lookup still reports
  // the reviewed path. Refuse this conflicting view without withdrawing either.
  gh.setRepositories([retained]);
  gh.redirectRepository(moved.repository, moved.repositoryId, {
    id: Number(moved.repositoryId),
    full_name: moved.repository,
    owner: first.account,
  });
  await assert.rejects(check, DependencyUnavailableError);

  const before = gh.issuesOfTokens.length;
  first.permissions.contents = "read";
  await assert.rejects(
    read,
    (error) =>
      error instanceof GitHubInstallationChangedError &&
      error.installation?.permissions.contents === "read",
  );
  gh.installations.shift();
  await assert.rejects(
    read,
    (error) => error instanceof GitHubInstallationChangedError && error.installation === undefined,
  );
  assert.equal(gh.issuesOfTokens.length, before, "changed approvals must stop before minting");
  await owner.removeClientSecret(client, t.signal);
});

test("GitHub discovery revokes rejected and cancelled grants and reports uncertain cleanup", async (t) => {
  const cancel = new AbortController();
  let mode = "broad";
  const gh = await startGitHubFixture(t, {
    clock: createSystemClock(),
    tokenResponse: (packet) =>
      mode === "broad"
        ? { ...packet, permissions: { metadata: "read", contents: "write" } }
        : packet,
    beforeIssueResponse: () => {
      if (mode === "cancel") {
        cancel.abort();
      }
    },
  });
  const { owner, client, discovery } = await githubDiscovery(gh);
  const privateKey = gh.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const preview = await discovery.listGitHubInstallations(
    { appId: fixtureAppId, privateKey },
    t.signal,
  );
  const approved = preview.installations[0]!;
  const saved = { ...client, origin: gh.origin, allowedTokenUrls: [approved.tokenUrl] };
  await owner.registerClientSecret(saved, privateKey, t.signal);
  const read = (signal: AbortSignal) => discovery.listGitHubRepositories(saved, approved, signal);
  await assert.rejects(read(t.signal), DependencyUnavailableError);
  assert.equal(gh.tokenState()[0]?.revoked, true);

  // Abort after GitHub owns the token but before delivery. OCC must still read and revoke it.
  mode = "cancel";
  await assert.rejects(read(cancel.signal), { name: "AbortError" });
  assert.equal(gh.tokenState()[1]?.revoked, true);
  assert.ok(!gh.trace.some(({ target }) => target?.startsWith("/installation/repositories")));

  mode = "normal";
  gh.setRevokeStatus(503);
  await assert.rejects(read(t.signal), { reason: "cleanup", removed: [] });
  assert.equal(gh.tokenState()[2]?.revoked, false);
  await owner.removeClientSecret(client, t.signal);
});
