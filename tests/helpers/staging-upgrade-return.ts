import {
  migrationEntry,
  selectedImageMigrationEntry,
} from "../../scripts/lib/selected-image-migration.ts";
import { ConnectionTemplateId, type Agent } from "../../packages/contracts/src/index.ts";
import {
  imageReferenceProblem,
  validRuntimeLogFrontierTime,
} from "../../packages/occ/src/index.ts";
import { asRecord, sha256Hex } from "../../packages/utils/src/index.ts";
import assert from "node:assert/strict";
import { chmod, copyFile, lstat, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type {
  V1Job,
  V1PodTemplateSpec,
} from "../../apps/controller/node_modules/@kubernetes/client-node/dist/index.js";
import { ProductionTuiRequestError, type ProductionTuiResponse } from "./production-tui-request.ts";
import {
  assertProtectedEqual,
  FixtureCommandError,
  protectedJSON,
  type FixtureRun,
  type LocalRehearsalCluster,
  type RehearsalCustody,
} from "./production-rehearsal-custody.ts";
import { Type, type Static } from "typebox";
import { Check } from "typebox/value";

const digestPattern = /^sha256:[a-f0-9]{64}$/u;
const commitPattern = /^[a-f0-9]{40}$/u;
const immutableImagePattern = /^\S+@(sha256:[a-f0-9]{64})$/u;

const gatewayContinuityReceipt = Type.Object({
  namespaceId: Type.String(),
  agentId: Type.String(),
  revisionId: Type.String(),
  runtime: Type.Object({
    revisionId: Type.String(),
    pods: Type.Array(
      Type.Object({
        role: Type.String(),
        uid: Type.String({ minLength: 1 }),
        phase: Type.String(),
        containers: Type.Optional(
          Type.Array(
            Type.Object({
              name: Type.String(),
              state: Type.Optional(Type.String()),
              restartCount: Type.Optional(Type.Unknown()),
            }),
          ),
        ),
      }),
    ),
  }),
});

export async function readGatewayContinuity(
  directory: string,
  {
    namespaceId,
    agentId,
    revisionId,
  }: { namespaceId: string; agentId: string; revisionId: string },
) {
  async function readGateway(phase: "before" | "after", filename: string) {
    const label = `Agent continuity ${phase} the controller upgrade`;
    const receipt = await readFile(join(directory, filename), "utf8")
      .then(protectedJSON<unknown>)
      .catch(() => {
        throw new Error(`${label}: cannot read the receipt`);
      });
    assert.ok(Check(gatewayContinuityReceipt, receipt), `${label}: invalid receipt`);
    assert.ok(
      receipt.namespaceId === namespaceId &&
        receipt.agentId === agentId &&
        receipt.revisionId === revisionId &&
        receipt.runtime.revisionId === revisionId,
      `${label}: receipt identity does not match the selected Agent revision`,
    );

    // The upgrade CLI verifies readiness. Select the one live Gateway for comparison.
    const gateways = receipt.runtime.pods.filter(
      ({ role, phase }) => role === "gateway" && phase !== "Succeeded" && phase !== "Failed",
    );
    const [gateway] = gateways;
    assert.ok(gateways.length === 1 && gateway, `${label}: expected exactly one live Gateway Pod`);
    const containers = gateway.containers?.filter(({ name }) => name === "gateway");
    const container = containers?.length === 1 ? containers[0] : undefined;
    const count = container?.restartCount;
    // Runtime inspection supplies a default zero when it has no container status.
    const observed =
      container?.state === "running" ||
      container?.state === "waiting" ||
      container?.state === "terminated";
    return {
      uid: gateway.uid,
      restartCount:
        observed && typeof count === "number" && Number.isSafeInteger(count) && count >= 0
          ? count
          : null,
    };
  }

  const before = await readGateway("before", "agent-continuity.json");
  const after = await readGateway("after", "agent-continuity-after.json");
  return {
    podReplaced: before.uid !== after.uid,
    gatewayRestartCountBefore: before.restartCount,
    gatewayRestartCountAfter: after.restartCount,
  };
}

// Both c0b09b2e and 4835e8bf ship these bytes at
// deploy/helm/openclaw-enterprise/files/migrate-selected-image.cjs.
const legacyRehearsalLoaderHash =
  "4a6a55d777d238c127c3e0b9d357d87bdcdd91ad9937a2e5460a43e6dd7dd202";

export function rehearsalMigrationProbeArgs(
  args: readonly string[] = [],
  mode: "--check" | "--require-current" = "--check",
) {
  if (!migrationEntry(args)) {
    const [evaluate, program, separator, option, ...extra] = args;
    if (
      evaluate !== "-e" ||
      separator !== "--" ||
      !program ||
      extra.length !== 0 ||
      (option !== undefined && option !== "--expect-empty" && option !== "--require-current") ||
      sha256Hex(program) !== legacyRehearsalLoaderHash
    ) {
      return undefined;
    }
  }
  // The retained Job is evidence only. Use the current loader's guarded-mode check.
  return [...selectedImageMigrationEntry, mode];
}

type ControllerImage = {
  reference: string;
  configDigest: string;
  manifestDigest: string;
  platform: string;
  checkout: string;
  revision: string;
};

type InstallationSecret = {
  metadata: {
    name: string;
    uid: string;
    annotations: Record<string, string>;
    deletionTimestamp?: string;
  };
  immutable: boolean;
  type: string;
  data: Record<string, string> & { "installation.yaml": string };
};

export async function readImmutableInstallationSecret(
  run: FixtureRun,
  kubeArgs: string[],
  name: string,
) {
  const secret = protectedJSON<InstallationSecret>(
    await run("kubectl", [...kubeArgs, "get", `secret/${name}`, "-o", "json"], {
      protectedInput: true,
    }),
  );
  assert.equal(secret.metadata.name, name);
  assert.ok(secret.metadata.uid && !secret.metadata.deletionTimestamp);
  assert.equal(secret.immutable, true, "the Installation reference must be immutable");
  return secret;
}

export function assertInstallationSecretRetained(
  observed: InstallationSecret,
  expected: InstallationSecret,
) {
  assert.equal(observed.metadata.uid, expected.metadata.uid, "Installation Secret was replaced");
  assert.equal(observed.type, expected.type);
  assert.equal(
    observed.metadata.annotations["openclaw.dev/installation-id"],
    expected.metadata.annotations["openclaw.dev/installation-id"],
  );
  assertProtectedEqual(observed.data, expected.data, "Installation Secret bytes changed");
}

export function assertInstallationVolume(
  spec: { volumes?: { name: string; secret?: { secretName?: string; items?: unknown } }[] },
  name: string,
) {
  const volumes = spec.volumes?.filter((volume) => volume.name === "installation-startup");
  assert.equal(volumes?.length, 1, "expected exactly one Installation volume");
  const volume = volumes?.[0];
  assert.ok(volume);
  assert.equal(volume.secret?.secretName, name, "workload uses the wrong Installation Secret");
  assert.deepEqual(volume.secret?.items, [{ key: "installation.yaml", path: "installation.yaml" }]);
}

type AgentIdentity = {
  id: string;
  namespaceId: string;
  name: string;
  configurationId: string;
};

function agentIdentity(value: unknown): AgentIdentity {
  const agent = value as Partial<AgentIdentity> | undefined;
  assert.ok(agent, "OCC did not return an Agent");
  const { id, namespaceId, name, configurationId } = agent;
  assert.ok(
    id && namespaceId && name && configurationId,
    "OCC returned an incomplete Agent identity",
  );
  for (const field of [id, namespaceId, name, configurationId]) {
    assert.equal(typeof field, "string", "Agent identity fields must be strings");
  }
  return { id, namespaceId, name, configurationId };
}

export function assertReturnedAgents(
  baseline: AgentIdentity,
  accepted: AgentIdentity,
  observed: readonly AgentIdentity[],
) {
  assert.notEqual(accepted.id, baseline.id, "the candidate must acknowledge a new Agent");
  assert.equal(
    accepted.namespaceId,
    baseline.namespaceId,
    "the write must use the original Namespace",
  );
  for (const [label, expected] of [
    ["preexisting", baseline],
    ["acknowledged", accepted],
  ] as const) {
    const matches = observed.filter((agent) => agent.id === expected.id);
    assert.deepEqual(matches, [expected], `missing or changed ${label} Agent ${expected.id}`);
  }
}

// Capture settings acknowledged by OCC, not just the row identity that remains
// readable when a previous controller cannot decode a saved configuration.
export function returnedAgentSnapshot(value: unknown) {
  const identity = agentIdentity(value);
  const agent = value as Partial<Agent>;
  assert.ok(!("configurationReadError" in agent), "OCC cannot read the saved Agent settings");
  assert.ok(
    agent.executionMode === "embedded" || agent.executionMode === "dedicated",
    "OCC did not return the Agent execution mode",
  );
  assert.equal(typeof agent.gatewayManagedMode, "boolean", "OCC omitted the gateway mode");
  assert.ok("backendId" in agent && "harnessAuth" in agent, "OCC omitted saved Agent settings");
  return {
    ...identity,
    executionMode: agent.executionMode,
    gatewayManagedMode: agent.gatewayManagedMode,
    backendId: agent.backendId,
    harnessAuth: agent.harnessAuth,
    plugins: agent.plugins,
    pluginApprovers: agent.pluginApprovers,
    repositoryAccess: agent.repositoryAccess,
    credentialSources: agent.credentialSources,
  };
}

function assertControllerReference(reference: string | undefined): asserts reference is string {
  assert.ok(
    reference &&
      /@sha256:[a-f0-9]{64}$/u.test(reference) &&
      imageReferenceProblem(reference) === undefined,
    "select a canonical immutable controller image reference",
  );
}

export function assertDistinctControllers(
  previous: Pick<ControllerImage, "reference" | "configDigest" | "revision">,
  candidate: Pick<ControllerImage, "reference" | "configDigest" | "revision">,
) {
  for (const image of [previous, candidate]) {
    assertControllerReference(image.reference);
    assert.match(image.configDigest, digestPattern);
    assert.match(image.revision, commitPattern);
  }
  assert.notEqual(
    previous.reference.split("@")[1],
    candidate.reference.split("@")[1],
    "controller manifest digests must differ",
  );
  assert.notEqual(
    previous.configDigest,
    candidate.configDigest,
    "controller platform configs must differ",
  );
  assert.notEqual(previous.revision, candidate.revision, "controller source commits must differ");
}

export function selectIndependentUpgradeImages(
  current: { controller: string; runtime: string },
  env: NodeJS.ProcessEnv,
) {
  const controller = env.OCC_TEST_PRODUCTION_UPGRADE_CONTROLLER_IMAGE;
  const runtime = env.OCC_TEST_PRODUCTION_UPGRADE_RUNTIME_IMAGE;
  if (!controller && !runtime) {
    return;
  }

  function changedImage(role: "controller" | "runtime", candidate: string | undefined) {
    // The caller has already validated the installed references.
    const digest = candidate && immutableImagePattern.exec(candidate)?.[1];
    assert.ok(
      digest,
      `OCC_TEST_PRODUCTION_UPGRADE_${role.toUpperCase()}_IMAGE must select a real immutable image`,
    );
    assert.ok(
      !current[role].endsWith(`@${digest}`),
      `${role} upgrade image must change the digest`,
    );
    return candidate;
  }
  return {
    controller: changedImage("controller", controller),
    runtime: changedImage("runtime", runtime),
  };
}

export function assertLocalRehearsalSelection(env: NodeJS.ProcessEnv) {
  assert.ok(
    !env.CI &&
      !env.GITHUB_ACTIONS &&
      !env.OPENAI_API_KEY &&
      !env.CODEX_ACCESS_TOKEN &&
      !env.GITHUB_TOKEN &&
      !env.GH_TOKEN &&
      env.OCC_TEST_PRODUCTION_TUI_REAL !== "1" &&
      !env.OCC_TEST_PRODUCTION_UPGRADE_RUNTIME_IMAGE,
    "run the controller rehearsal locally without model credentials or the live TUI/runtime upgrade",
  );
  const recoveryImage = env.OCC_TEST_REHEARSAL_RECOVERY_IMAGE;
  const recoverySource = env.OCC_TEST_REHEARSAL_RECOVERY_SOURCE;
  if (env.OCC_TEST_PRODUCTION_TUI_REHEARSAL === "in-place") {
    assertControllerReference(recoveryImage);
    assert.ok(
      recoverySource && isAbsolute(recoverySource),
      "select an absolute recovery source checkout",
    );
  } else {
    assert.ok(
      recoveryImage === undefined && recoverySource === undefined,
      "recovery image and source require OCC_TEST_PRODUCTION_TUI_REHEARSAL=in-place",
    );
  }
}

// Git status alone trusts assume-unchanged/skip-worktree bits and excludes ignored
// files. Release inputs must contain the committed bytes without build shadows.
const verifyReleaseCheckout = String.raw`
import hashlib, os, stat, subprocess, sys
from pathlib import Path

root = Path(sys.argv[1]).resolve()
revision = sys.argv[2]
def fail():
    sys.exit("release checkout must contain only unmodified committed files")
def git(*args):
    return subprocess.check_output([
        "git", "--no-optional-locks", "--no-replace-objects",
        "--git-dir=" + str(root / ".git"), "--work-tree=" + str(root), *args
    ], cwd=root)

if git("rev-parse", "HEAD").decode().strip() != revision:
    fail()
if any(record[:2] != b"H " for record in git("ls-files", "-v", "-z").split(b"\0") if record):
    fail()
expected = set()
directories = set()
for record in git("ls-tree", "-rz", revision).split(b"\0"):
    if not record:
        continue
    metadata, raw_path = record.split(b"\t", 1)
    mode, kind, oid = metadata.split()
    relative = Path(os.fsdecode(raw_path))
    if kind != b"blob" or mode not in (b"100644", b"100755"):
        fail()
    path = root / relative
    for parent in relative.parents:
        if parent != Path("."):
            directories.add(parent)
            if not stat.S_ISDIR((root / parent).lstat().st_mode):
                fail()
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or bool(info.st_mode & 0o111) != (mode == b"100755"):
        fail()
    content = path.read_bytes()
    actual = hashlib.sha1(b"blob " + str(len(content)).encode() + b"\0" + content).hexdigest()
    if actual.encode() != oid:
        fail()
    expected.add(relative)
for directory, names, files in os.walk(root, followlinks=False):
    relative = Path(directory).relative_to(root)
    if relative == Path("."):
        names[:] = [name for name in names if name != ".git"]
        files = [name for name in files if name != ".git"]
    for name in names:
        if relative / name not in directories or not stat.S_ISDIR((root / relative / name).lstat().st_mode):
            fail()
    if any(relative / name not in expected for name in files):
        fail()
`;

export async function selectRehearsalControllers(run: FixtureRun, env: NodeJS.ProcessEnv) {
  assertLocalRehearsalSelection(env);
  const imageIdentity = fileURLToPath(
    new URL("../../scripts/upgrade-image-identity.py", import.meta.url),
  );
  const select = async (
    reference: string | undefined,
    checkout: string | undefined,
    label: string,
  ) => {
    assertControllerReference(reference);
    assert.ok(checkout && isAbsolute(checkout), `select an absolute ${label} source checkout`);
    const revision = (await run("git", ["rev-parse", "HEAD"], { cwd: checkout })).trim();
    assert.match(revision, commitPattern);
    assert.equal(
      (await run("git", ["status", "--porcelain"], { cwd: checkout })).trim(),
      "",
      `the ${label} release checkout must be clean`,
    );
    await run("python3", ["-c", verifyReleaseCheckout, checkout, revision]);
    return { reference, checkout, revision };
  };
  const previousSource = await select(
    env.OCC_TEST_PRODUCTION_CONTROLLER_IMAGE,
    env.OCC_TEST_REHEARSAL_PREVIOUS_SOURCE,
    "previous",
  );
  const candidateSource = await select(
    env.OCC_TEST_PRODUCTION_UPGRADE_CONTROLLER_IMAGE,
    env.OCC_TEST_REHEARSAL_CANDIDATE_SOURCE,
    "candidate",
  );
  assert.notEqual(
    previousSource.reference.split("@")[1],
    candidateSource.reference.split("@")[1],
    "controller manifest digests must differ",
  );
  assert.notEqual(
    previousSource.revision,
    candidateSource.revision,
    "controller source commits must differ",
  );
  await run(
    "git",
    ["merge-base", "--is-ancestor", previousSource.revision, candidateSource.revision],
    {
      cwd: candidateSource.checkout,
    },
  );
  const recoverySource =
    env.OCC_TEST_PRODUCTION_TUI_REHEARSAL === "in-place"
      ? await select(
          env.OCC_TEST_REHEARSAL_RECOVERY_IMAGE,
          env.OCC_TEST_REHEARSAL_RECOVERY_SOURCE,
          "recovery",
        )
      : undefined;
  if (recoverySource) {
    assert.notEqual(
      recoverySource.reference.split("@")[1],
      candidateSource.reference.split("@")[1],
      "recovery and candidate controller manifest digests must differ",
    );
    assert.notEqual(
      recoverySource.revision,
      candidateSource.revision,
      "recovery and candidate controller source commits must differ",
    );
  }
  const platform = (
    await run("docker", ["version", "--format", "{{.Server.Os}}/{{.Server.Arch}}"])
  ).trim();
  assert.match(platform, /^linux\/(amd64|arm64)$/u, "select a supported local Docker platform");
  const inspect = async (selection: typeof previousSource) => {
    const { reference, revision } = selection;
    const imageRevision = (
      await run("docker", [
        "image",
        "inspect",
        "--platform",
        platform,
        "--format",
        '{{index .Config.Labels "org.opencontainers.image.revision"}}',
        reference,
      ])
    ).trim();
    assert.equal(imageRevision, revision, "the controller must match its source checkout");
    const identity = JSON.parse(
      await run("python3", [imageIdentity, reference, platform], { timeout: 180_000 }),
    );
    assert.equal(identity.image, reference);
    assert.equal(identity.platform, platform);
    assert.equal(identity.rootDigest, reference.split("@")[1]);
    assert.match(identity.manifestDigest, digestPattern);
    assert.match(identity.configDigest, digestPattern);
    return {
      ...selection,
      manifestDigest: identity.manifestDigest as string,
      configDigest: identity.configDigest as string,
      platform,
    };
  };
  const previous = await inspect(previousSource);
  const candidate = await inspect(candidateSource);
  assertDistinctControllers(previous, candidate);
  const recovery = recoverySource && (await inspect(recoverySource));
  if (recovery) {
    assertDistinctControllers(candidate, recovery);
    if (previous.reference.split("@")[1] === recovery.reference.split("@")[1]) {
      assert.deepEqual(
        [recovery.platform, recovery.manifestDigest, recovery.configDigest, recovery.revision],
        [previous.platform, previous.manifestDigest, previous.configDigest, previous.revision],
        "reusing the previous controller requires identical image and source identity",
      );
    } else {
      assertDistinctControllers(previous, recovery);
    }
  }
  return { previous, candidate, recovery };
}

type Controllers = Awaited<ReturnType<typeof selectRehearsalControllers>>;
type Api = (
  method: "GET" | "POST",
  path: string,
  body?: object,
  expected?: number,
) => Promise<unknown>;

const templatePath = "/connection-templates";
const templateDestination = { host: "api.rehearsal.test", port: 443, path: "/profile" };
const getOnlyDestination = { ...templateDestination, methods: ["GET"] };

// Select the write before sending it. A rejected request must never trigger
// a weaker retry, and the static-key and discovery branches do not apply.
function candidateTemplateBody(contract: unknown, namespaceId: string) {
  const invalid = "unrecognized candidate manual connection template POST contract";
  function field(value: unknown, ...keys: string[]): unknown {
    return keys.reduce<unknown>((parent, key) => asRecord(parent)?.[key], value);
  }
  const post = field(contract, "paths", templatePath, "post");
  const branches = field(post, "requestBody", "content", "application/json", "schema", "anyOf");
  assert.ok(
    field(post, "operationId") === "createConnectionTemplate" && Array.isArray(branches),
    invalid,
  );
  // The candidate and rollback controller can be different releases.
  const manual = branches.filter(
    (branch) =>
      (field(branch, "properties", "mode", "const") === "oauth" &&
        field(branch, "properties", "oauthMetadata", "properties", "authorizationUrl") !==
          undefined) ||
      field(branch, "properties", "mode", "const") === "manual",
  );
  assert.ok(manual.length === 1, invalid);
  const issuer = "https://issuer.rehearsal.test";
  const oauthFields = {
    issuer,
    authorizationUrl: issuer + "/authorize",
    tokenUrl: issuer + "/token",
    scopes: [],
  };
  const metadata = field(manual[0], "properties", "oauthMetadata");
  const body = {
    namespaceId,
    displayName: "Controller return rehearsal",
    ...(metadata
      ? {
          mode: "oauth",
          oauthMetadata: {
            setup: "manual",
            ...oauthFields,
            ...(field(metadata, "properties", "grantType") !== undefined && {
              grantType: "authorization_code",
            }),
          },
        }
      : { mode: "manual", ...oauthFields }),
    destinations: [getOnlyDestination],
  };
  const item = field(manual[0], "properties", "destinations", "items");
  const fields = asRecord(field(item, "properties"));
  assert.ok(fields && field(item, "additionalProperties") === false, invalid);
  if (Object.hasOwn(fields, "methods")) {
    assert.ok(Check(manual[0], body), invalid);
    return body;
  }
  // Older candidates declare only host, path and port and reject the same
  // request with a methods field. Unknown or unusable contracts fail the run.
  assertProtectedEqual(Object.keys(fields).sort(), ["host", "path", "port"], invalid);
  assert.ok(
    Check(manual[0], { ...body, destinations: [templateDestination] }) && !Check(manual[0], body),
    invalid,
  );
  return undefined;
}

// The shared API reports failed status assertions with the response body. Keep
// only the operation and numeric status when checking potentially sensitive rows.
async function templateRequest(api: Api, method: "GET" | "POST", path: string, body?: object) {
  let status: unknown;
  try {
    return await api(method, path, body, method === "POST" ? 201 : 200);
  } catch (error) {
    if (error instanceof assert.AssertionError) {
      status = error.actual;
    } else if (error instanceof ProductionTuiRequestError) {
      status = error.status;
    }
  }
  throw new Error(
    `${method} ${path} failed${typeof status === "number" ? ` (HTTP ${status})` : ""}`,
  );
}

function checkReturnTemplate(value: unknown, id: string, namespaceId: string) {
  const template = asRecord(value);
  const current = asRecord(template?.current);
  assert.ok(
    template?.id === id &&
      template.namespaceId === namespaceId &&
      current?.templateId === id &&
      (current.mode === "manual" ||
        (current.mode === "oauth" && asRecord(current.oauthMetadata)?.setup === "manual")) &&
      current.version === 1,
    "missing or changed scoped manual connection template",
  );
  assertProtectedEqual(
    current.destinations,
    [getOnlyDestination],
    "changed GET-only template destination",
  );
}

export async function readReturnTemplate(api: Api, id: string, namespaceId: string) {
  checkReturnTemplate(
    await templateRequest(api, "GET", `${templatePath}/${encodeURIComponent(id)}`),
    id,
    namespaceId,
  );
  const list = await templateRequest(api, "GET", templatePath);
  assert.ok(
    Array.isArray(list) && list.every((row) => Check(ConnectionTemplateId, asRecord(row)?.id)),
    "invalid connection template list",
  );
  const matches = list.filter((value) => asRecord(value)?.id === id);
  assert.ok(matches.length === 1, "expected the acknowledged template exactly once in the list");
  checkReturnTemplate(matches[0], id, namespaceId);
}

export async function createReturnTemplate(api: Api, namespaceId: string, contract: unknown) {
  const body = candidateTemplateBody(contract, namespaceId);
  if (!body) {
    return {
      status: "not-exercised",
      reason: "candidate manual POST excludes destination methods",
    } as const;
  }
  const created = await templateRequest(api, "POST", templatePath, body);
  const id = asRecord(created)?.id;
  assert.ok(Check(ConnectionTemplateId, id), "invalid acknowledged connection template ID");
  checkReturnTemplate(created, id, namespaceId);
  await readReturnTemplate(api, id, namespaceId);
  return { status: "acknowledged", id, namespaceId, destination: getOnlyDestination } as const;
}

type Kubectl = (...args: string[]) => Promise<string>;
type ExternalRequest = (
  method: "GET",
  path: string,
  body: undefined,
  options: { authenticated: boolean; signal?: AbortSignal },
) => Promise<ProductionTuiResponse>;
type MeasureGuardedResume = <T>(resume: () => Promise<T>) => Promise<T>;

// These observations describe the fixture's authenticated HTTPS route. They do
// not establish continuous availability between requests or gate the action.
export async function measureUpgradeAvailability<T>(
  request: ExternalRequest,
  installationId: string,
  directory: string,
  upgrade: (measureGuardedResume: MeasureGuardedResume) => Promise<T>,
  record: (details: object) => Promise<void>,
  receiptName:
    | "forward-api-availability.json"
    | "runtime-api-availability.json"
    | "return-api-availability.json" = "forward-api-availability.json",
) {
  const samples: {
    phase: "before" | "during" | "after";
    startedAt: string;
    finishedAt: string;
    elapsedMs: number;
    gapMs: number | null;
    startOffsetMs: number;
    startGapMs: number | null;
    scheduledSlot: number | null;
    scheduleDelayMs: number | null;
    outcome:
      "ok" | "http-error" | "invalid-response" | "wrong-installation" | "timeout" | "request-error";
    status: number | undefined;
    requestId?: string;
    upstreamSocketReused?: boolean;
  }[] = [];
  const origin = performance.now();
  const nominalIntervalMs = 1_000;
  let previousStart: number | undefined;
  let previousFinish: number | undefined;
  let maxStartGapMs = 0;
  const cadence: { start?: number; finish?: number } = {};
  const evidenceErrors: unknown[] = [];
  let guardedResume: { startOffsetMs: number; endOffsetMs?: number } | undefined;
  const measureGuardedResume: MeasureGuardedResume = async (resume) => {
    const timing: NonNullable<typeof guardedResume> = { startOffsetMs: performance.now() - origin };
    guardedResume = timing;
    try {
      return await resume();
    } finally {
      timing.endOffsetMs = performance.now() - origin;
    }
  };
  const evidence = (upgradeSucceeded: boolean | null) => {
    // A checkpoint covers only the last completed request. File-write time is
    // exposed by the next start; an interrupted write cannot extend this boundary.
    const through = previousFinish ?? origin;
    const duration = cadence.start === undefined ? 0 : (cadence.finish ?? through) - cadence.start;
    const scheduledSlots = Math.floor(duration / nominalIntervalMs) + 1;
    const probedSlots = samples.filter(({ scheduledSlot }) => scheduledSlot !== null).length;
    let successful = 0;
    let unsuccessfulBeforeFirstSuccess: number | null = null;
    let unsuccessfulAfterLastSuccess: number | null = null;
    let previousSuccessfulFinish: number | undefined;
    let maxSuccessfulResponseIntervalMs: number | null = null;
    for (const [index, sample] of samples.entries()) {
      if (sample.outcome !== "ok") {
        continue;
      }
      const finish = sample.startOffsetMs + sample.elapsedMs;
      if (previousSuccessfulFinish === undefined) {
        unsuccessfulBeforeFirstSuccess = index;
      } else {
        maxSuccessfulResponseIntervalMs = Math.max(
          maxSuccessfulResponseIntervalMs ?? 0,
          finish - previousSuccessfulFinish,
        );
      }
      previousSuccessfulFinish = finish;
      unsuccessfulAfterLastSuccess = samples.length - index - 1;
      successful++;
    }
    return {
      schemaVersion: 2,
      requestTimeoutMs: 5_000,
      // Version 1 slept after each response. Null explicitly retires that policy.
      intervalAfterResponseMs: null,
      nominalIntervalMs,
      upgradeSucceeded,
      complete: upgradeSucceeded !== null,
      throughOffsetMs: through - origin,
      maxStartGapMs,
      tailGapMs: previousStart === undefined ? 0 : through - previousStart,
      responseSummary: {
        successful,
        unsuccessful: samples.length - successful,
        unsuccessfulBeforeFirstSuccess,
        unsuccessfulAfterLastSuccess,
        maxSuccessfulResponseIntervalMs:
          maxSuccessfulResponseIntervalMs === null
            ? null
            : Math.round(maxSuccessfulResponseIntervalMs),
      },
      cadence:
        cadence.start === undefined
          ? null
          : {
              startOffsetMs: cadence.start - origin,
              endOffsetMs: (cadence.finish ?? through) - origin,
              complete: cadence.finish !== undefined,
              scheduledSlots,
              probedSlots,
              unprobedSlots: scheduledSlots - probedSlots,
            },
      ...(guardedResume === undefined ? {} : { guardedResume: { ...guardedResume } }),
      samples: samples.map((observation) => ({ ...observation })),
    };
  };
  const sample = async (
    phase: (typeof samples)[number]["phase"],
    upgradeSucceeded: boolean | null = null,
  ) => {
    const startedAt = new Date().toISOString();
    const start = performance.now();
    const startGapMs = previousStart === undefined ? null : start - previousStart;
    const scheduledSlot =
      phase === "during" ? Math.floor((start - cadence.start!) / nominalIntervalMs) : null;
    const signal = AbortSignal.timeout(5_000);
    let outcome: (typeof samples)[number]["outcome"];
    let status: number | undefined;
    let requestId: string | undefined;
    let upstreamSocketReused: boolean | undefined;
    try {
      const response = await request("GET", "/installation", undefined, {
        authenticated: true,
        signal,
      });
      status = response.status;
      const body = response.body as {
        data?: { id?: unknown };
      } | null;
      if (status !== 200) {
        outcome = "http-error";
      } else if (typeof body?.data?.id !== "string") {
        outcome = "invalid-response";
      } else if (body.data.id !== installationId) {
        outcome = "wrong-installation";
      } else {
        outcome = "ok";
        requestId = response.requestId;
        if (requestId !== undefined) {
          upstreamSocketReused = response.upstreamSocketReused;
        }
      }
    } catch (error) {
      // Keep received status even when strict response parsing rejects the body.
      // Transport errors can contain private bytes; never retain their text.
      status = error instanceof ProductionTuiRequestError ? error.status : undefined;
      if (signal.aborted) {
        outcome = "timeout";
      } else if (status !== undefined && status !== 200) {
        outcome = "http-error";
      } else {
        outcome = "request-error";
      }
    }
    const finish = performance.now();
    samples.push({
      phase,
      startedAt,
      finishedAt: new Date().toISOString(),
      elapsedMs: Math.round(finish - start),
      gapMs: previousFinish === undefined ? null : Math.round(start - previousFinish),
      startOffsetMs: start - origin,
      startGapMs,
      scheduledSlot,
      scheduleDelayMs:
        scheduledSlot === null ? null : start - cadence.start! - scheduledSlot * nominalIntervalMs,
      outcome,
      status,
      ...(requestId === undefined ? {} : { requestId }),
      ...(upstreamSocketReused === undefined ? {} : { upstreamSocketReused }),
    });
    previousStart = start;
    previousFinish = finish;
    maxStartGapMs = Math.max(maxStartGapMs, startGapMs ?? 0);
    try {
      // A killed runner leaves the last complete snapshot, never a truncated one.
      // Null means the action has not been recorded as settled.
      const path = join(directory, receiptName);
      await writeFile(`${path}.tmp`, JSON.stringify(evidence(upgradeSucceeded)) + "\n", {
        mode: 0o600,
      });
      await rename(`${path}.tmp`, path);
    } catch (error) {
      // Keep observing without rejecting in parallel with the running upgrade.
      if (evidenceErrors.length === 0) {
        evidenceErrors.push(error);
      }
    }
  };
  await sample("before");
  const stopped = new AbortController();
  let observing: Promise<void> | undefined;
  let outcome: { succeeded: true; value: T } | { succeeded: false; error: unknown };
  cadence.start = performance.now();
  try {
    const upgrading = upgrade(measureGuardedResume);
    observing = (async () => {
      while (!stopped.signal.aborted) {
        await sample("during");
        // Start at most once per nominal slot, with at least one interval between
        // actual starts. A slow request/write or late wake skips slots, never
        // queues requests to replay them. Recheck time after early timer wakes.
        const nextStart = previousStart! + nominalIntervalMs;
        while (!stopped.signal.aborted) {
          const remainingMs = nextStart - performance.now();
          if (remainingMs <= 0) {
            break;
          }
          await delay(remainingMs, undefined, { signal: stopped.signal }).catch(() => {});
        }
      }
    })();
    outcome = { succeeded: true, value: await upgrading };
  } catch (error) {
    outcome = { succeeded: false, error };
  }
  cadence.finish = performance.now();
  stopped.abort();
  // Join the final bounded request before taking the post-upgrade observation.
  await observing;
  await sample("after", outcome.succeeded);
  try {
    await record(evidence(outcome.succeeded));
  } catch (error) {
    evidenceErrors.push(error);
  }
  if (!outcome.succeeded) {
    if (evidenceErrors.length > 0) {
      throw new AggregateError(
        [outcome.error, ...evidenceErrors],
        "Upgrade failed and API availability observations could not be recorded",
        { cause: outcome.error },
      );
    }
    throw outcome.error;
  }
  if (evidenceErrors.length === 1) {
    throw evidenceErrors[0];
  }
  if (evidenceErrors.length > 1) {
    throw new AggregateError(evidenceErrors, "API availability observations could not be recorded");
  }
  return outcome.value;
}

async function assertReturnedInstallationAuthentication(
  request: ExternalRequest,
  installationId: string,
) {
  const denied = await request("GET", "/installation", undefined, { authenticated: false });
  assert.equal(denied.status, 401, "the returned OCC must deny anonymous Installation reads");
  const authorized = await request("GET", "/installation", undefined, { authenticated: true });
  assert.equal(authorized.status, 200, "the returned OCC must accept the original service key");
  const body = authorized.body as { data?: { id?: string } } | null;
  assert.ok(
    body?.data?.id === installationId,
    "the returned OCC must serve the original Installation",
  );
}
type Rehearsal = {
  controllers: Controllers;
  ordinaryUpgrade: boolean;
  kubeconfig: string;
  context: string;
  namespace: string;
  release: string;
  directory: string;
  occ: string;
  occEnv: NodeJS.ProcessEnv;
  namespaceId: string;
  tenant: string;
  runtime: string;
  run: FixtureRun;
  kubectl: Kubectl;
  api: Api;
  externalRequest: ExternalRequest;
  custody: RehearsalCustody;
  localCluster: LocalRehearsalCluster;
  waitFor: <T>(
    description: string,
    check: () => Promise<T | false>,
    timeout?: number,
  ) => Promise<T>;
  record: (row: string, details?: object) => Promise<void>;
};

type ContainerStatus = {
  name: string;
  imageID: string;
  containerID: string;
  ready: boolean;
  state?: { terminated?: { exitCode: number } };
};

type Pod = {
  metadata: {
    name: string;
    uid: string;
    labels: Record<string, string>;
    annotations?: Record<string, string>;
    deletionTimestamp?: string;
    ownerReferences?: { uid: string; controller?: boolean }[];
  };
  spec: {
    nodeName: string;
    serviceAccountName: string;
    containers: { name: string; image: string }[];
    initContainers?: { name: string; image: string }[];
    volumes?: { name: string; secret?: { secretName: string; items?: unknown } }[];
  };
  status: {
    phase: string;
    podIP: string;
    containerStatuses?: ContainerStatus[];
    initContainerStatuses?: ContainerStatus[];
  };
};

const labels = Type.Record(Type.String(), Type.String());
const container = Type.Object({ name: Type.String(), image: Type.String() });
const controllerContainer = Type.Object({
  ...container.properties,
  resources: Type.Optional(
    Type.Object({
      limits: Type.Optional(
        Type.Object({ cpu: Type.Optional(Type.String()), memory: Type.Optional(Type.String()) }),
      ),
    }),
  ),
});
const installationVolumes = Type.Optional(
  Type.Array(
    Type.Object({
      name: Type.String(),
      secret: Type.Optional(
        Type.Object({ secretName: Type.String(), items: Type.Optional(Type.Unknown()) }),
      ),
    }),
  ),
);
const runningContainer = Type.Object({
  name: Type.String(),
  imageID: Type.String(),
  containerID: Type.Optional(Type.String()),
  ready: Type.Boolean(),
  state: Type.Optional(Type.Unknown()),
});
const controllerPod = Type.Object({
  metadata: Type.Object({
    name: Type.String(),
    uid: Type.String(),
    labels,
    creationTimestamp: Type.Optional(Type.Unknown()),
    deletionTimestamp: Type.Optional(Type.String()),
  }),
  spec: Type.Object({
    nodeName: Type.Optional(Type.String()),
    serviceAccountName: Type.String(),
    containers: Type.Array(controllerContainer),
    volumes: installationVolumes,
  }),
  status: Type.Object({
    phase: Type.Optional(Type.String()),
    podIP: Type.Optional(Type.String()),
    conditions: Type.Optional(Type.Unknown()),
    containerStatuses: Type.Optional(Type.Array(runningContainer)),
  }),
});
const controllerPods = Type.Object({ items: Type.Array(controllerPod) });
const persistentClaim = Type.Object({
  metadata: Type.Object({ uid: Type.String() }),
  spec: Type.Object({ volumeName: Type.String() }),
});
const controllerDeployment = Type.Object({
  metadata: Type.Object({ uid: Type.String(), labels }),
  spec: Type.Object({
    replicas: Type.Integer(),
    template: Type.Object({
      spec: Type.Object({
        containers: Type.Array(container),
        volumes: installationVolumes,
      }),
    }),
  }),
});
const serviceAccount = Type.Object({ metadata: Type.Object({ uid: Type.String() }) });
const nodeIdentity = Type.Object({
  metadata: Type.Object({ uid: Type.String() }),
  status: Type.Object({
    nodeInfo: Type.Object({
      operatingSystem: Type.String(),
      architecture: Type.String(),
    }),
  }),
});
const scheduledPod = Type.Object({
  metadata: Type.Object({ uid: Type.String() }),
  spec: Type.Object({ nodeName: Type.String() }),
});
const imageStatus = Type.Object({ imageID: Type.String(), containerID: Type.String() });
const runningImage = Type.Object({
  reference: Type.String(),
  platform: Type.String(),
  manifestDigest: Type.String(),
  configDigest: Type.String(),
});
type RunningControllerImage = Pick<
  ControllerImage,
  "reference" | "platform" | "manifestDigest" | "configDigest"
>;

export async function assertRunningController(
  image: RunningControllerImage,
  platform: string,
  imageID: string | undefined,
  readContainerImage: () => Promise<string | undefined>,
) {
  assert.equal(
    platform,
    image.platform,
    "controller Pod is scheduled on a different OS or architecture",
  );
  const observed = imageID?.match(/sha256:[a-f0-9]{64}$/u)?.[0];
  if (observed === image.manifestDigest || observed === image.configDigest) {
    return observed;
  }
  // Kubernetes can report the repository index instead of the selected child.
  // An index is only a locator. Prove the actual container's config separately.
  assert.ok(
    observed === image.reference.split("@")[1] &&
      (await readContainerImage()) === image.configDigest,
    "the running controller image ID differs from the selected platform image",
  );
  return image.configDigest;
}

const components = ["api", "worker"] as const;
const originalDatabase = "openclaw_enterprise";
const restoredDatabase = "occ_return";
const staleDatabase = "occ_stale";

export function returnedDatabaseConnections(
  active: readonly string[],
  podIPs: readonly string[],
  database = restoredDatabase,
) {
  assert.equal(new Set(podIPs).size, 2, "expected distinct API and worker Pod addresses");
  if (database === restoredDatabase) {
    assert.ok(
      active.every((client) => !client.startsWith(`${originalDatabase}:`)),
      "the retained candidate database still has an application connection",
    );
  }
  return podIPs.every((ip) => active.includes(`${database}:${ip}`));
}

export async function verifyCompletedMigrationHistory(
  run: FixtureRun,
  kubeArgs: string[],
  podName: string,
) {
  const output = await run("kubectl", [...kubeArgs, "logs", `pod/${podName}`, "-c", "migration"], {
    protectedInput: true,
  });
  let receiptCount = 0;
  let completedReceiptCount = 0;
  try {
    for (const line of output.split("\n")) {
      if (line.trim() === "") {
        continue;
      }
      const entry = protectedJSON<unknown>(line);
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        throw new Error("invalid log record");
      }
      // The structured companion event carries no history. Count receipts only.
      if ("event" in entry && entry.event === "migration.checked" && "history" in entry) {
        receiptCount++;
        if (entry.history === "completed") {
          completedReceiptCount++;
        }
      }
    }
  } catch {
    throw new Error("previous controller migration check returned invalid protected log records");
  }
  assert.ok(
    receiptCount === 1 && completedReceiptCount === 1,
    "previous controller migration check requires exactly one completed history receipt",
  );
}

