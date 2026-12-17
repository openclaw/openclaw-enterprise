import { registerManagedOpenShellStartupCases } from "./sandbox-driver-managed-startup-cases.ts";
import {
  stagedManagedMcpPolicy,
  verifyWorkspaceMcpRoutes,
  verifyStagedHarnessActivation,
  verifyPluginDirectReader,
  verifyManagedGraphWithdrawal,
  verifyStagedCodexAccountProjection,
  verifyStagedNativeSourceProjection,
  verifyStagedModelPolicyObservation,
  verifyManagedCodexModelPolicy,
} from "./sandbox-driver-staged-harness-cases.ts";
import {
  registerInitialWorkspaceCases,
  registerRevisionProviderRetentionCase,
  registerForeignSandboxAnnotationsCase,
} from "./sandbox-driver-native-startup-cases.ts";
import {
  codexHarnessChecks,
  harnessLifecycleChecks,
  registerSandboxDriverStartupWiringCases,
  sandboxStartupGuardChecks,
} from "./sandbox-driver-startup-wiring-cases.ts";
import { openShellDriver } from "./sandbox-driver-openshell-fixture.ts";
import test from "node:test";
import {
  verifyNativeOpenClawProvisioning,
  verifyConfirmedSandboxCleanup,
  verifyManagedAgentDeletionWithoutWorkspace,
  verifyNativeHeldFailureExposure,
  verifyExistingSandboxAdoption,
} from "./sandbox-driver-adoption-cases.ts";
import { registerManagedPluginPolicyCases } from "./sandbox-driver-provider-policy-cases.ts";
import { callCount, storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import { registerSandboxDriverWorkspaceRenewalCases } from "./sandbox-driver-workspace-renewal-cases.ts";
import { registerSandboxDriverWorkspaceExpiryCases } from "./sandbox-driver-workspace-expiry-cases.ts";
import { registerSandboxDriverHookProbeCases } from "./sandbox-driver-hook-probe-cases.ts";
import { registerSandboxDriverScratchStorageCase } from "./sandbox-driver-scratch-storage-case.ts";
import { harnessService, runtimeSandboxFixture } from "./sandbox-driver-startup-orchestration.ts";

registerSandboxDriverStartupWiringCases();

test(
  "Managed Codex applies and withdraws its OpenAI route without a Git binding or a separate Agent network grant",
  verifyManagedCodexModelPolicy,
);

test("OpenShell observes canonical staged model and exact Repository policies", async (t) => {
  await t.test("managed model with an Agent grant", (t) => verifyStagedModelPolicyObservation(t));
  await t.test("managed model with OpenShell TokenService", (t) =>
    verifyStagedModelPolicyObservation(t, "agent-grant", true),
  );
  await t.test("managed model preset without an Agent grant", (t) =>
    verifyStagedModelPolicyObservation(t, "preset-route"),
  );
});

test(
  "OpenShell compiles separate Google Workspace MCP routes for one shared Source",
  verifyWorkspaceMcpRoutes,
);

test("OpenShell qualifies and stages the managed MCP session and selected tool policy", async (t) => {
  await t.test("bundled release", async () => {
    await stagedManagedMcpPolicy();
  });
  await t.test("imported release with a custom host, port and path", async () => {
    await stagedManagedMcpPolicy(true);
  });
});

test(
  "OpenShell passes the plugin account to the worker credential reader for all-executable routes",
  verifyPluginDirectReader,
);

test("OpenShell adopts an idle Sandbox and activates with model and Google Provider placeholders", async (t) => {
  await t.test(
    "managed Graph withdrawal of literal and subtree grants",
    verifyManagedGraphWithdrawal,
  );
  await t.test("OCC TokenService", (t) => verifyStagedHarnessActivation(t, false));
  await t.test("OpenShell TokenService", (t) => verifyStagedHarnessActivation(t, true));
});

test(
  "OpenShell staged Codex launch carries a placeholder and trusted account context",
  verifyStagedCodexAccountProjection,
);

test(
  "OpenShell staged native Source aliases reach only their selected model and Plugin projections",
  verifyStagedNativeSourceProjection,
);

registerManagedPluginPolicyCases();

test(
  "OpenShell provisions native OpenClaw without exposing an inbound Harness service",
  verifyNativeOpenClawProvisioning,
);

test(
  "managed OpenShell cleanup confirms stop or absence before retiring revision state",
  verifyConfirmedSandboxCleanup,
);

test(
  "managed OpenShell Agent deletion converges when its Workspace is already gone",
  verifyManagedAgentDeletionWithoutWorkspace,
);

// Finding 1642: a native worker that holds a failed model check never connects its node.
// Compute asks for the Codex bearer-passthrough exposure (APP_SERVER_PORT with the
// APP_TOKEN_SHA verifier) so it can read that held failure; the raw token never arrives.
test(
  "OpenShell exposes a native OpenClaw worker's held-failure port when Compute asks for it",
  verifyNativeHeldFailureExposure,
);

test(
  "OpenShell adopts its revision's existing Sandbox instead of re-sending CreateSandbox",
  verifyExistingSandboxAdoption,
);

test("OpenShell has the gateway restart an exited Harness and still adopts Sandboxes created without that policy", async () => {
  await harnessLifecycleChecks.restartsExitedHarnessAndAdoptsLegacySandboxes();
});

test("OpenShell rejects raw app-server tokens as a permanent revision failure", async () => {
  await codexHarnessChecks.rejectRawAppServerTokens();
});

test("OpenShell rejects projected Agent identity before gateway mutation", async () => {
  await codexHarnessChecks.rejectProjectedAgentIdentity();
});

test("OpenShell Harness endpoints expose only the Backend public CA", async (t) => {
  await codexHarnessChecks.exposeOnlyBackendPublicCa(t);
});

registerSandboxDriverScratchStorageCase();

registerInitialWorkspaceCases();

registerRevisionProviderRetentionCase();

registerSandboxDriverWorkspaceRenewalCases({
  openShellDriver,
  runtimeSandboxFixture,
  callCount,
});

registerForeignSandboxAnnotationsCase();

registerSandboxDriverWorkspaceExpiryCases({
  openShellDriver,
  runtimeSandboxFixture,
  storedSandbox,
  harnessService,
  callCount,
});

test("OpenShell rejects unsupported or foreign Codex runtime providers before Sandbox creation", async (t) => {
  await sandboxStartupGuardChecks().rejectsUnsupportedOrForeignRuntimeProviders(t);
});

test("managed OpenShell Namespace lifecycle distinguishes identity refusals from retryable failures", async () => {
  await sandboxStartupGuardChecks().refusesControllerIdentity();
});

registerSandboxDriverHookProbeCases();

registerManagedOpenShellStartupCases();
