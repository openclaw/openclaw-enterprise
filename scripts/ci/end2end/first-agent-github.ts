import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { createGitHubAppSourceIssuer } from "../../../apps/controller/src/connections/github-app-issuer.ts";
import { nodeProgramArguments } from "../../../apps/controller/src/drivers/compute/node-program.ts";
import {
  createRepositorySlugPattern,
  parseGitHubNumericId,
} from "../../../apps/controller/src/drivers/repo/github/access/repository-grant.ts";
import type {
  CredentialClient,
  GitHubAppDiscovery,
  GitHubDiscoveredRepository,
  GitHubRepositoryLimit,
} from "../../../packages/contracts/src/index.ts";
import type {
  AgentRevisionWire,
  AgentWire,
  CredentialSourceWire,
  RepositoryOptionListResponse,
} from "../../../packages/contracts/src/api/resources.ts";
import { codexRepositoryEvidenceScript } from "../../../tests/helpers/normal-agent-codex-evidence.ts";
import { sessionEvidenceScript } from "../../../tests/helpers/normal-agent-gateway-evidence.ts";
import {
  parseGatewayObservation,
  parseNativeObservation,
} from "../../../tests/helpers/normal-agent-observation-receipts.ts";
import { protectedText, registerQaSecret } from "../../../tests/helpers/qa-secrets.ts";
import { waitFor } from "../../../tests/helpers/qa-wait.ts";
import { record } from "../records.ts";
import type { Agent, Fixture } from "./first-agent-api.ts";
import type { FirstAgentConsole } from "./first-agent-console.ts";

const permissions = { metadata: "read", contents: "read" };
// The shared PR fixture also serves write tests. The App key stays with the runner
// and OCC. The observer token and the Agent grant below must remain read-only.
const sharedInstallation = {
  metadata: "read",
  contents: "write",
  issues: "write",
  pull_requests: "write",
  checks: "read",
  statuses: "read",
};
// OpenShell enables the corresponding API reads for a read-only Namespace grant.
const sharedReadScope = {
  ...permissions,
  issues: "read",
  pull_requests: "read",
  checks: "read",
  statuses: "read",
};
const workspace = "/sandbox/oce/workspace";
const clients = "/credential-clients";

function privateKey() {
  return protectedText(process.env.OCC_TEST_QA_GITHUB_APP_KEY_FILE, "GitHub App key", {
    exactMode: 0o600,
  });
}

function repository(value: string | undefined) {
  assert.ok(
    value && createRepositorySlugPattern().test(value) && !/\.git$/i.test(value),
    "Select an approved GitHub fixture as owner/repository.",
  );
  registerQaSecret(value);
  registerQaSecret(value.toLowerCase());
  return value.toLowerCase();
}

// Use a fresh object store for each read. The omitted private repository must
// challenge for authentication. A timeout or a missing Git executable is not proof.
function readChallenge(allowed: string, denied: string, file: string, contents: string) {
  const nonce = randomUUID();
  const script = [
    "export GIT_TERMINAL_PROMPT=0 LC_ALL=C",
    "dir=$(mktemp -d ./oce-read.XXXXXXXX)",
    'trap "rm -rf -- $dir" EXIT',
    `git clone --quiet --no-checkout --depth=1 --no-tags https://github.com/${allowed}.git "$dir" 2>/dev/null`,
    `git -C "$dir" show HEAD:${file} > "$dir/value" 2>/dev/null`,
    "status=0",
    `reason=$(git ls-remote --exit-code https://github.com/${denied}.git HEAD 2>&1) || status=$?`,
    'test "$status" -eq 128',
    'case "$reason" in *"terminal prompts disabled") :;; *) exit 1;; esac',
    `(printf %s ${nonce}; cat "$dir/value") | sha256sum | cut -c1-40`,
  ].join("; ");
  // The native repository observer returns exact argv matches and complete 40-hex output lines.
  const expected = createHash("sha256").update(nonce).update(contents).digest("hex").slice(0, 40);
  return { nonce, script, expected };
}

