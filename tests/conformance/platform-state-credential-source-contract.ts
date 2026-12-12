import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Agent, Namespace, StaticCredentialSource } from "@openclaw-enterprise/contracts";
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
