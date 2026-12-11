import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ActivationPendingError,
  InMemoryPlatformState,
  ResourceStateConflictError,
} from "../../packages/occ/src/index.ts";
import { driverOperation } from "../../packages/occ/src/driver-operation.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { requestFailure } from "../../apps/controller/src/http/errors.ts";
import { OpenShellTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/openshell/driver.ts";
import { waitForStockSupervisor } from "../helpers/openshell-stock-supervisor-image.ts";
import {
  createOpenShellBackend,
  ensureOpenShellProviderProfile,
  openShellBearerProfile,
} from "../../apps/controller/src/backends/openshell/backend.ts";
import {
  GrpcOpenShellGatewayClient,
  type OpenShellProviderProfile,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import {
  checkRenewableProfile,
  nativeRefreshStatus,
  refreshDeclaration,
} from "../../apps/controller/src/drivers/token-service/openshell/refresh.ts";
import { grpc, loader, openShellService, type Grpc } from "../helpers/openshell-grpc-sdk.ts";
import { bindWireServer } from "./openshell-gateway-wire-fixture.ts";

type Wire = Record<string, unknown>;

test("reconciles a Workspace provider profile without replaying a failed write", async (t) => {
  const workspace = "profile-reconcile";
  const profile: Omit<OpenShellProviderProfile, "annotations"> = {
    id: "oce-source-profile",
    displayName: "Original profile",
    category: "PROVIDER_PROFILE_CATEGORY_OTHER",
    credentials: [],
    endpoints: [{ host: "tools.example.test", port: 443, protocol: "rest" }],
    binaries: ["/usr/bin/curl"],
    inferenceCapable: false,
  };
  const calls: string[] = [];
  let stored: Record<string, unknown> | undefined;
  let update: "success" | "matching" | "foreign" = "success";
  function profileFrom(value: unknown): Record<string, unknown> {
    assert.ok(value && typeof value === "object" && "profile" in value);
    assert.ok(value.profile && typeof value.profile === "object");
    return { ...value.profile };
  }
  function checkWorkspace(request: Record<string, unknown>) {
    const scope = request.workspace_scope;
    assert.ok(scope && typeof scope === "object" && "workspace" in scope);
    assert.equal(scope.workspace, workspace);
  }
  const methods: Record<string, (request: Wire) => Wire | undefined> = {
    GetProviderProfile(request) {
      checkWorkspace(request);
      assert.equal(request.id, profile.id);
      calls.push("read");
      return stored && { profile: stored };
    },
    ImportProviderProfiles(request) {
      checkWorkspace(request);
      assert.ok(Array.isArray(request.profiles) && request.profiles.length === 1);
      const incoming = profileFrom(request.profiles[0]);
      assert.equal(incoming.id, profile.id);
      calls.push("import");
      stored = { ...incoming, resource_version: "7" };
      return { imported: true };
    },
    UpdateProviderProfiles(request) {
      checkWorkspace(request);
      assert.equal(request.id, profile.id);
      const incoming = profileFrom(request.profile);
      assert.equal(incoming.id, profile.id);
      assert.equal(request.expected_resource_version, stored?.resource_version);
      const version = String(request.expected_resource_version);
      calls.push("update:" + version);
      if (update !== "foreign") {
        stored = { ...incoming, resource_version: String(Number(version) + 1) };
      }
      return { updated: update === "success" };
    },
  };
  const client = await profileClient(t, methods);
  const signal = AbortSignal.timeout(10_000);
  const reconcile = (displayName: string) =>
    ensureOpenShellProviderProfile(client, workspace, { ...profile, displayName }, signal);

  await reconcile("Original profile");
  assert.deepEqual(calls.splice(0), ["read", "import"]);
  await reconcile("Original profile");
  assert.deepEqual(calls.splice(0), ["read"]);

  await reconcile("Updated profile");
  assert.deepEqual(calls.splice(0), ["read", "update:7"]);

  update = "matching";
  await reconcile("Concurrent matching profile");
  assert.deepEqual(calls.splice(0), ["read", "update:8", "read"]);

  update = "foreign";
  await assert.rejects(reconcile("Unapplied profile"), /UpdateProviderProfiles did not update/);
  assert.deepEqual(calls.splice(0), ["read", "update:9", "read"]);
  assert.equal(stored?.display_name, "Concurrent matching profile");
});

async function profileClient(
  t: TestContext,
  methods: Record<string, (request: Wire) => Wire | undefined>,
) {
  const proto = new URL(
    "../../apps/controller/src/backends/openshell/proto/gateway.proto",
    import.meta.url,
  );
  const service = openShellService(
    grpc.loadPackageDefinition(
      loader.loadSync(fileURLToPath(proto), {
        keepCase: true,
        longs: String,
        enums: String,
        defaults: false,
        oneofs: true,
      }),
    ),
  );
  const server = new grpc.Server();
  server.addService(
    service,
    Object.fromEntries(
      Object.entries(methods).map(([method, handle]) => [
        method,
        (call: { request: Wire }, done: Grpc.sendUnaryData<Wire>) => {
          try {
            const reply = handle(call.request);
            done(reply ? null : { code: grpc.status.NOT_FOUND }, reply);
          } catch (error) {
            done(error as Error);
          }
        },
      ]),
    ),
  );
  const port = await bindWireServer(server);
  const client = new GrpcOpenShellGatewayClient({ endpoint: `127.0.0.1:${port}` });
  t.after(() => {
    client.close();
    server.forceShutdown();
  });
  return client;
}

async function configureClientCredentials(t: TestContext, clientId: string, tokenUrl: string) {
  const provider = "inference-source";
  const identity = { id: "provider-id", name: provider };
  const workspace = "team";
  const credentialKey = "MODEL_ACCESS";
  const strategy = "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_OAUTH2_CLIENT_CREDENTIALS";
  const secret = { client_secret: "workspace-secret-name" };
  const parameters = { client_id: clientId, token_endpoint_auth_method: "client_secret_post" };
  const scopes = ["2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default"];
  let stored: Wire | undefined;
  let statuses: Wire[] | undefined;
  const replies = [strategy, "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_OAUTH2_REFRESH_TOKEN"];
  const client = await profileClient(t, {
    ImportProviderProfiles(request) {
      assert.ok(Array.isArray(request.profiles));
      const incoming = asRecord(asRecord(request.profiles[0])?.profile);
      assert.ok(incoming && Array.isArray(incoming.credentials));
      const refresh = asRecord(asRecord(incoming.credentials[0])?.refresh);
      assert.ok(refresh);
      assert.equal(refresh.token_url, tokenUrl);
      assert.deepEqual(refresh.scopes, scopes);
      assert.partialDeepStrictEqual(refresh.material, [
        { name: "client_secret", required: true, secret: true },
      ]);
      stored = { ...incoming, resource_version: "1" };
      return { imported: true };
    },
    GetProviderProfile() {
      return { profile: stored };
    },
    GetProviderRefreshStatus() {
      if (!statuses) {
        throw Object.assign(new Error("private-diagnostic"), { code: grpc.status.UNAVAILABLE });
      }
      return { credentials: statuses };
    },
    ConfigureProviderRefresh(request) {
      assert.equal(asRecord(request.workspace_scope)?.workspace, workspace);
      assert.equal(request.provider, provider);
      assert.equal(request.credential_key, credentialKey);
      assert.equal(request.strategy, strategy);
      assert.equal(request.expiration_time, undefined);
      assert.deepEqual(request.material, parameters);
      assert.deepEqual(request.material_secrets, secret);
      assert.deepEqual(request.secret_material_keys, ["client_secret"]);
      return {
        status: {
          provider,
          provider_id: identity.id,
          credential_key: credentialKey,
          strategy: replies.shift(),
          status: "configured",
          material_secrets: secret,
        },
      };
    },
  });
  const inputs = { parameters, inlineSecrets: {}, workspaceSecretNames: secret };
  const expected = { strategy, tokenUrl, scopes, inputs } as const;
  const profile = openShellBearerProfile({
    id: provider,
    displayName: "Team model",
    environment: credentialKey,
    annotations: {},
    refresh: refreshDeclaration(expected),
  });
  await client.importProviderProfile(workspace, profile, t.signal);
  const observed = await client.getProviderProfile(workspace, provider, t.signal);
  assert.ok(observed);
  const credential = {
    key: credentialKey,
    strategy,
    clientSecretName: secret.client_secret,
  } as const;
  checkRenewableProfile(observed, credential, expected);
  const configure = () =>
    client.configureProviderRefresh(
      { workspace, provider, credentialKey, strategy, inputs, requestId: randomUUID() },
      t.signal,
    );
  const status = await configure();
  assert.deepEqual(status.workspaceSecretNames, secret);
  // Configuration without an expiry does not confirm a usable token.
  assert.equal(nativeRefreshStatus(status, identity, credential).state, "pending");
  return {
    observed,
    credential,
    expected,
    identity,
    configure,
    client,
    stored,
    workspace,
    setStatuses(replies: Wire[] | undefined) {
      statuses = replies;
    },
  };
}

test("OpenShell preserves client credentials scope and rejects a different renewal grant", async (t) => {
  // Both loopback Gateways use the same Client ID, path and scope. Only the issuer host differs.
  const clientId = randomUUID();
  const tenant = randomUUID();
  const tenantEndpoint = (tenant: string) =>
    `https://login.microsoftonline.com/${tenant}/oauth2/v2.0/token`;
  const entra = await configureClientCredentials(t, clientId, tenantEndpoint(tenant));
  const peer = await configureClientCredentials(
    t,
    clientId,
    `https://issuer.example.test/${tenant}/oauth2/v2.0/token`,
  );
  const { observed, credential, expected, identity, configure } = entra;
  assert.throws(
    () => checkRenewableProfile(peer.observed, credential, expected),
    ResourceStateConflictError,
  );
  assert.throws(
    () => checkRenewableProfile(observed, peer.credential, peer.expected),
    ResourceStateConflictError,
  );
  // The same host and scope are insufficient if the tenant changes.
  assert.throws(
    () =>
      checkRenewableProfile(observed, credential, {
        ...expected,
        tokenUrl: tenantEndpoint(randomUUID()),
      }),
    ResourceStateConflictError,
  );
  assert.throws(
    () => checkRenewableProfile(observed, credential, { ...expected, scopes: ["other"] }),
    /no longer matches/,
  );
  // The Provider and key still match when the Gateway reports a different OAuth grant.
  const mismatched = await configure();
  assert.throws(
    () => nativeRefreshStatus(mismatched, identity, credential),
    ResourceStateConflictError,
  );
});

test("OpenShell requires a completed mint before using an application credential", async (t) => {
  const { observed, expected, identity, credential, client, stored, workspace, setStatuses } =
    await configureClientCredentials(t, randomUUID(), "https://issuer.example.test/token");
  const provider = identity.name;
  const { key: credentialKey, strategy } = credential;
  const secret = expected.inputs.workspaceSecretNames;
  const seconds = Math.floor(Date.now() / 1000);
  const minted = {
    provider,
    provider_id: identity.id,
    credential_key: credentialKey,
    strategy,
    status: "refreshed",
    material_secrets: secret,
    expiration_time: { seconds: seconds + 600 },
    last_refresh_time: { seconds },
  };
  setStatuses([minted]);
  const read = async () =>
    nativeRefreshStatus(
      await client.getProviderRefreshStatus(workspace, provider, credentialKey, t.signal),
      identity,
      credential,
    );
  assert.equal((await read()).state, "ready");
  for (const changed of [
    { status: "configured" },
    { status: "refresh_committing" },
    { last_refresh_time: undefined },
    { last_refresh_time: { seconds: seconds + 60 } },
    { expiration_time: undefined },
    { expiration_time: { seconds } },
    { expiration_time: { seconds: seconds + 3601 } },
    { failure_code: "private-diagnostic" },
    { last_error_time: { seconds } },
    { recovery_action: 99 },
  ]) {
    setStatuses([{ ...minted, ...changed }]);
    const status = await read();
    assert.notEqual(status.state, "ready", JSON.stringify(changed));
    assert.notEqual(status.recoveryAction, "reauthorize");
    assert.doesNotMatch(JSON.stringify(status), /private-diagnostic|workspace-secret-name/);
  }
  setStatuses([{ ...minted, status: "reauthorization_required", recovery_action: 2 }]);
  assert.partialDeepStrictEqual(await read(), {
    state: "failed",
    recoveryAction: "fix_configuration",
  });
  for (const material_secrets of [{}, { client_secret: "other" }, { ...secret, extra: "other" }]) {
    setStatuses([{ ...minted, material_secrets }]);
    await assert.rejects(read(), ResourceStateConflictError);
  }
  setStatuses(undefined);
  await assert.rejects(read(), {
    message: /^OpenShell GetProviderRefreshStatus failed with gRPC status 14\.$/,
  });
  setStatuses([]);
  await assert.rejects(read(), ResourceStateConflictError);
  setStatuses([{ ...minted, expiration_time: { seconds: seconds + 1200 } }]);
  assert.equal(Date.parse((await read()).expiresAt ?? ""), (seconds + 1200) * 1000);
  assert.equal((await read()).state, "ready");

  // The profile lists material names and flags, never parameter values.
  assert.throws(() => checkRenewableProfile(observed, credential), ResourceStateConflictError);
  assert.throws(
    () =>
      checkRenewableProfile(observed, { ...credential, clientSecretName: "different" }, expected),
    ResourceStateConflictError,
  );
  assert.ok(stored && Array.isArray(stored.credentials));
  const refresh = asRecord(asRecord(stored.credentials[0])?.refresh);
  assert.ok(refresh && Array.isArray(refresh.material));
  const material = refresh.material;
  for (const changed of [
    [],
    material.map((entry) => ({ ...entry, secret: false })),
    [...material, { name: "audience", required: true }],
  ]) {
    refresh.material = changed;
    const altered = await client.getProviderProfile(workspace, provider, t.signal);
    assert.ok(altered);
    assert.throws(
      () => checkRenewableProfile(altered, credential, expected),
      ResourceStateConflictError,
    );
  }
  refresh.material = material;
  const github = "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_GITHUB_APP_INSTALLATION";
  for (const [status, state] of [
    ["configured", "pending"],
    ["refreshed", "ready"],
  ]) {
    setStatuses([{ ...minted, status, strategy: github }]);
    const observed = await client.getProviderRefreshStatus(
      workspace,
      provider,
      credentialKey,
      t.signal,
    );
    assert.equal(
      nativeRefreshStatus(observed, identity, { key: credentialKey, strategy: github }).state,
      state,
    );
  }
});

test("OpenShell TokenService refuses a different grant during Source enrollment, rotation and delivery", async (t) => {
  const state = new InMemoryPlatformState();
  const storeIdentity = randomUUID();
  const workspaceId = randomUUID();
  const createdAt = new Date().toISOString();
  const namespace = {
    id: "ns_" + randomUUID(),
    name: "renewal",
    status: "ready",
    createdAt,
  } as const;
  const driverId = "openshell";
  const instance = await state.transact(async (tx) => {
    await tx.installations.createInstallation({
      id: "ins_" + randomUUID(),
      name: "test",
      createdAt,
    });
    await tx.namespaces.createNamespace(namespace);
    return tx.installations.selectTokenServiceInstance({
      id: randomUUID(),
      driverId,
      storeIdentity,
    });
  });
  const expected = "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_OAUTH2_REFRESH_TOKEN";
  const other = "PROVIDER_CREDENTIAL_REFRESH_STRATEGY_OAUTH2_CLIENT_CREDENTIALS";
  const profiles = new Map<string, Wire>();
  const providers = new Map<string, Wire>();
  let strategy: string | undefined = other;
  const expires = Math.floor(Date.now() / 1000) + 3600;
  const future = { seconds: expires, nanos: 123_456_789 };
  let expiration: Wire | undefined = future;
  let exportedExpiration: Wire | undefined = future;
  const value = randomUUID();
  let onStatus: (() => void) | undefined;
  let secretName: string | undefined;
  let replies: Wire[] = [{}];
  function refresh(request: Wire) {
    const provider = providers.get(String(request.provider));
    assert.ok(provider);
    return {
      provider: request.provider,
      provider_id: asRecord(provider.metadata)?.id,
      credential_key: request.credential_key,
      strategy,
      status: "refreshed",
      expiration_time: expiration,
      material_secrets: secretName ? { client_secret: secretName } : {},
    };
  }
  const client = await profileClient(t, {
    GetGatewayInfo: () => ({
      extensions: [
        {
          kind: 2,
          configured_name: "openshell-driver-db-credstore",
          implementation_name: "openshell/openshell-driver-db-credstore",
        },
      ],
    }),
    GetWorkspace({ name }) {
      const labels = {
        "app.kubernetes.io/managed-by": "openclaw-enterprise",
        "openclaw.dev/namespace-id": namespace.id,
      };
      return {
        workspace: {
          metadata: { name, id: name === "default" ? storeIdentity : workspaceId, labels },
          status: { phase: 1 },
        },
      };
    },
    ListWorkspaceMembers: () => ({}),
    ImportProviderProfiles({ profiles: items }) {
      assert.ok(Array.isArray(items));
      const profile = asRecord(items[0].profile);
      assert.ok(profile && typeof profile.id === "string");
      profiles.set(profile.id, { ...profile, resource_version: "1" });
      return { imported: true };
    },
    GetProviderProfile: ({ id }) => ({ profile: profiles.get(String(id)) }),
    CreateProvider(request) {
      const input = asRecord(request.provider);
      const metadata = asRecord(input?.metadata);
      assert.ok(metadata && typeof metadata.name === "string");
      const provider = {
        type: input?.type,
        profile_workspace: input?.profile_workspace,
        metadata: {
          ...metadata,
          id: randomUUID(),
          workspace: namespace.name,
          resource_version: "1",
        },
      };
      providers.set(metadata.name, provider);
      return { provider };
    },
    GetProvider: ({ name }) => ({ provider: providers.get(String(name)) }),
    ConfigureProviderRefresh(request) {
      assert.equal(request.strategy, expected);
      if (!strategy) {
        throw new Error("Synthetic Gateway outage");
      }
      return { status: refresh(request) };
    },
    RotateProviderCredential: (request) => ({ status: refresh(request) }),
    GetProviderRefreshStatus(request) {
      onStatus?.();
      return { credentials: replies.map((reply) => ({ ...refresh(request), ...reply })) };
    },
    GetProviderCredentials({ credential_keys }) {
      assert.ok(Array.isArray(credential_keys) && credential_keys.length === 1);
      return {
        credentials: { [credential_keys[0]]: { value, expiration_time: exportedExpiration } },
      };
    },
  });
  const backend = createOpenShellBackend(
    {
      id: "gateway",
      type: "openshell",
      configuration: { serviceName: "gateway" },
      drivers: { token_service: driverId },
    },
    { gatewayClient: client },
  );
  const owner = new OpenShellTokenServiceDriver({
    driverId,
    backend,
    state,
    storeIdentity,
    tokenServiceInstanceId: instance.id,
    resolveNamespace: async (ns) => ns,
  });
  const enroll = (name: string) =>
    owner.createSource(
      {
        name,
        namespaceId: namespace.id,
        type: "oauth2-refresh-token",
        consent: {
          kind: "builtin_codex",
          ownerPrincipalId: "prn_" + randomUUID(),
          account: { accountId: "account", planType: "plus", isFedramp: false },
        },
        grant: {
          accessToken: randomUUID(),
          refreshToken: randomUUID(),
          expiresAt: new Date(expires * 1000).toISOString(),
          requestedScopes: [],
          grantedScopes: [],
        },
      },
      t.signal,
    );
  // Exercise the public error mapping on both sides of the Driver boundary.
  async function expectFailure(name: string, status: number, code: string) {
    await assert.rejects(
      driverOperation(() => enroll(name), "TokenService"),
      (error: unknown) => {
        const failure = requestFailure(error);
        assert.equal(failure.status, status);
        assert.equal(failure.code, code);
        return true;
      },
    );
  }
  await expectFailure("Wrong grant", 409, "RESOURCE_CONFLICT");
  strategy = undefined;
  await expectFailure("Unavailable Gateway", 503, "DEPENDENCY_UNAVAILABLE");
  // A public Client must have no Secret, even when the grant and expiration match.
  strategy = expected;
  secretName = "unexpected-client-secret";
  await expectFailure("Wrong Client", 409, "RESOURCE_CONFLICT");
  secretName = undefined;
  const pending = await state.read((view) =>
    view.credentialSources.listCredentialSources(namespace.id),
  );
  assert.deepEqual(
    pending.map((source) => source.state),
    ["registering", "registering", "registering"],
  );

  const source = await enroll("Valid grant");
  // Publish only the confirmed registration, as the consent transaction would.
  await state.transact((tx) =>
    tx.credentialSources.markCredentialSourceReady(namespace.id, source.id),
  );
  const handle = {
    sourceRef: { kind: "credential_source", namespaceId: namespace.id, id: source.id },
    tokenServiceInstanceId: instance.id,
  } as const;
  const operation = await owner.forceRefresh(handle, t.signal);
  assert.equal((await owner.getRefreshStatus(operation, t.signal)).state, "ready");
  const provider = await owner.resolveNativeProvider(handle, t.signal);
  await t.test(
    "operator reads require a future expiration on the renewable value itself",
    async () => {
      const exported = await owner.resolveCredential(handle, t.signal);
      assert.equal(exported.credential, value);
      assert.equal(
        exported.expiresAt,
        new Date(expires * 1000).toISOString().replace(".000Z", ".123456789Z"),
      );
      exportedExpiration = undefined;
      await assert.rejects(owner.resolveCredential(handle, t.signal), ResourceStateConflictError);
    },
  );
  await t.test("operator reads still allow a static credential without an expiration", async () => {
    exportedExpiration = undefined;
    const key = await owner.createSource(
      {
        namespaceId: namespace.id,
        name: "Static",
        type: "static",
        config: {},
        lifecycleConfig: { settings: {} },
        secret: value,
      },
      t.signal,
    );
    const exported = await owner.resolveCredential(
      { ...handle, sourceRef: { ...handle.sourceRef, id: key.id } },
      t.signal,
    );
    assert.equal(exported.credential, value);
    assert.equal(exported.expiresAt, undefined);
  });
  await t.test("the value can expire during the final ownership check", async (t) => {
    const deadline = Math.ceil(Date.now() / 1000) * 1000;
    exportedExpiration = { seconds: deadline / 1000 };
    let now = deadline - 1;
    t.mock.method(Date, "now", () => now);
    let reads = 0;
    onStatus = () => {
      if (++reads === 2) {
        now = deadline;
      }
    };
    t.after(() => {
      onStatus = undefined;
    });
    await assert.rejects(owner.resolveCredential(handle, t.signal), ResourceStateConflictError);
  });
  await t.test("failed delegated renewal blocks new use despite a future expiry", async () => {
    replies = [{ status: "configured" }];
    assert.equal((await owner.resolveNativeProvider(handle, t.signal)).id, provider.id);
    replies = [{ status: "configured", failure_code: "private-diagnostic" }];
    const status = await owner.getRefreshStatus(operation, t.signal);
    assert.equal(status.state, "failed");
    assert.doesNotMatch(JSON.stringify(status), /private-diagnostic/);
    await assert.rejects(owner.resolveNativeProvider(handle, t.signal), ActivationPendingError);
  });
  await t.test("ambiguous renewal blocks new use but allows withdrawal", async () => {
    replies = [{}, { status: "deleting" }];
    await assert.rejects(
      owner.resolveNativeProvider(handle, t.signal),
      /ambiguous credential refresh status/,
    );
    assert.equal(
      (await owner.resolveNativeProvider(handle, t.signal, "withdrawal")).id,
      provider.id,
    );
  });
  replies = [{}];
  assert.equal((await owner.resolveNativeProvider(handle, t.signal)).id, provider.id);
  // A missing, past or malformed status expiry blocks delivery but still allows withdrawal.
  for (const invalidExpiry of [
    undefined,
    { seconds: Math.floor(Date.now() / 1000) - 60 },
    { seconds: expires, nanos: 1_000_000_000 },
    { seconds: 253_402_300_800 }, // Year 10000 exceeds protobuf Timestamp.
  ]) {
    expiration = invalidExpiry;
    assert.equal((await owner.getRefreshStatus(operation, t.signal)).state, "pending");
    await assert.rejects(owner.resolveNativeProvider(handle, t.signal), ActivationPendingError);
    assert.equal(
      (await owner.resolveNativeProvider(handle, t.signal, "withdrawal")).id,
      provider.id,
    );
  }
  expiration = future;
  // Only the returned strategy changes. The Provider, key and future expiration still match.
  strategy = other;
  await assert.rejects(owner.forceRefresh(handle, t.signal), ResourceStateConflictError);
  await assert.rejects(owner.getRefreshStatus(operation, t.signal), ResourceStateConflictError);
  await assert.rejects(owner.resolveNativeProvider(handle, t.signal), ResourceStateConflictError);
  assert.equal((await owner.resolveNativeProvider(handle, t.signal, "withdrawal")).id, provider.id);
});

test("stock Supervisor readiness pins the Pod and its container", async (t) => {
  const digest = "sha256:" + "a".repeat(64);
  const configDigest = "sha256:" + "b".repeat(64);
  const otherDigest = "sha256:" + "c".repeat(64);
  const expected = {
    sandboxId: "sandbox",
    sandboxUid: "sandbox-uid",
    image: `registry.example/supervisor@${digest}`,
    digests: [digest, configDigest],
  };
  const pod = {
    metadata: {
      uid: "pod-uid",
      name: "supervisor",
      labels: {
        "openshell.ai/boundary-role": "supervisor",
        "openshell.ai/boundary-pair": "pair",
      },
      annotations: { "openshell.ai/sandbox-id": expected.sandboxId },
      ownerReferences: [{ kind: "Sandbox", uid: expected.sandboxUid }],
    },
    spec: { containers: [{ name: "supervisor", image: expected.image }] },
  };
  const running = {
    name: "supervisor",
    ready: true,
    imageID: `containerd://${configDigest}`,
    containerID: "containerd://owned",
    state: { running: {} },
  };
  const ready = { ...pod, status: { phase: "Running", containerStatuses: [running] } };
  const pending = {
    ...pod,
    status: {
      phase: "Pending",
      containerStatuses: [
        { name: "supervisor", ready: false, state: { waiting: { reason: "ContainerCreating" } } },
      ],
    },
  };
  const noRead = async () =>
    assert.fail("must check the initial identity and image before reading");
  await t.test("waits for the selected container's ready status and runtime digest", async (t) => {
    let reads = 0;
    const readPod = async (signal: AbortSignal) => {
      assert.equal(signal.aborted, false);
      reads++;
      return ready;
    };
    assert.deepEqual(await waitForStockSupervisor(pending, readPod, expected, t.signal), running);
    assert.equal(reads, 1);
    assert.deepEqual(await waitForStockSupervisor(ready, noRead, expected, t.signal), running);
  });
  await t.test("rejects a wrong requested or resolved image before readiness", async (t) => {
    await assert.rejects(
      waitForStockSupervisor(
        { ...pending, spec: { containers: [{ name: "supervisor", image: "other" }] } },
        noRead,
        expected,
        t.signal,
      ),
      /must select the verified stock image/,
    );
    const wrongImage = {
      ...ready,
      status: {
        ...ready.status,
        containerStatuses: [{ ...running, ready: false, imageID: otherDigest }],
      },
    };
    await assert.rejects(
      waitForStockSupervisor(wrongImage, noRead, expected, t.signal),
      /running supervisor image must match/,
    );
  });
  await t.test("refuses a replaced Pod or restarted container during the wait", async (t) => {
    await assert.rejects(
      waitForStockSupervisor(
        pending,
        async () => ({ ...ready, metadata: { ...pod.metadata, uid: "replacement" } }),
        expected,
        t.signal,
      ),
      /supervisor Pod UID changed/,
    );
    const starting = {
      ...ready,
      status: { ...ready.status, containerStatuses: [{ ...running, ready: false }] },
    };
    const replacement = {
      ...ready,
      status: {
        ...ready.status,
        containerStatuses: [{ ...running, containerID: "containerd://replacement" }],
      },
    };
    await assert.rejects(
      waitForStockSupervisor(starting, async () => replacement, expected, t.signal),
      /supervisor container identity changed/,
    );
  });
  await t.test("reports the last waiting reason when startup does not finish", async (t) => {
    await assert.rejects(
      waitForStockSupervisor(pending, noRead, expected, t.signal, 25),
      /did not become ready within 25 ms \(phase=Pending, reason=ContainerCreating/,
    );
    const cancellation = new Error("cancelled fixture");
    await assert.rejects(
      waitForStockSupervisor(pending, noRead, expected, AbortSignal.abort(cancellation)),
      (error) => error === cancellation,
    );
  });
});
