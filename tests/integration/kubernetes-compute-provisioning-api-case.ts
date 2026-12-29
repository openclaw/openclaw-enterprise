import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Type, type TSchema, type Static } from "typebox";
import { Check } from "typebox/value";
import { kubernetesConfigurationName } from "../../apps/controller/src/drivers/configuration/kubernetes/index.ts";
import type {
  KubernetesComputeDriver,
  kubernetesNamespaceName as namespaceName,
} from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { parseProductionChart, renderProductionChart } from "../helpers/production-chart.ts";
import { gatewayRoutingValues } from "../helpers/production-chart-network-fixture.ts";
import { namedChartResource } from "../helpers/production-chart-resource.ts";
import { ErrorResponse } from "../../packages/contracts/src/api/common.ts";
import {
  AgentDeploymentStatusResponse,
  AgentProvisioningResponse,
  AgentProvisioningStatusResponse,
  AgentListResponse,
  AgentReadResponse,
  AgentResponse,
  AgentRevisionListResponse,
  AgentRevisionReadResponse,
  AgentRevisionResponse,
  ConfigurationResponse,
  CredentialSourceResponse,
  IAMRoleResponse,
  NamespaceResponse,
} from "../../packages/contracts/src/api/resources.ts";
import {
  createScopedController,
  deleteNamespaces,
  fixtureImage,
  gatewayName,
  harnessWorkspaceClaimName,
  hash,
  kubectl,
  missing,
  resource,
  revisionName,
  waitFor,
} from "../helpers/kubernetes-compute-real.mjs";
import {
  createProvisioningApiFixture,
  type ProvisioningContext,
  provisioningRequestBody,
  readProvisioningResponse,
} from "../helpers/kubernetes-provisioning-api.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const Uid = Type.Object({ uid: Type.String({ minLength: 1 }) });
const StringRecord = Type.Record(Type.String(), Type.String());
const Secret = Type.Object({ metadata: Uid, data: StringRecord });
const ConfigurationMetadata = Type.Object({
  metadata: Type.Object({ annotations: StringRecord }),
});
const RenderedConfiguration = Type.Object({
  immutable: Type.Boolean(),
  data: Type.Object({ "openclaw.json": Type.String() }),
});
const Claim = Type.Object({
  metadata: Type.Object({ ...Uid.properties, deletionTimestamp: Type.Optional(Type.String()) }),
  spec: Type.Object({
    resources: Type.Object({ requests: Type.Object({ storage: Type.String() }) }),
  }),
});

async function readResource<Schema extends TSchema>(
  schema: Schema,
  kind: string,
  name: string,
  namespace: string,
): Promise<Static<Schema>> {
  const value: unknown = await resource(kind, name, namespace);
  assert.ok(Check(schema, value), `Malformed Kubernetes ${kind} ${namespace}/${name}`);
  return value;
}

function observePreparationFailures(
  context: ProvisioningContext,
  driver: KubernetesComputeDriver,
  agentId: string,
) {
  const prepareRevision = driver.prepareRevision.bind(driver);
  const failures: string[] = [];
  const observation = context.mock.method(
    driver,
    "prepareRevision",
    async (...args: Parameters<typeof prepareRevision>) => {
      try {
        return await prepareRevision(...args);
      } catch (error) {
        if (args[0].agentId === agentId) {
          failures.push(error instanceof Error ? error.message : String(error));
        }
        throw error;
      }
    },
  );
  return { failures, restore: () => observation.mock.restore() };
}

// TypeScript declarations omit private method signatures. Preserve the real call and
// inspect only the fields observed by this case, starting from unknown arguments.
function observeDriverCall(
  driver: KubernetesComputeDriver,
  method: "reconcile" | "deleteGatewayPrivateStateClaim",
  observe: (args: readonly unknown[], error?: unknown) => void | Promise<void>,
): () => void {
  const original: unknown = driver[method];
  assert.ok(typeof original === "function");
  const own = Object.getOwnPropertyDescriptor(driver, method);
  Object.defineProperty(driver, method, {
    configurable: true,
    value: async (...args: unknown[]) => {
      let result: unknown;
      try {
        result = await Reflect.apply(original, driver, args);
      } catch (error) {
        await observe(args, error);
        throw error;
      }
      await observe(args);
      return result;
    },
  });
  return () => {
    if (own === undefined) {
      Reflect.deleteProperty(driver, method);
    } else {
      Object.defineProperty(driver, method, own);
    }
  };
}

