import assert from "node:assert/strict";
import { RevisionGatewayConfigurationError } from "../../apps/controller/src/drivers/compute/configuration-failure.ts";
import {
  ComputeStopYieldedError,
  isYieldingComputeStop,
} from "../../apps/controller/src/drivers/compute/operation-context.ts";
import { RevisionSnapshotConflict } from "../../apps/controller/src/drivers/compute/ownership-failure.ts";
import type { ComputeDriver, RepositoryRevisionState } from "../../packages/contracts/src/index.ts";
import {
  ActivationFailedError,
  ConfigurationHarnessError,
  KubernetesSecretWriteForbiddenError,
  SandboxRevisionUnsupportedError,
} from "../../packages/occ/src/index.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { createTestKubernetesComputeDriver } from "../helpers/kubernetes-compute.ts";
import { DEPLOYMENT_FAILED } from "../helpers/refusal-text.mjs";
import type { RevisionFixture, WorkerEvent } from "../helpers/postgres-worker-refused-candidate.ts";
import { completion } from "../helpers/postgres-worker-revision-queue.ts";
import {
  assertFailedDeployment,
  runPreparationFailureCase,
} from "../helpers/postgres-worker-revision-scenarios.ts";
import { waitFor } from "../helpers/wait-for.ts";

type RefusalFixture = Pick<
  RevisionFixture,
  "admitInitialRevision" | "actor" | "controller" | "compute" | "namespace" | "start" | "workResult"
> & {
  work(...args: Parameters<RevisionFixture["work"]>): Promise<unknown>;
};
function refusalScenario(fixture: RefusalFixture): Parameters<typeof runPreparationFailureCase>[0] {
  const { admitInitialRevision, compute, start, work, workResult } = fixture;
  return {
    admitInitialRevision,
    compute,
    start,
    async work(candidate, expected, timeoutMs) {
      const row = asRecord(await work(candidate, expected, timeoutMs));
      assert.ok(row && row.state === expected, "missing expected work row");
      const { claim_token, attempt_count } = row;
      assert.ok(
        claim_token === null || typeof claim_token === "string",
        "invalid work claim token",
      );
      assert.ok(typeof attempt_count === "number", "invalid work attempt count");
      return { state: expected, claim_token, attempt_count };
    },
    workResult,
    deploymentStatus(owner, candidate) {
      return fixture.controller.getDeploymentStatus(
        fixture.actor.id,
        fixture.namespace.id,
        owner.id,
        candidate.id,
      );
    },
  };
}

