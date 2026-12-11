import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test, { type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";
import pg from "pg";

import { OpenClawController } from "../../packages/occ/src/index.ts";
import { OpenShellCredentialProxyDriver } from "../../apps/controller/src/drivers/credential-proxy/openshell/driver.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import { createControllerWorker } from "../../apps/controller/src/worker.ts";
import type {
  AgentRevision,
  ComputeRevisionContext,
  TokenServiceDriver,
} from "../../packages/contracts/src/index.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { modelAdmission } from "./sandbox-driver-installation-fixture.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { callbackGate } from "../helpers/wait-for.ts";
import { stagedCredentialWork } from "./staged-credential-binding-fixture.ts";
import { verifyPendingInference } from "../conformance/platform-state-credential-source-contract.ts";
import { createPostgresControllerAuth } from "../helpers/password-hasher.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { databaseUrl, requiresPostgres } from "../helpers/postgres-database.mjs";
import { signedInHeaders } from "../helpers/production-sign-in.mjs";

const type = "oauth2-client-credentials";
const scope = "2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default";
const origin = "https://console.oce.localhost";

function controlledTokenService(t: TestContext) {
  // Enrollment uses real State and IAM. Each Driver dispatch represents an external
  // write, even if its reply is lost or belongs to another request.
  const place = {
    backendId: "fixture",
    storeIdentity: randomUUID(),
    workspace: "team",
    workspaceId: randomUUID(),
  };
  const effects: string[] = [];
  const secret = randomUUID();
  const privateValues: string[] = [secret, place.storeIdentity, place.workspaceId];
  type Owner = NonNullable<TokenServiceDriver["inferenceEnrollment"]>;
  type ProviderReply = Awaited<ReturnType<Owner["createEmptyProvider"]>>;
  type ExchangeOwner = NonNullable<Owner["exchange"]>;
  type Proof = NonNullable<Awaited<ReturnType<ExchangeOwner["current"]>>>;
  let proof: Proof | undefined;
  let registration: Proof["client"] | undefined;
  const exchange: ExchangeOwner = {
    maxLifetimeSeconds: 3600,
    skewSeconds: 30,
    async current() {
      if (fault === "lost-status") {
        throw new Error(secret);
      }
      if (fault === "move-after-proof") {
        fault = "moved";
      }
      return proof;
    },
  };
  const originals = new Map<string, ProviderReply>();
  let fault: string | undefined;
  const forbidden = t.mock.fn(async () => {
    throw new Error("Unexpected Token Service operation");
  });
  const driver: TokenServiceDriver = {
    id: "inference-enrollment",
    implementation: "fixture",
    capability: "token_service",
    clientScopes: { [type]: ["namespace"] },
    prepareClientSecret: async () => ({
      workspaceId: place.workspaceId,
      workspace: place.workspace,
    }),
    registerClientSecret: async () => ({
      workspaceId: place.workspaceId,
      secretId: randomUUID(),
    }),
    recoverClientSecret: forbidden,
    removeClientSecret: forbidden,
    updateClientSecret: forbidden,
    resolveClientSecret: forbidden,
    createSource: forbidden,
    updateSource: forbidden,
    removeSource: forbidden,
    resolveCredential: forbidden,
    forceRefresh: forbidden,
    getRefreshStatus: forbidden,
    inferenceEnrollment: {
      async placement(namespace, grant, _signal, client) {
        registration = client;
        assert.equal(client.id, grant.credentialClientId);
        assert.equal(namespace.id, grant.namespaceId);
        assert.equal(client.registrationRef?.workspaceId, place.workspaceId);
        assert.equal(client.backendRef?.workspaceId, place.workspaceId);
        if (fault === "wrong-store") {
          return { ...place, storeIdentity: randomUUID() };
        }
        if (fault === "unsupported") {
          return undefined;
        }
        return fault === "moved" ? { ...place, workspaceId: randomUUID() } : place;
      },
      async importProfile(source) {
        effects.push("profile");
        const profileName = "profile-" + randomUUID();
        privateValues.push(
          profileName,
          source.enrollment.profileRequestId,
          source.enrollment.providerRequestId,
        );
        if (fault === "lost-profile") {
          throw new Error(secret);
        }
        if (fault === "interrupt") {
          fault = "moved";
        }
        return {
          ...place,
          profileName,
          profileVersion: "1",
          sourceId: fault === "wrong-source" ? "cs_" + randomUUID() : source.id,
          requestId: fault === "wrong-request" ? randomUUID() : source.enrollment.profileRequestId,
        };
      },
      async createEmptyProvider(source) {
        effects.push("provider");
        const providerId = randomUUID();
        privateValues.push(providerId);
        assert.ok(source.enrollment.profile);
        const receipt = {
          ...place,
          ...source.enrollment.profile,
          providerId,
          providerVersion: "1",
          sourceId: source.id,
          requestId: source.enrollment.providerRequestId,
          ...(fault === "wrong-workspace" && { workspaceId: randomUUID() }),
          ...(fault === "wrong-profile" && { profileVersion: "2" }),
        };
        if (fault === "lost-provider") {
          originals.set(receipt.requestId, receipt);
          throw new Error(secret);
        }
        return receipt;
      },
      async lookupCreation(source, part) {
        const original = originals.get(source.enrollment.providerRequestId);
        if (part !== "provider" || !original) {
          return undefined;
        }
        if (fault === "foreign-receipt") {
          return { ...original, requestId: randomUUID() };
        }
        return fault === "receipt-available" ? original : undefined;
      },
    },
  };

  return {
    driver,
    place,
    privateValues,
    secret,
    effects,
    forbidden,
    registration() {
      assert.ok(registration);
      return registration;
    },
    setProof(value: Proof | undefined) {
      assert.ok(driver.inferenceEnrollment);
      Object.assign(driver.inferenceEnrollment, { exchange });
      proof = value;
    },
    setFault(mode: string | undefined) {
      fault = mode;
    },
  };
}

test(
  "inference enrollment requires original creation receipts and a current exchange before readiness",
  requiresPostgres,
  async (t) => {
    const authSecret = randomUUID();
    let now: number | undefined;
    const { adminAccount, app, controller, createApp, inject, pool, principal, state } =
      await createPostgresAgentApp(t, {
        label: "inference-enrollment",
        authSecret,
        appOptions: { publicOrigin: origin },
        controllerOptions: { now: () => new Date(now ?? Date.now()) },
      });
    async function namespace() {
      const created = await inject("POST", "/namespaces", { name: "Team " + randomUUID() });
      assert.equal(created.statusCode, 201, created.body);
      const id: string = created.json().data.id;
      await controller.handleNamespaceLifecycle(principal.id, id, "ready");
      return id;
    }
    const namespaceId = await namespace();
    const other = await namespace();
    const url = `/namespaces/${namespaceId}/credential-sources`;
    const foreign = `/namespaces/${other}/credential-sources`;

    const {
      driver,
      place,
      privateValues,
      secret,
      effects,
      forbidden,
      setFault,
      registration,
      setProof,
    } = controlledTokenService(t);
    const instanceId = await controller.activateTokenServiceInstance(
      driver.id,
      place.storeIdentity,
    );
    controller.registerDriver(driver);
    controller.selectDriver("token_service", driver.id);

    const client = await inject("POST", "/credential-clients", {
      kind: type,
      displayName: "Inference",
      namespaceId,
      clientId: randomUUID(),
      clientSecret: secret,
      issuerProfile: { kind: "entra-public-cloud", tenantId: randomUUID() },
    });
    assert.equal(client.statusCode, 201, client.body);
    const clientId: string = client.json().data.id;
    const template = await inject("POST", "/connection-templates", {
      mode: "inference",
      displayName: "Team inference",
      namespaceId,
      credentialClientId: clientId,
      scope,
      destinations: [
        {
          host: "adb-123.456.azuredatabricks.net",
          method: "POST",
          port: 443,
          path: "/ai-gateway/codex/v1/responses",
        },
      ],
    });
    assert.equal(template.statusCode, 201, template.body);
    const connectionTemplateId: string = template.json().data.id;
    const request = {
      type,
      clientId,
      connectionTemplateId,
      templateVersion: 1,
      scope,
      name: "inference",
    };
    function check(response: { statusCode: number; body: string }, status: number) {
      for (const value of privateValues) {
        assert.ok(!response.body.includes(value), "private Token Service data in API response");
      }
      assert.equal(response.statusCode, status, response.body);
    }

    // Creation rights in the Namespace alone cannot approve an unattended identity.
    const member = { email: `creator-${randomUUID()}@example.test`, password: randomUUID() };
    const auth = await createPostgresControllerAuth({
      mode: "development",
      installationId: controller.installation.id,
      baseURL: origin,
      agentDomain: "agents.oce.localhost",
      secret: authSecret,
      pool,
    });
    const account = await auth.createAccount({ ...member, name: "Source creator" });
    const seed = auth.principalSeed(account, { grant: "none" });
    await state.appendNativeIAMPrincipal(seed);
    const roleId = "role-" + randomUUID();
    await pool.query("INSERT INTO occ.iam_roles (id,name,permissions) VALUES ($1,$2,$3::jsonb)", [
      roleId,
      "Enroll Sources",
      JSON.stringify([{ action: "create", resourceKind: "credential_source" }]),
    ]);
    await pool.query(
      "INSERT INTO occ.iam_access_bindings (id,namespace_id,identity_subject_id,role_id) VALUES ($1,$2,$3,$4)",
      ["binding-" + randomUUID(), namespaceId, seed.principal.id, roleId],
    );
    const permission = await controller.selectedDriver("iam").authorize({
      principalId: seed.principal.id,
      action: "create",
      resource: { kind: "credential_source", namespaceId, id: namespaceId },
    });
    assert.equal(permission.allowed, true);
    const headers = await signedInHeaders(app, origin, member);
    check(await app.inject({ method: "POST", url, headers, payload: request }), 403);
    check(await inject("POST", foreign, request), 409);
    check(await inject("POST", url, { ...request, templateVersion: 2 }), 409);
    check(await inject("POST", url, { ...request, scope: "different/.default" }), 409);
    for (const extra of [
      { secret },
      { tokenUrl: "https://other.example.test/token" },
      { config: { model: "override" } },
      { enrollment: { profileDispatched: true } },
    ]) {
      check(await inject("POST", url, { ...request, ...extra }), 400);
    }
    for (const failure of ["unsupported", "wrong-store"]) {
      setFault(failure);
      check(await inject("POST", url, request), 503);
    }
    for (const path of [url, foreign]) {
      const empty = await inject("GET", path);
      check(empty, 200);
      assert.deepEqual(empty.json().data, []);
    }
    assert.deepEqual(effects, []);

    async function pending(name: string, reason: string) {
      const saved = await state.read((view) =>
        view.credentialSources.listCredentialSources(namespaceId),
      );
      const matches = saved.filter((source) => source.name === name);
      assert.equal(matches.length, 1);
      const [source] = matches;
      assert.ok(source?.type === type);
      assert.equal(source.state, "registering");
      assert.equal(source.backendRef, undefined);
      assert.ok(!JSON.stringify(source).includes(secret));
      const { id, createdAt } = source;
      const metadata = {
        id,
        createdAt,
        name,
        type,
        namespaceId,
        state: "registering",
        clientId,
        connectionTemplateId,
        templateVersion: 1,
        ref: { kind: "credential_source", id, namespaceId },
        status: { state: "pending", reason },
      };
      const path = url + "/" + id;
      const read = await inject("GET", path);
      check(read, 200);
      assert.deepEqual(read.json().data, metadata);
      const list = await inject("GET", url);
      check(list, 200);
      assert.deepEqual(
        list.json().data.filter((row: { name: string }) => row.name === name),
        [metadata],
      );
      return { path, source, metadata };
    }

    // The original profile reply was confirmed. A new workspace with the same
    // name cannot receive the next write. Restoring placement permits only that
    // still-undispatched step, on the same immutable Source.
    setFault("interrupt");
    check(await inject("POST", url, request), 409);
    const interrupted = await pending(request.name, "provider_pending");
    assert.equal(interrupted.source.enrollment.providerDispatched, false);
    check(await inject("POST", url, request), 409);
    assert.deepEqual(effects, ["profile"]);
    setFault(undefined);
    const resumed = await inject("POST", url, request);
    check(resumed, 202);
    const enrolled = await pending(request.name, "activation_pending");
    assert.equal(enrolled.source.id, interrupted.source.id);
    assert.deepEqual(enrolled.source.enrollment.profile, interrupted.source.enrollment.profile);
    assert.ok(enrolled.source.enrollment.provider);
    assert.deepEqual(resumed.json().data, enrolled.metadata);
    const replay = await inject("POST", url, request);
    check(replay, 202);
    assert.deepEqual(replay.json().data, enrolled.metadata);
    check(await inject("GET", foreign + "/" + enrolled.source.id), 404);
    check(await inject("PATCH", enrolled.path, { secret }), 409);
    check(await inject("POST", enrolled.path + "/rotate"), 409);
    check(await inject("DELETE", enrolled.path), 409);
    assert.deepEqual(effects, ["profile", "provider"]);

    const secondSession = await signedInHeaders(app, origin, adminAccount);
    // Native writes may succeed before transport fails. A plausible receipt for
    // another request or profile version must leave the same uncertainty.
    for (const [failure, code, phase] of [
      ["lost-profile", 503, "profile"],
      ["wrong-request", 409, "profile"],
      ["wrong-source", 409, "profile"],
      ["lost-provider", 503, "provider"],
      ["wrong-profile", 409, "provider"],
      ["wrong-workspace", 409, "provider"],
    ] as const) {
      setFault(failure);
      const input = { ...request, name: failure };
      const start: number = effects.length;
      const create = () => inject("POST", url, input);
      if (failure === "lost-profile") {
        // Contending creates can claim only one dispatch. The losing caller sees pending.
        const replies = await Promise.all([
          create(),
          app.inject({ method: "POST", url, headers: secondSession, payload: input }),
        ]);
        replies.sort((a, b) => a.statusCode - b.statusCode);
        check(replies[0], 202);
        check(replies[1], code);
      } else {
        check(await create(), code);
      }
      const { path, source, metadata } = await pending(failure, phase + "_pending");
      assert.equal(source.enrollment.profileDispatched, true);
      assert.equal(source.enrollment.providerDispatched, phase === "provider");
      assert.equal(source.enrollment[phase], undefined);
      setFault(undefined);
      const duplicate = await create();
      check(duplicate, 202);
      assert.deepEqual(duplicate.json().data, metadata);
      check(await inject("DELETE", path), 409);
      assert.deepEqual(
        effects.slice(start),
        phase === "profile" ? ["profile"] : ["profile", "provider"],
      );
    }
    // A later authenticated lookup may recover the original result, never a new write.
    const attempts: number = effects.length;
    const lost = { ...request, name: "lost-provider" };
    const { source: original } = await pending(lost.name, "provider_pending");
    setFault("foreign-receipt");
    check(await inject("POST", url, lost), 409);
    assert.deepEqual((await pending(lost.name, "provider_pending")).source, original);
    setFault("receipt-available");
    check(await inject("POST", url, lost), 202);
    const recovered = await pending(lost.name, "activation_pending");
    assert.equal(recovered.source.id, original.id);
    assert.ok(recovered.source.enrollment.provider);
    check(await inject("POST", url, lost), 202);
    // Status comes from the original operator-managed Provider. It must
    // survive lost replies without another write, export or implicit IAM grant.
    const { source, path } = recovered;
    const startedAtMs = Date.now();
    const exchange = { generation: 2, startedAtMs, usableUntilMs: startedAtMs + 90_000 };
    const proof = {
      sourceId: source.id,
      grant: source.grant,
      enrollment: source.enrollment,
      client: registration(),
      exchange,
      expiresInSeconds: 120,
    };
    setProof(undefined);
    check(await inject("POST", url, lost), 202);
    setProof(proof);
    now = exchange.usableUntilMs;
    check(await inject("POST", url, lost), 409);
    const status = driver.inferenceEnrollment!.exchange!;
    // Reject both a proof that only becomes valid during the read and one
    // that expires before OCC can publish it.
    for (const [before, after] of [
      [startedAtMs - 1, startedAtMs],
      [startedAtMs, exchange.usableUntilMs],
    ]) {
      now = before;
      const delayedRead = t.mock.method(status, "current", async () => {
        now = after;
        return proof;
      });
      check(await inject("POST", url, lost), 409);
      assert.equal(delayedRead.mock.callCount(), 1);
      delayedRead.mock.restore();
    }
    now = undefined;
    setFault("lost-status");
    check(await inject("POST", url, lost), 503);
    setFault("move-after-proof");
    check(await inject("POST", url, lost), 409);
    setFault(undefined);
    check(await app.inject({ method: "POST", url, headers, payload: lost }), 403);
    for (const mismatch of [
      { sourceId: enrolled.source.id },
      { enrollment: { ...source.enrollment, profileRequestId: randomUUID() } },
      { client: { ...proof.client, backendRef: { secretId: randomUUID() } } },
      { grant: { ...source.grant, issuer: "https://other.example.test" } },
      {
        enrollment: {
          ...source.enrollment,
          provider: {
            providerId: recovered.source.enrollment.provider.providerId,
            providerVersion: "2",
          },
        },
      },
      { expiresInSeconds: 3601, exchange: { ...exchange, usableUntilMs: startedAtMs + 3_571_000 } },
      { exchange: { ...exchange, usableUntilMs: startedAtMs + 120_000 } },
      {
        exchange: {
          ...exchange,
          startedAtMs: startedAtMs + 60_000,
          usableUntilMs: startedAtMs + 150_000,
        },
      },
    ]) {
      setProof({ ...proof, ...mismatch });
      check(await inject("POST", url, lost), 409);
    }
    assert.deepEqual((await pending(lost.name, "activation_pending")).source, source);
    await assert.rejects(
      pool.query("UPDATE occ.credential_sources SET state='ready' WHERE id=$1", [source.id]),
      { code: "23514" },
    );
    setProof(proof);
    const published = await inject("POST", url, lost);
    check(published, 201);
    const ready = { ...recovered.metadata, state: "ready" };
    const { status: _status, ...expected } = ready;
    assert.deepEqual(published.json().data, expected);
    const stored = () =>
      state.read((view) => view.credentialSources.findCredentialSource(namespaceId, source.id));
    const saved = await stored();
    assert.deepEqual(saved, {
      ...source,
      state: "ready",
      enrollment: { ...source.enrollment, firstMint: exchange },
    });
    check(await inject("POST", url, lost), 201);
    setProof(undefined);
    check(await inject("POST", url, lost), 409);
    setProof({ ...proof, exchange: { ...exchange, generation: 1 } });
    check(await inject("POST", url, lost), 409);
    setProof({
      ...proof,
      exchange: {
        ...exchange,
        startedAtMs: startedAtMs + 1,
        usableUntilMs: exchange.usableUntilMs + 1,
      },
    });
    check(await inject("POST", url, lost), 409);
    setProof({
      ...proof,
      exchange: {
        generation: 3,
        startedAtMs: startedAtMs + 1,
        usableUntilMs: exchange.usableUntilMs + 1,
      },
    });
    check(await inject("POST", url, lost), 201);
    setProof(undefined);
    const read = await inject("GET", path);
    check(read, 200);
    assert.deepEqual(read.json().data, expected);
    check(await inject("DELETE", path), 409);
    check(await inject("POST", path + "/rotate"), 409);
    check(await inject("PATCH", path, { secret }), 409);
    await assert.rejects(
      pool.query(
        "UPDATE occ.credential_sources SET inference_enrollment=inference_enrollment-'firstMint' WHERE id=$1",
        [source.id],
      ),
      { code: "55000" },
    );
    assert.deepEqual(await stored(), saved);
    assert.equal(
      (
        await pool.query(
          "SELECT FROM occ.iam_access_bindings WHERE resource_kind='credential_source' AND resource_id=$1",
          [source.id],
        )
      ).rowCount,
      0,
    );
    assert.equal(effects.length, attempts);
    assert.equal(forbidden.mock.callCount(), 0);
    // Let the last IAM decision cross the session deadline. A receipt rollback
    // alone would leave the external profile behind.
    setFault(undefined);
    const enrollment = driver.inferenceEnrollment!;
    const placement = t.mock.method(enrollment, "placement");
    const iam = controller.selectedDriver("iam");
    const decide = iam.authorize.bind(iam);
    assert.ok(principal.kind === "principal");
    const { rows } = await pool.query(
      `UPDATE occ.session SET expires_at = clock_timestamp() + interval '5 seconds'
       WHERE id = (SELECT id FROM occ.session WHERE user_id = $1
                   ORDER BY created_at DESC LIMIT 1) RETURNING expires_at::text`,
      [principal.subject],
    );
    assert.equal(rows.length, 1);
    let expired = false;
    const delayed = t.mock.method(
      iam,
      "authorize",
      async (request: Parameters<typeof decide>[0]) => {
        const decision = await decide(request);
        if (placement.mock.callCount() === 2 && request.action === "create" && decision.allowed) {
          await pool.query("SELECT pg_sleep_until($1::timestamptz)", [rows[0].expires_at]);
          expired = true;
        }
        return decision;
      },
    );
    const response = await app.inject({
      method: "POST",
      url,
      headers: secondSession,
      payload: { ...request, name: "expired" },
    });
    delayed.mock.restore();
    placement.mock.restore();
    assert.ok(expired);
    assert.equal(effects.length, attempts);
    check(response, 403);
    const interruptedByExpiry = await pending("expired", "profile_pending");
    assert.equal(interruptedByExpiry.source.enrollment.profileDispatched, true);
    assert.equal(interruptedByExpiry.source.enrollment.profile, undefined);

    await verifyPendingInference(state, namespaceId, instanceId, place.storeIdentity);
    await t.test("Dedicated Codex stages only approved inference", async (sub) => {
      assert.ok(saved?.type === type && saved.state === "ready");
      const { runtime, selection } = await modelAdmission(sub);
      const sandbox = selection.sandboxDriver;
      const proxy = selection.credentialDeliveryRegistration.require("credential_proxy");
      const compute = createTestKubernetesComputeDriver(runtime.computeDriver.id, {
        gatewayRuntime: true,
        ...selection,
      });
      // Admission is real. No Kubernetes transport or runtime credentials in this case.
      Object.assign(compute, {
        requiresAgentRuntimeCredentials: undefined,
        apiClients: Promise.resolve({}),
      });
      const secretDriver = controller.selectedDriver("secret");
      const options = installationControllerOptions(runtime);
      const stock = options.qualifyInferenceSource!;
      let qualified = false;
      let workerOwner: TokenServiceDriver | undefined;
      const qualify: typeof stock = (value, owners) =>
        qualified &&
        owners.proxy === proxy &&
        owners.sandbox === sandbox &&
        (owners.tokenService === driver || owners.tokenService === workerOwner) &&
        isDeepStrictEqual(value, saved);

      const selected = new OpenClawController(controller.installation, {
        ...options,
        state,
        qualifyInferenceSource: (...args) => (qualified ? qualify : stock)(...args),
        backends: runtime.installation.backend,
        namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
        recordOperations: true,
        nativeWorkerSupport: "custom-image",
      });
      for (const owner of [
        compute,
        secretDriver,
        driver,
        controller.selectedDriver("iam"),
        controller.selectedDriver("configuration"),
      ]) {
        selected.registerDriver(owner);
        selected.selectDriver(owner.capability, owner.id);
      }
      installSelectedSandboxDrivers(selected, runtime);
      assert.equal(
        await selected.activateTokenServiceInstance(driver.id, place.storeIdentity),
        instanceId,
      );
      const paired = createApp(selected);
      const base = "/namespaces/" + namespaceId;
      const post = async (route: string, body: object, status: number) => {
        const reply = await inject("POST", base + route, body, paired);
        check(reply, status);
        return reply.json();
      };
      const sourceId = saved.id;
      const values = createHarnessConfiguration("codex", "gpt-5");
      const config = await post("/configurations", { kind: "agent", values }, 201);
      const input = {
        name: "Inference",
        configurationId: config.data.id,
        executionMode: "dedicated",
        credentialSources: [{ sourceId }],
        harnessAuth: { method: "credential_source", sourceId },
      };
      const refused = await post("/agents", input, 409);
      assert.match(refused.error.message, /inference delivery is unavailable/i);
      qualified = true;
      const other = { ...input, credentialSources: [{ sourceId, environment: "OTHER_TOKEN" }] };
      await post("/agents", other, 400);
      await post("/agents", { ...other, harnessAuth: { method: "runtime" } }, 409);
      const { data: agent } = await post("/agents", input, 201);
      const path = "/agents/" + agent.id + "/deploy";
      await post(path, {}, 403);
      const permissions = [{ action: "operate", resourceKind: "credential_source" }];
      const role = await post("/iam/roles", { name: "Inference", permissions }, 201);
      const grant = {
        subjectKind: "identity",
        subjectId: agent.servicePrincipalId,
        roleId: role.data.id,
        resourceKind: "credential_source",
        resourceId: sourceId,
      };
      const bind = () => post("/iam/access-bindings", grant, 201);
      const binding = await bind();
      qualified = false;
      await post(path, {}, 409);
      qualified = true;
      const modelProvider = {
        protocol: "openai-responses",
        baseUrl: "https://other.example.test/v1",
      };
      await post(path, { harnessOverrides: { modelProvider } }, 400);
      const { data: result } = await post(path, {}, 202);
      const revision = await state.read((view) =>
        view.revisions.findRevision(namespaceId, agent.id, result.id),
      );
      assert.ok(revision);
      assert.deepEqual(revision.credentialSources, [
        {
          sourceId,
          sourceType: type,
          tokenServiceInstanceId: instanceId,
          connectionTemplate: { id: connectionTemplateId, version: 1 },
        },
      ]);
      assert.deepEqual(revision.harness.configuration.modelProvider, {
        protocol: "openai-responses",
        baseUrl: "https://adb-123.456.azuredatabricks.net/ai-gateway/codex/v1",
        supportsStandaloneWebSearch: false,
      });
      assert.ok(!JSON.stringify(revision).includes(saved.grant.tokenUrl));
      // A consistent replacement in both policies and the frozen provider still lacks approval.
      const changed = JSON.stringify(revision).replaceAll(
        saved.grant.destination.host,
        "adb-99.456.azuredatabricks.net",
      );
      const forged = { ...(JSON.parse(changed) as AgentRevision), id: "rev_" + randomUUID() };
      await assert.rejects(
        state.transact((unit) => unit.revisions.createRevision(forged)),
        /approved Source/,
      );
      await assert.rejects(compute.activateRevision(revision), /staged authorization check/);

      // Exercise the real queue, IAM, Worker and both handoff fences. Only the
      // external Compute and Proxy effects are synthetic. No token is exported.
      await secretDriver.create(
        {
          installationId: controller.installation.id,
          id: "token-service-store-identity:" + secretDriver.id,
        },
        place.storeIdentity,
      );
      const { withCustody } = stagedCredentialWork({
        namespaceId,
        pool,
        state,
        secretDriver,
        tokenServiceId: driver.id,
      });
      const current = {
        ...proof,
        exchange: {
          generation: 4,
          startedAtMs: startedAtMs + 2,
          usableUntilMs: exchange.usableUntilMs + 2,
        },
      };
      const observed: string[] = [];
      const done = callbackGate<Readonly<Record<string, unknown>>>("inference reconcile");
      const key = "agent_revision:" + revision.id + ":reconcile";
      const worker = createControllerWorker({
        pool: new pg.Pool({ connectionString: databaseUrl }),
        drivers: withCustody({ ...runtime, computeDriver: compute }),
        pollIntervalMs: 15,
        emit(event) {
          if (
            event.event === "worker.error" ||
            (event.event === "worker.completed" && event.workId === key)
          ) {
            done.resolve(event);
          }
        },
      });
      // Inject the synthetic qualification and exchange owner into this Worker only.
      Object.assign(worker["startupOptions"], { qualifyInferenceSource: qualify });
      const placed = await state.read((v) => v.namespaces.findNamespace(namespaceId));
      assert.ok(placed);
      sub.mock.method(compute, "resolveSandboxNamespace", async () => ({
        ...placed,
        name: place.workspace,
      }));
      sub.mock.method(compute, "preflight", async () => {
        const owner = worker["provisioningController"]!.selectedDriver("token_service");
        Object.assign(owner, {
          inferenceEnrollment: driver.inferenceEnrollment,
          clientScopes: driver.clientScopes,
        });
        workerOwner = owner;
        const sourceRef = { kind: "credential_source" as const, namespaceId, id: sourceId };
        const material = owner.resolveCredential(
          { tokenServiceInstanceId: instanceId, sourceRef },
          AbortSignal.timeout(1000),
        );
        await assert.rejects(material, /cannot be exported/);
        return { warnings: [] };
      });
      type Stage = [AgentRevision, ComputeRevisionContext];
      sub.mock.method(compute, "prepareRevision", async (...[candidate, context]: Stage) => {
        assert.equal(candidate.id, revision.id);
        const targetRef = {
          namespaceId,
          agentId: agent.id,
          revisionId: revision.id,
          sandboxId: "fixture",
        };
        const target = { targetRef, configurationId: revision.configurationId };
        const configure = () =>
          context.configureCredentialDeployment!(target, AbortSignal.timeout(10_000));
        setProof(undefined);
        await assert.rejects(configure(), /No current inference exchange/);
        assert.equal(attach.mock.callCount(), 0);
        setProof(proof);
        // Even the paired Proxy cannot project opaque material into the workload.
        attach.mock.mockImplementationOnce(async () => ({
          credentialProjections: [
            {
              bindingRef: "model",
              environment: "OPENAI_API_KEY",
              placeholder: { kind: "proxy" as const, value: randomUUID() },
            },
          ],
        }));
        await assert.rejects(configure(), /invalid placeholder/);
        await configure();
        return { ...targetRef, ready: true };
      });
      assert.ok(proxy instanceof OpenShellCredentialProxyDriver);
      const stockAttach = proxy.configureDeployment.bind(proxy);
      type Attach = Parameters<typeof stockAttach>;
      const send = (label: string) => async () => {
        observed.push(label);
      };
      const attach = sub.mock.method(
        proxy,
        "configureDeployment",
        async (...[ctx, supplied]: Attach) => {
          // Stock status must never mistake an existing pushed Provider for inference.
          const lookup = sub.mock.method(proxy["backend"].client, "clientForNamespace", () => {
            assert.fail("Inference reached the OpenShell backend");
          });
          const { networkAccessPolicy, injectionPolicies } = ctx.revision.credentialDeployment!;
          await assert.rejects(
            proxy.deployProxy(ctx, {
              deployment: supplied.targetRef,
              networkAccessPolicy,
              injectionPolicies,
            }),
            /Provider or target is unavailable/,
          );
          await assert.rejects(stockAttach(ctx, supplied), /Provider or target is unavailable/);
          assert.deepEqual(await proxy.getDeploymentStatus(ctx, supplied), {
            state: "failed",
            code: "NATIVE_CREDENTIAL_DEPLOYMENT_REFUSED",
          });
          assert.equal(lookup.mock.callCount(), 0);
          lookup.mock.restore();
          const item = supplied.bindings[0]!;
          assert.equal(item.binding.sourceRef.id, sourceId);
          await assert.rejects(item.resolveCredential(), /staged source is unavailable/);
          // A historical first mint cannot authorize a send during an outage.
          const dispatch = ctx.dispatchStagedWrite!;
          setProof(undefined);
          await assert.rejects(dispatch(send("stale")), /No current inference exchange/);
          setProof({ ...proof, sourceId: randomUUID() });
          await assert.rejects(dispatch(send("wrong Source")), /current registration/);
          const expired = {
            generation: 3,
            startedAtMs: startedAtMs + 1,
            usableUntilMs: startedAtMs + 1001,
          };
          assert.ok(Date.now() >= expired.usableUntilMs);
          setProof({ ...proof, exchange: expired, expiresInSeconds: 31 });
          await assert.rejects(dispatch(send("expired")), /current registration/);
          setProof(current);
          Object.assign(worker["startupOptions"], { qualifyInferenceSource: stock });
          await assert.rejects(
            dispatch(send("unqualified")),
            /authorized|HARNESS_AUTH_SOURCE_UNAVAILABLE/,
          );
          Object.assign(worker["startupOptions"], { qualifyInferenceSource: qualify });
          await dispatch(send("attach"));
          const projection = {
            environment: "OPENAI_API_KEY",
            bindingRef: "model",
            placeholder: { kind: "runtime" as const },
          };
          return { credentialProjections: [projection] };
        },
      );
      sub.mock.method(compute, "activateRevision", async (...[, context]: Stage) => {
        const dispatch = context.dispatchStagedWrite!;
        const path = base + "/iam/access-bindings/" + binding.data.id;
        check(await inject("DELETE", path, undefined, paired), 204);
        await assert.rejects(dispatch(send("revoked")), /authorized|AUTHORIZATION_DENIED/);
        await bind();
        setProof(undefined);
        await assert.rejects(
          dispatch(send("no proof at activation")),
          /No current inference exchange/,
        );
        setProof(current);
        await dispatch(send("activate"));
      });
      try {
        await worker.start();
        const event = await done.reached();
        assert.deepEqual(observed, ["attach", "activate"], JSON.stringify(event));
        assert.equal(event.outcome, "success");
        assert.equal(event.code, "REVISION_ACTIVATED");
        const active = await state.read((view) => view.agents.findAgent(namespaceId, agent.id));
        assert.equal(active?.activeRevisionId, revision.id);
        assert.deepEqual(await stored(), saved);
      } finally {
        await worker.stop();
      }
    });
  },
);