export async function preflightGithub() {
  const {
    OCE_FIRST_AGENT_GITHUB_APP_ID: appId,
    OCE_FIRST_AGENT_GITHUB_INSTALLATION_ID: installationId,
  } = process.env;
  const allowed = repository(process.env.OCE_FIRST_AGENT_GITHUB_REPOSITORY);
  const denied = repository(process.env.OCE_FIRST_AGENT_GITHUB_DENIED_REPOSITORY);
  assert.ok(
    appId && parseGitHubNumericId(appId) && installationId && parseGitHubNumericId(installationId),
  );
  assert.ok(
    allowed !== denied && allowed.split("/")[0] === denied.split("/")[0],
    "Select two different private fixtures in the same account.",
  );
  const issuer = createGitHubAppSourceIssuer();
  const key = await privateKey();
  const signal = AbortSignal.timeout(60_000);
  const jwt = issuer.sign(appId, key);
  registerQaSecret(jwt);
  const installation = await issuer.installation(appId, installationId, jwt, signal);
  const shared = process.env.GITHUB_EVENT_NAME === "pull_request";
  const installationPermissions = shared ? sharedInstallation : permissions;
  assert.ok(
    installation?.repository_selection === "selected" &&
      installation.suspended_at === null &&
      isDeepStrictEqual(installation.permissions, installationPermissions),
    "The GitHub App must match the approved installation and permission set.",
  );

  // The runner observes both private fixtures before it grants the Agent one.
  // Only the runner receives this token. It makes no repository changes.
  const token = await issuer.mintInstallationToken(
    {
      appId,
      installationId,
      permissions,
      repositories: [{ repository: allowed }, { repository: denied }],
    },
    key,
    signal,
  );
  try {
    registerQaSecret(token.credential);
    assert.ok(token.disposition === "mint");
    for (const { repository, repositoryId } of token.repositories) {
      const info = record(
        (await issuer.get(`/repos/${repository}`, token.credential, signal)).data,
      );
      assert.ok(
        info.private === true &&
          String(info.id) === repositoryId &&
          typeof info.full_name === "string" &&
          info.full_name.toLowerCase() === repository,
        "Both GitHub fixtures must be private.",
      );
    }
    const read = async (file: string) => {
      const data = record(
        (await issuer.get(`/repos/${allowed}/contents/${file}`, token.credential, signal)).data,
      );
      assert.ok(
        data.type === "file" &&
          data.path === file &&
          data.encoding === "base64" &&
          typeof data.content === "string",
      );
      const value = Buffer.from(data.content, "base64").toString("utf8");
      assert.ok(
        /^oce-fixture-[0-9a-f]{32}\n$/.test(value),
        "Use only approved synthetic GitHub fixture data.",
      );
      return value;
    };
    const api = await read("oce-api.txt");
    const slack = await read("oce-slack.txt");
    assert.ok(api !== slack, "The combined turn must read a different value.");
    const target = token.repositories.find((entry) => entry.repository === allowed);
    assert.ok(target);
    return {
      appId,
      installationId,
      target,
      installationPermissions,
      sourcePermissions: shared ? sharedReadScope : permissions,
      repositories: token.repositories,
      api: readChallenge(allowed, denied, "oce-api.txt", api),
      slack: readChallenge(allowed, denied, "oce-slack.txt", slack),
      registrationId: randomUUID(),
    };
  } finally {
    assert.ok(
      await issuer.revoke(token.credential, AbortSignal.timeout(10_000)),
      "The GitHub observer token must be revoked.",
    );
  }
}

type Github = Awaited<ReturnType<typeof preflightGithub>>;
type Policy = {
  version: string;
  repositories?: GitHubDiscoveredRepository[];
  limits: GitHubRepositoryLimit[];
};

function repositoryPath(clientId: string, github: Github) {
  return `${clients}/${clientId}/github-app/installations/${github.installationId}/repositories`;
}