export async function assertFailedReplacementStaysActive(
  fixture: RefusalFixture & Pick<RevisionFixture, "observerPool" | "revision">,
): Promise<void> {
  // Kubernetes embedded replacement reports a new revision ready while its
  // predecessor serves, publishes it, and only then replaces the shared
  // gateway. When the replacement's startup model probe then rejects the
  // credential, the predecessor no longer runs: the failed revision owns the
  // only runtime, so it stays active for stop, deletion, and diagnostics
  // until a later revision replaces it. OCC never rolls back automatically.
  const { owner, candidate: healthy } = await fixture.admitInitialRevision(
    "failed-published-replacement",
  );
  let rejectCredential = false;
  const activations: string[] = [];
  const retired: string[] = [];
  const compute: ComputeDriver = {
    ...fixture.compute,
    async prepareRevision(revision) {
      const observation = await fixture.compute.prepareRevision(revision);
      // The first observation of a replacement reflects the serving predecessor.
      if (!rejectCredential || !activations.includes(revision.id)) {
        return observation;
      }
      return {
        ...observation,
        ready: false,
        runtimeFailure: {
          component: "gateway",
          check: "model-probe",
          checkedAt: "2026-09-30T17:14:54.000Z",
          code: "AUTHENTICATION_FAILED",
        },
      };
    },
    async activateRevision(revision) {
      activations.push(revision.id);
      if (rejectCredential) {
        throw new Error("The exact AgentRevision gateway is not ready.");
      }
    },
    async retireRevision(revision) {
      retired.push(revision.id);
      return fixture.compute.retireRevision(revision);
    },
  };
  await fixture.start(compute);
  await fixture.work(healthy, "succeeded");
  const activeRevision = async () => {
    const pointer = await fixture.observerPool.query<
      { active_revision_id: string | null },
      [string, string]
    >("SELECT active_revision_id FROM occ.agents WHERE namespace_id = $1 AND id = $2", [
      fixture.namespace.id,
      owner.id,
    ]);
    const row = pointer.rows[0];
    assert.ok(row, "the Agent has an active revision row");
    return row.active_revision_id;
  };
  assert.equal(await activeRevision(), healthy.id);

  rejectCredential = true;
  const rejected = await fixture.revision(owner, 2);
  await fixture.work(rejected, "failed_permanent");
  // Audit delivery can lag the failed claim. Repeated attempts can share a reason.
  const expected = ["REVISION_FINALIZATION_INCOMPLETE", "RUNTIME_AUTHENTICATION_FAILED"];
  const codes = await waitFor("both replacement audit reasons", async () => {
    const { rows } = await fixture.observerPool.query<{ reason: string | null }, [string]>(
      `SELECT details->>'reasonCode' AS reason FROM occ.audit_events
       WHERE resource_id = $1 AND action = 'reconcile' ORDER BY occurred_at`,
      [rejected.id],
    );
    const reasons = [...new Set(rows.map(({ reason }) => reason))];
    return reasons.length >= expected.length ? reasons : undefined;
  });
  assert.deepEqual(codes, expected);
  const status = await refusalScenario(fixture).deploymentStatus(owner, rejected);
  assert.equal(status.status, "failed");
  assert.ok(status.error, "the failed deployment has an error");
  assert.equal(status.error.code, "RUNTIME_AUTHENTICATION_FAILED");
  assert.equal(await activeRevision(), rejected.id);
  assert.deepEqual(retired, []);

  // Recovery is a new, higher revision; it replaces the failed one.
  rejectCredential = false;
  const repaired = await fixture.revision(owner, 3);
  await fixture.work(repaired, "succeeded");
  assert.equal(await activeRevision(), repaired.id);
  assert.deepEqual(retired.toSorted(), [healthy.id, rejected.id].toSorted());
}

export async function assertUnsupportedSandboxRefusal(fixture: RefusalFixture): Promise<void> {
  // The OpenShell SandboxDriver cannot project secretKeyRef environment. The
  // same revision fails the same way on every attempt, so it is terminal.
  const preparations = await runPreparationFailureCase(refusalScenario(fixture), {
    label: "sandbox-unsupported",
    failure: () =>
      new SandboxRevisionUnsupportedError(
        "SANDBOX_SECRET_ENVIRONMENT_UNSUPPORTED",
        "OpenShell cannot receive secretKeyRef environment APP_SERVER_TOKEN.",
      ),
    expected: {
      error: {
        code: "SANDBOX_SECRET_ENVIRONMENT_UNSUPPORTED",
        message:
          "The Sandbox Driver cannot deliver Secret-backed environment variables to the Harness. Use credential sources instead of Secret bindings, or ask an Installation administrator for a Sandbox Driver that supports them, then deploy again.",
      },
    },
  });
  assert.equal(preparations, 1);
}

export async function assertGatewayLabelRefusal(fixture: RefusalFixture): Promise<void> {
  // The OpenShell gateway rejects label keys missing from its allowed_pod_labels on every
  // CreateSandbox, so retrying cannot help until an operator changes its configuration.
  // The gateway wire test proves the client raises this error for the gateway's refusal.
  const preparations = await runPreparationFailureCase(refusalScenario(fixture), {
    label: "sandbox-pod-labels",
    failure: () =>
      new SandboxRevisionUnsupportedError(
        "SANDBOX_POD_LABELS_NOT_PERMITTED",
        "OpenShell refused the Harness Pod labels app.kubernetes.io/managed-by; add them to the gateway's Kubernetes driver allowed_pod_labels.",
      ),
    expected: {
      error: {
        code: "SANDBOX_POD_LABELS_NOT_PERMITTED",
        message:
          "The Sandbox gateway refuses this revision's Harness Pod labels. Ask an admin to allow them in the gateway configuration, then deploy again.",
      },
    },
  });
  assert.equal(preparations, 1);
}

