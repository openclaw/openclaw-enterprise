import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { OCCTokenServiceDriver } from "../../apps/controller/src/drivers/token-service/occ/driver.ts";
import { OpenClawController } from "../../packages/occ/src/index.ts";
import { createPostgresAgentApp } from "../helpers/postgres-agent-app.mjs";
import { requiresPostgres } from "../helpers/postgres-database.mjs";
import { completeOpenShellGatewayClient } from "../helpers/openshell-gateway-client.ts";
import { openShellWorkspaceProtocol } from "../helpers/openshell-workspace-protocol.ts";
import { installationControllerOptions } from "../../apps/controller/src/composition/installation-config.ts";
import { installSelectedSandboxDrivers } from "../../apps/controller/src/composition/sandbox-drivers.ts";
import {
  buildSandboxInstallation,
  loadSelectedOpenShellAgentInstallation,
} from "./sandbox-driver-installation-fixture.ts";

test(
  "Agent network edits check draft Sources during withdrawal without changing the selected revision",
  requiresPostgres,
  async (t) => {
    // The Workspace transport handles Namespace setup. The selected pair still
    // owns policy admission, including refusal of unsupported credentials.
    const runtime = await loadSelectedOpenShellAgentInstallation(t, {
      installation: buildSandboxInstallation(),
      computeId: "policy-draft-pg-compute",
      tokenServiceId: "occ",
      core: {},
      gatewayClient: completeOpenShellGatewayClient(openShellWorkspaceProtocol()),
    });
    const { sandboxDriver, credentialDeliveryRegistration } = runtime;
    assert.ok(sandboxDriver && credentialDeliveryRegistration);
    const options = installationControllerOptions(runtime);
    const fixture = await createPostgresAgentApp(t, {
      label: "policy-draft",
      authSecret: "policy-draft-postgres-session-secret",
      controllerOptions: { driverConfigurations: options.driverConfigurations },
      sandboxDriver,
    });
    const { namespace, agent, revision } = await fixture.deployAgent("Draft Source change");
    const { state, principal } = fixture;
    const controller = new OpenClawController(fixture.controller.installation, {
      state,
      ...options,
      namespaceLifecycleBindings: runtime.namespaceLifecycleBindings,
    });
    for (const capability of ["iam", "configuration", "compute", "secret"] as const) {
      const driver = fixture.controller.selectedDriver(capability);
      controller.registerDriver(driver);
      controller.selectDriver(capability, driver.id);
    }
    installSelectedSandboxDrivers(controller, runtime);
    const store = controller.selectedDriver("secret");
    const ownerId = "occ";
    const instanceId = await controller.activateTokenServiceInstance(
      ownerId,
      "policy-fixture-store",
    );
    const owner = new OCCTokenServiceDriver(
      ownerId,
      controller.installation.id,
      store,
      instanceId,
      state,
    );
    controller.registerDriver(owner);
    controller.selectDriver("token_service", owner.id);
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
    const agentPath = `${root}/agents/${agent.id}`;
    const policy = `${agentPath}/sandbox-policy/networking`;
    const catalog = {
      id: "catalog",
      binary: "/**",
      host: "catalog.example.org",
      ports: [{ from: 443, to: 443 }],
    };
    const wildcard = { ...catalog, id: "billing", host: "*.billing.example.org" };
    const ceiling = await controller.getInstallationSandboxNetworkPolicyCeiling(principal.id);
    await controller.updateInstallationSandboxNetworkPolicyCeiling(principal.id, ceiling.version, [
      catalog,
      wildcard,
    ]);
    const templateFor = (host: string) => ({
      mode: "static",
      destinations: [{ method: "GET", host, port: 443, path: "/items" }],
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
        credentialSources: attached ? [selection] : [],
      });
    await editDraft(true);
    // OpenShell currently cannot guarantee HTTPS-only substitution. The application
    // must refuse this otherwise authorized draft before storing a revision or work.
    const deploymentState = async () =>
      (
        await fixture.pool.query(
          `SELECT
        (SELECT count(*) FROM occ.agent_revisions WHERE namespace_id=$1 AND agent_id=$2) AS revisions,
        (SELECT count(*) FROM occ.controller_work WHERE namespace_id=$1 AND agent_id=$2) AS work`,
          [namespace.id, agent.id],
        )
      ).rows;
    const before = await deploymentState();
    const refused = await fixture.inject("POST", `${agentPath}/deploy`, {}, app);
    assert.equal(refused.statusCode, 409, refused.body);
    assert.match(
      refused.json().error.message,
      /OpenShell .* cannot enforce HTTPS-only credential delivery/,
    );
    assert.deepEqual(await deploymentState(), before);

    const { id: _id, ...endpoint } = catalog;
    const route = {
      ...endpoint,
      requestPolicy: { type: "http", method: "GET", path: "/items" },
    } as const;
    const bindingRef = `credential_source:${source.id}`;

    // Restore a previously admitted direct binding. No new deployment or provider operation
    // is needed to check edits against the draft while this revision is selected.
    const active = await state.transact(async (unit) => {
      const stored = await unit.revisions.createRevision({
        ...revision,
        id: `rev_${randomUUID()}`,
        revision: revision.revision + 1,
        executionAdmission: { version: 8, mode: "standalone" },
        sandboxDriverId: sandboxDriver.id,
        sandboxPolicy: sandboxDriver.admitNetworkPolicy!([], 1),
        credentialSources: [
          {
            sourceId: source.id,
            sourceType: "static",
            tokenServiceInstanceId: instanceId,
            connectionTemplate: { id: template.id, version: template.current.version },
          },
        ],
        credentialDeployment: {
          driver: credentialDeliveryRegistration.ref,
          proxyDriverId: credentialDeliveryRegistration.require("credential_proxy").id,
          networkAccessPolicy: { allowed: [route] },
          bindings: [
            {
              bindingRef,
              sourceRef: source.ref,
              consumer: { kind: "credential_source", sourceId: source.id },
              projection: { environment: selection.environment },
            },
          ],
          injectionPolicies: [
            {
              bindingRef,
              allowedRequests: [{ ...route, presentation: { header: "authorization" } }],
            },
          ],
        },
      });
      const selected = await unit.agents.compareAndSetActiveRevision(
        namespace.id,
        agent.id,
        undefined,
        stored.id,
      );
      assert.equal(selected?.activeRevisionId, stored.id);
      return stored;
    });
    await request("PATCH", `${policy}/editing`, { enabled: true });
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
    const edit = { expectedVersion: 1, additions: [catalog] };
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
