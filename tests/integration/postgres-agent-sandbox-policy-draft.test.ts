import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  OpenClawController,
  pluginNetworkAuthorityRetained,
} from "../../packages/occ/src/index.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { FakeSecretCoreV1Api } from "../helpers/kubernetes-secret-core.ts";
import { createHarnessConfiguration } from "../helpers/harness-configuration.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";
import {
  credentialSourceDeliveryBinding,
  installationControllerOptions,
} from "../../apps/controller/src/composition/installation-config.ts";
import { installTokenServiceDriver } from "../../apps/controller/src/composition/token-service.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import {
  buildSandboxInstallation,
  loadSelectedOpenShellAgentInstallation,
} from "./sandbox-driver-installation-fixture.ts";

test(
  "Agent network edits check draft Sources during withdrawal without changing the selected revision",
  requiresPostgres,
  async (t) => {
    const fixture = await createPostgresAgentApp(t, {
      label: "policy-draft",
      authSecret: "policy-draft-postgres-session-secret",
    });
    const { state, principal } = fixture;
    const created = await fixture.inject("POST", "/namespaces", {
      name: `Draft Source change ${randomUUID()}`,
    });
    assert.equal(created.statusCode, 201, created.body);
    const namespace = created.json().data;
    await fixture.controller.handleNamespaceLifecycle(principal.id, namespace.id, "ready");

    // Use the installed Compute, Sandbox and Proxy for admission. The test
    // controls Kubernetes and Workspace calls and does not start a Sandbox.
    const core = new FakeSecretCoreV1Api();
    const placed = core.addNamespace(namespace.id);
    Object.assign(core.namespaces.get(placed)!, { apiVersion: "v1", kind: "Namespace" });
    const runtime = await loadSelectedOpenShellAgentInstallation(t, {
      installation: buildSandboxInstallation(),
      computeId: fixture.controller.selectedDriver("compute").id,
      tokenServiceId: "occ",
      core,
      gatewayClient: workspaceGatewayClient(),
    });
    const controller = new OpenClawController(fixture.controller.installation, {
      state,
      ...installationControllerOptions(runtime),
      credentialSourceDelivery: credentialSourceDeliveryBinding(runtime),
      namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
      backends: runtime.installation.backend,
    });
    for (const capability of ["iam", "configuration", "secret"] as const) {
      const driver = fixture.controller.selectedDriver(capability);
      controller.registerDriver(driver);
      controller.selectDriver(capability, driver.id);
    }
    controller.registerDriver(runtime.computeDriver);
    controller.selectDriver("compute", runtime.computeDriver.id);
    installSelectedSandboxDrivers(controller, runtime);
    await installTokenServiceDriver(
      controller,
      { ...runtime, secretDriver: controller.selectedDriver("secret") },
      state,
    );
    const app = fixture.createApp(controller);
    const request = async (
      method: string,
      path: string,
      body: object | undefined,
      status = 200,
    ) => {
      const result = await fixture.inject(method, path, body, app);
      assert.equal(result.statusCode, status, result.body);
      return result.json().data;
    };
    const root = `/namespaces/${namespace.id}`;
    const configuration = await request(
      "POST",
      `${root}/configurations`,
      { kind: "agent", values: createHarnessConfiguration("codex", "gpt-4.1") },
      201,
    );
    const model = await request(
      "POST",
      `${root}/credential-sources`,
      {
        name: "Model",
        type: "static",
        config: { provider_preset: "openai" },
        secret: randomUUID(),
      },
      201,
    );
    const modelSelection = { sourceId: model.id };
    const agent = await request(
      "POST",
      `${root}/agents`,
      {
        name: "Catalog client",
        executionMode: "dedicated",
        configurationId: configuration.id,
        harnessAuth: { method: "credential_source", sourceId: model.id },
        credentialSources: [modelSelection],
      },
      201,
    );
    const agentPath = `${root}/agents/${agent.id}`;
    const policy = `${agentPath}/sandbox-policy/networking`;
    const catalog = {
      id: "catalog",
      binary: "/**",
      host: "catalog.example.org",
      ports: [{ from: 443, to: 443 }],
    };
    const wildcard = { ...catalog, id: "billing", host: "*.billing.example.org" };
    const alternate = { from: 8443, to: 8443 };
    const ceiling = await controller.getInstallationSandboxNetworkPolicyCeiling(principal.id);
    await controller.updateInstallationSandboxNetworkPolicyCeiling(principal.id, ceiling.version, [
      { ...catalog, host: "*.example.org" },
      { ...catalog, id: "alternate", ports: [alternate] },
      wildcard,
    ]);
    const templateFor = (host: string) => ({
      mode: "static",
      destinations: [{ methods: ["GET"], host, port: 443, path: "/items" }],
    });
    const template = await request(
      "POST",
      "/connection-templates",
      {
        namespaceId: namespace.id,
        displayName: "Catalog API",
        ...templateFor(catalog.host),
      },
      201,
    );
    const source = await request(
      "POST",
      `${root}/credential-sources`,
      {
        name: "Catalog",
        type: "static",
        connectionTemplateId: template.id,
        secret: randomUUID(),
      },
      201,
    );
    const role = await request(
      "POST",
      `${root}/iam/roles`,
      {
        name: "Catalog client",
        permissions: [{ action: "operate", resourceKind: "credential_source" }],
      },
      201,
    );
    await request(
      "POST",
      `${root}/iam/access-bindings`,
      {
        subjectKind: "identity",
        subjectId: agent.servicePrincipalId,
        roleId: role.id,
        resourceKind: "credential_source",
        resourceId: source.id,
      },
      201,
    );
    const selection = { sourceId: source.id, environment: "CATALOG_API_TOKEN" };
    const editDraft = (attached: boolean) =>
      request("PATCH", agentPath, {
        configurationId: agent.configurationId,
        credentialSources: attached ? [modelSelection, selection] : [modelSelection],
      });
    await editDraft(true);
    // The base Sandbox fits. The selected Template adds enough inspected
    // endpoints to exceed OpenShell's serialized policy limit on deployment.
    await request("PATCH", `/connection-templates/${template.id}`, {
      mode: "static",
      destinations: Array.from({ length: 64 }, (_, index) => ({
        methods: ["GET"],
        host: `catalog-${index}.example.org`,
        port: 443,
        path: "/items",
      })),
    });
    const tooLarge = await fixture.inject("POST", `${agentPath}/deploy`, {}, app);
    assert.equal(tooLarge.statusCode, 409);
    assert.match(tooLarge.json().error.message, /262144 bytes/);
    assert.deepEqual(
      await state.read((view) => view.revisions.listRevisionMetadata(namespace.id, agent.id)),
      [],
    );
    await request("PATCH", `/connection-templates/${template.id}`, templateFor(catalog.host));
    // Only 443 has a public-only ceiling. Its managed GET must coexist
    // with the independent exact grant on 8443 under the same saved ID.
    await request("PATCH", `${policy}/editing`, { enabled: true });
    const initial = await request("PUT", policy, {
      expectedVersion: 1,
      additions: [{ ...catalog, ports: [...catalog.ports, alternate] }],
    });
    const deployment = await request("POST", `${agentPath}/deploy`, {}, 202);
    // Select the admitted revision so the API can request withdrawal.
    // An edit during withdrawal must leave this revision unchanged.
    const active = await state.transact(async (unit) => {
      const stored = await unit.revisions.findRevision(namespace.id, agent.id, deployment.id);
      assert.ok(stored?.credentialDeployment);
      // A model and a direct binding need no Plugin approval. Dropping the
      // entire Plugin snapshot must not leave an unrelated public GET usable.
      assert.equal(stored.plugins, undefined);
      assert.equal(pluginNetworkAuthorityRetained(stored, []), true);
      const orphan = structuredClone(stored);
      const network = orphan.credentialDeployment!.networkAccessPolicy;
      Object.assign(network, {
        allowed: [
          ...network.allowed,
          {
            binary: catalog.binary,
            host: "docs.example.org",
            ports: catalog.ports,
            requestPolicy: { type: "http", method: "GET", path: "/index" },
          },
        ],
      });
      assert.equal(pluginNetworkAuthorityRetained(orphan, []), false);
      assert.deepEqual(stored.sandboxPolicy?.publicOnlyAdditions, [
        { id: catalog.id, ports: catalog.ports },
      ]);
      assert.ok(
        stored.credentialDeployment.networkAccessPolicy.allowed.some(
          (rule) =>
            rule.host === catalog.host &&
            !rule.requestPolicy &&
            rule.ports.length === 1 &&
            rule.ports[0]?.from === alternate.from &&
            rule.ports[0].to === alternate.to,
        ),
      );
      const direct = stored.credentialDeployment.bindings.find(
        ({ bindingRef }) => bindingRef === `credential_source:${source.id}`,
      );
      assert.ok(direct);
      assert.deepEqual(direct.consumer, { kind: "credential_source" });
      assert.equal(direct.sourceRef.id, source.id);
      assert.deepEqual(direct.injectionPolicy.allowedRequests, [
        {
          binary: catalog.binary,
          host: catalog.host,
          ports: catalog.ports,
          requestPolicy: { type: "http", method: "GET", path: "/items" },
          presentation: { header: "authorization" },
        },
      ]);
      const selected = await unit.agents.compareAndSetActiveRevision(
        namespace.id,
        agent.id,
        undefined,
        stored.id,
      );
      assert.equal(selected?.activeRevisionId, stored.id);
      return stored;
    });
    const withdrawal = await request(
      "POST",
      `${agentPath}/credential-sources/${source.id}/withdraw`,
      undefined,
      202,
    );
    assert.equal(withdrawal.state, "pending");
    await editDraft(false);
    // After detachment, the next deployment would grant ordinary access. Never show the
    // active revision's GET restriction or apply the broad addition to the running workload.
    const edit = { expectedVersion: initial.version, additions: [catalog] };
    const preview = await request("POST", `${policy}/validate`, edit);
    assert.deepEqual(preview.data, { additions: [catalog], restrictions: [] });
    const saved = await request("PUT", policy, edit);
    await request(
      "POST",
      `${policy}/apply`,
      { expectedVersion: saved.version, revisionId: active.id },
      409,
    );

    // The edited Template now targets a host the active revision never used. A wildcard
    // covering that new destination must fail both preview and save.
    await request(
      "PATCH",
      `/connection-templates/${template.id}`,
      templateFor("api.billing.example.org"),
    );
    await editDraft(true);
    const conflict = { expectedVersion: saved.version, additions: [wildcard] };
    const rejected = await request("POST", `${policy}/validate`, conflict);
    assert.match(
      rejected.error.details[0].message,
      /wildcard network rule covers a direct credential host/,
    );
    await request("PUT", policy, conflict, 409);
    // Losing Source read keeps the denial but hides why that destination is protected.
    await fixture.pool.query(
      "INSERT INTO occ.iam_restrictions(id,namespace_id,action,resource_kind,resource_id,effect) VALUES ($1,$2,'read','credential_source',$3,'deny')",
      [`restriction-${randomUUID()}`, namespace.id, source.id],
    );
    const redacted = await request("POST", `${policy}/validate`, conflict);
    assert.deepEqual(redacted.error.details, [
      {
        path: "/additions",
        code: "INVALID_VALUE",
        message: "The requested additions conflict with the Agent's credential policy.",
      },
    ]);
    assert.deepEqual((await request("GET", policy, undefined)).policy, saved);
    assert.deepEqual(
      await state.read((view) => view.revisions.findRevision(namespace.id, agent.id, active.id)),
      active,
    );
  },
);
