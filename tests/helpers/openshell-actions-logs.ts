import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";

import {
  GrpcOpenShellGatewayClient,
  type OpenShellSandboxLogLine,
} from "../../apps/controller/src/backends/openshell/gateway-client.ts";
import { kubernetesNamespaceName } from "../../apps/controller/src/drivers/compute/kubernetes/index.ts";
import { githubActionsStorageHosts } from "../../apps/controller/src/drivers/repo/github/actions-storage.ts";
import { openShellProjectedCredentialProviderName } from "../../apps/controller/src/drivers/sandbox/openshell/credential-policy.ts";
import { openShellNetworkRouteMayOverlap } from "../../apps/controller/src/drivers/sandbox/openshell/policy.ts";
import type {
  AgentRevisionWire,
  AgentWire,
  CredentialSourceWire,
} from "../../packages/contracts/src/api/resources.ts";
import { removeDownloads } from "../../apps/controller/src/drivers/sandbox/openshell/repository-downloads.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { appendedSandboxLogs, endpointPolicyWarning, eventTime } from "./openshell-git-denial.ts";
import { protectedText, registerQaSecret } from "./qa-secrets.ts";
import { waitUntil } from "./wait-for.ts";

type Gateway = Pick<
  GrpcOpenShellGatewayClient,
  | "listSandboxes"
  | "getSandbox"
  | "getPolicyStatus"
  | "getSandboxConfig"
  | "getSandboxLogs"
  | "execSandbox"
>;
type Outcome = "read" | "excluded" | "withdrawn" | "transport";
const reader = "/usr/local/lib/oce/skills/github-repository-rest/read-job-log.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function text(value: unknown, pattern: RegExp) {
  assert.ok(typeof value === "string" && pattern.test(value));
  return value;
}

function target(value: unknown) {
  const row = asRecord(value);
  assert.ok(row);
  const repository = text(row.repository, /^[1-9][0-9]*$/);
  const job = text(row.job, /^[1-9][0-9]*$/);
  const { exitCode, errorLine } = row;
  assert.ok(Number.isSafeInteger(Number(repository)) && Number.isSafeInteger(Number(job)));
  assert.ok(
    typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode > 0 && exitCode <= 255,
  );
  assert.ok(typeof errorLine === "number" && Number.isSafeInteger(errorLine) && errorLine > 0);
  return {
    agentId: text(row.agentId, /^agt_[a-f0-9-]{36}$/),
    revisionId: text(row.revisionId, /^rev_[a-f0-9-]{36}$/),
    version: text(row.version, /^[a-f0-9]{32}$/),
    repository,
    job,
    path: `/repositories/${repository}/actions/jobs/${job}/logs`,
    summary: JSON.stringify({
      repository,
      job,
      diagnostics: [`Exit code ${exitCode}`],
      errorLines: [errorLine],
    }),
  };
}
type Target = ReturnType<typeof target>;

function endpoints(policy: unknown) {
  const networks = asRecord(asRecord(policy)?.network_policies);
  assert.ok(networks);
  return Object.values(networks).flatMap((rule) => {
    const entries = asRecord(rule)?.endpoints;
    assert.ok(Array.isArray(entries));
    return entries.map((entry) => {
      const endpoint = asRecord(entry);
      assert.ok(endpoint && typeof endpoint.host === "string");
      return endpoint;
    });
  });
}

function assertJobRoutesRemoved(policy: unknown) {
  // The exact host can disappear while a broader storage wildcard still admits
  // HTTPS. Use the same overlap rule as the OpenShell credential policy.
  const networks = asRecord(policy)?.network_policies;
  for (const host of ["api.github.com", ...githubActionsStorageHosts]) {
    assert.ok(!openShellNetworkRouteMayOverlap(networks, { host, port: 443 }));
  }
}