// Timing is optional. Malformed diagnostics must not fail the custody checks.
const kubeTime = (value: unknown) => (validRuntimeLogFrontierTime(value) ? value : undefined);
const kubeUID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const runningState = Type.Object({ running: Type.Object({ startedAt: Type.Unknown() }) });
const readyCondition = Type.Object({
  type: Type.Literal("Ready"),
  status: Type.Literal("True"),
  lastTransitionTime: Type.Unknown(),
});

const timingReadLimit = 1_048_576;
const startupPhases = [
  "modules",
  "configuration",
  "database",
  "identity",
  "computePreflight",
  "authentication",
  "controller",
  "routes",
  "ready",
  "listen",
] as const;
const durationMs = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseApiStartup(log: string) {
  let timing: { startupMs: number; phasesMs: Record<string, number> } | undefined;
  for (const line of log.split("\n")) {
    // The container can also write plain Node warnings to stderr.
    if (!line.trimStart().startsWith("{")) {
      continue;
    }
    let entry: Record<string, unknown> | undefined;
    try {
      entry = asRecord(protectedJSON<unknown>(line));
      // Pino writes compact JSON. A duplicate key disappears on a round trip through JSON.parse.
      if (JSON.stringify(entry) !== line.trim()) {
        return undefined;
      }
      if (entry?.service !== "occ-api" || entry.event !== "listening") {
        continue;
      }
    } catch {
      return undefined;
    }
    const phases = asRecord(entry.phasesMs);
    if (timing || !durationMs(entry.startupMs) || !phases) {
      return undefined;
    }
    const phasesMs: Record<string, number> = {};
    for (const phase of startupPhases) {
      const value = phases[phase];
      if (!durationMs(value)) {
        return undefined;
      }
      phasesMs[phase] = value;
    }
    timing = { startupMs: entry.startupMs, phasesMs };
  }
  return timing;
}

