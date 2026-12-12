import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";

import { InMemoryAuditSink } from "../../packages/audit/src/index.ts";
import {
  AgentResponse,
  ConfigurationResponse,
  InstallationResponse,
} from "../../packages/contracts/src/api/resources.ts";
import { InMemoryPlatformState } from "../../packages/occ/src/index.ts";
import { assertApiError } from "../helpers/api-error.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import { openShellSandbox } from "../helpers/openshell-sandbox.mjs";
import {
  registerHarnessPlacementAdmissionCases,
  registerWorkspaceSetupAdmissionCases,
} from "./workspace-setup-admission-cases.ts";

type AdmissionFixtures = Parameters<typeof registerWorkspaceSetupAdmissionCases>[0];
type WorkspaceFixture = Awaited<ReturnType<AdmissionFixtures["setup"]>>;
type SetupOptions = Parameters<AdmissionFixtures["setup"]>[1];
type RequestOptions = Parameters<WorkspaceFixture["request"]>[2];
type Response = Awaited<ReturnType<WorkspaceFixture["request"]>>;
type CreateFields = Record<string, unknown>;

const GATEWAY_PASSWORD = {
  source: "env",
  provider: "default",
  id: "OPENCLAW_GATEWAY_PASSWORD",
};

async function setup(t: TestContext, options: SetupOptions = {}): Promise<WorkspaceFixture> {
  const audit = new InMemoryAuditSink();
  const state = new InMemoryPlatformState({ auditSink: audit });
  const fixture = await createConsoleAppFixture(t, { state, backends: [], ...options });
  await fixture.bootstrap();
  const namespace = await fixture.createNamespace("Workspace setup", { ready: true });
  const configuration = await fixture.createConfiguration(namespace.id);
  const path = `/namespaces/${namespace.id}/agents`;
  const request = async (
    method: string,
    route: string,
    requestOptions?: RequestOptions,
  ): Promise<Response> => fixture.request(method, route, requestOptions);
  const create = (name: string, fields: CreateFields = {}, requestOptions: RequestOptions = {}) =>
    request("POST", path, {
      ...requestOptions,
      body: { name, configurationId: configuration.id, ...fields },
    });
  const staged = (agentId: string, namespaceId = namespace.id) =>
    state.read((view) => view.workspaceSetups.find(namespaceId, agentId));
  return { ...fixture, request, state, audit, namespace, configuration, path, create, staged };
}

// A Codex Configuration carries the Gateway password needed to apply the workspace node.
async function storeConfiguration(
  f: WorkspaceFixture,
  runtime: string,
  model: string,
): Promise<ConfigurationResponse> {
  const stored = await f.request("POST", `/namespaces/${f.namespace.id}/configurations`, {
    body: {
      kind: "agent",
      values: {
        agents: { defaults: { model, models: { [model]: { agentRuntime: { id: runtime } } } } },
        ...(runtime === "codex" ? { gateway: { auth: { password: GATEWAY_PASSWORD } } } : {}),
      },
    },
  });
  return f.fixtureResponse(stored, 201, ConfigurationResponse, "store Harness Configuration");
}

registerWorkspaceSetupAdmissionCases({ setup, storeConfiguration });

test("managed OpenShell advertises dedicated OpenClaw and rejects embedded Agent admission", async (t) => {
  const f = await setup(t, openShellSandbox(t));
  const { data: installation } = f.fixtureResponse(
    await f.request("GET", "/installation"),
    200,
    InstallationResponse,
    "read Installation",
  );
  assert.deepEqual(installation.capabilities?.openclaw, { executionModes: ["dedicated"] });
  const { data: configuration } = await storeConfiguration(f, "openclaw", "openai/gpt-4.1");
  const embedded = await f.create("Embedded OpenClaw", {
    configurationId: configuration.id,
    executionMode: "embedded",
  });
  assertApiError(embedded, 400, "INVALID_REQUEST");
  const dedicated = await f.create("Dedicated OpenClaw", {
    configurationId: configuration.id,
    executionMode: "dedicated",
  });
  f.fixtureResponse(dedicated, 201, AgentResponse, "create OpenClaw Agent");
});

registerHarnessPlacementAdmissionCases({ setup, storeConfiguration });