export async function assertGatewayPolicyRefusal(fixture: RefusalFixture): Promise<void> {
  // OpenShell rejects invalid or unsafe sandbox policies with gRPC INVALID_ARGUMENT on every
  // CreateSandbox, so retrying burns attempts without helping until the policy is fixed.
  const preparations = await runPreparationFailureCase(refusalScenario(fixture), {
    label: "sandbox-policy-rejected",
    failure: () =>
      new SandboxRevisionUnsupportedError(
        "SANDBOX_POLICY_REJECTED",
        "OpenShell CreateSandbox rejected the sandbox policy with gRPC status 3 (POLICY_SAFETY).",
        {
          method: "CreateSandbox",
          grpcStatus: 3,
          validationCategory: "POLICY_SAFETY",
        },
      ),
    expected: {
      error: {
        code: "SANDBOX_POLICY_REJECTED",
        message:
          "The Sandbox gateway rejected this revision's Sandbox policy, so the controller did not retry. Ask an administrator to correct the Sandbox policy, then deploy again.",
      },
    },
  });
  assert.equal(preparations, 1);
}

export async function assertSecretWriteRefusal(fixture: RefusalFixture): Promise<void> {
  // Finding 1770 (D503): an RBAC grant, admission policy or quota that refuses the write
  // refuses every retry too, so the deployment fails at once with a status that names the
  // refusal and the grant to check, instead of five DEPENDENCY_UNAVAILABLE retries and
  // "Deployment reconciliation failed.". The Driver keeps only the HTTP status and Status
  // reason as the cause (tests/conformance/kubernetes-compute.test.mjs pins that shape), and
  // the worker log keeps both. A 429, 5xx or timeout stays a TransientDependencyError, which
  // waits for the convergence deadline (the KUBERNETES_API_UNAVAILABLE case below).
  const admitted = await fixture.admitInitialRevision("private-secret-write-forbidden");
  const events: WorkerEvent[] = [];
  let preparations = 0;
  await fixture.start(
    {
      ...fixture.compute,
      async prepareRevision() {
        preparations += 1;
        const refused = new KubernetesSecretWriteForbiddenError();
        refused.cause = Object.assign(
          new Error("The Kubernetes API answered HTTP 403 (Forbidden)."),
          { code: 403, reason: "Forbidden" },
        );
        throw refused;
      },
    },
    { emit: (event) => events.push(event) },
  );
  await assertFailedDeployment(refusalScenario(fixture), admitted, {
    error: {
      code: "KUBERNETES_SECRET_WRITE_FORBIDDEN",
      message:
        "Kubernetes refused access to a Secret this version needs (HTTP 403 Forbidden), so the controller did not retry. Ask a platform operator to check the worker's tenant RoleBindings for secrets and any admission policy or ResourceQuota, then deploy again.",
    },
  });
  assert.equal(preparations, 1);
  const completed = events.filter(
    (event) => event.event === "worker.completed" && event.revisionId === admitted.candidate.id,
  );
  assert.deepEqual(
    completed.map(({ outcome, code, cause, status, reason }) => ({
      outcome,
      code,
      cause,
      status,
      reason,
    })),
    [
      {
        outcome: "permanent",
        code: "KUBERNETES_SECRET_WRITE_FORBIDDEN",
        cause: "KubernetesSecretWriteForbiddenError",
        status: 403,
        reason: "Forbidden",
      },
    ],
  );
}

export async function assertSnapshotConflictRefusal(fixture: RefusalFixture): Promise<void> {
  // Issue 8494: Compute refuses a candidate whose immutable snapshot, written by an earlier
  // pass, differs from its current rendering (an Installation setting changed in between). No
  // retry changes that, so the deployment fails at once with a status that names the conflict
  // and the next step, instead of retrying to "A dependency ... stayed unavailable". The Driver
  // raises this error for exactly that case (tests/conformance/kubernetes-compute.test.mjs
  // pins it), and its message, which names the object, stays in the worker log only.
  const admitted = await fixture.admitInitialRevision("revision-snapshot-conflict");
  const events: WorkerEvent[] = [];
  let preparations = 0;
  await fixture.start(
    {
      ...fixture.compute,
      async prepareRevision() {
        preparations += 1;
        throw new RevisionSnapshotConflict(
          "Refusing invalid immutable Kubernetes ConfigMap gateway-fixture-rev-fixture: its data differs from this revision's current rendering.",
        );
      },
    },
    { emit: (event) => events.push(event) },
  );
  await assertFailedDeployment(refusalScenario(fixture), admitted, {
    error: {
      code: "REVISION_SNAPSHOT_CONFLICT",
      message:
        "This version's immutable configuration in the cluster no longer matches what the controller renders for it, for example because an Installation setting changed during the deployment. The controller never rewrites it. Deploy a new version.",
    },
  });
  assert.equal(preparations, 1);
  const completed = events.filter(
    (event) => event.event === "worker.completed" && event.revisionId === admitted.candidate.id,
  );
  assert.deepEqual(
    completed.map(({ outcome, code, cause }) => ({ outcome, code, cause })),
    [
      {
        outcome: "permanent",
        code: "REVISION_SNAPSHOT_CONFLICT",
        cause: "RevisionSnapshotConflict",
      },
    ],
  );
}