function runningApiID(pod: Static<typeof controllerPod>) {
  const statuses = pod.status.containerStatuses?.filter(({ name }) => name === "api");
  const api = statuses?.length === 1 ? statuses[0] : undefined;
  return !pod.metadata.deletionTimestamp &&
    pod.status.phase === "Running" &&
    Check(runningState, api?.state)
    ? api?.containerID
    : undefined;
}

function timingReader(run: FixtureRun, kubeArgs: string[]) {
  return async (...args: string[]) => {
    try {
      return await run("kubectl", [...kubeArgs, ...args], {
        protectedInput: true,
        timeout: 5_000,
        maxStdoutBytes: timingReadLimit,
      });
    } catch (error) {
      if (
        error instanceof FixtureCommandError &&
        (error.settled || error.outcome.timeoutCleanupConfirmed)
      ) {
        return undefined;
      }
      throw error;
    }
  };
}

function timingJSON(json: string | undefined): unknown {
  try {
    return json ? protectedJSON<unknown>(json) : undefined;
  } catch {
    return undefined;
  }
}

async function readApiStartup(
  read: ReturnType<typeof timingReader>,
  pod: Static<typeof controllerPod>,
) {
  const containerID = runningApiID(pod);
  if (!containerID) {
    return undefined;
  }
  const resource = `pod/${pod.metadata.name}`;
  // A server-side limit can hide a second listening event even in a short, complete-line prefix.
  const log = await read("logs", resource, "-c", "api");
  const timing = log && parseApiStartup(log);
  if (!timing) {
    return undefined;
  }
  // kubectl logs selects by name. Bracket it with the verified Pod and a fresh identity read.
  const after = timingJSON(await read("get", resource, "-o", "json"));
  return Check(controllerPod, after) &&
    after.metadata.name === pod.metadata.name &&
    after.metadata.uid === pod.metadata.uid &&
    runningApiID(after) === containerID
    ? timing
    : undefined;
}