async function ownedClient(f: Fixture, namespaceId: string, github: Github) {
  const list: CredentialClient[] = await f.api("GET", clients);
  const matches = list.filter(
    (client) => client.kind === "github-app" && client.registrationId === github.registrationId,
  );
  assert.ok(matches.length <= 1);
  const [client] = matches;
  if (client) {
    assert.ok(
      client.kind === "github-app" &&
        client.namespaceId === namespaceId &&
        client.appId === github.appId,
    );
  }
  return client;
}

async function cleanupGithub(f: Fixture, namespaceId: string, github: Github) {
  // Registration may have committed even if OCC never returned its ID.
  const client = await ownedClient(f, namespaceId, github);
  if (!client) {
    return;
  }
  const path = repositoryPath(client.id, github);
  const saved: Policy = await f.api("GET", path + "?savedOnly=true");
  const entry = saved.limits.find((limit) => limit.repositoryId === github.target.repositoryId);
  if (entry?.namespaces.length) {
    assert.ok(entry.namespaces.length === 1 && entry.namespaces[0]?.namespaceId === namespaceId);
    await f.api("PUT", path, {
      version: saved.version,
      changes: [
        {
          repositoryId: entry.repositoryId,
          repository: entry.repository,
          namespaces: [],
        },
      ],
    });
  }
  // OCC may have retired deployment-owned Sources during Agent deletion.
  const sourcesPath = `/namespaces/${namespaceId}/credential-sources`;
  const sources: CredentialSourceWire[] = await f.api("GET", sourcesPath);
  for (const source of sources) {
    if (source.type === "github-app-installation" && source.clientId === client.id) {
      await f.api("DELETE", `${sourcesPath}/${source.id}`);
    }
  }
  await f.api("DELETE", `${clients}/${client.id}`);
  assert.ok(!(await ownedClient(f, namespaceId, github)), "GitHub Client cleanup failed.");
}

async function assignGithubInConsole(
  ui: FirstAgentConsole,
  agent: Agent,
  accountLabel: string,
  repositoryId: string,
) {
  const { page } = ui;
  await ui.openDraft(agent);
  await page.getByRole("tab", { name: "Repositories", exact: true }).click();
  const account = page.getByLabel("GitHub account and Client");
  await account.waitFor();
  // Keep private names out of Playwright selectors and diagnostics.
  const index = (await account.locator("option").allTextContents()).indexOf(accountLabel);
  assert.ok(index >= 0, "The approved GitHub account must be available.");
  await account.selectOption({ index });
  const choice = page.locator("#repository-results").getByRole("checkbox");
  assert.ok((await choice.getAttribute("data-repository-ref")) === repositoryId);
  await choice.check();
  const access = page.getByLabel("Git access for all selected repositories");
  await access.selectOption("read");
  await page.getByRole("button", { name: "Save repository access" }).click();
  await page.getByText("Repository access saved.", { exact: true }).waitFor();

  // Reopen the saved draft and wait for live discovery before checking its limits.
  await page.reload();
  await choice.waitFor();
  assert.ok(
    (await choice.getAttribute("data-repository-ref")) === repositoryId &&
      (await choice.isChecked()) &&
      (await access.isEnabled()) &&
      (await access.inputValue()) === "read" &&
      (await access.locator('option[value="write"]').isDisabled()),
    "The draft must retain only read access to the approved repository.",
  );
  await ui.capture("github", page.locator(".field").filter({ has: access }));
}

