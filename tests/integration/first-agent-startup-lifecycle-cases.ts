import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { servedAs } from "../helpers/agent-identity.ts";
import { withGatewaySecurityDefaults } from "../helpers/admitted-configuration.ts";

export const directModelCapabilities = {
  dedicatedModelDelivery: "direct",
  openclaw: { executionModes: ["embedded"], embeddedModelSources: true },
};

type Fixture = {
  directory: string;
  engineLog: string;
  env: NodeJS.ProcessEnv;
  requests: string[];
};

type LifecycleDependencies = {
  k3dFixture: (
    t: TestContext,
    sandboxDriver?: string,
    handleRequest?: RequestListener,
  ) => Promise<Fixture>;
  runFirstAgentAsync: (env: NodeJS.ProcessEnv, ...args: string[]) => Promise<string>;
  firstAgent: string;
  repository: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

export function registerFirstAgentDeploymentCases({
  k3dFixture,
  runFirstAgentAsync,
}: LifecycleDependencies): void {
  test("first-Agent follows the saved deployment outcome", async (t) => {
    for (const { label, code, waitCode, pendingReads, sandboxDriver } of [
      {
        label: "embedded first-Agent retries Deploy with the replaced Source after a lost reply",
        code: undefined,
        waitCode: undefined,
        pendingReads: 0,
        sandboxDriver: "none",
      },
      {
        code: "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE",
        sandboxDriver: "openshell",
        waitCode: "REVISION_IMAGE_PULL_FAILED",
        pendingReads: 1,
      },
      {
        label: "plain Codex first-Agent enrolls a Source only after a complete lookup",
        code: "RUNTIME_AUTHENTICATION_FAILED",
        sandboxDriver: "none",
        waitCode: "WORKSPACE_NODE_PENDING",
        pendingReads: 2,
      },
      {
        code: "RUNTIME_STARTUP_FAILED",
        sandboxDriver: "openshell",
        waitCode: "NAMESPACE_POD_QUOTA_EXCEEDED",
        pendingReads: 1,
      },
    ]) {
      const embedded = code === undefined;
      const proxied = sandboxDriver === "openshell";
      await t.test(label ?? code, async (t) => {
        const suffix = "00000000-0000-4000-8000-000000000001";
        const installationId = `ins_${suffix}`;
        const namespaceId = `ns_${suffix}`;
        const agentId = `agt_${suffix}`;
        const configurationId = `cfg_${suffix}`;
        let revisionId = `rev_${suffix}`;
        const base = `/namespaces/${namespaceId}`;
        const agentPath = `${base}/agents/${agentId}`;
        const name = "state-contract-test";
        const sourceId = `cs_${suffix}`;
        const sourceName = "saved-model-source";
        const harness = embedded ? "openclaw" : "codex";
        const mode = embedded ? "embedded" : "dedicated";
        const providerPreset = proxied ? "codex-pat" : "openai";
        const credential = proxied ? "at-synthetic-source-enrollment" : "synthetic-model-key";
        const sourceAuth = { method: "credential_source", sourceId };
        const resume = code === "RUNTIME_STARTUP_FAILED";
        let configuration: Record<string, unknown> | undefined;
        let agent: Record<string, unknown> | undefined;
        let revision: Record<string, unknown> | undefined;
        let source: Record<string, unknown> | undefined = resume
          ? {
              id: sourceId,
              name: sourceName,
              type: "static",
              config: { provider_preset: providerPreset },
              state: "ready",
            }
          : undefined;
        let role: Record<string, unknown> | undefined;
        let binding: Record<string, unknown> | undefined;
        let transportConfigured = false;
        let interruptBeforeTransport = resume;
        let replaced = false;
        const expectedCapabilities = proxied
          ? { dedicatedModelDelivery: "proxy", openclaw: { executionModes: ["dedicated"] } }
          : directModelCapabilities;
        let capabilities: Record<string, unknown> = expectedCapabilities;
        let incompleteLookup = false;
        const networkPath = `${agentPath}/sandbox-policy/networking`;
        const modelGrants = ["auth.openai.com", "chatgpt.com"].map((host) => ({
          id: `fixture-${host.replaceAll(".", "-")}`,
          binary: "/app/fixture-linux-x64/codex/bin/codex",
          host,
          ports: [{ from: 443, to: 443 }],
        }));
        let savedGrants: unknown[] | undefined;
        let editingEnabled = false;
        let deploymentReads = 0;
        const unexpected: string[] = [];
        // Run the real helper and HTTP client against supported API envelopes. The
        // fixture supplies deployment evidence, not policy or credential decisions;
        // this does not exercise a controller, database, cluster, or model provider.
        const { directory, engineLog, env, requests } = await k3dFixture(
          t,
          sandboxDriver,
          async (request, response) => {
            const chunks: Buffer[] = [];
            const requestBody: AsyncIterable<unknown> = request;
            for await (const chunk of requestBody) {
              assert.ok(Buffer.isBuffer(chunk));
              chunks.push(chunk);
            }
            const body = chunks.length
              ? record(JSON.parse(Buffer.concat(chunks).toString()))
              : undefined;
            let data: Record<string, unknown> | Record<string, unknown>[] | undefined;
            let status = 200;
            const meta: { requestId: string; nextCursor?: string | null } = {
              requestId: `req_${suffix}`,
            };
            switch (`${request.method} ${request.url}`) {
              case "GET /installation":
                data = { id: installationId, capabilities };
                break;
              case "GET /namespaces":
                data = [{ id: namespaceId, name: "default" }];
                break;
              case `GET ${base}`:
                data = { id: namespaceId, status: "ready" };
                break;
              case `GET ${base}/agents`:
                data = agent ? [agent] : [];
                break;
              case `GET ${base}/credential-sources`:
                // A partial reply cannot establish that enrollment or replacement is safe.
                data = [...(source ? [source] : []), ...(incompleteLookup ? [{}] : [])];
                break;
              case `GET ${base}/iam/roles`:
                data = role ? [role] : [];
                break;
              case `GET ${base}/iam/access-bindings`:
                data = binding ? [binding] : [];
                break;
              case `POST ${base}/credential-sources`:
                assert.ok(body);
                assert.equal(source, undefined, "a retry must reuse the enrolled Source");
                assert.deepEqual(body, {
                  name: proxied ? sourceName : body.name,
                  type: "static",
                  config: { provider_preset: providerPreset },
                  secret: credential,
                });
                status = 201;
                source = {
                  id: sourceId,
                  name: body.name,
                  type: "static",
                  config: { provider_preset: providerPreset },
                  state: "ready",
                };
                data = source;
                break;
              case `PATCH ${base}/credential-sources/${sourceId}`:
                assert.deepEqual(body, { secret: "replacement-model-key" });
                assert.equal(replaced, false);
                // Another operator deployed the same Agent while the helper collected
                // the key. That revision could already have staged the old value.
                assert.ok(revision);
                revisionId = "rev_00000000-0000-4000-8000-000000000002";
                revision = { ...revision, id: revisionId };
                replaced = true;
                data = source;
                break;
              case `POST ${base}/configurations`:
                status = 201;
                configuration = {
                  ...body,
                  id: configurationId,
                  namespaceId: namespaceId,
                  generation: 1,
                };
                data = configuration;
                break;
              case `GET ${base}/configurations/${configurationId}`:
                data = configuration;
                break;
              case `POST ${base}/agents`:
                assert.equal(body?.executionMode, mode);
                assert.deepEqual(body?.harnessAuth, sourceAuth);
                assert.deepEqual(body?.credentialSources, [{ sourceId }]);
                status = 201;
                agent = {
                  ...body,
                  id: agentId,
                  namespaceId: namespaceId,
                  servicePrincipalId: "sp_agent",
                  backendId: null,
                  activeRevisionId: null,
                  desiredRuntimeState: "stopped",
                };
                data = agent;
                break;
              case `GET ${agentPath}`:
                data = agent;
                break;
              case `POST ${base}/iam/roles`:
                status = 201;
                role = { ...body, id: "role_test" };
                data = role;
                break;
              case `POST ${base}/iam/access-bindings`:
                status = 201;
                binding = { ...body, id: "binding_test" };
                data = binding;
                break;
              case `GET ${agentPath}/runtime-credentials`:
                if (interruptBeforeTransport) {
                  response.writeHead(503, { "content-type": "application/json" });
                  response.end(JSON.stringify({ error: { code: "DEPENDENCY_UNAVAILABLE" }, meta }));
                  return;
                }
                data = { transportConfigured };
                break;
              case `POST ${agentPath}/runtime-credentials`:
                transportConfigured = true;
                data = { transportConfigured };
                break;
              case `GET ${agentPath}/revisions?limit=1`:
                data = revision ? [{ id: revision.id }] : [];
                meta.nextCursor = replaced ? "v1.2" : null;
                break;
              case `GET ${networkPath}`:
                data = {
                  editingEnabled,
                  policy: { version: 1, additions: [] },
                  ceiling: modelGrants,
                };
                break;
              case `PATCH ${networkPath}/editing`:
                assert.deepEqual(body, { enabled: true });
                editingEnabled = true;
                data = agent;
                break;
              case `PUT ${networkPath}`:
                assert.equal(editingEnabled, true);
                assert.deepEqual(body, { expectedVersion: 1, additions: modelGrants });
                savedGrants = modelGrants;
                data = { version: 2, additions: savedGrants };
                break;
              case `POST ${agentPath}/deploy`: {
                assert.deepEqual(body, { development: !proxied });
                if (replaced) {
                  response.writeHead(503, { "content-type": "application/json" });
                  response.end(JSON.stringify({ error: { code: "DEPENDENCY_UNAVAILABLE" }, meta }));
                  return;
                }
                status = 202;
                assert.ok(agent);
                assert.ok(configuration);
                agent.desiredRuntimeState = "running";
                // Model the admitted snapshot from the helper's actual Configuration,
                // including the existing OpenShell workspace and permission settings.
                const servedConfiguration: unknown = servedAs(
                  record(structuredClone(configuration.values)),
                  name,
                );
                const values = record(withGatewaySecurityDefaults(record(servedConfiguration)));
                if (proxied) {
                  assert.deepEqual(savedGrants, modelGrants);
                  record(record(values.agents).defaults).workspace = "/sandbox/oce/workspace";
                  const appServer = record(
                    record(record(record(record(values.plugins).entries).codex).config).appServer,
                  );
                  appServer.sandbox = "danger-full-access";
                  appServer.approvalsReviewer = "user";
                }
                revision = {
                  id: revisionId,
                  development: !proxied,
                  agentId: agent.id,
                  namespaceId: namespaceId,
                  configurationId: configuration.id,
                  configurationKind: "agent",
                  configurationGeneration: 1,
                  configuration: {
                    ...values,
                    logging: { level: "info", consoleLevel: "info", consoleStyle: "json" },
                    diagnostics: { otel: { logs: false } },
                  },
                  harness: { id: harness, mode },
                  harnessAuth: agent.harnessAuth,
                  credentialSources: agent.credentialSources,
                  backendId: null,
                };
                if (embedded) {
                  // The controller accepted this revision but the helper lost the reply.
                  response.destroy();
                  return;
                }
                data = revision;
                break;
              }
              case `GET ${agentPath}/revisions/${revisionId}`:
                data = revision;
                break;
              case `GET ${agentPath}/deployments/${revisionId}`: {
                deploymentReads++;
                assert.ok(agent);
                assert.ok(revision);
                const pending = deploymentReads <= pendingReads;
                data = {
                  namespaceId: namespaceId,
                  agentId: agent.id,
                  deploymentId: revision.id,
                  status: pending ? "running" : "failed",
                  cleanup: null,
                  progress: pending
                    ? {
                        lastAttempt: {
                          at: new Date().toISOString(),
                          code: waitCode,
                          message: "private-progress-message",
                        },
                        nextAttemptAt: null,
                      }
                    : null,
                  warnings: [],
                  error: pending
                    ? null
                    : {
                        code: code ?? "RUNTIME_AUTHENTICATION_FAILED",
                        message: "private-provider-message",
                      },
                };
                break;
              }
              default:
                unexpected.push(`${request.method} ${request.url}`);
            }
            response.writeHead(data === undefined ? 404 : status, {
              "content-type": "application/json",
            });
            response.end(
              JSON.stringify(
                data === undefined ? { error: { code: "NOT_FOUND" }, meta } : { data, meta },
              ),
            );
          },
        );
        const statePath = join(directory, "state.json");
        const state = record(JSON.parse(await readFile(statePath, "utf8")));
        state.installationId = installationId;
        await writeFile(statePath, JSON.stringify(state));
        const recordPath = join(
          directory,
          `first-agent-${createHash("sha256").update(name).digest("hex").slice(0, 32)}.json`,
        );
        if (proxied) {
          await writeFile(
            recordPath,
            JSON.stringify({
              version: 3,
              name,
              namespaceId: namespaceId,
              model: "fixture-model",
              harness,
              sandboxDriver,
              controlUi: false,
              authMethod: "codex_pat",
              credentialSourceName: sourceName,
              ...(resume ? { credentialSourceId: sourceId } : {}),
            }),
            { mode: 0o600 },
          );
        }
        for (const key of [
          "OPENCLAW_FIRST_AGENT_MODEL",
          "OPENAI_API_KEY",
          "OPENAI_API_KEY_FILE",
          "CODEX_ACCESS_TOKEN",
          "CODEX_ACCESS_TOKEN_FILE",
        ]) {
          delete env[key];
        }
        if (proxied && !resume) {
          // The controller changed placement since Local Setup. Stop before asking for a token.
          capabilities = directModelCapabilities;
          assert.match(
            await runFirstAgentAsync(env, "--harness", "codex"),
            /requires proxy delivery/,
          );
          assert.deepEqual(requests, ["GET /installation"]);
          capabilities = expectedCapabilities;
        }
        // The operator credential can reach enrollment, while child processes such as kubectl
        // must not inherit it. Resuming does not need the credential file to exist.
        const credentialFile = join(directory, "local-model-token");
        env[proxied ? "CODEX_ACCESS_TOKEN_FILE" : "OPENAI_API_KEY_FILE"] = credentialFile;
        if (!resume) {
          await writeFile(credentialFile, credential, {
            mode: 0o600,
          });
        }
        if (!embedded && !proxied) {
          incompleteLookup = true;
          const refused = await runFirstAgentAsync(env, "--harness", "codex");
          assert.match(refused, /incomplete Credential Source list/);
          assert.equal(source, undefined);
          incompleteLookup = false;
        }
        if (embedded) {
          assert.match(await runFirstAgentAsync(env), /rerun with --development/);
          assert.equal(source, undefined);
          const enrolled = await runFirstAgentAsync(env, "--development");
          assert.match(enrolled, /did not answer POST .*\/deploy/);
          assert.ok(binding);
          assert.equal(binding.subjectId, "sp_agent");
          assert.deepEqual(role?.permissions, [
            { action: "operate", resourceKind: "credential_source" },
          ]);
          assert.equal(binding.resourceKind, "credential_source");
          assert.equal(binding.resourceId, sourceId);

          // The concurrent revision can still use the old key. Retry its replacement
          // after Deploy refuses, without asking for or saving the credential again.
          await writeFile(credentialFile, "replacement-model-key");
          capabilities = { openclaw: { executionModes: ["embedded"] } };
          assert.match(
            await runFirstAgentAsync(env, "--replace-key"),
            /Embedded OpenClaw model Sources/,
          );
          assert.equal(replaced, false);
          capabilities = expectedCapabilities;
          assert.match(await runFirstAgentAsync(env, "--replace-key"), /rerun with --development/);
          assert.equal(replaced, false);
          incompleteLookup = true;
          assert.match(
            await runFirstAgentAsync(env, "--replace-key", "--development"),
            /incomplete Credential Source list/,
          );
          assert.equal(replaced, false);
          incompleteLookup = false;
          const refused = /rejected POST .*\/deploy \(HTTP 503 DEPENDENCY_UNAVAILABLE/;
          const replacement = await runFirstAgentAsync(env, "--replace-key", "--development");
          assert.match(replacement, refused);
          assert.doesNotMatch(
            enrolled + replacement + (await readFile(recordPath, "utf8")),
            /synthetic-model-key|replacement-model-key/,
          );
          await unlink(credentialFile);
          // Retrying this replacement needs a fresh deployment. Refuse before
          // restoring a grant the operator has since removed.
          binding = undefined;
          assert.match(await runFirstAgentAsync(env), /rerun with --development/);
          assert.equal(binding, undefined);
          assert.match(await runFirstAgentAsync(env, "--development"), refused);
          assert.ok(binding);
          assert.deepEqual(unexpected, []);
          return;
        }
        if (interruptBeforeTransport) {
          // Stop after the draft Agent was saved. A later controller outage must
          // refuse its retry before creating the missing transport credentials.
          await runFirstAgentAsync(env, "--harness", "codex");
          const draft = record(JSON.parse(await readFile(recordPath, "utf8")));
          assert.equal(draft.agentId, agentId);
          assert.equal(draft.revisionId, undefined);
          assert.equal(transportConfigured, false);
          interruptBeforeTransport = false;
          const refused = await runFirstAgentAsync(
            { ...env, FIRST_AGENT_TEST_CONTROLLER_UNAVAILABLE: "1" },
            "--harness",
            "codex",
          );
          assert.match(refused, /Agent Sandbox controller readiness could not be verified/);
          assert.equal(
            transportConfigured,
            false,
            "refused draft retry must not create credentials",
          );
        }
        const output = await runFirstAgentAsync(
          env,
          "--harness",
          "codex",
          ...(proxied ? [] : ["--development"]),
        );
        assert.match(output, new RegExp(`The Agent deployment failed \\(${code}\\)`));
        assert.doesNotMatch(
          output,
          /synthetic-model-key|private-provider-message|private-progress-message|WORKSPACE_NODE_PENDING|REVISION_IMAGE_PULL_FAILED|NAMESPACE_POD_QUOTA_EXCEEDED/,
        );
        if (code === "RUNTIME_AUTHENTICATION_FAILED") {
          assert.match(output, /Check the model key.*--replace-key/);
          assert.equal(
            output.match(/last deployment attempt was waiting for the workspace node/g)?.length,
            1,
            "repeated attempts with the same reason produce one progress update",
          );
        } else {
          assert.doesNotMatch(output, /Check the model key|--replace-key/);
          if (code === "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE") {
            assert.match(
              output,
              /could not pull a container image for this Agent\. Ask an Installation administrator to check the image reference and the cluster's registry access\./,
            );
            assert.match(output, /managed permission policy.*incompatible/);
            assert.match(output, /sandbox.*permission profile.*approval reviewer/);
          } else {
            assert.match(
              output,
              /Namespace's Pod quota was full\. Stop an unused Agent you own in this Namespace or ask an Installation administrator to raise the quota\./,
            );
            assert.match(
              output,
              /Inspect the deployment in the Console and the controller worker logs/,
            );
          }
        }
        assert.equal(
          deploymentReads,
          pendingReads + 1,
          "terminal failure stops polling immediately",
        );
        // A later controller outage must not hide the saved revision's own failure.
        // This is the repeat path; it reads the existing deployment without provisioning.
        const repeated = await runFirstAgentAsync(
          { ...env, FIRST_AGENT_TEST_CONTROLLER_UNAVAILABLE: "1" },
          "--harness",
          "codex",
        );
        assert.ok(repeated.includes(`The Agent deployment failed (${code})`), repeated);
        assert.doesNotMatch(repeated, /Checking the managed Agent Sandbox controller/);
        assert.equal(deploymentReads, pendingReads + 2);
        assert.deepEqual(unexpected, [], "no runtime or model request follows failed deployment");
        await assert.rejects(readFile(engineLog), { code: "ENOENT" });
      });
    }
  });
}

export function registerFirstAgentLockAndRecordCases({
  k3dFixture,
  runFirstAgentAsync,
  firstAgent,
  repository,
}: LifecycleDependencies): void {
  test("first-Agent preserves live and abandoned locks until inspected recovery", async (t) => {
    let agentReads = 0;
    let holdOwner = true;
    const entered = Promise.withResolvers<void>();
    const { directory, engineLog, env } = await k3dFixture(t, "none", (request, response) => {
      if (request.url === "/namespaces/ns_test/agents") {
        agentReads++;
        if (holdOwner) {
          entered.resolve();
          return;
        }
      }
      if (request.url === "/namespaces/ns_test/credential-sources") {
        response.writeHead(403, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: { code: "FORBIDDEN" } }));
        return;
      }
      const responses: Record<string, unknown> = {
        "/installation": { id: "ins_test", capabilities: directModelCapabilities },
        "/namespaces": [{ id: "ns_test", name: "default" }],
        "/namespaces/ns_test": { id: "ns_test", status: "ready" },
        "/namespaces/ns_test/agents": [],
      };
      const data = responses[request.url ?? ""];
      response.writeHead(data === undefined ? 404 : 200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(data === undefined ? { error: { code: "NOT_FOUND" } } : { data }),
      );
    });
    for (const name of [
      "CODEX_ACCESS_TOKEN",
      "CODEX_ACCESS_TOKEN_FILE",
      "OPENAI_API_KEY",
      "OPENAI_API_KEY_FILE",
    ]) {
      delete env[name];
    }
    const recordPath = join(
      directory,
      `first-agent-${createHash("sha256").update("state-contract-test").digest("hex").slice(0, 32)}.json`,
    );
    const lockPath = `${recordPath}.lock`;
    // Hold a real CLI invocation after it has acquired its lock and saved its record.
    const owner = spawn(process.execPath, [firstAgent, "state-contract-test"], {
      cwd: repository,
      env,
      stdio: "ignore",
      timeout: 10_000,
    });
    const ownerClosed = once(owner, "close");
    t.after(async () => {
      owner.kill("SIGKILL");
      await ownerClosed;
    });
    await Promise.race([
      entered.promise,
      ownerClosed.then(() => {
        throw new Error("Lock owner exited before its first Agent read");
      }),
    ]);
    const snapshotLock = async () => {
      const file = await open(lockPath, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const opened = await file.stat();
        const named = await lstat(lockPath);
        assert.equal(named.isFile(), true);
        assert.equal(named.dev, opened.dev);
        assert.equal(named.ino, opened.ino);
        return { dev: opened.dev, ino: opened.ino, pid: await file.readFile("utf8") };
      } finally {
        await file.close();
      }
    };
    const lock = await snapshotLock();
    const record = await readFile(recordPath, "utf8");
    assert.equal(lock.pid, String(owner.pid));
    const assertUnchanged = async () => {
      assert.deepEqual(await snapshotLock(), lock);
      assert.equal(await readFile(recordPath, "utf8"), record);
    };
    const contender = await runFirstAgentAsync(env);
    assert.match(contender, /lock exists|already using this Agent name/);
    assert.equal(agentReads, 1);
    await assertUnchanged();

    // A killed owner leaves a genuine abandoned lock. Concurrent retries must not
    // guess ownership from its dead PID and unlink a successor's directory entry.
    owner.kill("SIGKILL");
    await ownerClosed;
    holdOwner = false;
    const retries = await Promise.all([runFirstAgentAsync(env), runFirstAgentAsync(env)]);
    assert.equal(agentReads, 1, "abandoned-lock retries must not enter the record workflow");
    for (const output of retries) {
      assert.match(output, /lock exists/);
      assert.ok(output.includes(lockPath));
    }
    await assertUnchanged();
    await assert.rejects(readFile(engineLog), { code: "ENOENT" });

    // All children are reaped before the operator removes only the inspected lock.
    // The preserved record is reused, and an ordinary action error releases the new lock.
    await unlink(lockPath);
    const resumed = await runFirstAgentAsync(env);
    assert.match(resumed, /credential-sources \(HTTP 403 FORBIDDEN\)/);
    assert.equal(agentReads, 2);
    assert.equal(await readFile(recordPath, "utf8"), record);
    await assert.rejects(lstat(lockPath), { code: "ENOENT" });
  });

  test("first-Agent refuses a lock symlink without following or removing it", async (t) => {
    const { directory, engineLog, env } = await k3dFixture(t);
    const target = join(directory, "lock-target");
    const lockPath = join(
      directory,
      `first-agent-${createHash("sha256").update("state-contract-test").digest("hex").slice(0, 32)}.json.lock`,
    );
    await writeFile(target, "untouched lock target", { mode: 0o600 });
    await symlink(target, lockPath);
    const output = await runFirstAgentAsync(env);
    assert.match(output, /lock exists|must be private and owned/);
    assert.equal((await lstat(lockPath)).isSymbolicLink(), true);
    assert.equal(await readFile(target, "utf8"), "untouched lock target");
    await assert.rejects(readFile(engineLog), { code: "ENOENT" });
  });

  test(
    "first-Agent keeps its saved record readable after a restrictive-umask attempt",
    { skip: process.platform === "win32" ? "Unix file modes are required" : false },
    async (t) => {
      const { directory, engineLog, env } = await k3dFixture(t);
      // Existing Local Setup files retain their original permissions. Only the new
      // helper process inherits the real kernel umask; no model credential is used.
      await writeFile(engineLog, "", { mode: 0o600 });
      for (const key of [
        "CODEX_ACCESS_TOKEN",
        "CODEX_ACCESS_TOKEN_FILE",
        "OPENAI_API_KEY",
        "OPENAI_API_KEY_FILE",
      ]) {
        delete env[key];
      }
      const strict = {
        ...env,
        NODE_OPTIONS:
          `${env.NODE_OPTIONS ?? ""} --import=data:text/javascript,process.umask(0o777)`.trim(),
      };
      const first = await runFirstAgentAsync(strict);
      assert.match(first, /credential-sources \(HTTP 403 FORBIDDEN\)/);
      const path = join(
        directory,
        `first-agent-${createHash("sha256").update("state-contract-test").digest("hex").slice(0, 32)}.json`,
      );
      const readRecord = async () => {
        const file = await open(path, "r");
        try {
          return { mode: (await file.stat()).mode & 0o777, content: await file.readFile("utf8") };
        } finally {
          await file.close();
        }
      };
      const saved = await readRecord();
      assert.equal(saved.mode, 0o600);
      await writeFile(engineLog, "", { mode: 0o600 });
      const retry = await runFirstAgentAsync(env);
      assert.match(retry, /credential-sources \(HTTP 403 FORBIDDEN\)/);
      assert.deepEqual(await readRecord(), saved);
    },
  );

  test("first-Agent explains an invalid saved credential reference without changing the run", async (t) => {
    const requests: string[] = [];
    const reads: Record<string, unknown> = {
      "/installation": { id: "ins_test", capabilities: directModelCapabilities },
      "/namespaces": [{ id: "ns_test", name: "default" }],
      "/namespaces/ns_test": { id: "ns_test", status: "ready" },
    };
    const { directory, engineLog, env } = await k3dFixture(t, "none", (request, response) => {
      const url = request.url ?? "";
      requests.push(`${request.method} ${url}`);
      const data = reads[url];
      response.writeHead(data === undefined ? 400 : 200, { "content-type": "application/json" });
      response.end(
        JSON.stringify(data === undefined ? { error: { code: "INVALID_REQUEST" } } : { data }),
      );
    });
    const name = "state-contract-test";
    const recordPath = join(
      directory,
      `first-agent-${createHash("sha256").update(name).digest("hex").slice(0, 32)}.json`,
    );

    for (const [harness, id, ...args] of [
      ["codex", "sec_abcd", "--prompt", "hello"],
      ["codex", "sec_abcd", "--replace-key"],
      ["codex", "placeholder/../fixture-private-marker"],
      ["openclaw", "", "--replace-key"],
    ] as const) {
      const saved = `${JSON.stringify({
        version: 3,
        authMethod: "api_key",
        name,
        namespaceId: "ns_test",
        model: "gpt-test",
        harness,
        sandboxDriver: "none",
        controlUi: false,
        credentialSourceName: "fixture-secret-name",
        credentialSourceId: id,
      })}\n`;
      await writeFile(recordPath, saved, { mode: 0o600 });

      const output = await runFirstAgentAsync(env, "--harness", harness, ...args);
      assert.match(output, /invalid saved Credential Source reference/);
      assert.match(output, /Keep the record.*occ namespace list/);
      assert.match(output, /occ --namespace <namespace-id> credential-source list/);
      assert.doesNotMatch(output, /sec_abcd|fixture-private-marker|fixture-secret-name/);
      assert.deepEqual(requests.splice(0), [
        "GET /installation",
        "GET /namespaces",
        "GET /namespaces/ns_test",
      ]);
      assert.equal(await readFile(recordPath, "utf8"), saved);
      await assert.rejects(lstat(`${recordPath}.lock`), { code: "ENOENT" });
      await assert.rejects(lstat(engineLog), { code: "ENOENT" });
    }
  });

  test("first-Agent refuses an unrecognized saved record without calling it old", async (t) => {
    const { directory, engineLog, env, requests } = await k3dFixture(t);
    const recordPath = join(
      directory,
      `first-agent-${createHash("sha256").update("state-contract-test").digest("hex").slice(0, 32)}.json`,
    );
    const current = {
      version: 3,
      authMethod: "api_key",
      name: "state-contract-test",
      namespaceId: "ns_test",
      model: "gpt-test",
      harness: "openclaw",
      sandboxDriver: "none",
      controlUi: false,
      credentialSourceName: "first-agent-test",
    };
    const run = async (record: unknown, extraEnv: NodeJS.ProcessEnv = {}) => {
      requests.length = 0;
      await rm(engineLog, { force: true });
      await writeFile(recordPath, `${JSON.stringify(record)}\n`, { mode: 0o600 });
      return runFirstAgentAsync({ ...env, ...extraEnv });
    };

    // The current record reaches discovery. Refuse unknown formats before enrollment.
    assert.match(await run(current), /credential-sources \(HTTP 403 FORBIDDEN\)/);
    const beforePat: Partial<typeof current> = { ...current };
    delete beforePat.authMethod;
    for (const [label, record, extraEnv] of [
      [
        "embedded Secret record",
        { ...current, credentialSourceName: undefined, secretName: "former-model-key" },
      ],
      ["null", null],
      ["false", false],
      ["zero", 0],
      ["empty string", ""],
      ["version 1", { ...current, version: 1 }],
      ["version 2", { ...current, version: 2 }],
      ["version 3 without authMethod", beforePat],
      ["version 3 only", { version: 3 }],
      ["string version", { ...current, version: "3" }],
      ["version 4", { ...current, version: 4 }],
      [
        "version 1 with a selected model",
        { ...current, version: 1 },
        { OPENCLAW_FIRST_AGENT_MODEL: "gpt-other" },
      ],
    ] satisfies Array<[string, unknown, NodeJS.ProcessEnv?]>) {
      const saved = `${JSON.stringify(record)}\n`;
      const output = await run(record, extraEnv);
      assert.match(output, /saved record this helper does not recognize/, label);
      assert.match(output, /Choosing a new Agent name starts a different Agent/, label);
      assert.doesNotMatch(output, /older first-agent helper/, label);
      assert.doesNotMatch(output, /differs|Personal access tokens/, label);
      assert.deepEqual(
        requests,
        ["GET /installation", "GET /namespaces", "GET /namespaces/ns_test"],
        label,
      );
      assert.equal(await readFile(recordPath, "utf8"), saved, label);
      await assert.rejects(readFile(engineLog), { code: "ENOENT" }, label);
    }

    // A changed selection on a current record keeps its own refusal.
    assert.match(
      await run({ ...current, harness: "codex" }),
      /recorded Namespace, model, Harness, Sandbox Driver, or Control UI selection differs/,
    );
  });
}
