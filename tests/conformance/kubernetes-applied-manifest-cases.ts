import assert from "node:assert/strict";
import test from "node:test";
import { AppliedManifests } from "../../apps/controller/src/drivers/compute/kubernetes/applied-manifests.ts";

const desiredAccount = {
  apiVersion: "v1",
  kind: "ServiceAccount",
  metadata: { name: "agent", namespace: "tenant" },
  automountServiceAccountToken: false,
};
const observedAccount = {
  ...desiredAccount,
  metadata: { ...desiredAccount.metadata, uid: "account-uid", resourceVersion: "1" },
};

const desiredDeployment = {
  apiVersion: "apps/v1",
  kind: "Deployment",
  metadata: {
    name: "gateway",
    namespace: "tenant",
    labels: { "openclaw.dev/agent": "agent-1" },
    annotations: { "openclaw.dev/agent-revision-id": "rev-1" },
  },
  spec: {
    replicas: 1,
    template: {
      spec: {
        containers: [{ name: "gateway", image: "ghcr.io/example/gateway@sha256:abc" }],
      },
    },
  },
};

const FIELD_MANAGER = "openclaw-enterprise-compute";
const deploymentManagedFields = [
  {
    manager: FIELD_MANAGER,
    operation: "Apply",
    apiVersion: "apps/v1",
    fieldsType: "FieldsV1",
    fieldsV1: {
      "f:metadata": { "f:annotations": { "f:openclaw.dev/agent-revision-id": {} } },
      "f:spec": { "f:replicas": {} },
    },
    time: new Date("2026-12-09T00:00:00Z"),
  },
];