export async function configureGithub(
  f: Fixture,
  agent: Agent,
  github: Github,
  afterDelete: (cleanup: () => Promise<void>) => void,
  ui?: FirstAgentConsole,
) {
  const { namespaceId } = agent;
  const path = `/namespaces/${namespaceId}/agents/${agent.id}`;
  const before: AgentWire = await f.api("GET", path);
  assert.ok(before.activeRevisionId === agent.revision.id && !before.repositoryAssignmentVersion);
  const registration = { appId: github.appId, namespaceId, privateKey: await privateKey() };
  const preview: GitHubAppDiscovery = await f.api(
    "POST",
    clients + "/github-app/preview",
    registration,
  );
  const [installation] = preview.installations;
  assert.ok(
    preview.installations.length === 1 &&
      installation?.installationId === github.installationId &&
      !installation.suspended &&
      isDeepStrictEqual(installation.permissions, github.installationPermissions),
  );

  afterDelete(() => cleanupGithub(f, namespaceId, github));
  await f.api("POST", clients, {
    ...registration,
    kind: "github-app",
    displayName: "First Agent reader",
    registrationId: github.registrationId,
    installations: [installation],
  });
  const client = await ownedClient(f, namespaceId, github);
  assert.ok(client);
  const target = repositoryPath(client.id, github);
  const policy: Policy = await f.api("GET", target);
  assert.ok(
    policy.repositories?.length === 2 &&
      policy.limits.length === 0 &&
      github.repositories.every((entry) =>
        policy.repositories?.some(
          (item) =>
            item.repositoryId === entry.repositoryId &&
            item.repository.toLowerCase() === entry.repository,
        ),
      ),
  );
  const approved = policy.repositories.find(
    (item) => item.repositoryId === github.target.repositoryId,
  );
  assert.ok(approved);
  await f.api("PUT", target, {
    version: policy.version,
    changes: [
      {
        ...approved,
        namespaces: [{ namespaceId, access: "read" }],
      },
    ],
  });

  // Bind the reviewed option to the same Agent. No other repository can be selected.
  const pair = { githubAppClientId: client.id, githubInstallationId: github.installationId };
  const options: RepositoryOptionListResponse["data"] = await f.api(
    "GET",
    `${path}/repository-options?${new URLSearchParams(pair)}`,
  );
  const [option] = options;
  assert.ok(
    options.length === 1 &&
      option?.repositoryRef === approved.repositoryId &&
      option.githubSelection?.access === "read" &&
      option.githubSelection.repository === github.target.repository,
  );
  const repositoryAccess = {
    ...pair,
    defaultProfile: "github-repository",
    repositories: [
      {
        repositoryRef: option.repositoryRef,
        repository: option.githubSelection.repository,
        review: option.githubSelection.review,
        access: "read",
      },
    ],
  };
  if (ui) {
    const accountLabel = `${installation.accountLogin} · ${client.displayName} · Installation ${github.installationId}`;
    await assignGithubInConsole(ui, agent, accountLabel, option.repositoryRef);
  } else {
    await f.api("PATCH", path, { configurationId: before.configurationId, repositoryAccess });
  }
  const saved: AgentWire = await f.api("GET", path);
  assert.ok(
    saved.id === agent.id &&
      saved.repositoryAssignmentVersion &&
      isDeepStrictEqual(saved.repositoryAccess, repositoryAccess) &&
      isDeepStrictEqual(saved.credentialSources, before.credentialSources),
  );

  // Store only fixed commands on the disposable Agent. Keep repository names and
  // file contents out of Slack, and preserve the Agent's onboarding instructions.
  const file = path + "/workspace/files/AGENTS.md";
  const existing = record(await f.api("GET", file)).content;
  assert.ok(typeof existing === "string");
  const content = [
    existing,
    "For the named GitHub challenge, run its exact command once.",
    ...[github.api, github.slack].map(
      ({ nonce, script }) => `Challenge ${nonce}\n\n~~~sh\nsh -ceu '${script}'\n~~~`,
    ),
  ].join("\n\n");
  await f.api("PUT", file, { content });
  assert.ok(
    record(await f.api("GET", file)).content === content,
    "Could not save the GitHub challenges.",
  );
}

export function githubChallenge(github: Github, combined: boolean) {
  const { nonce, expected } = combined ? github.slack : github.api;
  const prompt = `Read the GitHub fixture for challenge ${nonce} in AGENTS.md. Run its exact command once in the workspace with a non-login shell. Do not use alternate credentials. Keep repository names and files private. The GitHub result is the 40-character digest.`;
  return { prompt, expected };
}