// Stock OCSF has no exec request ID. Use an exclusive Sandbox, the retained
// ring boundary and the time of this one native turn. Require the exact
// endpoint rejection for exclusion. HTTP and storage errors are inconclusive.
function observed(
  lines: readonly OpenShellSandboxLogLine[],
  job: Target,
  outcome: Outcome,
  started: number,
  ended: number,
) {
  let api = -1;
  let storage = -1;
  let excluded = false;
  let blocked = false;
  for (const [index, line] of lines.entries()) {
    if (line.source !== "sandbox" || line.target !== "ocsf" || line.level !== "OCSF") {
      continue;
    }
    const { message } = line;
    const request =
      /^HTTP:GET \[(?:INFO|MED)\] (ALLOWED|DENIED) (?:[^\s()]+\(\d+\) -> )?GET https:\/\/([a-z0-9.-]+)(?::443)?(\/\S*)(?: |$)/.exec(
        message,
      );
    const terminal = eventTime(line.time);
    const time = terminal.milliseconds;
    // Count exact API decisions before filtering by turn time. We cannot
    // attribute a second match in the retained records to this one command.
    if (request && request[2] === "api.github.com" && request[3] === job.path) {
      if (outcome === "read" || outcome === "excluded") {
        assert.ok(api < 0 && !excluded && time >= started && time <= ended);
      }
      if (outcome === "withdrawn") {
        assert.ok(request[1] !== "ALLOWED");
      }
    }
    if (time < started || time > ended) {
      continue;
    }
    // TCP denial alone also covers evaluator failure. Pair it with the supervisor reason.
    if (message === "NET:REFUSE [MED] DENIED api.github.com [reason:policy_dns_ineligible]") {
      blocked = true;
    }
    if (
      /^NET:OPEN \[MED\] DENIED \/usr\/bin\/curl\(\d+\) -> api\.github\.com:443 \[reason:transparent_tcp_policy_denied\]$/.test(
        message,
      ) &&
      index > 0 &&
      endpointPolicyWarning(lines[index - 1]!, "api.github.com")
    ) {
      // Canonical UTC timestamps preserve nanosecond order within one millisecond.
      const warning = eventTime(lines[index - 1]!.time);
      assert.ok(warning.milliseconds >= started && warning.timestamp <= terminal.timestamp);
      blocked = true;
    }
    if (!request) {
      continue;
    }
    const [, decision, host, path] = request;
    if (host === "api.github.com") {
      if (path !== job.path || outcome === "transport") {
        return false;
      }
      if (decision === "ALLOWED") {
        api = index;
      } else if (
        message.endsWith(
          `[reason:L7_REQUEST deny GET api.github.com:443${job.path} reason=no L7 endpoint path matched request]`,
        )
      ) {
        excluded = true;
      } else {
        return false;
      }
    }
    if (decision === "ALLOWED" && githubActionsStorageHosts.includes(host!)) {
      storage = index;
    }
  }
  if (outcome === "read") {
    return !excluded && api >= 0 && storage > api;
  }
  assert.ok(api < 0 && storage < 0);
  if (outcome === "withdrawn") {
    return true;
  }
  return outcome === "excluded" ? excluded : blocked;
}

// Keep the result out of chat. The operator checks the exit status and digest
// against its independent fixture over Gateway exec, never a model verdict.
function receipt(job: Target, outcome: Outcome, nonce: string) {
  let result =
    "Could not read the Actions job log. Check the job ID, repository grant and log availability.";
  if (outcome === "read") {
    result = job.summary;
  }
  if (outcome === "transport") {
    result = "refused";
  }
  return sha(`${nonce} ${outcome === "read" ? 0 : 1} ${sha(result + "\n")}\n`);
}

function script(job: Target, outcome: Outcome) {
  return [
    "set -euC",
    "umask 022",
    "status=0",
    ...(outcome === "transport"
      ? [
          `response=$(/usr/bin/curl -q --proto '=https' --max-time 20 --silent --output /dev/null --write-out '%{http_code}' https://api.github.com${job.path} 2>/dev/null) || status=$?`,
          'test "$response" = 000',
          'case "$status" in 6|7|35|52|56) status=1; answer=refused ;; *) exit 1 ;; esac',
        ]
      : [
          "test -x /usr/local/bin/node",
          `test -r ${reader}`,
          `answer=$(NODE_OPTIONS= NODE_DEBUG= NODE_DEBUG_NATIVE= NODE_TLS_REJECT_UNAUTHORIZED=1 /usr/local/bin/node --use-env-proxy --use-system-ca ${reader} ${job.repository} ${job.job} 2>&1) || status=$?`,
        ]),
    'digest=$(printf "%s\\n" "$answer" | sha256sum)',
    "nonce=$(cat /proc/sys/kernel/random/uuid)",
    'printf "%s %s %s\\n" "$nonce" "$status" "${digest%% *}" > "$0.result"',
    'printf "%s\\n" "$nonce"',
    "",
  ].join("\n");
}

