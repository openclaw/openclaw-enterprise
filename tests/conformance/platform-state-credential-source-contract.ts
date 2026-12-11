import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  inferenceIssuers,
  resolveInferenceGrant,
  type Agent,
  type InferenceCredentialSource,
  type Namespace,
  type StaticCredentialSource,
} from "../../packages/contracts/src/index.ts";
import type { PlatformStateStore } from "../../packages/occ/src/index.ts";
import { identifier, type PlatformStateSeed } from "./platform-state-contract-fixture.ts";

export async function verifyCredentialSourceContract(
  store: PlatformStateStore,
  { namespace: otherNamespace }: Pick<PlatformStateSeed, "namespace">,
  tokenServiceInstanceId: string,
): Promise<void> {
  const namespace = {
    id: identifier("ns"),
    name: `Credential source contract ${randomUUID()}`,
    status: "ready",
    createdAt: new Date().toISOString(),
  } satisfies Namespace;
  const configurationId = identifier("cfg");

  const source = await store.transact(async (transaction) => {
    await transaction.namespaces.createNamespace(namespace);
    await transaction.configurations.createConfiguration({
      id: configurationId,
      namespaceId: namespace.id,
      kind: "agent",
      generation: 1,
      createdAt: namespace.createdAt,
    });
    assert.equal(await transaction.namespaces.hasCredentialSources(namespace.id), false);
    const ready = {
      id: identifier("cs"),
      namespaceId: namespace.id,
      name: `Owned TokenService Source ${randomUUID()}`,
      type: "static",
      ownerCapability: "token_service",
      tokenServiceInstanceId,
      state: "ready",
      config: { provider_preset: "openai" },
      createdAt: namespace.createdAt,
    } satisfies StaticCredentialSource;
    assert.deepEqual(await transaction.credentialSources.createCredentialSource(ready), ready);
    assert.deepEqual(
      await transaction.credentialSources.lockCredentialSource(namespace.id, ready.id),
      ready,
    );
    return ready;
  });
  await store.read(async (state) => {
    assert.deepEqual(await state.credentialSources.listCredentialSources(namespace.id), [source]);
    assert.equal(
      await state.credentialSources.findCredentialSource(otherNamespace.id, source.id),
      undefined,
    );
  });

  const agent = {
    id: identifier("agt"),
    namespaceId: namespace.id,
    name: `Source consumer ${randomUUID()}`,
    configurationId,
    backendId: null,
    executionMode: "dedicated",
    gatewayManagedMode: true,
    sandboxPolicyEditing: false,
    servicePrincipalId: identifier("service-agent"),
    harnessAuth: { method: "runtime" },
    credentialSources: [{ sourceId: source.id }],
    desiredRuntimeState: "stopped",
    status: "active",
    createdAt: namespace.createdAt,
  } satisfies Agent;
  await store.transact(async (transaction) => {
    await transaction.agents.createAgent(agent);
    assert.equal(await transaction.credentialSources.hasReferences(namespace.id, source.id), true);
  });
  await assert.rejects(
    store.transact((transaction) =>
      transaction.credentialSources.deleteCredentialSource(namespace.id, source.id),
    ),
    {
      name: "ScopeViolationError",
      message: "The credential source is referenced by active platform state.",
    },
  );
  await store.transact(async (transaction) => {
    await transaction.agents.updateConfiguration(
      namespace.id,
      agent.id,
      agent.configurationId,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      [],
    );
    assert.equal(await transaction.credentialSources.hasReferences(namespace.id, source.id), false);
    // After the draft detaches, a retiring Source still blocks Namespace teardown.
    assert.deepEqual(
      await transaction.credentialSources.markCredentialSourceDeleting(namespace.id, source.id),
      {
        ...source,
        state: "deleting",
      },
    );
    assert.equal(
      await transaction.credentialSources.markCredentialSourceDeleting(namespace.id, source.id),
      undefined,
    );
    assert.equal(await transaction.namespaces.hasCredentialSources(namespace.id), true);
  });
  await assert.rejects(
    store.transact((transaction) =>
      transaction.agents.createAgent({
        ...agent,
        id: identifier("agt"),
        name: `New consumer ${randomUUID()}`,
        servicePrincipalId: identifier("service-agent"),
        harnessAuth: { method: "credential_source", sourceId: source.id },
      }),
    ),
    {
      name: "ScopeViolationError",
      message: "The Agent harness authentication references an unavailable credential source.",
    },
  );
  await store.transact(async (transaction) => {
    assert.equal(
      await transaction.credentialSources.deleteCredentialSource(namespace.id, source.id),
      true,
    );
    assert.equal(
      await transaction.credentialSources.deleteCredentialSource(namespace.id, source.id),
      false,
    );
    assert.equal(await transaction.namespaces.hasCredentialSources(namespace.id), false);
  });
}

