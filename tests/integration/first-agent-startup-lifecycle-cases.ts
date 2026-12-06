import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open, readFile, rm, symlink, unlink, writeFile } from "node:fs/promises";
import type { RequestListener } from "node:http";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { servedAs } from "../helpers/agent-identity.ts";
import { withGatewaySecurityDefaults } from "../helpers/admitted-configuration.ts";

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
  test("first-Agent follows deployment and key replacement outcomes", async (t) => {
    const cases = [
      { code: undefined, pendingReads: 0, replacement: "Embedded Source" },
      {
        code: "RUNTIME_CODEX_PERMISSION_POLICY_INCOMPATIBLE",
        waitCode: "REVISION_IMAGE_PULL_FAILED",
        pendingReads: 1,
        replacement: undefined,
      },
      {
        code: "RUNTIME_AUTHENTICATION_FAILED",
        waitCode: "WORKSPACE_NODE_PENDING",
        pendingReads: 2,
        replacement: undefined,
      },
      {
        code: "RUNTIME_STARTUP_FAILED",
        waitCode: "NAMESPACE_POD_QUOTA_EXCEEDED",
        pendingReads: 1,
        replacement: undefined,
      },
      { code: "RUNTIME_AUTHENTICATION_FAILED", pendingReads: 0, replacement: "Secret" },
      { code: "RUNTIME_AUTHENTICATION_FAILED", pendingReads: 0, replacement: "Source" },
      {
        code: "RUNTIME_AUTHENTICATION_FAILED",
        pendingReads: 0,
        replacement: "Secret",
        dropBeforeApply: true,
      },
      {
        code: "RUNTIME_AUTHENTICATION_FAILED",
        pendingReads: 0,
        replacement: "Secret",
        partialCreate: "conflict",
      },
      {
        code: "RUNTIME_AUTHENTICATION_FAILED",
        pendingReads: 0,
        replacement: "Secret",
        partialCreate: "conflict-truncated",
      },
      {
        code: "RUNTIME_AUTHENTICATION_FAILED",
        pendingReads: 0,
        replacement: "Secret",
        partialCreate: "lost-reply",
      },
      {
        code: "RUNTIME_AUTHENTICATION_FAILED",
        pendingReads: 0,
        replacement: "Secret",
        partialCreate: "after-create-read",
      },
    ];
    for (const {
      code,
      waitCode,
      pendingReads,
      replacement,
      dropBeforeApply,
      partialCreate,
    } of cases) {
      const nameConflict = partialCreate === "conflict" || partialCreate === "conflict-truncated";
      const embedded = replacement === "Embedded Source";
      const direct = replacement === "Secret";
      const openShell = !embedded && !direct;
      const replacementCaseName = embedded
        ? "embedded first-Agent retries Deploy with the replaced Source after a lost reply"
        : replacement
          ? `recovers from a lost ${replacement} PATCH reply ${dropBeforeApply ? "before" : "after"} apply`
          : code;
      const caseName = nameConflict
        ? `does not replace a key after a ${partialCreate === "conflict" ? "complete" : "truncated"} Agent name conflict`
        : partialCreate === "lost-reply"
          ? "recovers a committed Agent create before replacing its key"
          : partialCreate === "after-create-read"
            ? "saves the confirmed Agent before reading its revisions"
            : replacementCaseName;
      await t.test(caseName, async (t) => {
        const suffix = "00000000-0000-4000-8000-000000000001";
        const installationId = `ins_${suffix}`;
        const namespaceId = `ns_${suffix}`;
        const agentId = `agt_${suffix}`;
        const competingAgentId = "agt_00000000-0000-4000-8000-000000000002";
        const configurationId = `cfg_${suffix}`;
        const revisionId = `rev_${suffix}`;
        const replacementRevisionId = "rev_00000000-0000-4000-8000-000000000002";
        const concurrentRevisionId = "rev_00000000-0000-4000-8000-000000000003";
        const base = `/namespaces/${namespaceId}`;
        const agentPath = `${base}/agents/${agentId}`;
        const name = "state-contract-test";
        const sourceId = `cs_${suffix}`;
        const secretId = `sec_${suffix}`;
        const secretName = "saved-model-key";
        const secret = { id: secretId, name: secretName };
        const sourceName = "saved-model-source";
        const harness = embedded ? "openclaw" : "codex";
        const mode = embedded ? "embedded" : "dedicated";
        const sandboxDriver = openShell ? "openshell" : "none";
        const providerPreset = openShell ? "codex-pat" : "openai";
        const credential = openShell ? "at-synthetic-source-enrollment" : "synthetic-model-key";
        const patchPath = direct
          ? `${base}/secrets/${secretId}`
          : `${base}/credential-sources/${sourceId}`;
        const replacementValue = "synthetic-replacement-value";
        const resume = code === "RUNTIME_STARTUP_FAILED";
        let configuration: Record<string, unknown> | undefined;
        let agent: Record<string, unknown> | undefined;
        let revision: Record<string, unknown> | undefined;
        const revisions = new Map<string, Record<string, unknown>>();
        let source: Record<string, unknown> | undefined = resume
          ? {
              id: sourceId,
              name: sourceName,
              type: "static",
              config: { provider_preset: "codex-pat" },
              state: "ready",
            }
          : undefined;
        let role: Record<string, unknown> | undefined;
        let binding: Record<string, unknown> | undefined;
        let transportConfigured = false;
        let interruptBeforeTransport = code === "RUNTIME_STARTUP_FAILED";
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
        let deploys = 0;
        let replacementPatches = 0;
        let storedCredentialGeneration = 1;
        const deploymentGenerations: number[] = [];
        let agentReads = 0;
        let agentCreations = 0;
        let overrideRevisionSummary = false;
        let overrideRevisionDetail = false;
        let failNextRevisionList = false;
        let recordBeforePatch: string | undefined;
        const unexpected: string[] = [];
        // Run the real helper and HTTP client against supported API envelopes. The
        // fixture supplies deployment evidence, not policy or credential decisions;
        // this does not exercise a controller, database, cluster, or model provider.
        const { directory, engineLog, env } = await k3dFixture(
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
                data = { id: installationId };
                break;
              case "GET /namespaces":
                data = [{ id: namespaceId, name: "default" }];
                break;
              case `GET ${base}`:
                data = { id: namespaceId, status: "ready" };
                break;
              case `GET ${base}/agents`:
                agentReads++;
                data = agent ? [agent] : [];
                break;
              case `GET ${base}/credential-sources`:
                data = source ? [source] : [];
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
                  name: embedded ? body.name : sourceName,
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
              case `GET ${base}/secrets/${secretId}`:
                data = secret;
                break;
              case `PATCH ${patchPath}`:
                assert.ok(replacement);
                if (embedded) {
                  assert.deepEqual(body, { secret: "replacement-model-key" });
                  assert.equal(replacementPatches, 0);
                  replacementPatches++;
                  assert.ok(revision);
                  revision = { ...revision, id: concurrentRevisionId };
                  revisions.set(concurrentRevisionId, revision);
                  data = source;
                  break;
                }
                assert.deepEqual(
                  body,
                  direct ? { value: replacementValue } : { secret: replacementValue },
                );
                replacementPatches++;
                recordBeforePatch = await readFile(recordPath, "utf8");
                if (partialCreate) {
                  storedCredentialGeneration = 2;
                  data = secret;
                  break;
                }
                if (replacementPatches === 1) {
                  if (!dropBeforeApply) {
                    storedCredentialGeneration = 2;
                  }
                  response.destroy();
                  return;
                }
                if (replacementPatches === 2) {
                  response.writeHead(403, { "content-type": "application/json" });
                  response.end(JSON.stringify({ error: { code: "FORBIDDEN" }, meta }));
                  return;
                }
                if (replacementPatches === 3) {
                  storedCredentialGeneration = 2;
                  failNextRevisionList = true;
                  data = direct ? secret : source;
                  break;
                }
                // A deploy admitted during the replacement could have copied the old key.
                assert.ok(revision);
                revision = { ...revision, id: concurrentRevisionId };
                revisions.set(concurrentRevisionId, revision);
                storedCredentialGeneration = 2;
                data = direct ? secret : source;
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
                if (!direct) {
                  assert.deepEqual(body?.harnessAuth, { method: "credential_source", sourceId });
                  assert.deepEqual(body?.credentialSources, [{ sourceId }]);
                } else {
                  assert.deepEqual(body?.harnessAuth, {
                    method: "api_key",
                    source: { kind: "secret", namespaceId, id: secretId },
                  });
                  assert.equal(body?.credentialSources, undefined);
                }
                agentCreations++;
                if (partialCreate && agentCreations === 1) {
                  response.writeHead(503, { "content-type": "application/json" });
                  response.end(JSON.stringify({ error: { code: "DEPENDENCY_UNAVAILABLE" }, meta }));
                  return;
                }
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
                if (nameConflict) {
                  // A different owner won the name using the same saved resources.
                  agent = { ...agent, id: competingAgentId, servicePrincipalId: "sp_competing" };
                  response.writeHead(409, { "content-type": "application/json" });
                  if (partialCreate === "conflict-truncated") {
                    // Deliver the status; then make JSON decoding fail.
                    response.flushHeaders();
                    response.write("{");
                    await delay(50);
                    response.destroy();
                  } else {
                    response.end(JSON.stringify({ error: { code: "RESOURCE_CONFLICT" }, meta }));
                  }
                  return;
                }
                if (partialCreate === "lost-reply") {
                  // Creation is committed at the fixture boundary. Drop only the reply.
                  response.destroy();
                  return;
                }
                failNextRevisionList = partialCreate === "after-create-read";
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
                if (failNextRevisionList) {
                  failNextRevisionList = false;
                  response.writeHead(503, { "content-type": "application/json" });
                  response.end(JSON.stringify({ error: { code: "DEPENDENCY_UNAVAILABLE" }, meta }));
                  return;
                }
                data = overrideRevisionSummary
                  ? [{ id: "../runtime-credentials" }]
                  : revision
                    ? [{ id: revision.id }]
                    : [];
                meta.nextCursor = revisions.size > 1 ? "v1.2" : null;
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
                if (embedded && replacementPatches > 0) {
                  response.writeHead(503, { "content-type": "application/json" });
                  response.end(JSON.stringify({ error: { code: "DEPENDENCY_UNAVAILABLE" }, meta }));
                  return;
                }
                deploys++;
                deploymentGenerations.push(storedCredentialGeneration);
                if (openShell) {
                  assert.deepEqual(savedGrants, modelGrants);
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
                if (openShell) {
                  record(record(values.agents).defaults).workspace = "/sandbox/enterprise";
                  const appServer = record(
                    record(record(record(record(values.plugins).entries).codex).config).appServer,
                  );
                  appServer.sandbox = "danger-full-access";
                  appServer.approvalsReviewer = "user";
                }
                const admittedId = deploys === 1 ? revisionId : replacementRevisionId;
                revision = {
                  id: admittedId,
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
                  backendId: null,
                };
                revisions.set(admittedId, revision);
                if (embedded || (replacement && deploys === 2)) {
                  // The controller accepted this revision but the helper lost the reply.
                  response.destroy();
                  return;
                }
                data = revision;
                break;
              }
              case `GET ${agentPath}/revisions/${revisionId}`:
              case `GET ${agentPath}/revisions/${replacementRevisionId}`:
              case `GET ${agentPath}/revisions/${concurrentRevisionId}`:
                data = revisions.get(request.url?.split("/").at(-1) ?? "");
                if (overrideRevisionDetail && data) {
                  data = { ...data, id: concurrentRevisionId };
                }
                break;
              case `GET ${agentPath}/deployments/${revisionId}`:
              case `GET ${agentPath}/deployments/${replacementRevisionId}`: {
                deploymentReads++;
                assert.ok(agent);
                assert.ok(revision);
                const pending = deploymentReads <= pendingReads;
                data = {
                  namespaceId: namespaceId,
                  agentId: agent.id,
                  deploymentId: request.url?.split("/").at(-1),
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
                  error: pending ? null : { code, message: "private-provider-message" },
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
        if (!embedded) {
          await writeFile(
            recordPath,
            JSON.stringify({
              version: 3,
              name,
              namespaceId,
              model: "fixture-model",
              harness,
              sandboxDriver,
              controlUi: false,
              ...(direct
                ? { authMethod: "api_key", secretName, secretId }
                : {
                    authMethod: "codex_pat",
                    credentialSourceName: sourceName,
                    ...(resume ? { credentialSourceId: sourceId } : {}),
                  }),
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
        // The operator credential can reach enrollment, while child processes such as kubectl
        // must not inherit it. Resuming does not need the credential file to exist.
        const credentialFile = join(directory, "local-model-token");
        const credentialVariable = openShell ? "CODEX_ACCESS_TOKEN_FILE" : "OPENAI_API_KEY_FILE";
        env[credentialVariable] = credentialFile;
        if (!resume && !direct) {
          await writeFile(credentialFile, credential, {
            mode: 0o600,
          });
        }
        if (embedded) {
          const enrolled = await runFirstAgentAsync(env);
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
          const refused = /rejected POST .*\/deploy \(HTTP 503 DEPENDENCY_UNAVAILABLE/;
          const replacement = await runFirstAgentAsync(env, "--replace-key");
          assert.match(replacement, refused);
          assert.doesNotMatch(
            enrolled + replacement + (await readFile(recordPath, "utf8")),
            /synthetic-model-key|replacement-model-key/,
          );
          await unlink(credentialFile);
          assert.match(await runFirstAgentAsync(env), refused);
          assert.deepEqual(unexpected, []);
          return;
        }
        if (replacement) {
          const run = (...args: string[]) => runFirstAgentAsync(env, "--harness", harness, ...args);
          if (partialCreate) {
            assert.match(await run(), /rejected POST .*\/agents \(HTTP 503/);
            await writeFile(credentialFile, replacementValue, { mode: 0o600 });
            const result = await run("--replace-key");
            assert.equal(agentCreations, 2);
            assert.equal(replacementPatches, 0, "Agent creation must precede the key PATCH");
            assert.equal(storedCredentialGeneration, 1);
            assert.equal(deploys, 0);
            const bytes = await readFile(recordPath, "utf8");
            const saved = record(JSON.parse(bytes));
            if (nameConflict) {
              assert.equal(saved.agentId, undefined);
              assert.match(
                result,
                partialCreate === "conflict"
                  ? /rejected POST .*\/agents \(HTTP 409/
                  : /invalid response \(HTTP 409\)/,
              );
              assert.equal(saved.version, 5, "older helpers must refuse the conflict");
              assert.equal(saved.agentCreateConflict, true);
              const reads = agentReads;
              assert.match(
                await run("--replace-key"),
                /conflict while creating this Agent.*Check the Namespace and Agent name in OCC/,
              );
              assert.match(
                await run(),
                /conflict while creating this Agent.*Check the Namespace and Agent name in OCC/,
              );
              assert.equal(agentReads, reads);
              assert.equal(replacementPatches, 0);
              assert.equal(deploys, 0);
              assert.equal(await readFile(recordPath, "utf8"), bytes);
            } else if (partialCreate === "after-create-read") {
              assert.match(result, /rejected GET .*\/revisions\?limit=1 \(HTTP 503/);
              assert.equal(saved.version, 3);
              assert.equal(saved.agentId, agentId);
              assert.ok(agent);
              agent = { ...agent, id: competingAgentId, servicePrincipalId: "sp_competing" };
              assert.match(await run("--replace-key"), /Agent with this name already exists/);
              assert.match(await run(), /Agent with this name already exists/);
              assert.equal(replacementPatches, 0);
              assert.equal(deploys, 0);
              assert.equal(await readFile(recordPath, "utf8"), bytes);
            } else {
              assert.equal(saved.agentId, undefined);
              assert.match(result, /did not answer POST .*\/agents/);
              assert.equal(saved.version, 3);
              assert.equal(agent?.id, agentId);
              assert.match(
                await run("--replace-key"),
                /The Agent deployment failed \(RUNTIME_AUTHENTICATION_FAILED\)/,
              );
              const resumed = record(JSON.parse(await readFile(recordPath, "utf8")));
              assert.equal(resumed.agentId, agentId);
              assert.equal(resumed.version, 3);
              assert.equal(resumed.pendingKeyReplacement, undefined);
              assert.equal(replacementPatches, 1);
              assert.equal(record(JSON.parse(recordBeforePatch ?? "")).agentId, agentId);
              assert.deepEqual(deploymentGenerations, [2]);
            }
            assert.equal(agentCreations, 2, "retry must not post another Agent create");
            assert.deepEqual(unexpected, []);
            return;
          }
          assert.match(
            await run(),
            /The Agent deployment failed \(RUNTIME_AUTHENTICATION_FAILED\)/,
          );
          assert.equal(deploys, 1);
          assert.deepEqual(deploymentGenerations, [1]);
          await writeFile(credentialFile, replacementValue, { mode: 0o600 });
          if (direct && !dropBeforeApply) {
            const originalRecord = await readFile(recordPath, "utf8");
            overrideRevisionSummary = true;
            const refused = await run("--replace-key");
            overrideRevisionSummary = false;
            assert.match(refused, /invalid newest Agent revision ID/);
            assert.doesNotMatch(refused, /\.\.\/runtime-credentials/);
            overrideRevisionDetail = true;
            assert.match(await run("--replace-key"), /did not return the requested Agent revision/);
            overrideRevisionDetail = false;
            assert.equal(replacementPatches, 0);
            assert.equal(deploys, 1);
            assert.equal(await readFile(recordPath, "utf8"), originalRecord);
          }
          assert.match(await run("--replace-key"), /Could not confirm the model key replacement/);
          const pendingBytes = await readFile(recordPath, "utf8");
          assert.equal(
            recordBeforePatch,
            pendingBytes,
            "persist replacement intent before sending PATCH",
          );
          const pending = record(JSON.parse(pendingBytes));
          assert.equal(pending.version, 4, "older helpers must refuse the pending record");
          assert.equal(pending.agentId, agentId);
          assert.equal(pending.pendingKeyReplacement, direct ? secretId : sourceId);
          assert.equal(storedCredentialGeneration, dropBeforeApply ? 1 : 2);
          assert.doesNotMatch(pendingBytes, /synthetic-(?:replacement-value|source-enrollment)/);
          await unlink(credentialFile);
          delete env[credentialVariable];
          const readsBeforePendingRetries = agentReads;
          assert.match(await run(), /previous model key replacement is unconfirmed.*--replace-key/);
          assert.match(await run("--replace-key"), /when no terminal is available/);
          assert.equal(agentReads, readsBeforePendingRetries);
          assert.equal(deploys, 1);
          assert.equal(deploymentReads, 1);
          assert.equal(replacementPatches, 1);
          assert.equal(await readFile(recordPath, "utf8"), pendingBytes);

          await writeFile(credentialFile, replacementValue, { mode: 0o600 });
          env[credentialVariable] = credentialFile;
          const invalid = JSON.stringify({ ...pending, pendingKeyReplacement: "wrong-resource" });
          await writeFile(recordPath, invalid);
          assert.match(await run("--replace-key"), /saved key replacement is invalid/);
          assert.equal(await readFile(recordPath, "utf8"), invalid);
          assert.equal(replacementPatches, 1);
          const draft = { ...pending };
          delete draft.agentId;
          delete draft.revisionId;
          const unaffiliated = JSON.stringify(draft);
          await writeFile(recordPath, unaffiliated);
          // A same-name Agent has the saved Configuration, but this pending retry never
          // recorded that Agent. It must not adopt it or update its credential.
          assert.match(await run("--replace-key"), /Agent with this name already exists/);
          assert.equal(await readFile(recordPath, "utf8"), unaffiliated);
          assert.equal(replacementPatches, 1);
          assert.equal(deploys, 1);
          await writeFile(recordPath, pendingBytes);
          const agentBeforePendingRetry = agent;
          assert.ok(agentBeforePendingRetry);
          agent = { ...agentBeforePendingRetry, id: competingAgentId };
          assert.match(await run("--replace-key"), /Agent with this name already exists/);
          agent = agentBeforePendingRetry;
          assert.equal(await readFile(recordPath, "utf8"), pendingBytes);
          assert.equal(replacementPatches, 1);
          assert.equal(deploys, 1);

          // Both a controller refusal and an unavailable post-PATCH revision list must keep
          // the pending record. Keep the controller's safe diagnostic so the operator can act.
          const denied = await run("--replace-key");
          assert.match(denied, /rejected PATCH .*\(HTTP 403 FORBIDDEN; request req_/);
          assert.match(denied, /Could not confirm the model key replacement/);
          assert.equal(await readFile(recordPath, "utf8"), pendingBytes);
          const unavailable = await run("--replace-key");
          assert.match(
            unavailable,
            /rejected GET .*\(HTTP 503 DEPENDENCY_UNAVAILABLE; request req_/,
          );
          assert.match(unavailable, /Could not confirm the model key replacement/);
          assert.equal(await readFile(recordPath, "utf8"), pendingBytes);
          assert.match(await run(), /previous model key replacement is unconfirmed/);
          assert.equal(replacementPatches, 3);
          assert.equal(deploys, 1);

          assert.match(await run("--replace-key"), /did not answer POST .*\/deploy/);
          const readyToDeploy = record(JSON.parse(await readFile(recordPath, "utf8")));
          assert.equal(readyToDeploy.version, 3);
          assert.equal(readyToDeploy.pendingKeyReplacement, undefined);
          assert.equal(readyToDeploy.previousRevisionId, concurrentRevisionId);
          await unlink(credentialFile);
          delete env[credentialVariable];
          if (direct && !dropBeforeApply) {
            const beforeRetry = await readFile(recordPath, "utf8");
            const originalAgent = agent;
            assert.ok(originalAgent);
            agent = { ...originalAgent, id: competingAgentId };
            assert.match(await run(), /Agent with this name already exists/);
            agent = originalAgent;
            assert.equal(await readFile(recordPath, "utf8"), beforeRetry);
            assert.equal(deploys, 2);
            assert.equal(deploymentReads, 1);
          }
          assert.match(
            await run(),
            /The Agent deployment failed \(RUNTIME_AUTHENTICATION_FAILED\)/,
          );
          const resumed = record(JSON.parse(await readFile(recordPath, "utf8")));
          assert.equal(resumed.revisionId, replacementRevisionId);
          assert.equal(deploys, 2, "resume the accepted Deploy without another request");
          assert.deepEqual(deploymentGenerations, [1, 2]);
          assert.equal(replacementPatches, 4, "only explicit replacements may send a PATCH");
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
        const output = await runFirstAgentAsync(env, "--harness", "codex");
        assert.match(output, new RegExp(`The Agent deployment failed \\(${code}\\)`));
        assert.doesNotMatch(
          output,
          /private-provider-message|private-progress-message|WORKSPACE_NODE_PENDING|REVISION_IMAGE_PULL_FAILED|NAMESPACE_POD_QUOTA_EXCEEDED/,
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
        "/installation": { id: "ins_test" },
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
      "/installation": { id: "ins_test" },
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
      const source = harness === "openclaw";
      const saved = `${JSON.stringify({
        version: 3,
        authMethod: "api_key",
        name,
        namespaceId: "ns_test",
        model: "gpt-test",
        harness,
        sandboxDriver: "none",
        controlUi: false,
        ...(source
          ? { credentialSourceName: "fixture-secret-name", credentialSourceId: id }
          : { secretName: "fixture-secret-name", secretId: id }),
      })}\n`;
      await writeFile(recordPath, saved, { mode: 0o600 });

      const output = await runFirstAgentAsync(env, "--harness", harness, ...args);
      assert.match(
        output,
        source ? /invalid saved Credential Source reference/ : /invalid saved Secret reference/,
      );
      assert.match(output, /Keep the record.*occ namespace list/);
      assert.match(
        output,
        source
          ? /occ --namespace <namespace-id> credential-source list/
          : /occ --namespace <namespace-id> secret list/,
      );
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
      ["version 4 without a pending replacement", { ...current, version: 4 }],
      ["future version", { ...current, version: 5 }],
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