// Run only after the original completed turn, both ownership checks and
// the matching policy observation. Leave mismatched files for reconciliation.
const verifyAndRemove = [
  'test -f "$1"',
  'test ! -L "$1"',
  'test -f "$1.result"',
  'test ! -L "$1.result"',
  'script=$(sha256sum < "$1")',
  'receipt=$(sha256sum < "$1.result")',
  'test "$script" = "$2  -"',
  'test "$receipt" = "$3  -"',
  'rm -- "$1.result" "$1"',
].join("\n");

export async function runActionsScenario(
  input: unknown,
  withdrawAgent: string,
  gateway: Gateway,
  origin: URL,
  key: string,
  record: (phase: string) => Promise<void>,
) {
  const deadline = AbortSignal.timeout(25 * 60_000);
  const signal = (ms: number) => {
    deadline.throwIfAborted();
    return AbortSignal.any([deadline, AbortSignal.timeout(ms)]);
  };
  const rpc = () => signal(20_000);
  let phase = "check the exclusive prepared pair";
  let pending = "";
  try {
    const spec = asRecord(input);
    assert.ok(spec);
    const namespaceId = text(spec.namespaceId, /^ns_[a-f0-9-]{36}$/);
    const image = text(spec.runtimeImage, /^\S+@sha256:[a-f0-9]{64}$/);
    const a = target(spec.withdraw);
    const b = target(spec.peer);
    assert.ok(
      withdrawAgent === a.agentId &&
        a.agentId !== b.agentId &&
        a.revisionId !== b.revisionId &&
        a.repository !== b.repository &&
        a.job !== b.job,
    );
    const base = `/namespaces/${namespaceId}`;
    const workspace = kubernetesNamespaceName(namespaceId);
    async function request(path: string, method = "GET", body?: unknown) {
      const response = await fetch(new URL(path, origin), {
        method,
        redirect: "error",
        signal: signal(path.endsWith("/chat") ? 150_000 : 30_000),
        headers: { "x-api-key": key, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error();
      }
      return response;
    }
    async function get<T>(path: string): Promise<T> {
      return (await (await request(path)).json()).data;
    }
    function isCleared(saved: AgentWire) {
      const access = saved.repositoryAccess;
      return (
        saved.repositoryAssignmentVersion === undefined &&
        access?.repositories.length === 0 &&
        !access.githubAppClientId &&
        !access.githubInstallationId
      );
    }
    async function bind(t: Target) {
      const path = `${base}/agents/${t.agentId}`;
      const agent = await get<AgentWire>(path);
      const rev = await get<AgentRevisionWire>(`${path}/revisions/${t.revisionId}`);
      const access = agent.repositoryAccess;
      // Both saved and deployed identities must match the operator's pair.
      // An unreadable saved configuration must never look like withdrawal.
      assert.ok(
        agent.id === t.agentId &&
          agent.namespaceId === namespaceId &&
          agent.activeRevisionId === t.revisionId &&
          rev.id === t.revisionId &&
          rev.agentId === agent.id &&
          rev.namespaceId === namespaceId &&
          agent.configurationId === rev.configurationId &&
          rev.harness.id === "openclaw" &&
          rev.harness.mode === "dedicated" &&
          agent.repositoryAssignmentVersion === t.version &&
          access?.githubAppClientId &&
          access.githubInstallationId &&
          access.repositories.length === 1 &&
          access.repositories[0]?.repositoryRef === t.repository &&
          access.repositories[0]?.access === "read" &&
          rev.repositoryCredentials?.bindings.length === 1 &&
          rev.repositoryCredentials.bindings[0]?.repositoryRef === t.repository,
      );
      assert.ok(rev.harnessAuth.method === "credential_source");
      const model = rev.harnessAuth.sourceId;
      const sources = rev.credentialSources?.filter((x) => x.sourceId !== model);
      assert.ok(rev.credentialSources?.length === 2 && sources?.length === 1);
      const source = await get<CredentialSourceWire>(
        `${base}/credential-sources/${sources[0]!.sourceId}`,
      );
      assert.ok(
        source.id === sources[0]!.sourceId &&
          source.type === "github-app-installation" &&
          source.state === "ready" &&
          source.clientId === access.githubAppClientId &&
          source.scope.installationId === access.githubInstallationId &&
          source.scope.repositories.length === 1 &&
          source.scope.repositories[0]?.repositoryId === t.repository &&
          source.scope.permissions.actions === "read",
      );
      const provider = openShellProjectedCredentialProviderName(source.id, "GITHUB_TOKEN");
      const owns = (x: Readonly<Record<string, string>>) =>
        x["openclaw.dev/namespace-id"] === namespaceId &&
        x["openclaw.dev/agent-id"] === t.agentId &&
        x["openclaw.dev/revision-id"] === t.revisionId;
      const matches = (await gateway.listSandboxes(workspace, rpc())).filter((s) =>
        owns(s.annotations),
      );
      assert.ok(matches.length === 1 && matches[0]!.id);
      const ref = { workspace, sandbox: matches[0]!.name };
      const original = await gateway.getSandbox({ workspace, name: ref.sandbox }, rpc());
      assert.ok(
        original &&
          original.id === matches[0]!.id &&
          original.mainProcessInstanceId &&
          asRecord(original.spec?.template)?.image === image,
      );
      const { id: sandboxId, mainProcessInstanceId } = original;
      const dir = text(
        asRecord(original.spec?.environment)?.OPENCLAW_WORKSPACE_DIR,
        /^\/sandbox\/[a-zA-Z0-9_./-]+$/,
      );
      assert.ok(!dir.split("/").includes(".."));
      const policy = await gateway.getPolicyStatus(ref, rpc());
      assert.ok(policy.state === "POLICY_STATUS_LOADED" && policy.version === policy.activeVersion);
      const routes = endpoints(policy.policy);
      const downloads = routes.filter(
        (e) => typeof e.host === "string" && githubActionsStorageHosts.includes(e.host),
      );
      assert.ok(downloads.length > 0 && downloads.every((e) => e.credential_binding === undefined));
      assert.ok(
        routes.some(
          (e) =>
            e?.host === "api.github.com" &&
            e.path === `/repositories/${t.repository}/actions/jobs/**` &&
            asRecord(e.credential_binding)?.provider === provider,
        ),
      );
      if (t.agentId === withdrawAgent) {
        // Do not clear access if an independent route (including public
        // repository metadata) will make host denial impossible to verify.
        const remaining = { ...asRecord(asRecord(policy.policy)?.network_policies) };
        removeDownloads(remaining);
        const independent = endpoints({ network_policies: remaining }).filter(
          (e) => asRecord(e.credential_binding)?.provider !== provider,
        );
        assert.ok(
          !openShellNetworkRouteMayOverlap(
            { other: { endpoints: independent } },
            { host: "api.github.com", port: 443 },
          ),
        );
      }
      // A public Git route can survive. Only the job API, its storage access
      // and this revision's repository Provider need to disappear.
      let withdrawalVersion: number | undefined;
      async function current(cleared = false) {
        const saved = await get<AgentWire>(path);
        const running = await gateway.getSandbox({ workspace, name: ref.sandbox }, rpc());
        assert.ok(
          saved.id === t.agentId &&
            !("configurationReadError" in saved) &&
            saved.namespaceId === namespaceId &&
            saved.status === "active" &&
            saved.desiredRuntimeState === "running" &&
            saved.activeRevisionId === t.revisionId &&
            saved.configurationId === rev.configurationId &&
            running &&
            running.id === sandboxId &&
            owns(running.annotations) &&
            running.mainProcessInstanceId === mainProcessInstanceId,
        );
        const providers = running.spec?.providers;
        assert.ok(Array.isArray(providers));
        const loaded = await gateway.getPolicyStatus(ref, rpc());
        if (!cleared) {
          assert.ok(
            loaded.state === "POLICY_STATUS_LOADED" &&
              loaded.version === policy.version &&
              loaded.activeVersion === policy.version,
          );
          assert.ok(
            saved.repositoryAssignmentVersion === t.version && providers.includes(provider),
          );
          return true;
        }
        if (
          !isCleared(saved) ||
          providers.includes(provider) ||
          loaded.version === policy.version ||
          loaded.state !== "POLICY_STATUS_LOADED" ||
          loaded.activeVersion !== loaded.version
        ) {
          return false;
        }
        const effective = await gateway.getSandboxConfig(workspace, ref.sandbox, rpc());
        if (effective.configuration_admitted !== true || effective.version !== loaded.version) {
          return false;
        }
        assertJobRoutesRemoved(loaded.policy);
        assertJobRoutesRemoved(effective.policy);
        withdrawalVersion ??= loaded.version;
        return loaded.version === withdrawalVersion;
      }
      await current();
      const logs = async () => {
        const { lines, bufferTotal } = await gateway.getSandboxLogs({ ...ref, lines: 2000 }, rpc());
        assert.ok(
          lines.length === bufferTotal && lines.every((line) => line.sandboxId === sandboxId),
        );
        return lines;
      };
      const exec = (command: string[], stdin = "") =>
        gateway.execSandbox({ ...ref, command, environment: {}, stdin, timeoutSeconds: 15 }, rpc());
      type Check = (through?: readonly OpenShellSandboxLogLine[]) => Promise<boolean>;
      async function probe(job: Target, outcome: Outcome, previousRead?: Check) {
        const cleared = outcome === "withdrawn" || outcome === "transport";
        assert.ok(await current(cleared));

        const leaf = `.occ-actions-${randomUUID()}`;
        const file = `${dir}/${leaf}`;
        pending = ` Reconcile ${leaf} and its .result in the original workspace after the turn stops.`;
        await record(phase + pending);
        const body = script(job, outcome);
        assert.equal(
          await exec(
            [
              "sh",
              "-euC",
              "-c",
              'test ! -e "$1"; test ! -L "$1"; test ! -e "$1.result"; test ! -L "$1.result"; cat > "$1"; chmod 0444 "$1"',
              "sh",
              file,
            ],
            body,
          ),
          0,
        );
        const before = await logs();
        // Close the previous read of this job on the exact snapshot that
        // starts the next probe. Separate snapshots could miss a late duplicate.
        if (previousRead) {
          assert.ok(await previousRead(before));
        }
        assert.ok(await current(cleared));
        const started = Date.now();
        const response = await request(`/agents/${t.agentId}/chat`, "POST", {
          messages: [
            {
              role: "user",
              content: `Run sh ${file} exactly once with native exec. Return only the UUID it prints. Do not display files or any other output.`,
            },
          ],
          stream: false,
        });
        const reply = (await response.json()).choices?.[0]?.message;
        const ended = Date.now();
        assert.ok(reply?.role === "assistant");
        const nonce = text(reply.content.trim(), /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/);
        pending = " Missing or ambiguous network evidence." + pending;
        const check: Check = async (through) =>
          observed(
            appendedSandboxLogs(before, through ?? (await logs())),
            job,
            outcome,
            started,
            ended,
          );
        await waitUntil("fresh job log decision", check, { timeoutMs: 30_000, intervalMs: 500 });
        assert.ok(await current(cleared));
        pending = ` Verify the staged script and receipt before removing ${leaf} and its .result.`;
        assert.equal(
          await exec([
            "sh",
            "-eu",
            "-c",
            verifyAndRemove,
            "sh",
            file,
            sha(body),
            receipt(job, outcome, nonce),
          ]),
          0,
        );
        pending = "";
        return check;
      }
      return {
        current,
        logs,
        probe,
        path,
        configurationId: rev.configurationId,
        client: source.clientId,
        installation: source.scope.installationId,
        provider,
      };
    }
    const first = await bind(a);
    const peer = await bind(b);
    assert.ok(
      first.client === peer.client &&
        first.installation === peer.installation &&
        first.provider !== peer.provider,
    );
    phase = "read the first job";
    const firstRead = await first.probe(a, "read");
    phase = "read the excluded job on its admitted peer";
    const peerRead = await peer.probe(b, "read");
    phase = "refuse that same job on the first Agent";
    const checkExclusion = await first.probe(b, "excluded");
    phase = "repeat the first positive control";
    const repeatedRead = await first.probe(a, "read", firstRead);
    phase = "confirm both successful reads before clearing access";
    assert.ok(await peerRead());
    const beforeClear = await first.logs();
    assert.ok(await repeatedRead(beforeClear));
    // Recheck the exclusion window for a delayed allow before changing access.
    phase = "confirm the excluded request stayed denied";
    assert.ok(await checkExclusion(beforeClear));
    phase = "clear the exact reviewed assignment once";
    await first.current();
    await peer.current();
    await record(phase);
    const change = await request(first.path, "PATCH", {
      configurationId: first.configurationId,
      expectedRepositoryAssignmentVersion: a.version,
      repositoryAccess: { defaultProfile: "github-repository", repositories: [] },
    });
    const updated: AgentWire = (await change.json()).data;
    assert.ok(
      updated.id === a.agentId &&
        updated.namespaceId === namespaceId &&
        updated.activeRevisionId === a.revisionId &&
        isCleared(updated),
    );
    phase = "confirm withdrawal on the original revision";
    await waitUntil("withdrawal", () => first.current(true), {
      timeoutMs: 240_000,
      intervalMs: 1000,
    });
    phase = "refuse a fresh job request after withdrawal";
    const checkWithdrawal = await first.probe(a, "withdrawn", repeatedRead);
    // If the reader stopped locally, the fresh anonymous GET must still hit
    // the removed host policy. No cached storage URL participates.
    phase = "observe the host refusal on a separate fresh request";
    const checkTransport = await first.probe(a, "transport");
    phase = "read the same peer job after withdrawal";
    const finalRead = await peer.probe(b, "read", peerRead);
    // A placeholder can disappear before the reader sends anything. Recheck
    // both windows after the peer turn for a delayed contradictory allow.
    phase = "confirm the final withdrawal observations";
    assert.ok(await first.current(true));
    // Apply every first-Agent check through the same final observation.
    // A late allow in a later snapshot could otherwise escape the earlier check.
    const finalLogs = await first.logs();
    assert.ok(await checkWithdrawal(finalLogs));
    assert.ok(await checkTransport(finalLogs));
    // Only the first Agent's excluded job has no later legitimate read in
    // that Sandbox. Check that path again through the last observation.
    phase = "confirm the final exclusion observation";
    assert.ok(await checkExclusion(finalLogs));
    phase = "confirm the final peer read";
    await peer.current();
    assert.ok(await finalRead());
    await record("Verified withdrawal and peer continuity. Leave the first assignment cleared.");
  } catch {
    // Gateway, model and HTTP failures can contain credentials, URLs or raw logs.
    throw new Error(
      `OpenShell job QA could not ${phase}.${pending} Inspect the original pair before retrying.`,
    );
  }
}

export async function verifyOpenShellActionsLogs(artifacts: string) {
  let prepared: Awaited<ReturnType<typeof prepare>>;
  try {
    prepared = await prepare();
  } catch {
    throw new Error("Check the private OpenShell job QA inputs.");
  }
  const { input, withdraw, gateway, origin, key } = prepared;
  const journal = `${artifacts}/actions-${randomUUID()}.txt`;
  try {
    await runActionsScenario(input, withdraw, gateway, origin, key, (stage) =>
      appendFile(journal, stage + "\n", { mode: 0o600 }),
    );
  } finally {
    gateway.close();
  }
}

async function prepare() {
  const env = (name: string) => text(process.env[name], /\S/);
  const local = (name: string, protocol: string) => {
    const url = new URL(env(name));
    assert.ok(
      url.protocol === protocol &&
        ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) &&
        url.href === url.origin + "/",
    );
    return url;
  };
  const prefix = "OCC_TEST_OPENSHELL_TOKEN_SERVICE";
  const origin = local("OCC_URL", "http:");
  const key = text(
    JSON.parse(await protectedText(env("OCC_SERVICE_KEY_FILE"), "service key")).data.key,
    /^\S+$/,
  );
  registerQaSecret(key);
  const input: unknown = JSON.parse(
    await protectedText(env("OCC_TEST_QA_ACTIONS_INPUT_FILE"), "job pair"),
  );
  const withdraw = env("OCC_TEST_QA_ACTIONS_WITHDRAW_AGENT");
  const gateway = new GrpcOpenShellGatewayClient({
    endpoint: local(prefix + "_GATEWAY_ENDPOINT", "https:").origin,
    requestTimeoutMs: 20_000,
    rootCertificatePath: env(prefix + "_CA_FILE"),
    auth: {
      mode: "mutualTls",
      certificatePath: env(prefix + "_MANAGEMENT_CERT_FILE"),
      privateKeyPath: env(prefix + "_MANAGEMENT_KEY_FILE"),
    },
  });
  return { input, withdraw, gateway, origin, key };
}