const completedContainer = Type.Object({
  name: Type.String(),
  restartCount: Type.Literal(0),
  state: Type.Object(
    {
      terminated: Type.Object({
        exitCode: Type.Literal(0),
        startedAt: Type.String(),
        finishedAt: Type.String(),
      }),
    },
    { additionalProperties: false },
  ),
});
const completedInitializerPod = Type.Object({
  metadata: Type.Object({
    uid: Type.String(),
    deletionTimestamp: Type.Optional(Type.Never()),
    ownerReferences: Type.Array(
      Type.Object({
        apiVersion: Type.String(),
        kind: Type.String(),
        uid: Type.String(),
        controller: Type.Optional(Type.Boolean()),
      }),
    ),
  }),
  status: Type.Object({
    phase: Type.Literal("Succeeded"),
    initContainerStatuses: Type.Tuple([completedContainer, completedContainer]),
    containerStatuses: Type.Tuple([completedContainer]),
  }),
});
const initializerPods = Type.Object({ items: Type.Tuple([completedInitializerPod]) });

async function readInitializerTimings(read: ReturnType<typeof timingReader>, uid: string) {
  const list = timingJSON(
    await read("get", "pods", "-l", `batch.kubernetes.io/controller-uid=${uid}`, "-o", "json"),
  );
  if (!Check(initializerPods, list)) {
    return undefined;
  }
  const { metadata, status } = list.items[0];
  const owners = metadata.ownerReferences.filter((owner) => owner.controller);
  const owner = owners[0];
  if (
    !kubeUID.test(metadata.uid) ||
    owners.length !== 1 ||
    owner?.uid !== uid ||
    owner.kind !== "Job" ||
    owner.apiVersion !== "batch/v1"
  ) {
    return undefined;
  }
  const times = (statuses: Static<typeof completedContainer>[], name: string) => {
    const terminated = statuses.find((container) => container.name === name)?.state.terminated;
    const startedAt = kubeTime(terminated?.startedAt);
    const finishedAt = kubeTime(terminated?.finishedAt);
    return startedAt && finishedAt ? { startedAt, finishedAt } : undefined;
  };
  const check = times(status.initContainerStatuses, "installation-check");
  const migration = times(status.initContainerStatuses, "migration");
  const bootstrap = times(status.containerStatuses, "bootstrap");
  if (!check || !migration || !bootstrap) {
    return undefined;
  }
  // Kubelet reports all three on the same Pod. Compare UTC times at their original
  // precision; two successive events can share a timestamp.
  const keys = [check, migration, bootstrap].flatMap(({ startedAt, finishedAt }) =>
    [startedAt, finishedAt].map((time) => time.slice(0, 19) + time.slice(20, -1).padEnd(9, "0")),
  );
  if (keys.some((value, i) => i > 0 && value < keys[i - 1]!)) {
    return undefined;
  }
  return { podUID: metadata.uid, "installation-check": check, migration, bootstrap };
}

