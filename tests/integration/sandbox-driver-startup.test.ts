import { registerManagedOpenShellStartupCases } from "./sandbox-driver-managed-startup-cases.ts";
import {
  stagedManagedMcpPolicy,
  verifyStagedHarnessActivation,
  verifyManagedGoogleWithdrawal,
  verifyRetainedModelDefaultWithdrawal,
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
import { registerSandboxDriverNamespaceProviderCases } from "./sandbox-driver-namespace-provider-cases.ts";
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
  verifyNativeHeldFailureExposure,
  verifyExistingSandboxAdoption,
  verifySandboxRequestReplay,
} from "./sandbox-driver-adoption-cases.ts";
import { registerManagedPluginPolicyCases } from "./sandbox-driver-provider-policy-cases.ts";
import { callCount, storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import { buildSandboxInstallation as sandboxInstallation } from "./sandbox-driver-startup-installation-fixture.ts";
import { registerSandboxDriverNamespaceGatewayCleanupCases } from "./sandbox-driver-namespace-gateway-cleanup-cases.ts";
import { registerSandboxDriverWorkspaceRenewalCases } from "./sandbox-driver-workspace-renewal-cases.ts";
import { registerSandboxDriverWorkspaceExpiryCases } from "./sandbox-driver-workspace-expiry-cases.ts";
import { registerSandboxDriverHookProbeCases } from "./sandbox-driver-hook-probe-cases.ts";
import { registerSandboxDriverScratchStorageCase } from "./sandbox-driver-scratch-storage-case.ts";
import {
  KubernetesObjectApi,
  harnessService,
  runtimeSandboxFixture,
} from "./sandbox-driver-startup-orchestration.ts";

registerSandboxDriverStartupWiringCases();

test(
  "Managed Codex applies and withdraws its OpenAI route without Git or a separate Agent network grant",
  verifyManagedCodexModelPolicy,
);

test("OpenShell observes canonical staged model and exact Repository policies", async (t) => {
  for (const mode of ["service", "legacy"] as const) {
    await t.test(mode, (t) => verifyStagedModelPolicyObservation(t, mode));
  }
  await t.test("service with OpenShell TokenService", (t) =>
    verifyStagedModelPolicyObservation(t, "service", true),
  );
});

test("OpenShell qualifies and stages the managed MCP session and selected tool policy", async (t) => {
  await t.test("bundled release", async () => {
    await stagedManagedMcpPolicy();
  });
  await t.test("imported release with a custom host, port and path", async () => {
    await stagedManagedMcpPolicy(true);
  });
});

test("OpenShell adopts an idle Sandbox and activates with model and Google Provider placeholders", async (t) => {
  await t.test("managed withdrawal of an earlier list grant", verifyManagedGoogleWithdrawal);
  await t.test("withdraw beside a retained model default", verifyRetainedModelDefaultWithdrawal);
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

// Finding 1676: OpenShell answers NOT_FOUND for a Sandbox this identity may not see exactly as
// for one that is gone (GetSandbox and DeleteSandbox alike), so a stop, retirement or deletion
// records the Sandbox removed only once OpenShell confirms it: a present Sandbox is deleted, an
// absent one counts as gone only after GetWorkspace (which keeps PERMISSION_DENIED) answers, a
// refusal on any call fails with SANDBOX_GATEWAY_UNAUTHORIZED, and a missing Workspace or a
// gateway that does not answer fails closed with its own class. Nothing is deleted on any of them.
test(
  "OpenShell revision cleanup records a Sandbox removed only once OpenShell confirms it",
  verifyConfirmedSandboxCleanup,
);

// Finding 1642: a native worker that holds a failed model check never connects its node.
// Compute asks for the Codex bearer-passthrough exposure (APP_SERVER_PORT with the
// APP_TOKEN_SHA verifier) so it can read that held failure; the raw token never arrives.
test(
  "OpenShell exposes a native OpenClaw worker's held-failure port when Compute asks for it",
  verifyNativeHeldFailureExposure,
);

test("OpenShell native startup creates private temporary state without changing the supervisor temporary directory", async () => {
  await harnessLifecycleChecks.createsPrivateNativeTemporaryState();
});

test(
  "OpenShell adopts its revision's existing Sandbox instead of re-sending CreateSandbox",
  verifyExistingSandboxAdoption,
);

test("OpenShell has the gateway restart an exited Harness and still adopts Sandboxes created without that policy", async () => {
  await harnessLifecycleChecks.restartsExitedHarnessAndAdoptsLegacySandboxes();
});

test(
  "OpenShell moves a revision's create to a fresh request_id after the gateway refuses the old one",
  verifySandboxRequestReplay,
);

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

registerSandboxDriverNamespaceProviderCases({ sandboxStartupGuardChecks });

registerSandboxDriverHookProbeCases();

registerSandboxDriverNamespaceGatewayCleanupCases({
  KubernetesObjectApi,
  sandboxInstallation,
  openShellDriver,
});

registerManagedOpenShellStartupCases();