export async function assertWorkspaceNodeSetupExpiredRefusal(
  fixture: RefusalFixture,
): Promise<void> {
  // Issue 8886: readiness observes a workspace node setup that expired before the
  // runtime enrolled, and the Gateway confirms no completion for it. The Driver
  // raises ActivationFailedError WORKSPACE_NODE_SETUP_EXPIRED from that observation
  // (tests/conformance/kubernetes-compute.test.mjs pins the Driver side); no retry
  // changes an expired setup, so the deployment fails at once with a status that
  // names the recovery, instead of a retry loop to the convergence deadline. The
  // recovery keeps the node Secret's identity and the workspace storage.
  const admitted = await fixture.admitInitialRevision("workspace-node-setup-expired");
  const events: WorkerEvent[] = [];
  let preparations = 0;
  await fixture.start(
    {
      ...fixture.compute,
      async prepareRevision() {
        preparations += 1;
        throw new ActivationFailedError(
          "WORKSPACE_NODE_SETUP_EXPIRED",
          "The workspace node pairing code expired before the runtime enrolled.",
        );
      },
    },
    { emit: (event) => events.push(event) },
  );
  await assertFailedDeployment(refusalScenario(fixture), admitted, {
    error: {
      code: "WORKSPACE_NODE_SETUP_EXPIRED",
      message:
        "The workspace node pairing code expired before the runtime enrolled. Stop the Agent, remove the expired node setup Secret that the controller worker log for this code names, then deploy again and keep the workspace storage.",
    },
  });
  assert.equal(preparations, 1);
  const completed = events.filter(
    (event) => event.event === "worker.completed" && event.revisionId === admitted.candidate.id,
  );
  assert.deepEqual(
    completed.map(({ outcome, code, cause }) => ({ outcome, code, cause })),
    [
      {
        outcome: "permanent",
        code: "WORKSPACE_NODE_SETUP_EXPIRED",
        cause: "ActivationFailedError",
      },
    ],
  );
}

export const gatewaySettingsRefusal = {
  failure: () =>
    new RevisionGatewayConfigurationError(
      "Configuration setting skills.load.extraDirs must be an array of strings.",
    ),
  error: {
    code: "INVALID_GATEWAY_CONFIGURATION",
    message: DEPLOYMENT_FAILED.INVALID_GATEWAY_CONFIGURATION,
  },
  cause: "RevisionGatewayConfigurationError",
};