export function registerAppliedManifestCases() {
  test("apply receipts treat equivalent manifests with different key order as unchanged", async () => {
    const cache = new AppliedManifests(FIELD_MANAGER);
    let writes = 0;
    const first = {
      apiVersion: "v1",
      kind: "Service",
      metadata: {
        name: "svc",
        namespace: "tenant",
        labels: { b: "2", a: "1" },
      },
      spec: { ports: [{ port: 80, name: "http", protocol: undefined }] },
    };
    const reordered = {
      spec: { ports: [{ name: "http", port: 80 }] },
      metadata: { labels: { a: "1", b: "2" }, namespace: "tenant", name: "svc" },
      kind: "Service",
      apiVersion: "v1",
    };
    const persisted = {
      ...first,
      metadata: { ...first.metadata, uid: "svc-uid", resourceVersion: "1" },
    };
    await cache.apply("control", first, undefined, async () => ((writes += 1), persisted));
    await cache.apply("control", reordered, persisted, async () => ((writes += 1), persisted));
    assert.equal(writes, 1, "key-order differences alone must reuse the receipt");
    await cache.apply(
      "control",
      { ...reordered, metadata: { ...reordered.metadata, labels: { a: "1", b: "3" } } },
      persisted,
      async () => ((writes += 1), persisted),
    );
    assert.equal(writes, 2, "a changed label value must re-apply");
  });

  test("apply receipts distinguish changed manifests, cluster planes, and explicit invalidation", async () => {
    const cache = new AppliedManifests(FIELD_MANAGER);
    let writes = 0;
    const write = async () => {
      writes += 1;
      return observedAccount;
    };
    await cache.apply("control", desiredAccount, undefined, write);
    await cache.apply("control", desiredAccount, observedAccount, write);
    assert.equal(writes, 1);

    // Identical names, UIDs, and resourceVersions on separate planes are distinct resources.
    await cache.apply("execution", desiredAccount, observedAccount, write);
    assert.equal(writes, 2);

    await cache.apply(
      "control",
      { ...desiredAccount, automountServiceAccountToken: true },
      observedAccount,
      write,
    );
    assert.equal(writes, 3, "a different desired document must be applied");

    cache.delete({
      plane: "execution",
      kind: "ServiceAccount",
      namespace: "tenant",
      name: "agent",
    });
    await cache.apply("execution", desiredAccount, observedAccount, write);
    assert.equal(writes, 4, "explicit delete invalidates the receipt");

    cache.deleteNamespace("execution", "tenant");
    await cache.apply("execution", desiredAccount, observedAccount, write);
    assert.equal(writes, 5, "namespace invalidation clears receipts in that plane and namespace");
  });

  test("status-bearing kinds skip status-only resourceVersion churn and catch metadata, generation, or managedFields drift", async () => {
    const cache = new AppliedManifests(FIELD_MANAGER);
    let writes = 0;
    const appliedDeployment = {
      ...desiredDeployment,
      metadata: {
        ...desiredDeployment.metadata,
        uid: "deploy-uid",
        resourceVersion: "10",
        generation: 1,
        ownerReferences: [{ apiVersion: "v1", kind: "ConfigMap", name: "owner", uid: "owner-1" }],
        finalizers: ["example.test/keep"],
        managedFields: deploymentManagedFields,
      },
    };
    const write = async () => {
      writes += 1;
      return appliedDeployment;
    };
    await cache.apply("control", desiredDeployment, undefined, write);
    assert.equal(writes, 1);

    // Status progression bumps resourceVersion and adds a status subresource manager entry
    // while generation, metadata, and this controller's non-status Apply fields stay identical.
    await cache.apply(
      "control",
      desiredDeployment,
      {
        ...appliedDeployment,
        metadata: {
          ...appliedDeployment.metadata,
          resourceVersion: "15",
          managedFields: [
            { ...deploymentManagedFields[0], time: new Date("2026-12-09T00:05:00Z") },
            {
              manager: "kube-controller-manager",
              operation: "Update",
              apiVersion: "apps/v1",
              subresource: "status",
              fieldsType: "FieldsV1",
              fieldsV1: { "f:status": { "f:readyReplicas": {} } },
            },
          ],
        },
      },
      write,
    );
    assert.equal(writes, 1);

    // Spec drift increments generation.
    await cache.apply(
      "control",
      desiredDeployment,
      {
        ...appliedDeployment,
        metadata: { ...appliedDeployment.metadata, resourceVersion: "16", generation: 2 },
      },
      write,
    );
    assert.equal(writes, 2);

    // Out-of-band annotation, label, ownerReferences, finalizer, or managedFields drift must re-apply.
    let expectedWrites = 2;
    for (const mutatedMetadata of [
      {
        ...appliedDeployment.metadata,
        resourceVersion: "17",
        annotations: { ...appliedDeployment.metadata.annotations, extra: "1" },
      },
      {
        ...appliedDeployment.metadata,
        resourceVersion: "18",
        labels: { ...appliedDeployment.metadata.labels, extra: "1" },
      },
      {
        ...appliedDeployment.metadata,
        resourceVersion: "19",
        ownerReferences: [],
      },
      {
        ...appliedDeployment.metadata,
        resourceVersion: "20",
        finalizers: [],
      },
      {
        ...appliedDeployment.metadata,
        resourceVersion: "21",
        managedFields: [],
      },
      {
        ...appliedDeployment.metadata,
        resourceVersion: "22",
        managedFields: [
          {
            ...deploymentManagedFields[0],
            fieldsV1: {
              "f:metadata": { "f:annotations": { "f:openclaw.dev/agent-revision-id": {} } },
            },
          },
        ],
      },
    ]) {
      await cache.apply(
        "control",
        desiredDeployment,
        { ...appliedDeployment, metadata: mutatedMetadata },
        write,
      );
      expectedWrites += 1;
      assert.equal(writes, expectedWrites);
    }

    // Without verifiable managedFields on the apply response, Deployment falls back to exact RV match.
    const noManagedFieldsCache = new AppliedManifests(FIELD_MANAGER);
    let noManagedFieldsWrites = 0;
    const { managedFields: _omittedManagedFields, ...metadataWithoutManagedFields } =
      appliedDeployment.metadata;
    const withoutManagedFields = {
      ...appliedDeployment,
      metadata: metadataWithoutManagedFields,
    };
    const writeWithoutManagedFields = async () => {
      noManagedFieldsWrites += 1;
      return withoutManagedFields;
    };
    await noManagedFieldsCache.apply(
      "control",
      desiredDeployment,
      undefined,
      writeWithoutManagedFields,
    );
    await noManagedFieldsCache.apply(
      "control",
      desiredDeployment,
      withoutManagedFields,
      writeWithoutManagedFields,
    );
    assert.equal(noManagedFieldsWrites, 1, "exact resourceVersion match still reuses the receipt");
    await noManagedFieldsCache.apply(
      "control",
      desiredDeployment,
      {
        ...withoutManagedFields,
        metadata: { ...withoutManagedFields.metadata, resourceVersion: "11" },
      },
      writeWithoutManagedFields,
    );
    assert.equal(
      noManagedFieldsWrites,
      2,
      "generation shortcut requires verifiable non-status apply managedFields",
    );
  });

  test("uncertain applies, SSA co-owned extra list entries, and incomplete responses fail closed", async () => {
    const cache = new AppliedManifests(FIELD_MANAGER);
    await cache.apply("control", desiredAccount, undefined, async () => observedAccount);
    const failure = new Error("response lost");
    await assert.rejects(
      cache.apply(
        "control",
        { ...desiredAccount, automountServiceAccountToken: true },
        observedAccount,
        async () => {
          throw failure;
        },
      ),
      failure,
    );
    let writes = 0;
    for (const response of [
      undefined,
      desiredAccount,
      { ...observedAccount, kind: "Service" },
      observedAccount,
    ]) {
      await cache.apply("control", desiredAccount, observedAccount, async () => {
        writes += 1;
        return response;
      });
    }
    assert.equal(writes, 4);

    // If another SSA field manager retains an extra Service port, the response must not be cached.
    const desiredService = {
      apiVersion: "v1",
      kind: "Service",
      metadata: { name: "gateway", namespace: "tenant" },
      spec: { ports: [{ name: "gateway", port: 80 }] },
    };
    const coOwnedService = {
      ...desiredService,
      metadata: { ...desiredService.metadata, uid: "svc-uid", resourceVersion: "2" },
      spec: {
        ports: [
          { name: "gateway", port: 80, protocol: "TCP" },
          { name: "sandbox", port: 8080, protocol: "TCP" },
        ],
      },
    };
    let serviceWrites = 0;
    await cache.apply("control", desiredService, undefined, async () => {
      serviceWrites += 1;
      return coOwnedService;
    });
    await cache.apply("control", desiredService, coOwnedService, async () => {
      serviceWrites += 1;
      return {
        ...desiredService,
        metadata: { ...desiredService.metadata, uid: "svc-uid", resourceVersion: "3" },
        spec: { ports: [{ name: "gateway", port: 80, protocol: "TCP" }] },
      };
    });
    assert.equal(serviceWrites, 2, "co-owned extra list entries must never be cached");

    // Mutating admission rewrites of consequential scalar fields (container image, resource
    // quantities, or stripped explicit false security settings) must never be cached as verified
    // applies, while numerically equivalent resource quantity canonicalization remains cacheable.
    const desiredMutatedDeployment = {
      apiVersion: "apps/v1",
      kind: "Deployment",
      metadata: { name: "agent-mutated", namespace: "tenant" },
      spec: {
        template: {
          spec: {
            automountServiceAccountToken: false,
            containers: [
              {
                name: "gateway",
                image: "registry.example/gateway@sha256:aaaa",
                resources: { requests: { cpu: "1000m", memory: "1Gi" } },
                securityContext: { allowPrivilegeEscalation: false },
                volumeMounts: [
                  { name: "workspace", mountPath: "/workspace", readOnly: false },
                  { name: "config", mountPath: "/config", readOnly: true },
                ],
              },
            ],
          },
        },
      },
    };
    const makeDeploymentResponse = (
      resourceVersion: string,
      overrides: {
        image?: string;
        cpu?: string;
        memory?: string;
        allowPrivilegeEscalation?: boolean;
        automountServiceAccountToken?: boolean;
        configReadOnly?: boolean;
      } = {},
    ) => ({
      ...desiredMutatedDeployment,
      metadata: {
        ...desiredMutatedDeployment.metadata,
        uid: "dep-mutated-uid",
        resourceVersion,
        generation: 1,
      },
      spec: {
        template: {
          spec: {
            ...(overrides.automountServiceAccountToken === undefined
              ? {}
              : { automountServiceAccountToken: overrides.automountServiceAccountToken }),
            containers: [
              {
                name: "gateway",
                image: overrides.image ?? "registry.example/gateway@sha256:aaaa",
                resources: {
                  requests: {
                    cpu: overrides.cpu ?? "1",
                    memory: overrides.memory ?? "1024Mi",
                  },
                },
                securityContext:
                  overrides.allowPrivilegeEscalation === undefined
                    ? {}
                    : { allowPrivilegeEscalation: overrides.allowPrivilegeEscalation },
                volumeMounts: [
                  // Kubernetes omits non-pointer Go `ReadOnly bool` when false.
                  { name: "workspace", mountPath: "/workspace" },
                  {
                    name: "config",
                    mountPath: "/config",
                    ...(overrides.configReadOnly === undefined
                      ? {}
                      : { readOnly: overrides.configReadOnly }),
                  },
                ],
              },
            ],
          },
        },
      },
    });

    const rejectedResponses = [
      // Mutated container image
      makeDeploymentResponse("1", {
        image: "registry.example/other@sha256:bbbb",
        allowPrivilegeEscalation: false,
        automountServiceAccountToken: false,
        configReadOnly: true,
      }),
      // Stripped allowPrivilegeEscalation: false
      makeDeploymentResponse("2", {
        automountServiceAccountToken: false,
        configReadOnly: true,
      }),
      // Stripped automountServiceAccountToken: false
      makeDeploymentResponse("3", {
        allowPrivilegeEscalation: false,
        configReadOnly: true,
      }),
      // Stripped readOnly: true on config mount
      makeDeploymentResponse("4", {
        allowPrivilegeEscalation: false,
        automountServiceAccountToken: false,
      }),
      // Unequal resource quantity ("1000m" vs "2")
      makeDeploymentResponse("5", {
        cpu: "2",
        allowPrivilegeEscalation: false,
        automountServiceAccountToken: false,
        configReadOnly: true,
      }),
    ];
    let mutatedWrites = 0;
    for (const [index, rejected] of rejectedResponses.entries()) {
      await cache.apply(
        "control",
        desiredMutatedDeployment,
        index === 0 ? undefined : rejectedResponses[index - 1],
        async () => {
          mutatedWrites += 1;
          return rejected;
        },
      );
      assert.equal(mutatedWrites, index + 1);
    }
    const verifiedCanonicalDeployment = makeDeploymentResponse("6", {
      cpu: "1",
      memory: "1024Mi",
      allowPrivilegeEscalation: false,
      automountServiceAccountToken: false,
      configReadOnly: true,
    });
    await cache.apply("control", desiredMutatedDeployment, rejectedResponses.at(-1), async () => {
      mutatedWrites += 1;
      return verifiedCanonicalDeployment;
    });
    assert.equal(
      mutatedWrites,
      rejectedResponses.length + 1,
      "none of the mutated or stripped responses may create a reusable receipt",
    );
    await cache.apply(
      "control",
      desiredMutatedDeployment,
      verifiedCanonicalDeployment,
      async () => {
        mutatedWrites += 1;
        return verifiedCanonicalDeployment;
      },
    );
    assert.equal(
      mutatedWrites,
      rejectedResponses.length + 1,
      "matching scalar values with numerically equivalent quantities and explicit false security settings must reuse receipt",
    );
  });

  test("apply receipt LRU eviction refreshes recency and terminating resources cannot reuse receipts", async () => {
    const cache = new AppliedManifests(FIELD_MANAGER, 2);
    const first = { ...desiredAccount, metadata: { name: "account-1", namespace: "tenant" } };
    const second = { ...desiredAccount, metadata: { name: "account-2", namespace: "tenant" } };
    const third = { ...desiredAccount, metadata: { name: "account-3", namespace: "tenant" } };
    const persisted = (obj: typeof first, uid: string) => ({
      ...obj,
      metadata: { ...obj.metadata, uid, resourceVersion: "1" },
    });
    const firstObserved = persisted(first, "uid-1");
    const secondObserved = persisted(second, "uid-2");
    const thirdObserved = persisted(third, "uid-3");

    let writes = 0;
    await cache.apply("control", first, undefined, async () => ((writes += 1), firstObserved));
    await cache.apply("control", second, undefined, async () => ((writes += 1), secondObserved));
    // Touch first so second becomes the LRU entry.
    await cache.apply("control", first, firstObserved, async () => ((writes += 1), firstObserved));
    assert.equal(writes, 2);
    await cache.apply("control", third, undefined, async () => ((writes += 1), thirdObserved));
    // First was refreshed and remains cached; second was evicted.
    await cache.apply("control", first, firstObserved, async () => ((writes += 1), firstObserved));
    assert.equal(writes, 3);
    await cache.apply(
      "control",
      second,
      secondObserved,
      async () => ((writes += 1), secondObserved),
    );
    assert.equal(writes, 4);

    // Terminating objects must never hit cache.
    await cache.apply(
      "control",
      second,
      {
        ...secondObserved,
        metadata: { ...secondObserved.metadata, deletionTimestamp: new Date() },
      },
      async () => ((writes += 1), secondObserved),
    );
    assert.equal(writes, 5);
  });
}