async function readInitializerJob(kube: Kubectl, release: string) {
  return protectedJSON<V1Job>(await kube("get", `job/${release}-initialization`, "-o", "json"));
}

export function rehearsalPlane({
  kube,
  get,
  run,
  release,
  localCluster,
  kubeconfig,
  context,
  namespace,
  recordRehearsalDetails = false,
}: Pick<Rehearsal, "run" | "release" | "kubeconfig" | "context" | "namespace"> & {
  localCluster: Pick<LocalRehearsalCluster, "node" | "nodeUID" | "runningConfigDigest">;
  kube: Kubectl;
  get: (resource: string) => Promise<unknown>;
  recordRehearsalDetails?: boolean;
}) {
  const kubeArgs = [
    `--kubeconfig=${kubeconfig}`,
    `--context=${context}`,
    `--namespace=${namespace}`,
  ];
  const readTiming = timingReader(run, kubeArgs);
  const getInitializer = async () => {
    const job = await readInitializerJob(kube, release);
    const uid = job.metadata?.uid;
    if (typeof uid !== "string" || !kubeUID.test(uid)) {
      return { job, observation: undefined };
    }
    const completedAt = kubeTime(job.status?.completionTime);
    const containerTimings =
      recordRehearsalDetails &&
      completedAt &&
      !job.metadata?.deletionTimestamp &&
      !job.status?.failed &&
      Array.isArray(job.status?.conditions) &&
      job.status.conditions.some(
        (condition) => condition?.type === "Complete" && condition.status === "True",
      )
        ? await readInitializerTimings(readTiming, uid)
        : undefined;
    const observation = {
      uid,
      createdAt: kubeTime(job.metadata?.creationTimestamp),
      startedAt: kubeTime(job.status?.startTime),
      completedAt,
      ...(containerTimings && { containerTimings }),
    };
    return { job, observation };
  };
  const pods = async () => {
    const listed = protectedJSON<unknown>(
      await kube(
        "get",
        "pods",
        "-l",
        `app.kubernetes.io/name=openclaw-enterprise,app.kubernetes.io/instance=${release},app.kubernetes.io/component in (api,worker)`,
        "-o",
        "json",
      ),
    );
    assert.ok(Check(controllerPods, listed), "invalid controller Pod list");
    return listed.items;
  };
  const claimIdentity = async () =>
    Promise.all(
      ["postgres-data"].map(async (name) => {
        const claim = await get(`pvc/${name}`);
        assert.ok(Check(persistentClaim, claim), `invalid claim ${name}`);
        const { metadata, spec } = claim;
        assert.ok(metadata.uid && spec.volumeName, `unbound claim ${name}`);
        return { name, uid: metadata.uid, volume: spec.volumeName };
      }),
    );
  async function verifyPodImage(
    image: RunningControllerImage,
    pod: { metadata: { uid: string }; spec: { nodeName?: string } },
    status: Pick<Static<typeof runningContainer>, "imageID" | "containerID"> | undefined,
  ): Promise<string>;
  async function verifyPodImage(image: unknown, pod: unknown, status: unknown) {
    // The migration observer passes these values directly from kubectl through JavaScript.
    assert.ok(Check(runningImage, image), "invalid controller image");
    assert.ok(Check(scheduledPod, pod), "invalid scheduled Pod");
    assert.ok(Check(imageStatus, status), "invalid container image status");
    assert.equal(
      pod.spec.nodeName,
      localCluster.node,
      "controller Pod must use the owned k3d Node",
    );
    const node = await get(`node/${pod.spec.nodeName}`);
    assert.ok(Check(nodeIdentity, node), "invalid controller Node");
    assert.equal(node.metadata.uid, localCluster.nodeUID, "the owned k3d Node was replaced");
    const { operatingSystem, architecture } = node.status.nodeInfo;
    return assertRunningController(
      image,
      `${operatingSystem}/${architecture}`,
      status.imageID,
      () => localCluster.runningConfigDigest(status.containerID, pod.metadata.uid),
    );
  }
  const controlPlane = async (
    image: RunningControllerImage,
    database: string,
    secretName: string,
  ) => {
    const currentPods = await pods();
    assert.equal(currentPods.length, components.length, "expected one API and one worker Pod");
    const observed = await Promise.all(
      components.map(async (component) => {
        const deployment = await get(`deployment/openclaw-enterprise-${component}`);
        assert.ok(Check(controllerDeployment, deployment), "invalid controller Deployment");
        assert.equal(deployment.metadata.labels["app.kubernetes.io/instance"], release);
        assert.equal(deployment.spec.replicas, 1);
        assert.ok(deployment.metadata.uid);
        assertInstallationVolume(deployment.spec.template.spec, secretName);
        assert.equal(
          deployment.spec.template.spec.containers.find((container) => container.name === component)
            ?.image,
          image.reference,
        );
        const pod = currentPods.find(
          (item) => item.metadata.labels["app.kubernetes.io/component"] === component,
        );
        assert.ok(
          pod?.metadata.uid &&
            pod.spec.nodeName &&
            pod.status.podIP &&
            pod.status.phase === "Running",
          `${component} Pod did not start`,
        );
        const podContainer = pod.spec.containers.find((container) => container.name === component);
        assert.equal(podContainer?.image, image.reference);
        assertInstallationVolume(pod.spec, secretName);
        const status = pod.status.containerStatuses?.find((item) => item.name === component);
        assert.ok(status?.ready && status.containerID, `${component} container is not ready`);
        const imageDigest = await verifyPodImage(image, pod, status);
        assert.equal(pod.spec.serviceAccountName, `openclaw-enterprise-${component}`);
        const account = await get(`serviceaccount/${pod.spec.serviceAccountName}`);
        assert.ok(Check(serviceAccount, account), "invalid controller ServiceAccount");
        assert.ok(account.metadata.uid, `${component} ServiceAccount must have an identity`);
        const selectedDatabase = await run(
          "kubectl",
          [
            ...kubeArgs,
            "exec",
            `pod/${pod.metadata.name}`,
            "-c",
            component,
            "--",
            "node",
            "-e",
            "console.log(new URL(process.env.OCC_DATABASE_URL).pathname.slice(1))",
          ],
          { protectedInput: true },
        );
        assert.equal(selectedDatabase.trim(), database, `${component} uses the wrong database`);
        const limits = podContainer?.resources?.limits;
        const conditions = pod.status.conditions;
        const ready = Array.isArray(conditions)
          ? conditions.find((condition): condition is Static<typeof readyCondition> =>
              Check(readyCondition, condition),
            )
          : undefined;
        return {
          component,
          pod: pod.metadata.name,
          uid: pod.metadata.uid,
          deploymentUID: deployment.metadata.uid,
          serviceAccountUID: account.metadata.uid,
          ip: pod.status.podIP,
          containerID: status.containerID,
          imageID: status.imageID,
          imageDigest,
          ...(recordRehearsalDetails && {
            limits: { cpu: limits?.cpu ?? null, memory: limits?.memory ?? null },
            createdAt: kubeTime(pod.metadata.creationTimestamp),
            containerStartedAt: Check(runningState, status.state)
              ? kubeTime(status.state.running.startedAt)
              : undefined,
            readyTransitionAt: kubeTime(ready?.lastTransitionTime),
          }),
        };
      }),
    );
    const api = currentPods.find(
      (pod) => pod.metadata.labels["app.kubernetes.io/component"] === "api",
    );
    const apiStartup = recordRehearsalDetails && api && (await readApiStartup(readTiming, api));
    return observed.map((pod) => ({
      ...pod,
      ...(pod.component === "api" && apiStartup && { apiStartup }),
    }));
  };
  return { pods, verifyPodImage, controlPlane, claimIdentity, getInitializer };
}