export async function assertGatewaySettingsRefusal(
  fixture: RefusalFixture,
  repositoryCredentials: RepositoryRevisionState,
  yieldStop: boolean,
): Promise<void> {
  // Issue 8792: a stored repository-backed Dedicated Codex revision admitted before Compute
  // validated Gateway tool/skill settings keeps immutable values that no retry changes. The
  // Worker loads the persisted revision, opens its repository session, and hands both unmodified
  // to KubernetesComputeDriver.prepareRevision, which rejects on attempt 1 with a field-specific
  // diagnostic, stops the refused candidate (even if stop yields), and records
  // INVALID_GATEWAY_CONFIGURATION.
  const kubernetes = createTestKubernetesComputeDriver("kubernetes", {
    repositoryCredentials: true,
  });
  const admitted = await fixture.admitInitialRevision(
    yieldStop ? "gateway-settings-refusal-yield" : "gateway-settings-refusal",
    {
      agent: { executionMode: "dedicated" },
      revision: {
        compute: { id: kubernetes.id, implementation: kubernetes.implementation },
        repositoryCredentials,
        configuration: {
          gateway: { controlUi: { enabled: false } },
          agents: { defaults: { model: "codex/gpt-5" } },
          skills: { load: { extraDirs: "/operator/skills" } },
        },
      },
    },
  );
  const events: WorkerEvent[] = [];
  let preparations = 0;
  let refusedCandidateStops = 0;
  await fixture.start(
    {
      ...fixture.compute,
      id: kubernetes.id,
      implementation: kubernetes.implementation,
      requiresStoppedPredecessors: (revision) => kubernetes.requiresStoppedPredecessors(revision),
      validateRepositoryCredentials: (harness, sandboxDriverId) =>
        kubernetes.validateRepositoryCredentials(harness, sandboxDriverId),
      async prepareRevision(revision, deploymentContext) {
        preparations += 1;
        assert.ok(
          revision.repositoryCredentials,
          "Worker must preserve the persisted repository admission on the stored revision",
        );
        assert.equal(
          deploymentContext?.repositoryCredentials?.length,
          1,
          "Worker must deliver the opened repository session material to Compute",
        );
        return kubernetes.prepareRevision(revision, deploymentContext);
      },
      async stopRevision(revision) {
        // Repository cleanup can stop the same revision again after reconciliation.
        if (isYieldingComputeStop()) {
          assert.equal(revision.id, admitted.candidate.id);
          refusedCandidateStops += 1;
          if (yieldStop && refusedCandidateStops === 1) {
            throw new ComputeStopYieldedError(
              "Refused candidate stop yielded to higher-priority work.",
            );
          }
        }
        return fixture.compute.stopRevision(revision);
      },
      describePrepareRevisionFailure: (error) => kubernetes.describePrepareRevisionFailure(error),
    },
    { emit: (event) => events.push(event) },
  );
  await assertFailedDeployment(refusalScenario(fixture), admitted, {
    error: gatewaySettingsRefusal.error,
  });
  await completion(
    events,
    "the stored Gateway setting refusal",
    (event) =>
      event.workId === admitted.candidate.idempotencyKey &&
      event.event === "worker.completed" &&
      event.outcome === "permanent",
  );
  assert.equal(preparations, 1);
  assert.equal(refusedCandidateStops, yieldStop ? 2 : 1);
  const passes = events.filter((event) => event.workId === admitted.candidate.idempotencyKey);
  assert.deepEqual(
    passes
      .filter(({ event }) => event === "worker.compute-prepare-failed")
      .map(({ attempt, code, errorClass, message }) => ({ attempt, code, errorClass, message })),
    [
      {
        attempt: 1,
        code: "INVALID_GATEWAY_CONFIGURATION",
        errorClass: "RevisionGatewayConfigurationError",
        message: "Configuration setting skills.load.extraDirs must be an array of strings.",
      },
    ],
  );
  assert.deepEqual(
    passes
      .filter(({ event }) => event === "worker.completed")
      .map(({ outcome, code, cause }) => ({ outcome, code, cause })),
    [
      ...(yieldStop
        ? [
            {
              outcome: "pending",
              code: "REFUSED_CANDIDATE_STOP_PENDING",
              cause: "ComputeStopYieldedError",
            },
          ]
        : []),
      {
        outcome: "permanent",
        code: "INVALID_GATEWAY_CONFIGURATION",
        cause: yieldStop ? undefined : "RevisionGatewayConfigurationError",
      },
    ],
  );
}

export async function assertMutableConfigurationRetry(fixture: RefusalFixture): Promise<void> {
  // Other ConfigurationHarnessErrors (for example a malformed channel proxy Credential Source
  // Basic auth value) depend on mutable inputs outside the revision and must continue retrying
  // after emitting KUBERNETES_CONFIGURATION_INVALID.
  const { candidate } = await fixture.admitInitialRevision("mutable-proxy-credential");
  const kubernetes = createTestKubernetesComputeDriver("kubernetes");
  const events: WorkerEvent[] = [];
  let preparations = 0;
  await fixture.start(
    {
      ...fixture.compute,
      async prepareRevision(revision) {
        preparations += 1;
        if (preparations === 1) {
          throw new ConfigurationHarnessError(
            "Gateway channel proxy Credential Source must contain a valid Basic authorization value.",
          );
        }
        return fixture.compute.prepareRevision(revision);
      },
      describePrepareRevisionFailure: (error) => kubernetes.describePrepareRevisionFailure(error),
    },
    { emit: (event) => events.push(event) },
  );
  const row = await refusalScenario(fixture).work(candidate, "succeeded");
  assert.equal(row.attempt_count, 2);
  assert.deepEqual(
    events
      .filter(
        (event) =>
          event.workId === candidate.idempotencyKey &&
          event.event === "worker.compute-prepare-failed",
      )
      .map(({ attempt, code, errorClass }) => ({ attempt, code, errorClass })),
    [
      {
        attempt: 1,
        code: "KUBERNETES_CONFIGURATION_INVALID",
        errorClass: "ConfigurationHarnessError",
      },
    ],
  );
}