async function installTenantBindingReconciler(
  context: ProvisioningContext,
  platformNamespace: string,
  gateway: string,
) {
  assert.ok(fixtureImage);
  const release = "tenant-" + hash(platformNamespace, 8);
  const reconciler = "openclaw-enterprise-tenant-bindings";
  const clusterName = release + "-openclaw-tenant-bindings";
  const markerWriter = clusterName + "-namespace-writer";
  const slices = JSON.parse(
    await kubectl(
      "get",
      "endpointslices",
      "-n",
      "default",
      "-l",
      "kubernetes.io/service-name=kubernetes",
      "-o",
      "json",
    ),
  ).items;
  const endpoint = slices[0];
  assert.ok(endpoint?.endpoints[0]?.addresses[0] && endpoint.ports[0]?.port);
  const address = endpoint.endpoints[0].addresses[0];
  const port = endpoint.ports[0].port;
  // Render the actual chart, including the limited API egress policy. The fixture
  // substitutes its local Node image for the pinned controller image only.
  const rendered = await renderProductionChart(
    {
      ...gatewayRoutingValues,
      "gatewayRouting.gatewayName": gateway,
      "gatewayRouting.envoyNamespace": platformNamespace,
      "tenantRoleBindings.enabled": true,
      "cluster.cidrs[0]": address + (address.includes(":") ? "/128" : "/32"),
      "cluster.port": port,
    },
    { release, namespace: platformNamespace },
  );
  const tenantApi = release + "-openclaw-tenant-api";
  const tenantConfiguration = release + "-openclaw-tenant-configuration";
  const tenantWorker = release + "-openclaw-tenant-worker";
  const tenantRoles = [tenantApi, tenantConfiguration, tenantWorker];
  const objects = (await parseProductionChart(rendered.stdout)).filter(
    (object) =>
      Check(namedChartResource, object) &&
      (object.metadata.name === reconciler ||
        object.metadata.name === clusterName ||
        object.metadata.name === clusterName + "-markers" ||
        (object.kind === "ClusterRole" && tenantRoles.includes(object.metadata.name)) ||
        (object.kind === "ServiceAccount" && object.metadata.name === "openclaw-enterprise-api") ||
        (object.kind === "NetworkPolicy" &&
          object.metadata.name === "openclaw-enterprise-default-deny")),
  );
  const cronJob = objects.find(
    (object) => Check(namedChartResource, object) && object.kind === "CronJob",
  );
  const cronSpec = asRecord(asRecord(cronJob)?.spec);
  assert.ok(cronSpec);
  cronSpec.suspend = true;
  const directory = await mkdtemp(join(tmpdir(), "oce-tenant-bindings-"));
  const manifest = join(directory, "resources.json");
  context.after(async () => {
    // Revoke the bind privilege before removing its admission policies.
    await kubectl(
      "delete",
      "clusterrolebinding",
      clusterName,
      markerWriter,
      "--ignore-not-found=true",
    );
    await kubectl("delete", "clusterrole", markerWriter, "--ignore-not-found=true");
    await kubectl("delete", "-f", manifest, "-n", platformNamespace, "--ignore-not-found=true");
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(manifest, JSON.stringify({ apiVersion: "v1", kind: "List", items: objects }));
  await kubectl("apply", "-f", manifest, "-n", platformNamespace);
  await kubectl(
    "set",
    "image",
    "cronjob/" + reconciler,
    "reconcile=" + fixtureImage,
    "-n",
    platformNamespace,
  );

  const actor = "system:serviceaccount:" + platformNamespace + ":" + reconciler;
  const apiSecrets = "openclaw-enterprise-api-secrets";
  const apiConfiguration = "openclaw-enterprise-api-configuration";
  const createBinding = (
    namespace: string,
    name: string,
    role: string,
    account: string,
    ...flags: string[]
  ) =>
    kubectl(
      "create",
      "rolebinding",
      name,
      "--clusterrole=" + role,
      "--serviceaccount=" + platformNamespace + ":" + account,
      "--namespace",
      namespace,
      ...flags,
    );
  return async (placement: string, otherPlacement: string) => {
    // Prove the policies deny requests while the reconciler is still unprivileged.
    await assert.rejects(
      kubectl("auth", "can-i", "create", "rolebindings", "-n", platformNamespace, "--as=" + actor),
      { code: 1, stdout: "no\n" },
    );
    await waitFor("tenant binding admission policy", async () => {
      try {
        await createBinding(
          platformNamespace,
          clusterName + "-admission-probe",
          tenantApi,
          "openclaw-enterprise-api",
          "--dry-run=server",
        );
        return undefined;
      } catch (error) {
        return String(error).includes("ValidatingAdmissionPolicy '" + clusterName + "'")
          ? true
          : undefined;
      }
    });
    await waitFor("managed Namespace identity admission policy", async () => {
      try {
        await kubectl(
          "label",
          "namespace",
          placement,
          "app.kubernetes.io/managed-by=foreign",
          "--overwrite",
          "--dry-run=server",
        );
        return undefined;
      } catch (error) {
        return String(error).includes(
          "Only the OCC Worker can change managed Namespace identity markers",
        )
          ? true
          : undefined;
      }
    });
    await kubectl(
      "create",
      "clusterrolebinding",
      clusterName,
      "--clusterrole=" + clusterName,
      "--serviceaccount=" + platformNamespace + ":" + reconciler,
    );

    // A namespace controller with only subresource permissions can update metadata
    // unrelated to OCC ownership. The same identity must preserve the OCC markers.
    await kubectl(
      "create",
      "clusterrole",
      markerWriter,
      "--verb=update",
      "--resource=namespaces/status,namespaces/finalize",
      "--resource-name=" + placement,
    );
    await kubectl(
      "create",
      "clusterrolebinding",
      markerWriter,
      "--clusterrole=" + markerWriter,
      "--user=" + markerWriter,
    );
    const namespaceManifest = join(directory, "namespace.json");
    for (const subresource of ["status", "finalize"]) {
      // The finalize endpoint accepts PUT. Send the full Namespace on each
      // dry-run so the only changes under test are the submitted annotations.
      const replace = async (annotations: Record<string, string>) => {
        const current = await resource("namespace", placement);
        Object.assign(current.metadata.annotations, annotations);
        await writeFile(namespaceManifest, JSON.stringify(current));
        await kubectl(
          "replace",
          "--raw=/api/v1/namespaces/" + placement + "/" + subresource + "?dryRun=All",
          "-f",
          namespaceManifest,
          "--as=" + markerWriter,
        );
      };
      await replace({ "openclaw.dev/admission-test": "allowed" });
      await assert.rejects(
        replace({ "openclaw.dev/namespace-id": "ns_invalid" }),
        /Only the OCC Worker can change managed Namespace identity markers/,
      );
    }

    await assert.rejects(
      createBinding(
        placement,
        apiSecrets,
        tenantApi,
        reconciler,
        "--as=" + actor,
        "--dry-run=server",
      ),
      /The reconciler can bind only the chart tenant roles/,
    );
    const bindingManifest = join(directory, "binding.json");
    await writeFile(
      bindingManifest,
      JSON.stringify({
        apiVersion: "rbac.authorization.k8s.io/v1",
        kind: "RoleBinding",
        metadata: {
          name: apiSecrets,
          namespace: placement,
          finalizers: ["openclaw.dev/admission-test"],
        },
        roleRef: { apiGroup: "rbac.authorization.k8s.io", kind: "ClusterRole", name: tenantApi },
        subjects: [
          { kind: "ServiceAccount", name: "openclaw-enterprise-api", namespace: platformNamespace },
        ],
      }),
    );
    await assert.rejects(
      kubectl("create", "-f", bindingManifest, "--as=" + actor, "--dry-run=server"),
      /The reconciler cannot add or change RoleBinding finalizers/,
    );

    const runJob = async (condition: "complete" | "failed") => {
      const job = "tenant-bindings-" + hash(randomUUID(), 8);
      await kubectl("create", "job", job, "--from=cronjob/" + reconciler, "-n", platformNamespace);
      await kubectl(
        "wait",
        "job/" + job,
        "--for=condition=" + condition,
        "--timeout=120s",
        "-n",
        platformNamespace,
      );
      return job;
    };
    // A conflicting immutable role reference blocks one API grant. The Worker
    // must still lack its grant there, even as a later Namespace gets all three.
    await createBinding(placement, apiSecrets, tenantApi, "openclaw-enterprise-api");
    await createBinding(placement, apiConfiguration, tenantApi, "openclaw-enterprise-api");
    const existingSecrets = await resource("rolebinding", apiSecrets, placement);
    const failedJob = await runJob("failed");
    assert.match(
      await kubectl("logs", "job/" + failedJob, "-n", platformNamespace),
      new RegExp(`Tenant binding failed: ${placement}/${apiConfiguration}:`),
    );
    assert.equal(await missing("rolebinding", "openclaw-enterprise-worker", placement), true);
    assert.equal(await missing("rolebinding", "openclaw-enterprise-worker", otherPlacement), false);
    assert.equal(
      (await resource("rolebinding", apiSecrets, placement)).metadata.resourceVersion,
      existingSecrets.metadata.resourceVersion,
    );
    await kubectl("delete", "rolebinding", apiConfiguration, "-n", placement);
    await runJob("complete");
    await assert.rejects(
      kubectl(
        "patch",
        "rolebinding",
        apiSecrets,
        "-n",
        placement,
        "--as=" + actor,
        "--type=merge",
        '--patch={"metadata":{"finalizers":["openclaw.dev/admission-test"]}}',
        "--dry-run=server",
      ),
      /The reconciler cannot add or change RoleBinding finalizers/,
    );
    const expected = [
      [apiSecrets, tenantApi, "openclaw-enterprise-api"],
      [apiConfiguration, tenantConfiguration, "openclaw-enterprise-api"],
      ["openclaw-enterprise-worker", tenantWorker, "openclaw-enterprise-worker"],
    ] as const;
    for (const [name, role, account] of expected) {
      const observed = await resource("rolebinding", name, placement);
      assert.deepEqual(observed.roleRef, {
        apiGroup: "rbac.authorization.k8s.io",
        kind: "ClusterRole",
        name: role,
      });
      assert.deepEqual(observed.subjects, [
        { kind: "ServiceAccount", name: account, namespace: platformNamespace },
      ]);
    }
  };
}

export async function runProvisioningApiCase(
  context: ProvisioningContext,
  {
    driver,
    kubernetesNamespaceName,
    controller,
    platformNamespace,
    gatewayName: gateway,
  }: {
    driver: KubernetesComputeDriver;
    kubernetesNamespaceName: typeof namespaceName;
    controller: Awaited<ReturnType<typeof createScopedController>>;
    platformNamespace: string;
    gatewayName: string;
  },
) {
  let handoffWorkerStop: Promise<void> | undefined;
  // OCC TokenService custody is installation-owned and stays outside tenant placement.
  const installationSecretNamespace = `oce-provisioning-secrets-${hash(randomUUID())}`;
  let sourcesRetired = true;
  context.after(async () => {
    if (!sourcesRetired) {
      throw new Error(
        `Provisioning Source cleanup did not settle; preserve private store Namespace ${installationSecretNamespace} and reset the disposable test database before reuse.`,
      );
    }
    await deleteNamespaces(installationSecretNamespace);
  });
  await kubectl("create", "namespace", installationSecretNamespace);
  await kubectl(
    "create",
    "rolebinding",
    "openclaw-controller",
    "--namespace",
    installationSecretNamespace,
    `--clusterrole=${controller.tenantRole}`,
    `--serviceaccount=${platformNamespace}:${controller.account}`,
  );
  const fixture = await createProvisioningApiFixture(
    context,
    driver,
    controller.authentication,
    installationSecretNamespace,
    (event) => {
      if (event.code === "PROVISIONING_DEPLOYMENT_PENDING" && handoffWorkerStop === undefined) {
        handoffWorkerStop = fixture.stopWorker();
      }
    },
  );
  context.after(async () => {
    await Promise.all(
      fixture.bootstrapNamespaceIds.map((namespaceId) =>
        deleteNamespaces(kubernetesNamespaceName(namespaceId)),
      ),
    );
  });
  const waitForFailedWork = (description: string, workKey: string) =>
    waitFor(description, async () => {
      const work = await fixture.readWork(workKey);
      return work?.state === "failed_permanent" ? work : undefined;
    });
  // Use two real API-created Namespaces so a failed first grant cannot hide
  // progress for a later Namespace in Kubernetes list order.
  const namespaces = [];
  for (let index = 0; index < 2; index++) {
    const response = await fixture.requestChecked(NamespaceResponse, 201, "POST", "/namespaces", {
      name: `k8s-provision-${randomUUID().slice(0, 8)}`,
    });
    const name = kubernetesNamespaceName(response.data.id);
    namespaces.push({ name, owner: response.data });
    context.after(() => deleteNamespaces(name));
  }
  namespaces.sort((a, b) => a.name.localeCompare(b.name));
  const [first, second] = namespaces;
  assert.ok(first && second);
  const { name: placement, owner: namespaceOwner } = first;
  const { name: otherPlacement } = second;
  const namespacePath = `/namespaces/${namespaceOwner.id}`;
  const reconcileBindings = await installTenantBindingReconciler(
    context,
    platformNamespace,
    gateway,
  );
  await fixture.startWorker();
  for (const { name } of namespaces) {
    await waitFor(`worker to create provisioning namespace ${name}`, async () =>
      (await missing("namespace", name))
        ? undefined
        : (await resource("namespace", name)).status.phase === "Active",
    );
  }
  // The scoped Worker has only namespace authority until the rendered job
  // grants the chart roles. A normal OCC Namespace stays in provisioning.
  assert.equal(
    (await fixture.requestChecked(NamespaceResponse, 200, "GET", namespacePath)).data.status,
    "provisioning",
  );
  await reconcileBindings(placement, otherPlacement);
  await waitFor("provisioning tenant Namespace to become ready", async () => {
    const observed = await fixture.requestChecked(
      NamespaceResponse,
      200,
      "GET",
      `/namespaces/${namespaceOwner.id}`,
    );

    return observed.data.status === "ready" ? observed.data : undefined;
  });
  await fixture.stopWorker();

  const modelPat = `at-kubernetes-fixture-${randomUUID()}`;
  sourcesRetired = false;
  const modelSource = await fixture.requestChecked(
    CredentialSourceResponse,
    201,
    "POST",
    `${namespacePath}/credential-sources`,
    {
      name: `Provisioning model key ${randomUUID().slice(0, 8)}`,
      type: "static",
      config: { provider_preset: "codex-pat" },
      secret: modelPat,
    },
  );

  const previewSource = await fixture.requestChecked(
    CredentialSourceResponse,
    201,
    "POST",
    `${namespacePath}/credential-sources`,
    {
      name: `Preview Source ${randomUUID()}`,
      type: "static",
      config: { provider_preset: "openai" },
      secret: `fixture-${randomUUID()}`,
    },
  );
  // This Kubernetes Installation has no Sandbox or protected staging. The API must refuse
  // an authorized owner with a real ready Source before reading the upload; a wrong preset
  // must not be confused with an unavailable Driver. No Agent may be created.
  const target = {
    name: "Reviewed Gateway",
    model: "openai/gpt-5.1",
    sourceId: previewSource.data.id,
  };
  const listAgents = () =>
    fixture.requestChecked(AgentListResponse, 200, "GET", `${namespacePath}/agents`);
  const initialAgents = await listAgents();
  const unavailable = await fixture.previewWithoutBody(namespaceOwner.id, target);
  assertApiError(unavailable, 409, "RESOURCE_CONFLICT", "authorized pre-upload staging refusal");
  assert.equal(
    readProvisioningResponse(ErrorResponse, unavailable).error.details?.[0]?.message,
    "unavailable",
  );
  const wrongSource = await fixture.previewWithoutBody(namespaceOwner.id, {
    ...target,
    sourceId: modelSource.data.id,
  });
  assertApiError(wrongSource, 409, "RESOURCE_CONFLICT");
  assert.match(
    readProvisioningResponse(ErrorResponse, wrongSource).error.message,
    /OpenAI provider preset/,
  );
  assertApiError(
    await fixture.previewWithoutBody(namespaceOwner.id, target, "application/json"),
    415,
    "UNSUPPORTED_MEDIA_TYPE",
  );
  assertApiError(
    await fixture.previewWithoutBody(namespaceOwner.id, { ...target, archive: "example.tar.gz" }),
    400,
    "INVALID_REQUEST",
  );
  // Missing metadata is a client error. A valid ID that the administrator can operate
  // but that does not exist is a hidden resource, not an unavailable staging backend.
  assertApiError(
    await fixture.previewWithoutBody(namespaceOwner.id, { name: target.name, model: target.model }),
    400,
    "INVALID_REQUEST",
  );
  const unknownSource = await fixture.previewWithoutBody(namespaceOwner.id, {
    ...target,
    sourceId: `cs_${randomUUID()}`,
  });
  assertApiError(unknownSource, 404, "NOT_FOUND");
  assert.equal(
    readProvisioningResponse(ErrorResponse, unknownSource).error.message,
    "The requested platform resource was not found.",
  );
  const absent = await fixture.request(
    "GET",
    `${namespacePath}/agents/import-preview/${randomUUID()}`,
  );
  assertApiError(absent, 409, "RESOURCE_CONFLICT");
  assert.equal(
    readProvisioningResponse(ErrorResponse, absent).error.details?.[0]?.message,
    "expired",
  );
  assert.deepEqual((await listAgents()).data, initialAgents.data);

  const slackBotSource = await fixture.requestChecked(
    CredentialSourceResponse,
    201,
    "POST",
    `${namespacePath}/credential-sources`,
    {
      name: `Provisioning Slack bot token ${randomUUID().slice(0, 8)}`,
      type: "static",
      secret: `xoxb-${randomUUID()}`,
    },
  );

  // The regular provisioning API must admit separately identified proxy users
  // without changing the platform's workspace identity. This fixture proves
  // persisted handoff and the Compute-rendered Gateway document, not OIDC login
  // or native Gateway authorization.
  const gatewayAuth = {
    mode: "trusted-proxy",
    trustedProxy: {
      userHeader: "x-occ-identity",
      allowUsers: ["occ-workspace-files", "oidc:member-01", "oidc:maintainer-02"],
    },
    identityScopes: {
      "occ-workspace-files": ["operator.admin"],
      "oidc:member-01": ["operator.read", "operator.write"],
      "oidc:maintainer-02": ["operator.admin"],
    },
  };
  const requestedBody = provisioningRequestBody({
    modelSourceId: modelSource.data.id,
    slackBotSourceRef: slackBotSource.data.ref,
    gatewayAuth,
  });
  // This fixture proves provisioning and retained storage. Enabled channels
  // require the separate real Envoy/runtime workflow, not a synthetic provider.
  const body = {
    ...requestedBody,
    configuration: {
      ...requestedBody.configuration,
      values: {
        ...requestedBody.configuration.values,
        channels: {
          slack: { ...requestedBody.configuration.values.channels.slack, enabled: false },
        },
      },
    },
  };
  assert.equal(
    JSON.stringify(body).includes(modelPat),
    false,
    "provisioning must carry only Source references, not Secret values",
  );
  assert.equal(
    JSON.stringify(body).includes("xoxb-"),
    false,
    "provisioning must carry only Source references, not Slack token values",
  );
  // Reject unsafe legacy enrollment and malformed human grants at the real
  // provisioning boundary, before committing an Agent or queuing deployment.
  const invalidGrants: [unknown, string][] = [
    [
      {
        ...gatewayAuth,
        trustedProxy: {
          ...gatewayAuth.trustedProxy,
          deviceAutoApprove: { enabled: true, scopes: [" operator.admin "] },
        },
      },
      "gateway.auth.trustedProxy.deviceAutoApprove.scopes",
    ],
    [
      {
        ...gatewayAuth,
        identityScopes: { ...gatewayAuth.identityScopes, "oidc:member-01": "operator.read" },
      },
      "gateway.auth.identityScopes",
    ],
    ...["operator.reed", " operator.read", "operator.read "].map((scope): [unknown, string] => [
      {
        ...gatewayAuth,
        identityScopes: {
          ...gatewayAuth.identityScopes,
          "oidc:member-01": [scope],
        },
      },
      "gateway.auth.identityScopes",
    ]),
    ...["", " oidc:member-01", "oidc:member-01 ", "oidc:removed-03"].map(
      (identity): [unknown, string] => [
        {
          ...gatewayAuth,
          identityScopes: {
            ...gatewayAuth.identityScopes,
            [identity]: ["operator.admin"],
          },
        },
        "gateway.auth.identityScopes",
      ],
    ),
  ];
  for (const [auth, setting] of invalidGrants) {
    const invalid = {
      ...body,
      configuration: {
        ...body.configuration,
        values: {
          ...body.configuration.values,
          gateway: { ...body.configuration.values.gateway, auth },
        },
      },
    };
    const denied = await fixture.request("POST", `${namespacePath}/agents/provision`, invalid);
    assert.equal(denied.status, 409, JSON.stringify(denied.body));
    const { error } = readProvisioningResponse(ErrorResponse, denied);
    assert.equal(error.code, "RESOURCE_CONFLICT");
    assert.ok(error.message.includes(setting));
  }
  const admitted = await fixture.requestChecked(
    AgentProvisioningResponse,
    202,
    "POST",
    `${namespacePath}/agents/provision`,
    body,
  );

  assert.match(admitted.data.provisioning.url, /^\/namespaces\//);
  await fixture.startWorker();
  const provisioned = await waitFor(
    "Kubernetes provisioning to queue its first deployment wait",
    async () => {
      const observed = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        200,
        "GET",
        admitted.data.provisioning.url,
      );

      assert.notEqual(observed.data.status, "failed", JSON.stringify(observed));
      // The handoff commits revisionId while the worker still holds the provisioning lease
      // ("running"); its deployment wait is deferred ("queued") in a later transaction.
      // Inspect the handoff only after that deferral has committed (finding 1253).
      return observed.data.revisionId !== undefined && observed.data.status === "queued"
        ? observed.data
        : undefined;
    },
  );
  // A poll can see "queued" just before the pending event stops the worker; this stop covers it.
  await handoffWorkerStop;
  await fixture.stopWorker();
  assert.equal(provisioned.status, "queued");
  assert.equal(fixture.slackValidations.length, 0);
  assert.ok(provisioned.agentId);
  assert.ok(provisioned.configurationId);
  assert.ok(provisioned.revisionId);

  const revisions = await fixture.requestChecked(
    AgentRevisionListResponse,
    200,
    "GET",
    `${namespacePath}/agents/${provisioned.agentId}/revisions`,
  );

  assert.equal(revisions.data.length, 1);
  const [revision] = revisions.data;
  assert.ok(revision);
  assert.equal(revision.id, provisioned.revisionId);
  // The list returns a summary; the admitted Compute placement is on the exact revision.
  const exactRevision = await fixture.requestChecked(
    AgentRevisionReadResponse,
    200,
    "GET",
    `${namespacePath}/agents/${provisioned.agentId}/revisions/${provisioned.revisionId}`,
  );

  assert.ok("compute" in exactRevision.data);
  assert.equal(exactRevision.data.compute.id, driver.id);
  assert.partialDeepStrictEqual(exactRevision.data.harnessAuth, body.harnessAuth);
  assert.equal(exactRevision.data.compute.implementation, driver.implementation);
  assert.deepEqual(
    exactRevision.data.secretBindings?.SLACK_BOT_TOKEN?.source,
    slackBotSource.data.ref,
  );
  assert.deepEqual(
    asRecord(asRecord(exactRevision.data.configuration)?.gateway)?.auth,
    gatewayAuth,
  );

  const configuration = await readResource(
    ConfigurationMetadata,
    "configmap",
    kubernetesConfigurationName(revision.configurationId),
    placement,
  );
  assert.equal(
    configuration.metadata.annotations["openclaw.dev/configuration-id"],
    revision.configurationId,
  );
  assert.equal(configuration.metadata.annotations["openclaw.dev/configuration-generation"], "1");

  const transportName = `transport-${hash(provisioned.agentId)}`;
  const passwordName = `gateway-password-${hash(provisioned.agentId)}`;
  const transport = await readResource(Secret, "secret", transportName, placement);
  const password = await readResource(Secret, "secret", passwordName, placement);
  assert.deepEqual(
    Object.keys(transport.data),
    ["app-server-token"],
    "the canonical app-server credential must be generated before provisioning handoff",
  );
  assert.deepEqual(
    Object.keys(password.data),
    ["gateway-password"],
    "the Gateway password must be a separate canonical credential",
  );
  // Seed an owned pre-upgrade RWX workspace without altering any supported Agent.
  // No RWX provisioner is needed: rejection must happen before mounting the claim.
  const legacyConfiguration = await fixture.requestChecked(
    ConfigurationResponse,
    201,
    "POST",
    `${namespacePath}/configurations`,
    {
      kind: "agent",
      values: {
        gateway: body.configuration.values.gateway,
        agents: body.configuration.values.agents,
      },
    },
  );

  const legacy = await fixture.requestChecked(
    AgentResponse,
    201,
    "POST",
    `${namespacePath}/agents`,
    {
      name: `legacy-rwx-${randomUUID()}`,
      configurationId: legacyConfiguration.data.id,
      executionMode: "dedicated",
      harnessAuth: body.harnessAuth,
      credentialSources: [{ sourceId: modelSource.data.id }],
    },
  );

  const legacyPath = `${namespacePath}/agents/${legacy.data.id}`;
  const role = await fixture.requestChecked(
    IAMRoleResponse,
    201,
    "POST",
    `${namespacePath}/iam/roles`,
    {
      name: `legacy-rwx-sources-${randomUUID()}`,
      permissions: [{ action: "operate", resourceKind: "credential_source" }],
    },
  );

  const legacyGrant = await fixture.request("POST", `${namespacePath}/iam/access-bindings`, {
    subjectKind: "identity",
    subjectId: legacy.data.servicePrincipalId,
    roleId: role.data.id,
    resourceKind: "credential_source",
    resourceId: modelSource.data.id,
  });
  assert.equal(legacyGrant.status, 201, JSON.stringify(legacyGrant.body));
  const credentials = await fixture.request("POST", `${legacyPath}/runtime-credentials`, {});
  assert.equal(credentials.status, 200, JSON.stringify(credentials.body));
  const workspaceName = harnessWorkspaceClaimName(legacy.data.id);
  const gatewayStateName = `gateway-state-${hash(legacy.data.id)}`;
  const claimDirectory = await temporaryDirectory(context, "openclaw-legacy-rwx-");
  const applyClaim = async (
    name: string,
    agentId: string,
    accessMode: "ReadWriteOnce" | "ReadWriteMany",
    storage: string,
  ) => {
    const claimPath = join(claimDirectory, `${name}.json`);
    await writeFile(
      claimPath,
      JSON.stringify({
        apiVersion: "v1",
        kind: "PersistentVolumeClaim",
        metadata: {
          name,
          namespace: placement,
          labels: {
            "app.kubernetes.io/managed-by": "openclaw-enterprise",
            "openclaw.dev/namespace": namespaceOwner.id,
            "openclaw.dev/agent": agentId,
          },
          annotations: {
            "openclaw.dev/namespace-id": namespaceOwner.id,
            "openclaw.dev/agent-id": agentId,
          },
        },
        spec: {
          accessModes: [accessMode],
          volumeMode: "Filesystem",
          storageClassName: "local-path",
          resources: { requests: { storage } },
        },
      }),
      { mode: 0o600 },
    );
    await kubectl("apply", "--filename", claimPath);
    return readResource(Claim, "persistentvolumeclaim", name, placement);
  };
  const originalWorkspace = await applyClaim(
    workspaceName,
    legacy.data.id,
    "ReadWriteMany",
    "40Gi",
  );
  const originalGatewayState = await applyClaim(
    gatewayStateName,
    legacy.data.id,
    "ReadWriteOnce",
    "1024Gi",
  );
  // Observe the real Driver failure without replacing its Kubernetes client or behavior.
  // A generic worker failure alone could otherwise pass for an unrelated configuration error.
  const preparation = observePreparationFailures(context, driver, legacy.data.id);
  const deployment = await fixture.requestChecked(
    AgentRevisionResponse,
    202,
    "POST",
    `${legacyPath}/deploy`,
    { development: true },
  );

  // The fixture cannot reach runtime readiness. The Worker retires this Source-backed
  // candidate before reporting failure, so read the real ConfigMap while it exists.
  const gatewayConfigName = `${gatewayName(provisioned.agentId)}-rev-${hash(provisioned.revisionId)}`;
  const provisionedClaimName = `gateway-state-${hash(provisioned.agentId)}`;
  let renderedGatewayConfiguration: Static<typeof RenderedConfiguration> | undefined;
  let claimReconciliations = 0;
  const restoreReconciliation = observeDriverCall(
    driver,
    "reconcile",
    async ([desired, ownership], error) => {
      if (error !== undefined || asRecord(ownership)?.agentId !== provisioned.agentId) {
        return;
      }
      const object = asRecord(desired);
      const metadata = asRecord(object?.metadata);
      if (metadata?.namespace !== placement) {
        return;
      }
      if (object?.kind === "ConfigMap" && metadata.name === gatewayConfigName) {
        renderedGatewayConfiguration ??= await readResource(
          RenderedConfiguration,
          "configmap",
          gatewayConfigName,
          placement,
        );
      }
      if (object?.kind === "PersistentVolumeClaim" && metadata.name === provisionedClaimName) {
        claimReconciliations += 1;
      }
    },
  );
  context.after(restoreReconciliation);

  await fixture.startWorker();
  const failedDeployment = await waitForFailedWork(
    "legacy RWX deployment to fail",
    `agent_revision:${deployment.data.id}:reconcile`,
  );
  preparation.restore();
  assert.deepEqual(
    new Set(preparation.failures),
    new Set([`Refusing invalid PersistentVolumeClaim ${workspaceName}.`]),
  );
  assert.equal(failedDeployment.reason_code, "DEPENDENCY_UNAVAILABLE");
  // Fixture images do not implement the model runtime. Its real deployment failure
  // must close the original provisioning request without creating another Agent.
  const initialFailure = await waitFor(
    "first deployment failure on provisioning status",
    async () => {
      const observed = await fixture.requestChecked(
        AgentProvisioningStatusResponse,
        200,
        "GET",
        admitted.data.provisioning.url,
      );

      return observed.data.status === "failed" ? observed.data : undefined;
    },
  );
  assert.equal(initialFailure.agentId, provisioned.agentId);
  assert.equal(initialFailure.revisionId, provisioned.revisionId);
  assert.ok(renderedGatewayConfiguration, "Compute must write the immutable Gateway ConfigMap");
  assert.equal(await missing("configmap", gatewayConfigName, placement), true);
  assert.equal(renderedGatewayConfiguration.immutable, true);
  const renderedGateway: unknown = JSON.parse(renderedGatewayConfiguration.data["openclaw.json"]);
  assert.deepEqual(
    asRecord(asRecord(renderedGateway)?.gateway)?.auth,
    {
      ...gatewayAuth,
      trustedProxy: { ...gatewayAuth.trustedProxy, requiredHeaders: ["x-openclaw-scopes"] },
    },
    "the provisioning worker must preserve human identities and grants in the rendered Gateway ConfigMap",
  );
  const provisionedPath = `${namespacePath}/agents/${provisioned.agentId}`;
  const originalClaim = await readResource(
    Claim,
    "persistentvolumeclaim",
    provisionedClaimName,
    placement,
  );
  // Verify the API server round-trip, not just the requested representation.
  // The fixture exercises claim metadata without writing 1Ti of data.
  assert.equal(originalClaim.spec.resources.requests.storage, "1Ti");
  // A second API-admitted revision must reuse state even though these fixture images
  // cannot complete native model enrollment. This is storage proof, not model proof.
  await waitForFailedWork(
    "original fixture deployment work to finish",
    `agent_revision:${provisioned.revisionId}:reconcile`,
  );
  const previousReconciliations = claimReconciliations;
  const replacement = await fixture.requestChecked(
    AgentRevisionResponse,
    202,
    "POST",
    `${provisionedPath}/deploy`,
    { development: true },
  );

  assert.notEqual(replacement.data.id, provisioned.revisionId);
  await waitForFailedWork(
    "replacement fixture deployment to finish",
    `agent_revision:${replacement.data.id}:reconcile`,
  );
  restoreReconciliation();
  // ConfigMap creation precedes PVC verification. Only a successful real
  // reconciliation proves this replacement accepted the retained claim.
  assert.ok(
    claimReconciliations > previousReconciliations,
    "the replacement must reuse the Gateway state claim",
  );
  const retainedClaim = await readResource(
    Claim,
    "persistentvolumeclaim",
    provisionedClaimName,
    placement,
  );
  assert.equal(retainedClaim.metadata.uid, originalClaim.metadata.uid);
  assert.deepEqual(retainedClaim.spec, originalClaim.spec);

  const initialDeployment = await fixture.requestChecked(
    AgentDeploymentStatusResponse,
    200,
    "GET",
    `${namespacePath}/agents/${provisioned.agentId}/deployments/${provisioned.revisionId}`,
  );
  assert.equal(initialDeployment.data.status, "failed");
  assert.ok(initialFailure.error);
  assert.equal(initialFailure.error.code, initialDeployment.data.error?.code);
  const undeployed = await fixture.requestChecked(AgentReadResponse, 200, "GET", legacyPath);

  assert.equal(undeployed.data.activeRevisionId, undefined);
  assert.equal(await missing("deployment", revisionName(deployment.data), placement), true);
  assert.equal(await missing("deployment", gatewayName(legacy.data.id), placement), true);
  assert.equal(
    (await readResource(Claim, "persistentvolumeclaim", gatewayStateName, placement)).metadata.uid,
    originalGatewayState.metadata.uid,
  );
  const beforeDelete = await readResource(Claim, "persistentvolumeclaim", workspaceName, placement);
  assert.equal(beforeDelete.metadata.uid, originalWorkspace.metadata.uid);
  assert.deepEqual(beforeDelete.spec, originalWorkspace.spec);

  const deleting = await fixture.request("DELETE", legacyPath);
  assert.equal(deleting.status, 202, JSON.stringify(deleting.body));
  const failedDeletion = await waitForFailedWork(
    "legacy RWX deletion to exhaust its retry budget",
    `agent:${legacy.data.id}:reconcile:deleted`,
  );
  assert.equal(failedDeletion.reason_code, "DEPENDENCY_UNAVAILABLE");
  await fixture.stopWorker();
  const retained = await fixture.requestChecked(AgentReadResponse, 200, "GET", legacyPath);

  assert.equal(retained.data.status, "deleting");
  assert.ok("desiredRuntimeState" in retained.data);
  assert.equal(retained.data.desiredRuntimeState, "stopped");
  const rejectedWorkspace = await readResource(
    Claim,
    "persistentvolumeclaim",
    workspaceName,
    placement,
  );
  assert.equal(rejectedWorkspace.metadata.uid, originalWorkspace.metadata.uid);
  assert.deepEqual(rejectedWorkspace.spec, originalWorkspace.spec);
  assert.equal(rejectedWorkspace.metadata.deletionTimestamp, undefined);
  // Final deletion removes Gateway state before Harness workspace validation.
  // This is why the legacy Agent must be discarded with a compatible release.
  assert.equal(
    await missing("persistentvolumeclaim", gatewayStateName, placement),
    true,
    "Gateway state is removed before final deletion rejects the RWX claim",
  );
  assert.equal(await missing("secret", `transport-${hash(legacy.data.id)}`, placement), true);
  assert.equal(
    await missing("secret", `gateway-password-${hash(legacy.data.id)}`, placement),
    true,
  );
  // The unrelated Agent and its canonical credentials are not deleted.
  assert.equal(
    (await fixture.request("GET", `${namespacePath}/agents/${provisioned.agentId}`)).status,
    200,
  );
  assert.equal(
    (await readResource(Secret, "secret", transportName, placement)).metadata.uid,
    transport.metadata.uid,
  );
  // An owned claim with another request size must fail preparation and final
  // deletion without resizing or replacing data. Unlike the RWX case above,
  // the workspace is valid, so refusal comes from Gateway storage itself.
  const mismatched = await fixture.requestChecked(
    AgentResponse,
    201,
    "POST",
    `${namespacePath}/agents`,
    {
      name: `mismatched-storage-${randomUUID()}`,
      configurationId: legacyConfiguration.data.id,
      executionMode: "dedicated",
      harnessAuth: body.harnessAuth,
      credentialSources: [{ sourceId: modelSource.data.id }],
    },
  );

  const mismatchedPath = `${namespacePath}/agents/${mismatched.data.id}`;
  const grant = await fixture.request("POST", `${namespacePath}/iam/access-bindings`, {
    subjectKind: "identity",
    subjectId: mismatched.data.servicePrincipalId,
    roleId: role.data.id,
    resourceKind: "credential_source",
    resourceId: modelSource.data.id,
  });
  assert.equal(grant.status, 201, JSON.stringify(grant.body));
  const sizeCredentials = await fixture.request(
    "POST",
    `${mismatchedPath}/runtime-credentials`,
    {},
  );
  assert.equal(sizeCredentials.status, 200, JSON.stringify(sizeCredentials.body));
  const mismatchedClaimName = `gateway-state-${hash(mismatched.data.id)}`;
  const wrongSizeClaim = await applyClaim(
    mismatchedClaimName,
    mismatched.data.id,
    "ReadWriteOnce",
    "10Gi",
  );
  const sizePreparation = observePreparationFailures(context, driver, mismatched.data.id);
  const sizeDeployment = await fixture.requestChecked(
    AgentRevisionResponse,
    202,
    "POST",
    `${mismatchedPath}/deploy`,
    { development: true },
  );

  await fixture.startWorker();
  await waitForFailedWork(
    "mismatched Gateway request to fail deployment",
    `agent_revision:${sizeDeployment.data.id}:reconcile`,
  );
  sizePreparation.restore();
  assert.deepEqual(
    new Set(sizePreparation.failures),
    new Set([`Refusing invalid PersistentVolumeClaim ${mismatchedClaimName}.`]),
  );
  const rejectedSizeClaim = await readResource(
    Claim,
    "persistentvolumeclaim",
    mismatchedClaimName,
    placement,
  );
  assert.equal(rejectedSizeClaim.metadata.uid, wrongSizeClaim.metadata.uid);
  assert.deepEqual(rejectedSizeClaim.spec, wrongSizeClaim.spec);
  assert.equal(rejectedSizeClaim.metadata.deletionTimestamp, undefined);
  assert.equal(await missing("deployment", gatewayName(mismatched.data.id), placement), true);
  // The public credential cleanup boundary sanitizes ownership errors. Observe
  // the real claim deletion underneath it without changing its result or client.
  const deletionFailures: string[] = [];
  const restoreDeletion = observeDriverCall(
    driver,
    "deleteGatewayPrivateStateClaim",
    ([ownership], error) => {
      if (error !== undefined && asRecord(ownership)?.agentId === mismatched.data.id) {
        deletionFailures.push(error instanceof Error ? error.message : String(error));
      }
    },
  );
  context.after(restoreDeletion);
  const sizeDeletion = await fixture.request("DELETE", mismatchedPath);
  assert.equal(sizeDeletion.status, 202, JSON.stringify(sizeDeletion.body));
  await waitForFailedWork(
    "mismatched Gateway request to block final deletion",
    `agent:${mismatched.data.id}:reconcile:deleted`,
  );
  restoreDeletion();
  assert.deepEqual(
    new Set(deletionFailures),
    new Set([`Refusing invalid PersistentVolumeClaim ${mismatchedClaimName}.`]),
  );
  const untouchedClaim = await readResource(
    Claim,
    "persistentvolumeclaim",
    mismatchedClaimName,
    placement,
  );
  assert.equal(untouchedClaim.metadata.uid, wrongSizeClaim.metadata.uid);
  assert.deepEqual(untouchedClaim.spec, wrongSizeClaim.spec);
  assert.equal(untouchedClaim.metadata.deletionTimestamp, undefined);

  // The two failed deletions still hold the model Source. After proving that
  // Compute preserved both incompatible test claims, remove just those claims
  // and retry deletion through OCC before retiring the shared Source.
  await kubectl(
    "delete",
    "persistentvolumeclaim",
    workspaceName,
    mismatchedClaimName,
    "--namespace",
    placement,
  );
  for (const agentId of [legacy.data.id, mismatched.data.id, provisioned.agentId]) {
    const path = `${namespacePath}/agents/${agentId}`;
    const deletion = await fixture.request("DELETE", path);
    assert.equal(deletion.status, 202, JSON.stringify(deletion.body));
    await waitFor(`Agent ${agentId} deletion to complete`, async () => {
      const work = await fixture.readWork(`agent:${agentId}:reconcile:deleted`);
      assert.notEqual(work?.state, "failed_permanent", JSON.stringify(work));
      const agent = await fixture.request("GET", path);
      assert.ok([200, 404].includes(agent.status), JSON.stringify(agent.body));
      return agent.status === 404 ? true : undefined;
    });
  }
  await waitFor("configured Gateway state claim cleanup", async () =>
    (await missing("persistentvolumeclaim", provisionedClaimName, placement)) ? true : undefined,
  );
  // Release both Sources before teardown removes their private TokenService store.
  const configurationDeletion = await fixture.request(
    "DELETE",
    `${namespacePath}/configurations/${provisioned.configurationId}`,
  );
  assert.equal(configurationDeletion.status, 204, JSON.stringify(configurationDeletion.body));
  for (const id of [slackBotSource.data.id, modelSource.data.id, previewSource.data.id]) {
    const deletion = await fixture.request("DELETE", `${namespacePath}/credential-sources/${id}`);
    assert.equal(deletion.status, 204, JSON.stringify(deletion.body));
  }
  sourcesRetired = true;
}