export async function rehearsePopulatedReturn({
  controllers,
  ordinaryUpgrade,
  kubeconfig,
  context,
  namespace,
  release,
  directory,
  occ,
  occEnv,
  namespaceId,
  tenant,
  runtime,
  run,
  kubectl,
  api,
  externalRequest,
  custody,
  localCluster,
  waitFor,
  record,
}: Rehearsal) {
  const { previous, candidate, recovery } = controllers;
  const helmArgs = [
    `--kubeconfig=${kubeconfig}`,
    `--kube-context=${context}`,
    `--namespace=${namespace}`,
  ];
  const helm = (...args: string[]) => run("helm", [...args, ...helmArgs], { timeout: 330_000 });
  const kubeArgs = [
    `--kubeconfig=${kubeconfig}`,
    `--context=${context}`,
    `--namespace=${namespace}`,
  ];
  const kube = (...args: string[]) => kubectl("--namespace", namespace, ...args);
  const get = async (resource: string) => JSON.parse(await kube("get", resource, "-o", "json"));
  const startupSecret = (name = "occ-installation-startup") =>
    readImmutableInstallationSecret(run, kubeArgs, name);
  const installationPath = "/installation";
  const namespacePath = `/namespaces/${encodeURIComponent(namespaceId)}`;
  const agentPath = `${namespacePath}/agents`;
  const readAgent = async (id: string) =>
    returnedAgentSnapshot(await api("GET", `${agentPath}/${encodeURIComponent(id)}`));
  const helmStatus = async () => JSON.parse(await helm("status", release, "-o", "json"));
  const phase = async <T>(name: string, action: () => Promise<T>) => {
    const startedAt = new Date().toISOString();
    const start = performance.now();
    await writeFile(
      join(directory, "return-progress.json"),
      JSON.stringify({ phase: name, startedAt }) + "\n",
      { mode: 0o600 },
    );
    const result = await action();
    await record(name, {
      startedAt,
      finishedAt: new Date().toISOString(),
      elapsedMs: Math.round(performance.now() - start),
    });
    return result;
  };
  const { postgres } = custody;
  const queryPostgres = (database: string, query: string) =>
    postgres("psql", "-XAt", "-v", "ON_ERROR_STOP=1", `--dbname=${database}`, "-c", query);
  const sql = async (database: string, query: string) =>
    (await queryPostgres(database, query)).trim();
  const dump = (file: string) =>
    postgres("pg_dump", "--format=custom", `--file=${file}`, originalDatabase);
  const restore = async (database: string, file: string) => {
    await postgres("createdb", "--template=template0", database);
    await postgres(
      "pg_restore",
      "--exit-on-error",
      "--single-transaction",
      `--dbname=${database}`,
      file,
    );
    await sql(database, `GRANT CREATE ON DATABASE ${database} TO occ_migrator`);
  };
  const migrationReceipts = (database: string) =>
    queryPostgres(
      database,
      "SELECT id, hash, created_at FROM drizzle.__drizzle_migrations ORDER BY id",
    );
  const databaseOID = () =>
    sql(
      originalDatabase,
      "SELECT oid FROM pg_catalog.pg_database WHERE datname = current_database()",
    );
  const originalDatabaseOID = recovery && (await databaseOID());
  if (originalDatabaseOID !== undefined) {
    assert.match(originalDatabaseOID, /^[1-9][0-9]*$/u);
  }
  const databaseAgents = async (database: string) =>
    (
      JSON.parse(
        await sql(
          database,
          `SELECT COALESCE(json_agg(json_build_object(
      'id', id, 'namespaceId', namespace_id, 'name', name, 'configurationId', configuration_id
    )), '[]') FROM occ.agents`,
        ),
      ) as unknown[]
    ).map(agentIdentity);
  const { pods, controlPlane, verifyPodImage, claimIdentity, getInitializer } = rehearsalPlane({
    kube,
    get,
    run,
    release,
    localCluster,
    kubeconfig,
    context,
    namespace,
    recordRehearsalDetails: true,
  });
  const candidateConnections = () =>
    sql(
      "postgres",
      `SELECT count(*) FROM pg_stat_activity
    WHERE datname = '${originalDatabase}' AND usename IN ('occ_app', 'occ_migrator')`,
    );
  const assertNoCandidateWriters = async () => {
    assert.deepEqual(await pods(), [], "API or worker Pods still exist");
    for (const component of components) {
      assert.equal((await get(`deployment/openclaw-enterprise-${component}`)).spec.replicas, 0);
    }
    assert.equal(await candidateConnections(), "0");
  };
  const baselineRelease = await helmStatus();
  const candidateValuesPath = join(directory, "return-candidate-values.json");
  const candidateValues = JSON.parse(await readFile(join(directory, "values.json"), "utf8"));
  assert.equal(baselineRelease.info.status, "deployed");
  assert.ok(Number.isSafeInteger(baselineRelease.version) && baselineRelease.version > 0);
  await custody.assertRelease();
  const postgresIdentity = await custody.assertPostgres();
  const namespaceUID = custody.namespaceUID(namespace);
  const tenantUID = custody.namespaceUID(tenant);
  const claims = await claimIdentity();
  const initialStartupSecret = await startupSecret();
  custody.assertUID("secret/occ-installation-startup", initialStartupSecret.metadata.uid);
  const startup = protectedJSON<{
    drivers?: { compute?: { configuration?: { images?: { gateway?: string; agent?: string } } } };
  }>(Buffer.from(initialStartupSecret.data["installation.yaml"], "base64").toString("utf8"));
  const startupImages = startup.drivers?.compute?.configuration?.images;
  assert.ok(
    startupImages?.gateway === runtime && startupImages?.agent === runtime,
    "installation startup Secret must retain the selected runtime image",
  );
  const { id: installationId } = (await api("GET", installationPath)) as { id: string };
  assert.ok(installationId && namespaceUID && tenantUID && initialStartupSecret.metadata.uid);
  assert.equal(
    initialStartupSecret.metadata.annotations["openclaw.dev/installation-id"],
    installationId,
  );
  // The operator stages a new immutable reference; neither the forward upgrade
  // nor returning to the previous release may rewrite either Secret.
  const successorName = "occ-installation-successor";
  const successorObject = {
    apiVersion: "v1",
    kind: "Secret",
    metadata: {
      ...custody.metadata(successorName),
      annotations: { "openclaw.dev/installation-id": installationId },
    },
    immutable: true,
    type: initialStartupSecret.type,
    data: initialStartupSecret.data,
  };
  const successorUID = await custody.create(successorObject);
  const successor = await startupSecret(successorName);
  assert.equal(successor.metadata.uid, successorUID, "staged Installation Secret was replaced");
  assert.notEqual(successor.metadata.uid, initialStartupSecret.metadata.uid);
  assertProtectedEqual(successor.data, initialStartupSecret.data, "staged configuration differs");
  candidateValues.installation.secretName = successorName;
  await writeFile(candidateValuesPath, JSON.stringify(candidateValues), {
    mode: 0o600,
    flag: "wx",
  });
  const retainInstallationSecrets = async () => {
    assertInstallationSecretRetained(await startupSecret(), initialStartupSecret);
    assertInstallationSecretRetained(await startupSecret(successorName), successor);
  };
  const verifyInstallation = async () => {
    const installation = (await api("GET", installationPath)) as { id: string };
    assert.equal(installation.id, installationId);
    const saved = (await api("GET", namespacePath)) as { id: string; status: string };
    assert.equal(saved.id, namespaceId);
    assert.equal(saved.status, "ready");
  };
  const previousPods = await controlPlane(
    previous,
    originalDatabase,
    initialStartupSecret.metadata.name,
  );
  const writerIdentities = (observed: typeof previousPods) =>
    observed.map(({ deploymentUID, serviceAccountUID }) => ({ deploymentUID, serviceAccountUID }));
  const { job: previousInitializer, observation: previousObservation } = await getInitializer();
  const previousJob = previousInitializer.spec?.template;
  assert.ok(previousJob?.spec, "previous initializer is missing its Pod template");
  const priorMigration = previousJob.spec.initContainers?.find(({ name }) => name === "migration");
  assert.equal(
    priorMigration?.image,
    previous.reference,
    "previous migration image differs from the serving release",
  );

  // Create drafts through the production API. They populate both PostgreSQL and the
  // tenant Configuration Driver, without starting a runtime or sending a model request.
  const { id: configurationId } = (await api(
    "POST",
    `${namespacePath}/configurations`,
    {
      kind: "agent",
      values: {},
    },
    201,
  )) as { id: string };
  assert.ok(configurationId);
  const checkMigration = async (
    image: ControllerImage,
    template: V1PodTemplateSpec,
    database: string,
    probeName: string,
    mode: "--check" | "--require-current" = "--check",
  ) => {
    const spec = template.spec;
    assert.ok(spec, "initializer is missing its Pod spec");
    const migration = spec.initContainers?.find(({ name }) => name === "migration");
    assert.ok(migration, "initializer is missing its migration container");
    assert.equal(
      migration.image,
      mode === "--require-current" ? candidate.reference : image.reference,
      "migration probe template must come from the selected release",
    );
    assert.ok(migration.env, "initializer migration container is missing its environment");
    const args = rehearsalMigrationProbeArgs(migration.args, mode);
    assert.ok(args, "initializer has an unsupported migration entry point");
    const probeSecret = {
      apiVersion: "v1",
      kind: "Secret",
      metadata: custody.metadata(probeName),
      data: { "migration-url": await custody.restoredMigrationURL(database) },
    };
    const probe = {
      apiVersion: "v1",
      kind: "Pod",
      // Copy the chart's network policy labels, not the Job's ownership labels.
      metadata: custody.metadata(probeName, {
        "app.kubernetes.io/name": "openclaw-enterprise",
        "app.kubernetes.io/instance": release,
        "app.kubernetes.io/component": "initialization",
      }),
      spec: {
        restartPolicy: "Never",
        activeDeadlineSeconds: 120,
        automountServiceAccountToken: false,
        securityContext: spec.securityContext,
        volumes: spec.volumes?.filter((volume) =>
          migration.volumeMounts?.some((mount) => mount.name === volume.name),
        ),
        containers: [
          {
            ...migration,
            image: image.reference,
            command: ["node"],
            args,
            env: [
              ...migration.env.filter(({ name }) => name !== "OCC_MIGRATION_DATABASE_URL"),
              {
                name: "OCC_MIGRATION_DATABASE_URL",
                valueFrom: { secretKeyRef: { name: probeName, key: "migration-url" } },
              },
            ],
          },
        ],
      },
    };
    await custody.create(probeSecret);
    const probeUID = await custody.create(probe);
    const completed = await waitFor<Pod>("controller migration check", async () => {
      const pod: Pod = await get(`pod/${probeName}`);
      assert.equal(pod.metadata.uid, probeUID, "the compatibility Pod was replaced");
      return ["Succeeded", "Failed"].includes(pod.status.phase) ? pod : false;
    });
    await verifyPodImage(
      image,
      completed,
      completed.status.containerStatuses?.find(({ name }) => name === "migration"),
    );
    assert.equal(completed.status.phase, "Succeeded", "selected image cannot use the database");
    await verifyCompletedMigrationHistory(run, kubeArgs, probeName);
  };

  const createAgent = async (name: string) => {
    const agent = returnedAgentSnapshot(
      await api("POST", agentPath, { name, configurationId, executionMode: "embedded" }, 201),
    );
    assert.deepEqual(agentIdentity(agent), { id: agent.id, namespaceId, name, configurationId });
    assert.equal(agent.executionMode, "embedded", "OCC changed the submitted execution mode");
    return agent;
  };
  const baseline = await createAgent("before-upgrade");
  assert.deepEqual(await readAgent(baseline.id), baseline);
  await verifyInstallation();
  await record("Previous OCC serves the populated Installation", {
    installationId,
    namespaceId,
    namespaceUID,
    tenantUID,
    claims,
    postgres: postgresIdentity,
    baseline,
    previousPods,
    previousInitializer: previousObservation,
    previous,
    candidate,
    runtime,
    helmRevision: baselineRelease.version,
  });

  const staleArchive = "/tmp/occ-before-upgrade.pgdump";
  const candidateArchive = "/tmp/occ-after-write.pgdump";
  if (!recovery) {
    await phase("Capture the pre-upgrade control archive", () => dump(staleArchive));
  }

  const upgradeArgs = [
    "--kubeconfig",
    kubeconfig,
    "--context",
    context,
    "--namespace",
    namespace,
    "--release",
    release,
    "--values",
    join(directory, "values.json"),
    "--installation",
    join(directory, "installation.json"),
    "--source-revision",
    candidate.revision,
    "--occ",
    occ,
    "--timeout-seconds",
    "300",
  ];
  const upgrade = async (args: string[], env = occEnv, image = candidate) => {
    await localCluster.assertCluster();
    await custody.assertPostgres();
    await custody.assertRelease();
    const command = [
      "scripts/upgrade-production-images",
      ...upgradeArgs,
      "--controller-image",
      image.reference,
      ...(image === candidate ? ["--candidate-values", candidateValuesPath] : []),
      ...args,
    ];
    return run("bash", command, {
      cwd: candidate.checkout,
      env,
      protectedInput: true,
      timeout: 720_000,
    });
  };
  await phase("Check the candidate without stopping writers", () =>
    upgrade(["--preflight-only", "--evidence-dir", join(directory, "preflight")]),
  );
  const forwardPhase = ordinaryUpgrade
    ? "Complete the ordinary controller upgrade"
    : "Recover the interrupted controller upgrade after committed initialization";
  await phase(forwardPhase, () =>
    measureUpgradeAvailability(
      externalRequest,
      installationId,
      directory,
      async (measureGuardedResume) => {
        const evidence = join(directory, "forward");
        if (ordinaryUpgrade) {
          await upgrade(["--evidence-dir", evidence]);
          const deployed = await helmStatus();
          assert.equal(deployed.version, baselineRelease.version + 1);
          assert.equal(deployed.info.status, "deployed");
          await verifyInstallation();
          return;
        }
        const client = join(directory, "helm-client.json");
        const shimDirectory = join(directory, "helm-client-bin");
        const shim = join(shimDirectory, "helm");
        const controller = fileURLToPath(new URL("./rehearsal-helm-client.py", import.meta.url));
        const executable = (await run("sh", ["-c", "command -v helm"])).trim();
        assert.ok(isAbsolute(executable), "the real Helm executable must have an absolute path");
        await mkdir(shimDirectory, { mode: 0o700 });
        await copyFile(controller, shim);
        await chmod(shim, 0o700);
        const clientAction = (action: string) => run("python3", [controller, client, action]);
        const readIfPresent = async (path: string) => {
          try {
            return await readFile(path, "utf8");
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
              return undefined;
            }
            throw error;
          }
        };
        const save = (name: string, value: unknown) =>
          writeFile(join(directory, name), JSON.stringify(value) + "\n", {
            mode: 0o600,
            flag: "wx",
          });

        // The shim execs stock Helm with unchanged arguments. Only its exact PID and
        // Linux start time can be signalled; no API, chart hook or Helm record is faked.
        let ended = false;
        const command = upgrade(["--evidence-dir", evidence], {
          ...occEnv,
          PATH: `${shimDirectory}:${occEnv.PATH ?? process.env.PATH}`,
          OCE_REHEARSAL_HELM: executable,
          OCE_REHEARSAL_RELEASE: release,
          OCE_REHEARSAL_HELM_CLIENT: client,
        }).then(
          () => {
            ended = true;
            return undefined;
          },
          (error: unknown) => {
            ended = true;
            return error;
          },
        );
        const annotation = "openclaw.dev/upgrade-attempt";
        let intent = "";
        let initializer:
          | {
              metadata: { uid: string; annotations: Record<string, string> };
              spec: { template: V1PodTemplateSpec };
            }
          | undefined;
        let pending;
        let completedPod: Pod | undefined;
        try {
          initializer = await waitFor("the submitted candidate's initializer", async () => {
            assert.ok(!ended, "the upgrade ended before its Helm client could be interrupted");
            const submitted = await readIfPresent(join(evidence, "helm-started"));
            if (!submitted) {
              return false;
            }
            const { attempt, previousRevision, expectedRevision } = protectedJSON<{
              attempt: { nonce: string };
              previousRevision: number;
              expectedRevision: number;
            }>(submitted);
            assert.equal(previousRevision, baselineRelease.version);
            assert.equal(expectedRevision, baselineRelease.version + 1);
            const output = await kube(
              "get",
              `job/${release}-initialization`,
              "--ignore-not-found",
              "-o",
              "json",
            );
            if (!output.trim()) {
              return false;
            }
            const job = protectedJSON<V1Job>(output);
            const metadata = job.metadata;
            const template = job.spec?.template;
            if (metadata?.annotations?.[annotation] !== attempt.nonce) {
              return false;
            }
            assert.equal(template?.metadata?.annotations?.[annotation], attempt.nonce);
            assert.ok(metadata.uid && template?.spec);
            intent = submitted;
            return {
              metadata: { uid: metadata.uid, annotations: metadata.annotations },
              spec: { template },
            };
          });
          assert.ok(initializer);
          await save("helm-client-stopped.json", JSON.parse(await clientAction("stop")));
          pending = await helmStatus();
          assert.equal(pending.version, baselineRelease.version + 1);
          assert.equal(
            pending.info.status,
            "pending-upgrade",
            "the interruption lost the Helm completion race",
          );
          assert.equal(
            pending.config.installation.upgradeAttemptId,
            initializer.metadata.annotations[annotation],
          );
          await custody.bindPendingRelease(pending.version);
          const initializerUID = initializer.metadata.uid;
          const initializerAttempt = initializer.metadata.annotations[annotation];
          assert.ok(initializerAttempt, "initializer Job lost its upgrade attempt");
          const installedSpec = initializer.spec.template.spec;
          assert.ok(installedSpec);
          assertInstallationVolume(installedSpec, successorName);
          await retainInstallationSecrets();

          // Kubernetes continues the real initialization while Helm is suspended.
          // A successful Job alone is insufficient: require its owned, successful
          // Pod, then independently check PostgreSQL with the candidate migrator.
          completedPod = await waitFor<Pod>("the interrupted initializer to complete", async () => {
            const job = await readInitializerJob(kube, release);
            const metadata = job.metadata;
            assert.ok(metadata);
            assert.equal(metadata.uid, initializerUID, "initializer Job was replaced");
            assert.equal(
              metadata.annotations?.[annotation],
              initializerAttempt,
              "initializer Job no longer identifies the submitted attempt",
            );
            assert.ok(
              !metadata.deletionTimestamp && !job.status?.failed,
              "initializer failed or is deleting",
            );
            const result = JSON.parse(
              await kube(
                "get",
                "pods",
                "-l",
                `batch.kubernetes.io/controller-uid=${initializerUID}`,
                "-o",
                "json",
              ),
            ) as { items: Pod[] };
            assert.ok(result.items.length <= 1, "initializer unexpectedly retried");
            const pod = result.items[0];
            if (
              !job.status?.conditions?.some(
                (condition: { type: string; status: string }) =>
                  condition.type === "Complete" && condition.status === "True",
              ) ||
              !pod ||
              pod.status.phase !== "Succeeded"
            ) {
              return false;
            }
            assert.ok(!pod.metadata.deletionTimestamp);
            assertInstallationVolume(pod.spec, successorName);
            assert.ok(
              pod.metadata.ownerReferences?.some(
                (owner) => owner.controller && owner.uid === initializerUID,
              ),
            );
            assert.equal(pod.metadata.annotations?.[annotation], initializerAttempt);
            const statuses = [
              ...(pod.status.initContainerStatuses ?? []),
              ...(pod.status.containerStatuses ?? []),
            ];
            assert.deepEqual(
              statuses.map(({ name }) => name).sort(),
              [...(pod.spec.initContainers ?? []), ...pod.spec.containers]
                .map(({ name }) => name)
                .sort(),
            );
            for (const status of statuses) {
              assert.equal(
                status.state?.terminated?.exitCode,
                0,
                "initializer container did not complete successfully",
              );
              await verifyPodImage(candidate, pod, status);
            }
            return pod;
          });
          await save("interrupted-initializer.json", {
            job: await get(`job/${release}-initialization`),
            pod: completedPod,
          });
          assertProtectedEqual(
            await helmStatus(),
            pending,
            "pending Helm state changed during initialization",
          );
        } finally {
          // Always reap this invocation before attempting recovery. If the race or
          // a real hook fails, leave the owned fixture for diagnosis, never replay.
          try {
            if (await readIfPresent(client)) {
              await save("helm-client-terminated.json", JSON.parse(await clientAction("kill")));
            }
          } finally {
            await command;
          }
        }
        const outcome = await command;
        assert.ok(
          outcome instanceof Error && /failed \(137\)/u.test(outcome.message),
          "the interrupted helper must exit with Helm's SIGKILL status",
        );
        await save("helm-client-reaped.json", {
          ...JSON.parse(await clientAction("absent")),
          helperExit: 137,
        });
        await assert.rejects(
          lstat(join(evidence, ".upgrade-lock")),
          { code: "ENOENT" },
          "the exited helper retained its evidence lock",
        );
        assert.ok(completedPod && initializer);
        await assertNoCandidateWriters();
        const committedHistory = await migrationReceipts(originalDatabase);
        assert.ok(
          committedHistory.trim().length > 0,
          "the interrupted initializer left no committed history",
        );
        await checkMigration(
          candidate,
          initializer.spec.template,
          originalDatabase,
          "recovery-history",
        );
        assert.equal(await migrationReceipts(originalDatabase), committedHistory);
        await save("interrupted-migration-history.json", {
          history: committedHistory,
          check: "completed",
        });

        const recoveryArgs = [
          "--evidence-dir",
          evidence,
          "--resume",
          "--recover-helm",
          "--migration-history-checked",
          "--recovery-reviewed",
        ];
        // The current chart has no obsolete external channel proxy to reconcile.
        // Resume still verifies completed migration and the complete live resource set.
        await measureGuardedResume(() => upgrade(recoveryArgs));
        const recovered = await helmStatus();
        assert.equal(recovered.version, baselineRelease.version + 2);
        assert.equal(recovered.info.status, "deployed");
        assert.equal(recovered.info.description, `Rollback to ${baselineRelease.version + 1}`);
        for (const field of ["manifest", "config", "hooks"]) {
          assertProtectedEqual(
            recovered[field],
            pending[field],
            `recovery changed candidate ${field}`,
          );
        }
        assertProtectedEqual(
          await readFile(join(evidence, "helm-started"), "utf8"),
          intent,
          "recovery rewrote the original submission",
        );
        assert.equal(
          (await get(`job/${release}-initialization`)).metadata.uid,
          initializer.metadata.uid,
          "recovery reran initialization",
        );
        const retainedPod = await get(`pod/${completedPod.metadata.name}`);
        assert.equal(retainedPod.metadata.uid, completedPod.metadata.uid);
        assertProtectedEqual(
          retainedPod.status,
          completedPod.status,
          "recovery changed the completed initializer",
        );
        assert.equal(
          await migrationReceipts(originalDatabase),
          committedHistory,
          "recovery changed the committed migration history",
        );
        await verifyInstallation();
      },
      (details) => record("Forward upgrade API availability observations", details),
    ),
  );
  const { job: candidateInitializer, observation: candidateObservation } = await getInitializer();
  const candidateInitializerUID = candidateInitializer.metadata?.uid;
  assert.ok(candidateInitializerUID);
  const candidateRelease = await helmStatus();
  assert.equal(candidateRelease.info.status, "deployed");
  await custody.bindRelease(candidateRelease.version);
  await retainInstallationSecrets();
  const candidatePods = await controlPlane(candidate, originalDatabase, successorName);
  assert.deepEqual(writerIdentities(candidatePods), writerIdentities(previousPods));
  assert.deepEqual(await readAgent(baseline.id), baseline);
  const accepted = await createAgent("acknowledged-after-upgrade");
  assertReturnedAgents(baseline, accepted, [
    await readAgent(baseline.id),
    await readAgent(accepted.id),
  ]);
  await record("Candidate OCC acknowledged the new Agent", {
    accepted,
    candidatePods,
    candidateInitializer: candidateObservation,
    helmRevision: candidateRelease.version,
  });
  const connectionTemplate =
    recovery &&
    (await phase("Check candidate manual template write coverage", async () => {
      const contract = protectedJSON<unknown>(
        await readFile(
          join(candidate.checkout, "packages/contracts/openapi/occ-api.openapi.json"),
          "utf8",
        ),
      );
      const result = await createReturnTemplate(api, namespaceId, contract);
      await record("Candidate manual connection template coverage", { connectionTemplate: result });
      return result;
    }));
  const returnHistory = recovery && (await migrationReceipts(originalDatabase));
  if (recovery) {
    await phase("Check current migration history with the recovery controller", async () => {
      await custody.assertRelease();
      const template = candidateInitializer.spec?.template;
      assert.ok(template?.spec && returnHistory?.trim());
      assertInstallationVolume(template.spec, successorName);
      const migration = template.spec.initContainers?.find(({ name }) => name === "migration");
      const expected = {
        name: "OCC_MIGRATION_DATABASE_URL",
        valueFrom: { secretKeyRef: { name: "occ-database", key: "migration-url" } },
      };
      for (const container of [priorMigration, migration]) {
        const connection = container?.env?.filter(({ name }) => name === expected.name);
        assertProtectedEqual(connection, [expected], "initializer database identity changed");
      }
      await checkMigration(
        recovery,
        template,
        originalDatabase,
        "return-migration-check",
        "--require-current",
      );
      assert.equal(await migrationReceipts(originalDatabase), returnHistory);
    });
    await phase("Check recovery startup without stopping writers", () =>
      upgrade(
        ["--preflight-only", "--evidence-dir", join(directory, "return-preflight")],
        occEnv,
        recovery,
      ),
    );
  } else {
    await phase("Check the candidate database with the previous controller", async () => {
      await custody.assertRelease();
      await checkMigration(previous, previousJob, originalDatabase, "return-preflight");
    });
  }

  const stopCandidateWriters = async () => {
    await custody.assertPostgres();
    await custody.assertRelease();
    for (const { component, deploymentUID } of candidatePods) {
      const resource = `deployment/openclaw-enterprise-${component}`;
      const { metadata } = await get(resource);
      assert.ok(
        metadata.uid === deploymentUID && metadata.resourceVersion,
        `candidate ${component} Deployment was replaced`,
      );
      await kube(
        "scale",
        resource,
        "--current-replicas=1",
        "--replicas=0",
        `--resource-version=${metadata.resourceVersion}`,
      );
    }
    await waitFor(
      "candidate writer Pods and database connections to terminate",
      async () => (await pods()).length === 0 && (await candidateConnections()) === "0",
    );
    await assertNoCandidateWriters();
  };
  const restoreCandidateArchive = async () => {
    const receipts = await migrationReceipts(originalDatabase);
    assert.ok(receipts.trim().length > 0, "no candidate migration receipts");
    await dump(candidateArchive);
    await restore(staleDatabase, staleArchive);
    const stale = await databaseAgents(staleDatabase);
    assert.deepEqual(stale, [agentIdentity(baseline)]);
    assert.throws(
      () => assertReturnedAgents(agentIdentity(baseline), agentIdentity(accepted), stale),
      /missing or changed acknowledged Agent/u,
    );
    await restore(restoredDatabase, candidateArchive);
    assert.equal(await migrationReceipts(restoredDatabase), receipts);
    assertReturnedAgents(
      agentIdentity(baseline),
      agentIdentity(accepted),
      await databaseAgents(restoredDatabase),
    );
  };
  const rollBackHelm = async () => {
    await localCluster.assertCluster();
    await custody.assertRelease();
    await assertNoCandidateWriters();
    await custody.replaceDatabase(restoredDatabase, directory);
    await custody.assertPostgres();
    await custody.assertRelease();
    await helm("rollback", release, String(baselineRelease.version), "--wait", "--timeout=5m");
    await verifyInstallation();
  };
  const returnCustody = async () => {
    const { metadata, spec } = await get("service/openclaw-enterprise-api");
    assert.ok(metadata.uid && spec.clusterIP);
    const output = await kube(
      "get",
      "secret/occ-auth",
      "-o",
      'jsonpath={.metadata.uid}{" "}{.metadata.resourceVersion}',
    );
    const [uid, version] = output.split(" ");
    assert.ok(uid && version);
    custody.assertUID("secret/occ-auth", uid);
    return { serviceUID: metadata.uid, clusterIP: spec.clusterIP, authSecretVersion: version };
  };
  const custodyBeforeReturn = recovery && (await returnCustody());
  const returnedDatabase = recovery ? originalDatabase : restoredDatabase;
  const returnedSecret = recovery ? successorName : initialStartupSecret.metadata.name;
  await measureUpgradeAvailability(
    externalRequest,
    installationId,
    directory,
    async () => {
      if (recovery) {
        await phase("Switch the controller on the live database", async () => {
          await upgrade(["--evidence-dir", join(directory, "return")], occEnv, recovery);
          await verifyInstallation();
        });
        return;
      }
      await phase("Stop both candidate writers", stopCandidateWriters);
      await phase(
        "Restore the candidate archive and reject the stale archive",
        restoreCandidateArchive,
      );
      await phase("Check the restored database with the previous controller", () =>
        checkMigration(previous, previousJob, restoredDatabase, "return-compatibility"),
      );
      await phase("Return to the previous Helm revision on the restored database", rollBackHelm);
    },
    (details) => record("Return API availability observations", details),
    "return-api-availability.json",
  );
  const returned = await helmStatus();
  assert.equal(returned.info.status, "deployed");
  await custody.bindRelease(returned.version);
  assert.deepEqual(await claimIdentity(), claims);
  assert.equal((await get(`namespace/${namespace}`)).metadata.uid, namespaceUID);
  assert.equal((await get(`namespace/${tenant}`)).metadata.uid, tenantUID);
  await retainInstallationSecrets();
  assert.equal(
    returned.config.installation.secretName ?? "occ-installation-startup",
    returnedSecret,
  );
  const { job: returnedInitializer, observation: returnedObservation } = await getInitializer();
  const returnedTemplate = returnedInitializer.spec?.template.spec;
  assert.ok(returnedTemplate);
  assertInstallationVolume(returnedTemplate, successorName);
  if (recovery) {
    assert.equal(returned.version, candidateRelease.version + 1);
    assert.ok(
      returnedInitializer.metadata?.uid &&
        returnedInitializer.metadata.uid !== candidateInitializerUID,
    );
    assert.equal(
      returnedTemplate.initContainers?.find(({ name }) => name === "migration")?.image,
      recovery.reference,
    );
    assert.equal(await databaseOID(), originalDatabaseOID);
    assert.equal(await migrationReceipts(originalDatabase), returnHistory);
    assert.deepEqual(await returnCustody(), custodyBeforeReturn);
  } else {
    // Helm rollback retains the candidate's completed initializer.
    assert.equal(returnedInitializer.metadata?.uid, candidateInitializerUID);
  }
  await custody.assertPostgres();
  const returnedPods = await controlPlane(recovery ?? previous, returnedDatabase, returnedSecret);
  assert.deepEqual(writerIdentities(returnedPods), writerIdentities(previousPods));
  for (const pod of returnedPods) {
    assert.ok(![...previousPods, ...candidatePods].some((earlier) => earlier.uid === pod.uid));
  }
  await phase(
    "Verify authentication and read the acknowledged write through the returned OCC",
    async () => {
      await assertReturnedInstallationAuthentication(externalRequest, installationId);
      // Bind the database readback to both serving controller Pods. Archive
      // returns must also leave the original database without application connections.
      await waitFor(
        "both returned controller connections on the selected database",
        async () => {
          assertReturnedAgents(baseline, accepted, [
            await readAgent(baseline.id),
            await readAgent(accepted.id),
          ]);
          const active = (
            await sql(
              "postgres",
              `SELECT datname || ':' || host(client_addr)
        FROM pg_stat_activity WHERE usename = 'occ_app'
          AND datname IN ('${originalDatabase}', '${restoredDatabase}')`,
            )
          ).split("\n");
          return returnedDatabaseConnections(
            active,
            returnedPods.map(({ ip }) => ip),
            returnedDatabase,
          );
        },
        30_000,
      );
      assertReturnedAgents(
        agentIdentity(baseline),
        agentIdentity(accepted),
        await databaseAgents(originalDatabase),
      );
    },
  );
  if (recovery) {
    if (connectionTemplate?.status === "acknowledged") {
      await phase(
        "Read the candidate GET-only template through the recovery OCC by ID and list",
        () => readReturnTemplate(api, connectionTemplate.id, namespaceId),
      );
    }
    const written = await createAgent("acknowledged-after-return");
    assert.deepEqual(await readAgent(written.id), written);
    assertReturnedAgents(
      agentIdentity(accepted),
      agentIdentity(written),
      await databaseAgents(originalDatabase),
    );
    await record("Recovery OCC acknowledged a new Agent on the retained database", { written });
  }
  await record("Populated controller upgrade and compatible return", {
    installationId,
    namespaceId,
    baseline,
    accepted,
    returnedPods,
    returnedInitializer: returnedObservation && {
      ...returnedObservation,
      retainedFromCandidate: !recovery,
    },
    ...(recovery
      ? {
          recovery,
          connectionTemplate:
            connectionTemplate?.status === "acknowledged"
              ? { ...connectionTemplate, status: "verified-after-recovery" }
              : connectionTemplate,
          retainedDatabase: originalDatabase,
          databaseOID: originalDatabaseOID,
          migrationHistoryUnchanged: true,
          serviceUID: custodyBeforeReturn?.serviceUID,
        }
      : { restoredDatabase, returnedToHelmRevision: baselineRelease.version }),
    returnedHelmRevision: returned.version,
    installationReferences: {
      original: {
        name: initialStartupSecret.metadata.name,
        uid: initialStartupSecret.metadata.uid,
      },
      successor: { name: successorName, uid: successor.metadata.uid },
      retained: true,
    },
  });
}