export async function verifyGithubGrant(f: Fixture, agent: Agent, github: Github) {
  const path = `/namespaces/${agent.namespaceId}/agents/${agent.id}`;
  const revision: AgentRevisionWire = await f.api("GET", `${path}/revisions/${agent.revision.id}`);
  const client = await ownedClient(f, agent.namespaceId, github);
  assert.ok(client && revision.agentId === agent.id && revision.id === agent.revision.id);
  const bindings = revision.repositoryCredentials?.bindings;
  assert.ok(bindings?.length === 1 && bindings[0]?.repositoryRef === github.target.repositoryId);
  const sourceIds = new Set(revision.credentialSources?.map(({ sourceId }) => sourceId));
  const sources: CredentialSourceWire[] = await f.api(
    "GET",
    `/namespaces/${agent.namespaceId}/credential-sources`,
  );
  const selected = sources.filter(
    (source) => source.type === "github-app-installation" && sourceIds.has(source.id),
  );
  const [source] = selected;
  assert.ok(
    selected.length === 1 &&
      source?.type === "github-app-installation" &&
      source.clientId === client.id &&
      source.state === "ready" &&
      isDeepStrictEqual(source.scope, {
        appId: github.appId,
        installationId: github.installationId,
        permissions: github.sourcePermissions,
        repositories: [github.target],
      }) &&
      isDeepStrictEqual(revision.repositoryCredentials?.grants, [
        { repository: github.target.repository, access: "read" },
      ]),
    "The deployed GitHub Source must permit only the selected read.",
  );
  assert.equal((await f.api("GET", path)).activeRevisionId, agent.revision.id);
}

export async function verifyGithubTurn(
  f: Fixture,
  agent: Agent,
  github: Github,
  sessionKey: string,
  marker: string,
  combined: boolean,
) {
  const path = `/namespaces/${agent.namespaceId}/agents/${agent.id}`;
  // The native observer matches the literal argv, process exit and fresh digest.
  // A model answer alone cannot prove that Git ran, or that the sibling was denied.
  const { script, expected } = combined ? github.slack : github.api;
  const spec = [{ operation: "read", workdir: workspace, argv: ["sh", "-ceu", script] }];
  const exec = async (program: string, ...args: string[]) => {
    // The native observer exceeds the Linux argument limit. The same loader
    // as repository QA consumes its pieces before the observer reads argv.
    const pieces = nodeProgramArguments(
      `process.argv.push(...${JSON.stringify(args)});\n${program}`,
    );
    return (await f.execRole(agent, "gateway", ["node", "-e", ...pieces])).stdout;
  };
  const native = await waitFor(
    "the exact native GitHub turn",
    async () => {
      const turn = parseNativeObservation(
        await exec(codexRepositoryEvidenceScript, marker, JSON.stringify(spec)),
      );
      return turn.status === "inProgress" || turn.observerReason === "no-owned-turn"
        ? undefined
        : turn;
    },
    30_000,
  );
  const matches = native.commands.filter((command) => command.operations.includes("read"));
  const [command] = matches;
  assert.ok(native.status === "completed" && native.turnId);
  assert.ok(native.cwdMatchesExpectedWorkspace);
  assert.ok(matches.length === 1 && command?.id, "Expected exactly one GitHub challenge command.");
  assert.ok(command.status === "completed" && command.exitCode === 0);
  assert.ok(isDeepStrictEqual(command.commitShas, [expected]), "Unexpected GitHub digest.");
  await waitFor(
    "GitHub turn in the selected Gateway session",
    async () => {
      const trace = parseGatewayObservation(
        await exec(sessionEvidenceScript, sessionKey, marker, "", "", '{"toolNames":[]}'),
      );
      return trace.codexTurns?.some(
        (turn) =>
          turn.turnPrefix === native.turnId && turn.promptSeen && turn.terminalAssistantSeen,
      );
    },
    30_000,
  );
  assert.equal((await f.api("GET", path)).activeRevisionId, agent.revision.id);
  return { turnId: native.turnId, readMatched: true, siblingDenied: true };
}
