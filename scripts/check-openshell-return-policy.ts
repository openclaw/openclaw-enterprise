// Mount this file in the return controller. Its own State reader and OpenShell
// renderer must handle the saved revision without starting the Installation.
import { parseArgs } from "node:util";

const check = "openshell-saved-policy-render";
const id = { type: "string", multiple: true } as const;

function readInputs() {
  const { values } = parseArgs({
    options: { "installation-id": id, "namespace-id": id, "agent-id": id, "revision-id": id },
  });
  function required(value: string[] | undefined) {
    if (value?.length !== 1 || !value[0]?.trim() || value[0] !== value[0].trim()) {
      throw new Error("Expected one ID.");
    }
    return value[0];
  }
  const databaseUrl = process.env.OCC_DATABASE_URL;
  if (!databaseUrl || (process.env.OCC_DATABASE_AUTH ?? "password") !== "password") {
    throw new Error("Use the restored application database.");
  }
  const url = new URL(databaseUrl);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    !(url.hostname || url.searchParams.get("host")) ||
    url.pathname.length <= 1
  ) {
    throw new Error("Expected a PostgreSQL database URL.");
  }
  return {
    databaseUrl,
    target: {
      installationId: required(values["installation-id"]),
      namespaceId: required(values["namespace-id"]),
      agentId: required(values["agent-id"]),
      revisionId: required(values["revision-id"]),
    },
  };
}

async function run() {
  let stage = "inputs";
  const inconclusive = (reason: string) => ({ result: "inconclusive" as const, reason });
  try {
    const { databaseUrl, target } = readInputs();
    const { installationId, namespaceId, agentId, revisionId } = target;
    stage = "load-return-controller";
    const { createPostgresPool } = await import("../packages/occ/src/state/postgres-pool.ts");
    const { PostgresPlatformState } = await import("../packages/occ/src/state/postgres-state.ts");
    const { compileOpenShellCredentialPolicy } =
      await import("../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts");
    const { stagedCredentialPolicies } =
      await import("../apps/controller/src/drivers/sandbox/openshell/staged-credential-policy.ts");
    const { OpenShellSandboxConfigurationFailure } =
      await import("../apps/controller/src/drivers/sandbox/openshell/errors.ts");

    stage = "read-restored-state";
    const pool = await createPostgresPool(databaseUrl, {
      max: 1,
      connectionTimeoutMillis: 5000,
      statement_timeout: 5000,
      query_timeout: 10000,
    });
    try {
      const state = new PostgresPlatformState(pool);
      return await state.read(async (view) => {
        if (!(await view.installations.findInstallation(installationId))) {
          return inconclusive("installation-mismatch");
        }
        if ((await view.namespaces.findNamespace(namespaceId))?.status !== "ready") {
          return inconclusive("namespace-missing-or-not-ready");
        }
        const agent = await view.agents.findAgent(namespaceId, agentId);
        if (
          agent?.status !== "active" ||
          agent.desiredRuntimeState !== "running" ||
          agent.activeRevisionId !== revisionId
        ) {
          return inconclusive("agent-or-active-revision-mismatch");
        }
        const revision = await view.revisions.findRevision(namespaceId, agentId, revisionId);
        if (
          !revision ||
          revision.id !== revisionId ||
          revision.agentId !== agentId ||
          revision.namespaceId !== namespaceId
        ) {
          return inconclusive("revision-missing-or-mismatched");
        }
        const snapshot = revision.sandboxPolicy;
        const deployment = revision.credentialDeployment;
        if (
          revision.executionAdmission.version !== 8 ||
          revision.executionAdmission.mode !== "standalone" ||
          !snapshot?.defaults ||
          snapshot.implementation !== "openshell" ||
          !snapshot.driverId ||
          snapshot.driverId !== revision.sandboxDriverId ||
          deployment?.driver.implementation !== "openshell" ||
          deployment.proxyDriverId !== deployment.driver.id ||
          !deployment.bindings.some(({ consumer }) => consumer.kind === "credential_source")
        ) {
          return inconclusive("outside-v8-standalone-openshell-direct-scope");
        }

        // Withdrawal compiles routes without defaults, then renders the full
        // admission against a Sandbox baseline. Only the saved defaults are
        // available offline. Reduction and its confirmation need the live Sandbox.
        const render = (nativeSourceOwner: boolean) => {
          let operation = "compile";
          try {
            compileOpenShellCredentialPolicy(deployment, undefined, nativeSourceOwner);
            operation = "render";
            stagedCredentialPolicies(
              { network_policies: snapshot.defaults },
              revision,
              snapshot,
              undefined,
              nativeSourceOwner,
            );
            return "rendered";
          } catch (error) {
            return error instanceof OpenShellSandboxConfigurationFailure
              ? `${operation}-rejected`
              : "inconclusive";
          }
        };
        // Custody is selected by Installation composition, outside the revision.
        const modes = { occ: render(false), openshell: render(true) };
        const observations = Object.values(modes);
        let result = "inconclusive";
        if (observations.every((value) => value === "rendered")) {
          result = "rendered";
        } else if (
          observations.every((value) => value === "compile-rejected" || value === "render-rejected")
        ) {
          result = "rejected";
        }
        return { result, target, modes };
      });
    } finally {
      await pool.end();
    }
  } catch {
    // Parser, database and loader errors may contain URLs, policy or credentials.
    return inconclusive(stage);
  }
}

const outcome = await run();
process.stdout.write(`${JSON.stringify({ check, ...outcome })}\n`);
process.exitCode = outcome.result === "rendered" ? 0 : 1;