function isMaintenanceWork(workId: unknown, prefix: string): boolean {
  if (workId === null || workId === undefined) {
    return false;
  }
  if (typeof workId !== "string") {
    throw new TypeError("Expected a string work ID");
  }
  return workId.startsWith(prefix);
}

function revisionMaintenanceRefusal(
  slugPrefix: string,
  failure: () => Error,
  cause: string,
  ...[step, label]: ["prepareRevision", "preparation"] | ["activateRevision", "activation"]
) {
  async function run(
    fixture: RefusalFixture & Pick<RevisionFixture, "currentAgent">,
  ): Promise<void> {
    const { owner, candidate } = await fixture.admitInitialRevision(`${slugPrefix}-${label}`);
    const events: WorkerEvent[] = [];
    let refuse = false;
    const compute: ComputeDriver = {
      ...fixture.compute,
      maintenanceIntervalMs: 200,
    };
    if (step === "prepareRevision") {
      compute.prepareRevision = async (...args) => {
        if (refuse) {
          throw failure();
        }
        return fixture.compute.prepareRevision(...args);
      };
    } else {
      compute.activateRevision = async (...args) => {
        if (refuse) {
          throw failure();
        }
        // The fixture's Compute has no activation step of its own.
        return fixture.compute.activateRevision?.(...args);
      };
    }
    await fixture.start(compute, { emit: (event) => events.push(event) });
    await fixture.work(candidate, "succeeded");
    refuse = true;
    const maintenance = `agent_revision:${candidate.id}:maintenance:`;
    const refused = await completion(
      events,
      `a maintenance pass refused with ${cause}`,
      (event) =>
        event.event === "worker.completed" &&
        isMaintenanceWork(event.workId, maintenance) &&
        event.cause === cause,
    );
    assert.deepEqual(
      { outcome: refused.outcome, code: refused.code },
      { outcome: "pending", code: "REVISION_FINALIZATION_INCOMPLETE" },
    );
    refuse = false;
    await completion(
      events,
      "a later maintenance pass to succeed",
      (event, index) =>
        index > events.indexOf(refused) &&
        event.event === "worker.completed" &&
        isMaintenanceWork(event.workId, maintenance) &&
        event.outcome === "success",
    );
    const current = await fixture.currentAgent(owner);
    assert.ok(current, "the Agent is still stored");
    assert.equal(current.activeRevisionId, candidate.id);
    assert.equal(
      (await refusalScenario(fixture).deploymentStatus(owner, candidate)).status,
      "succeeded",
    );
  }
  return { label, run };
}

export const maintenanceRefusalCases = [
  revisionMaintenanceRefusal(
    "maintenance-secret-forbidden",
    () => new KubernetesSecretWriteForbiddenError(),
    "KubernetesSecretWriteForbiddenError",
    "prepareRevision",
    "preparation",
  ),
  revisionMaintenanceRefusal(
    "maintenance-secret-forbidden",
    () => new KubernetesSecretWriteForbiddenError(),
    "KubernetesSecretWriteForbiddenError",
    "activateRevision",
    "activation",
  ),
];

export const gatewaySettingsMaintenanceCases = [
  revisionMaintenanceRefusal(
    "maintenance-gateway-configuration",
    gatewaySettingsRefusal.failure,
    gatewaySettingsRefusal.cause,
    "prepareRevision",
    "preparation",
  ),
  revisionMaintenanceRefusal(
    "maintenance-gateway-configuration",
    gatewaySettingsRefusal.failure,
    gatewaySettingsRefusal.cause,
    "activateRevision",
    "activation",
  ),
];