// Use an isolated store. A pending Source pins its instance and cannot be removed.
export async function verifyPendingInference(
  store: PlatformStateStore,
  namespaceId: string,
  tokenServiceInstanceId: string,
  storeIdentity: string,
) {
  const createdAt = new Date().toISOString();
  const credentialClientId = identifier("ccr");
  const templateId = identifier("ctp");
  const authority = inferenceIssuers.resolve(
    { kind: "entra-public-cloud", tenantId: randomUUID() },
    randomUUID(),
  );
  assert.ok(authority);
  const client = {
    ...authority,
    id: credentialClientId,
    kind: "oauth2-client-credentials",
    namespaceId,
    displayName: "Inference",
    tokenServiceInstanceId,
    createdAt,
    registrationRef: { storeId: randomUUID() },
  } as const;
  const scope = "2ff814a6-3304-4ab8-85cb-cd0e6f879c1d/.default";
  const template = {
    id: templateId,
    namespaceId,
    displayName: "Inference",
    createdAt,
    current: {
      mode: "inference",
      version: 1,
      templateId,
      credentialClientId,
      scope,
      createdAt,
      destinations: [
        {
          host: "adb-42.8.azuredatabricks.net",
          port: 443,
          method: "POST",
          path: "/ai-gateway/codex/v1/responses",
        },
      ],
    },
  } as const;
  const grant = resolveInferenceGrant(
    { namespaceId, credentialClientId, templateId, templateVersion: 1, scope },
    client,
    template,
  );
  assert.ok(grant);
  const source: InferenceCredentialSource = {
    type: "oauth2-client-credentials",
    ownerCapability: "token_service",
    state: "registering",
    id: identifier("cs"),
    name: "Pending inference",
    namespaceId,
    tokenServiceInstanceId,
    createdAt,
    credentialClientId,
    connectionTemplateId: templateId,
    grant,
    enrollment: {
      actorId: "operator",
      backendId: "test",
      storeIdentity,
      workspace: "team",
      workspaceId: randomUUID(),
      profileRequestId: randomUUID(),
      providerRequestId: randomUUID(),
      profileDispatched: false,
      providerDispatched: false,
    },
  };
  await store.transact(async (tx) => {
    await tx.credentialClients.create(client, new Date(Date.now() + 60_000).toISOString());
    await tx.credentialClients.publish(credentialClientId, { id: randomUUID() });
    await tx.connectionTemplates.createInferenceConnectionTemplate(template, grant);
  });
  await assert.rejects(
    store.transact((tx) =>
      tx.credentialSources.createCredentialSource({
        ...source,
        grant: {
          ...grant,
          destination: { ...grant.destination, host: "adb-43.8.azuredatabricks.net" },
        },
      }),
    ),
    { name: "ResourceStateConflictError", message: "The inference Source reservation is invalid." },
  );
  await store.transact((tx) => tx.credentialSources.createCredentialSource(source));
  const profile = { kind: "confirm-profile", profileName: "team", profileVersion: "1" } as const;
  const provider = {
    kind: "confirm-provider",
    providerId: randomUUID(),
    providerVersion: "1",
  } as const;
  await store.transact(async ({ credentialSources: s }) => {
    assert.equal(await s.advanceInferenceEnrollment(source, profile), undefined);
  });
  const attempt = () =>
    store.transact(
      ({ credentialSources: s }) =>
        s.advanceInferenceEnrollment(source, { kind: "dispatch-profile" }),
      { readCommitted: true },
    );
  const outcomes = await Promise.all([attempt(), attempt()]);
  assert.equal(outcomes.filter(Boolean).length, 1);
  const dispatch = outcomes.find(Boolean);
  assert.ok(dispatch);
  const sent = await store.transact(async ({ credentialSources: s }) => {
    assert.deepEqual(await s.findCredentialSource(namespaceId, source.id), dispatch);
    assert.equal(
      await s.advanceInferenceEnrollment(source, { kind: "dispatch-profile" }),
      undefined,
    );
    assert.equal(
      await s.advanceInferenceEnrollment(dispatch, { kind: "dispatch-provider" }),
      undefined,
    );
    assert.equal(
      await s.advanceInferenceEnrollment(
        { ...dispatch, enrollment: { ...dispatch.enrollment, workspaceId: randomUUID() } },
        profile,
      ),
      undefined,
    );
    const imported = await s.advanceInferenceEnrollment(dispatch, profile);
    assert.ok(imported);
    assert.deepEqual(await s.advanceInferenceEnrollment(dispatch, profile), imported);
    assert.equal(
      await s.advanceInferenceEnrollment(imported, { ...profile, profileVersion: "2" }),
      undefined,
    );
    return s.advanceInferenceEnrollment(imported, { kind: "dispatch-provider" });
  });
  assert.ok(sent);
  await store.transact(async ({ credentialSources: s, credentialClients }) => {
    assert.equal(
      await s.advanceInferenceEnrollment(sent, { kind: "dispatch-provider" }),
      undefined,
    );
    assert.equal(await s.markCredentialSourceDeleting(namespaceId, source.id), undefined);
    assert.equal(await s.deleteCredentialSource(namespaceId, source.id), false);
    assert.equal(await credentialClients.delete(credentialClientId, true), false);
    const confirmed = await s.advanceInferenceEnrollment(sent, provider);
    assert.ok(confirmed);
    assert.equal(
      await s.advanceInferenceEnrollment(confirmed, { ...provider, providerId: randomUUID() }),
      undefined,
    );
    assert.equal(await s.markCredentialSourceReady(namespaceId, source.id), undefined);
    assert.deepEqual(await s.findCredentialSource(namespaceId, source.id), confirmed);
  });
}
