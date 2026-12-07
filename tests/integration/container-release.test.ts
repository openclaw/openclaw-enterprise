import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, rename, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ghcrPackageName,
  github,
  readArchivePlatforms,
  repository,
  publishWorkflow,
  runtimeImageSmokeTests,
  validateCi,
  validateContext,
  validateEnvironment,
  validatePackage,
  validatePreparedImage,
  verifyGhcr,
} from "../../scripts/ci/container-release.ts";
import {
  prepareReleaseChart,
  verifyPreparedReleaseChart,
  readChartVersion,
} from "../../scripts/ci/prepare-release-chart.ts";
import {
  imagePublishWorkflow,
  selectPreparationSource,
  releaseWorkflow,
} from "../../scripts/ci/container-release/admission.ts";
import { pushChart, writeBootstrapChart } from "../../scripts/ci/chart-package.ts";
import { loadTestSuites } from "../../scripts/ci/test-suites.ts";
import {
  chartArchiveContent,
  stageReleaseChart,
  validateImageReceipt,
} from "../../scripts/ci/chart-release.ts";
import { setEnvironment } from "../helpers/environment.ts";
import { commandPath, writeCommand } from "../helpers/fake-commands.ts";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";

const sourceSha = "a".repeat(40);
const digest = `sha256:${"b".repeat(64)}`;
const env = {
  GITHUB_REPOSITORY: repository,
  GITHUB_EVENT_NAME: "workflow_dispatch",
  GITHUB_REF: "refs/heads/main",
  GITHUB_WORKFLOW_REF: `${repository}/${publishWorkflow}@refs/heads/main`,
  GITHUB_WORKFLOW_SHA: sourceSha,
  GITHUB_SHA: sourceSha,
  SOURCE_SHA: sourceSha,
} satisfies NodeJS.ProcessEnv;
const repo = { full_name: repository, private: false, default_branch: "main" };
// Package rejections shared by the GHCR verification and package validation tests.
const publicOnly = { message: /^GHCR package must already exist and be public\./ };
const linkFirst = { message: /^Link the package to Enterprise first\./ };

type Rejection = {
  message?: RegExp;
  operator?: string;
  actual?: unknown;
  expected?: unknown;
};

function releaseImage<Image extends "controller" | "runtime">(image: Image) {
  return {
    image,
    sourceSha,
    workflowSha: sourceSha,
    runId: "123",
    attempt: "1",
    ciRunId: "456",
    ciAttempt: "1",
    digest: `sha256:${(image === "controller" ? "c" : "d").repeat(64)}`,
    destination: `ghcr.io/openclaw/openclaw-enterprise-${image}`,
    tag: `sha-${sourceSha}`,
  };
}

const controllerReceipt = releaseImage("controller");
const runtimeReceipt = releaseImage("runtime");
const releaseImages = [controllerReceipt, runtimeReceipt];

// Chart receipts and Helm packaging
test("chart release binds one exact image publication to the OCE version", () => {
  const expected = {
    sourceSha,
    workflowSha: sourceSha,
    runId: "123",
    attempt: "1",
    ciRunId: "456",
    ciAttempt: "1",
    controllerImage: controllerReceipt.destination,
    runtimeImage: runtimeReceipt.destination,
  };
  assert.deepEqual(
    validateImageReceipt(releaseImages, expected).map(({ image }) => image),
    ["controller", "runtime"],
  );
  // Each rejection names the guard that must refuse it, so removing any one guard fails.
  const runtime = (patch: Partial<typeof runtimeReceipt>) => [
    controllerReceipt,
    { ...runtimeReceipt, ...patch },
  ];
  for (const [changed, guard] of [
    [[controllerReceipt], { message: /^Expected two published images\./ }],
    [
      [controllerReceipt, controllerReceipt],
      { message: /^Expected controller and runtime images once each\./ },
    ],
    [runtime({ sourceSha: "b".repeat(40) }), { actual: "b".repeat(40), expected: sourceSha }],
    [runtime({ workflowSha: "b".repeat(40) }), { actual: "b".repeat(40), expected: sourceSha }],
    [runtime({ runId: "999" }), { actual: "999", expected: "123" }],
    [runtime({ attempt: "2" }), { actual: "2", expected: "1" }],
    [runtime({ ciRunId: "789" }), { actual: "789", expected: "456" }],
    [runtime({ ciAttempt: "2" }), { actual: "2", expected: "1" }],
    [runtime({ destination: "ghcr.io/openclaw/other" }), { actual: "ghcr.io/openclaw/other" }],
    [runtime({ tag: "latest" }), { actual: "latest", expected: `sha-${sourceSha}` }],
    [runtime({ digest: "latest" }), { operator: "match", actual: "latest" }],
  ] satisfies [typeof releaseImages, Rejection][]) {
    assert.throws(() => validateImageReceipt(changed, expected), guard);
  }
  assert.throws(() => validateImageReceipt(releaseImages, { ...expected, sourceSha: "main" }), {
    operator: "match",
    actual: "main",
  });
  const shared = { ...expected, runtimeImage: expected.controllerImage };
  assert.throws(
    () => validateImageReceipt(runtime({ destination: expected.controllerImage }), shared),
    { operator: "notStrictEqual" },
  );
});

function initFixtureGit(directory: string) {
  const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test"];
  const git = (...args: string[]) =>
    execFileSync("git", [...identity, ...args], { cwd: directory, encoding: "utf8" }).trim();
  git("init", "--quiet", "--template=");
  function commit(message: string, ...paths: string[]) {
    git("add", "--", ...paths);
    const options = ["-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null"];
    git(...options, "commit", "--quiet", "-m", message);
    return git("rev-parse", "HEAD");
  }
  return { git, commit };
}

test("release preparation uses the reviewed image recipe, base and Helm files after main advances", async (t) => {
  const directory = await temporaryDirectory(t, "oce-chart-version-");
  const chartPath = "deploy/helm/openclaw-enterprise/Chart.yaml";
  await mkdir(join(directory, "deploy/helm/openclaw-enterprise"), { recursive: true });
  const { git, commit } = initFixtureGit(directory);
  await mkdir(join(directory, "deploy/runtime"), { recursive: true });
  await mkdir(join(directory, "scripts/ci/test-suites"), { recursive: true });
  const nodeBase = (version: string) =>
    `docker.io/library/node:24.22.1-bookworm@sha256:${version === "1.2.3" ? "a".repeat(64) : "b".repeat(64)}`;
  async function commitVersion(version: string, appVersion: string) {
    await writeFile(
      join(directory, "deploy/runtime/Dockerfile"),
      `ARG NODE_BASE_IMAGE=${nodeBase(version)}\n`,
    );
    await writeFile(
      join(directory, "scripts/ci/test-suites/images-packaging.json"),
      JSON.stringify({ prepare: { defaultEnv: { NODE_BASE_IMAGE: nodeBase(version) } } }),
    );
    await writeFile(
      join(directory, "deploy/helm/openclaw-enterprise/values.yaml"),
      'images:\n  controller: ""\n',
    );
    await writeFile(
      join(directory, "deploy/helm/openclaw-enterprise/README.md"),
      `Reviewed chart ${version}\n`,
    );

    await writeFile(join(directory, "package.json"), JSON.stringify({ version }));
    await writeFile(
      join(directory, chartPath),
      `apiVersion: v2\nname: openclaw-enterprise\nversion: ${version}\nappVersion: "${appVersion}"\n`,
    );
    return commit("Set chart version", "package.json", "deploy", "scripts");
  }
  const source = await commitVersion("1.2.3", "1.2.3");
  const head = await commitVersion("2.0.0", "2.0.1");
  setEnvironment(t, { GIT_DIR: join(directory, ".git") });
  // The newer checkout cannot qualify its own mismatched chart. The original
  // release data remains valid without checking out its code.
  assert.equal(await readChartVersion(source), "1.2.3");
  await assert.rejects(readChartVersion(head), /Chart appVersion must match/);
  await assert.rejects(readChartVersion("HEAD"), /full commit SHA/);
  const env = {
    GITHUB_WORKFLOW_REF: `${repository}/${releaseWorkflow}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: head,
    SOURCE_SHA: source,
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    GHCR_CONTROLLER_IMAGE: controllerReceipt.destination,
    GHCR_RUNTIME_IMAGE: runtimeReceipt.destination,
    CONTROLLER_DIGEST: controllerReceipt.digest,
    RUNTIME_DIGEST: runtimeReceipt.digest,
    NODE_BASE_IMAGE: nodeBase("2.0.0"),
  };
  const selected = selectPreparationSource(env, join(directory, "native-source"));
  assert.equal(selected.nodeBase, nodeBase("1.2.3"));
  assert.equal(
    await readFile(join(selected.path, "deploy/runtime/Dockerfile"), "utf8"),
    `ARG NODE_BASE_IMAGE=${selected.nodeBase}\n`,
  );
  assert.throws(
    () =>
      selectPreparationSource({
        ...env,
        GITHUB_WORKFLOW_REF: `${repository}/${publishWorkflow}@refs/heads/main`,
      }),
    /Expected the selected checkout/,
  );
  // A standalone publisher keeps its tooling at head but builds the selected ancestor.
  const publisher = {
    ...env,
    GITHUB_WORKFLOW_REF: `${repository}/${imagePublishWorkflow}@refs/heads/main`,
    CI_RUN_ID: "456",
    NODE_BASE_IMAGE: nodeBase("1.2.3"),
  };
  const context = selectPreparationSource(publisher, join(directory, "image-source"));
  assert.equal(context.nodeBase, nodeBase("1.2.3"));
  assert.equal(
    await readFile(join(context.path, "deploy/runtime/Dockerfile"), "utf8"),
    `ARG NODE_BASE_IMAGE=${context.nodeBase}\n`,
  );
  assert.equal(git("rev-parse", "HEAD"), head);
  const unrelated = git("commit-tree", `${source}^{tree}`, "-m", "Unmerged source");
  assert.throws(() => selectPreparationSource({ ...publisher, SOURCE_SHA: unrelated }), {
    status: 1,
  });
  const helm = process.env.OCC_HELM_BIN ?? "helm";
  if (spawnSync(helm, ["version", "--short"]).status !== 0) {
    t.skip("Helm is required to verify the selected chart bytes.");
    return;
  }
  const out = join(directory, "prepared");
  const receipt = await prepareReleaseChart(out, { ...env, OCC_HELM_BIN: helm });
  assert.equal(receipt.workflowSha, head);
  assert.equal(receipt.sourceSha, source);
  assert.equal(receipt.nodeBaseImage, selected.nodeBase);
  assert.ok(!Object.hasOwn(receipt, "ciRunId") && !Object.hasOwn(receipt, "ciAttempt"));
  assert.equal(
    execFileSync(
      "tar",
      ["-xOzf", join(out, "openclaw-enterprise-1.2.3.tgz"), "openclaw-enterprise/README.md"],
      { encoding: "utf8" },
    ),
    "Reviewed chart 1.2.3\n",
  );
  assert.equal(git("rev-parse", "HEAD"), head);
});

test("staged release chart records both verified digests and defaults to the controller digest", async (t) => {
  const helm = process.env.OCC_HELM_BIN ?? "helm";
  try {
    execFileSync(helm, ["version", "--short"], { stdio: "ignore" });
  } catch {
    t.skip("Helm is required for the staged chart proof.");
    return;
  }
  const directory = await temporaryDirectory(t, "oce-release-chart-");
  const prepared = join(directory, "prepared");
  const environment = {
    ...env,
    OCC_HELM_BIN: helm,
    GITHUB_RUN_ID: "123",
    GITHUB_RUN_ATTEMPT: "1",
    CI_RUN_ID: "456",
    CI_ATTEMPT: "1",
    NODE_BASE_IMAGE: `docker.io/library/node:24@sha256:${"f".repeat(64)}`,
    GHCR_CONTROLLER_IMAGE: controllerReceipt.destination,
    GHCR_RUNTIME_IMAGE: runtimeReceipt.destination,
    CONTROLLER_DIGEST: controllerReceipt.digest,
    RUNTIME_DIGEST: runtimeReceipt.digest,
  };
  const receipt = await prepareReleaseChart(prepared, environment);
  const archive = join(prepared, `openclaw-enterprise-${await readChartVersion()}.tgz`);
  const bytes = await readFile(archive);
  assert.equal(receipt.chartSha256, createHash("sha256").update(bytes).digest("hex"));
  const metadata = execFileSync(helm, ["show", "chart", archive], { encoding: "utf8" });
  assert.match(
    metadata,
    /openclaw\.dev\/controller-image: ghcr\.io\/openclaw\/openclaw-enterprise-controller@sha256:c{64}/,
  );
  assert.match(
    metadata,
    /openclaw\.dev\/runtime-image: ghcr\.io\/openclaw\/openclaw-enterprise-runtime@sha256:d{64}/,
  );
  assert.match(metadata, /openclaw\.dev\/source-revision: a{40}/);
  const example = await readFile("deploy/examples/production/values.yaml", "utf8");
  const values = join(directory, "values.yaml");
  await writeFile(values, example.replace(/^images:\n[ ]{2}controller: .+\n/mu, ""));
  const rendered = execFileSync(helm, ["template", "oce", archive, "--values", values], {
    encoding: "utf8",
  });
  assert.match(rendered, /ghcr\.io\/openclaw\/openclaw-enterprise-controller@sha256:c{64}/);
  // Recovery must reject a different producer, even when the archive is valid,
  // and reject altered archive bytes from the original producer.
  const verify = (runId: string) =>
    verifyPreparedReleaseChart(
      archive,
      environment,
      { runId, attempt: "1" },
      receipt.controller,
      receipt.runtime,
    );
  await assert.rejects(verify("124"), /Chart preparation receipt must match/);
  await writeFile(archive, Buffer.concat([bytes, Buffer.from("changed")]));
  await assert.rejects(verify("123"), /Chart preparation receipt must match/);
});

test("a chart retry accepts matching files across Helm package timestamps and rejects changed templates", async (t) => {
  const helm = process.env.OCC_HELM_BIN ?? "helm";
  let helmVersion;
  try {
    helmVersion = execFileSync(helm, ["version", "--short"], { encoding: "utf8" });
  } catch {
    t.skip("Helm is required for the chart retry proof.");
    return;
  }
  const directory = await temporaryDirectory(t, "oce-chart-retry-");
  const version = await readChartVersion();
  const staged = await stageReleaseChart(directory, {
    sourceSha,
    version,
    images: releaseImages,
  });
  const first = join(directory, "first");
  const second = join(directory, "second");
  const changed = join(directory, "changed");
  await Promise.all([mkdir(first), mkdir(second), mkdir(changed)]);
  execFileSync(helm, ["package", staged, "--destination", first]);
  // Helm 3.19 stamps each tar entry with the time it writes it, rounded to the nearest second
  // (Go's archive/tar). Every first entry rounds to at most the second nearest to now, so
  // packaging again once now is past the next half second gives every entry a later timestamp,
  // without waiting a fixed 2 s.
  const laterSecond = (Math.round(Date.now() / 1_000) + 0.5) * 1_000 + 50;
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, laterSecond - Date.now())));
  execFileSync(helm, ["package", staged, "--destination", second]);
  const archiveName = `openclaw-enterprise-${version}.tgz`;
  const firstArchive = join(first, archiveName);
  const secondArchive = join(second, archiveName);
  if (helmVersion.startsWith("v3.19.2")) {
    assert.notDeepEqual(await readFile(firstArchive), await readFile(secondArchive));
  }
  assert.deepEqual(
    await chartArchiveContent(firstArchive),
    await chartArchiveContent(secondArchive),
  );
  const template = join(staged, "templates/service.yaml");
  await writeFile(template, `${await readFile(template, "utf8")}\n# changed chart content\n`);
  execFileSync(helm, ["package", staged, "--destination", changed]);
  assert.notDeepEqual(
    await chartArchiveContent(firstArchive),
    await chartArchiveContent(join(changed, archiveName)),
  );
});

test("chart bootstrap package is valid OCI chart content but cannot be installed", async (t) => {
  const helm = process.env.OCC_HELM_BIN ?? "helm";
  try {
    execFileSync(helm, ["version", "--short"], { stdio: "ignore" });
  } catch {
    t.skip("Helm is required for the chart bootstrap package proof.");
    return;
  }
  const directory = await temporaryDirectory(t, "oce-chart-bootstrap-");
  await writeBootstrapChart(directory, "0.0.0-bootstrap.123.1");
  execFileSync(helm, ["package", directory, "--destination", directory]);
  const archive = join(directory, "openclaw-enterprise-0.0.0-bootstrap.123.1.tgz");
  const metadata = execFileSync(helm, ["show", "chart", archive], { encoding: "utf8" });
  assert.match(metadata, /^name: openclaw-enterprise$/m);
  assert.match(metadata, /^version: 0\.0\.0-bootstrap\.123\.1$/m);
  assert.throws(
    () => execFileSync(helm, ["template", "oce", archive], { stdio: "pipe" }),
    (error: unknown) =>
      error instanceof Error &&
      "stderr" in error &&
      Buffer.isBuffer(error.stderr) &&
      error.stderr.toString().includes("This bootstrap marker is not a deployable"),
  );
});

test("chart push accepts a digest on stderr only after a successful exit", async (t) => {
  const directory = await temporaryDirectory(t, "oce-chart-push-stream-");
  const helm = join(directory, "helm");
  setEnvironment(t, { OCC_HELM_BIN: helm });
  const reported = `sha256:${"f".repeat(64)}`;
  // Helm writes the successful push digest to stderr, so stdout-only parsing fails.
  await writeCommand(directory, "helm", `printf 'Digest: ${reported}\\n' >&2\n`);
  assert.equal(pushChart("chart.tgz", "oci://registry.invalid/charts"), reported);
  await writeCommand(directory, "helm", `printf 'Digest: ${reported}\\n' >&2\nexit 1\n`);
  assert.throws(() => pushChart("chart.tgz", "oci://registry.invalid/charts"), {
    actual: 1,
    expected: 0,
  });
  await writeCommand(directory, "helm", `printf 'Digest: ${reported}\\n'\n`);
  assert.throws(() => pushChart("chart.tgz", "oci://registry.invalid/charts"), {
    message: /^Helm did not report the chart digest on stderr\./,
  });
});

// Release trust and GitHub metadata
test("container release requires manual execution of the trusted main workflow", () => {
  for (const context of [
    { env, repo },
    { env: { ...env, PUBLISH: "false" }, repo: { ...repo, private: true } },
  ]) {
    validateContext(context.env, context.repo);
    const contributor = `${repository}/${publishWorkflow}@refs/heads/contributor`;
    for (const [patch, guard] of [
      [{ GITHUB_EVENT_NAME: "pull_request" }, { message: /^Only manual dispatch is supported\./ }],
      [{ GITHUB_REF: "refs/tags/main" }, { message: /^Select the trusted main workflow\./ }],
      [{ GITHUB_WORKFLOW_REF: contributor }, { actual: contributor }],
      [{ GITHUB_WORKFLOW_SHA: "main" }, { operator: "match", actual: "main" }],
      [{ GITHUB_SHA: "b".repeat(40) }, { actual: "b".repeat(40), expected: sourceSha }],
      [{ SOURCE_SHA: "main" }, { message: /^A full immutable source SHA is required\./ }],
      [
        { GITHUB_REPOSITORY: "other/enterprise" },
        { message: /^Only the Enterprise repository may publish\./ },
      ],
    ] satisfies [Partial<typeof env>, Rejection][]) {
      assert.throws(() => validateContext({ ...context.env, ...patch }, context.repo), guard);
    }
    for (const [patch, actual, expected] of [
      [{ full_name: "other/enterprise" }, "other/enterprise", repository],
      [{ default_branch: "other" }, "other", "main"],
    ] satisfies [Partial<typeof repo>, string, string][]) {
      assert.throws(() => validateContext(context.env, { ...context.repo, ...patch }), {
        actual,
        expected,
      });
    }
  }
});

test("private-source container preparation requires the exact false string", () => {
  validateContext({ ...env, PUBLISH: "false" }, { ...repo, private: true });
  validateContext({ ...env, PUBLISH: "false" }, repo);
  for (const PUBLISH of ["true", undefined, "", "FALSE", "0", false]) {
    validateContext({ ...env, PUBLISH }, repo);
    assert.throws(
      () => validateContext({ ...env, PUBLISH }, { ...repo, private: true }),
      /Publication requires the public Enterprise repository/,
    );
  }
});

for (const workflow of [
  ".github/workflows/container-promote.yml",
  ".github/workflows/container-bootstrap.yml",
  ".github/workflows/container-resume.yml",
]) {
  test(`${workflow} requires public source and workflow identity even with PUBLISH false`, () => {
    const promotion = {
      ...env,
      GITHUB_WORKFLOW_REF: `${repository}/${workflow}@refs/heads/main`,
    };
    for (const PUBLISH of [undefined, "true", "false"]) {
      validateContext({ ...promotion, PUBLISH }, repo, workflow);
      assert.throws(
        () => validateContext({ ...promotion, PUBLISH }, { ...repo, private: true }, workflow),
        /Publication requires the public Enterprise repository/,
      );
    }
    assert.throws(() => validateContext({ ...env, PUBLISH: "false" }, repo, workflow), {
      actual: env.GITHUB_WORKFLOW_REF,
      expected: `${repository}/${workflow}@refs/heads/main`,
    });
  });
}

const packagePath = "orgs/openclaw/packages/container/example";
const metadataStatuses = [401, 403, 404, 429, 500];
const statusResponse = (status: number) => async () => new Response(null, { status });

function mockMetadata(t: TestContext, reply: () => Promise<Response>) {
  setEnvironment(t, { GH_TOKEN: "test-token" });
  const mock = t.mock.method(globalThis, "fetch", reply).mock;

  async function rejectStatus(status: number, lookup: () => Promise<unknown>, attempts = 1) {
    mock.resetCalls();
    mock.mockImplementation(statusResponse(status));
    await assert.rejects(lookup(), new RegExp(`\\(${status}\\)`));
    assert.equal(mock.callCount(), attempts);
  }

  return { mock, rejectStatus };
}

test("only explicit bootstrap lookups tolerate missing package metadata", async (t) => {
  // The external API supplies status codes; the real client must distinguish
  // absence from authorization failures before harmless bootstrap is permitted.
  const pkg = { name: "example", visibility: "public" };
  const success = async () => Response.json(pkg);
  const { mock, rejectStatus } = mockMetadata(t, success);
  const bootstrap = () => github(packagePath, { allowNotFound: true });
  for (const status of metadataStatuses) {
    await rejectStatus(status, () => github(packagePath));
    if (status === 404) {
      mock.resetCalls();
      mock.mockImplementation(statusResponse(status));
      assert.equal(await bootstrap(), null);
      assert.equal(mock.callCount(), 1);
    } else {
      await rejectStatus(status, bootstrap);
    }
  }
  mock.resetCalls();
  mock.mockImplementation(success);
  assert.deepEqual(await bootstrap(), pkg);
  assert.equal(mock.callCount(), 1);
});

test("container context rejects malformed repository privacy in preparation and publication", () => {
  for (const privateValue of [undefined, null, "false", "true", 0, 1, {}, []]) {
    for (const PUBLISH of ["false", "true", undefined]) {
      assert.throws(
        () => validateContext({ ...env, PUBLISH }, { ...repo, private: privateValue }),
        {
          message: /^Repository privacy must be a boolean\./,
        },
      );
    }
  }
});

test("post-marker metadata retries only 404 and remains bounded", async (t) => {
  // Accelerate only the backoff; the real client still interprets API responses.
  t.mock.method(globalThis, "setTimeout", (resolve: () => void) => queueMicrotask(resolve));
  const lookup = () => github(packagePath, { retryNotFound: true });
  const pkg = { name: "example", package_type: "container", visibility: "public" };
  const { mock, rejectStatus } = mockMetadata(t, async () => Response.json(pkg));
  mock.mockImplementationOnce(statusResponse(404));
  assert.deepEqual(await lookup(), pkg);
  assert.equal(mock.callCount(), 2);
  for (const status of metadataStatuses) {
    await rejectStatus(status, lookup, status === 404 ? 6 : 1);
  }
});

type PackageMetadata = {
  name: string;
  package_type: string;
  visibility: string | undefined;
  repository?: Partial<typeof repo> | null | undefined;
};

test("GHCR publication accepts omitted repository metadata without approval and rejects unsafe packages", async (t) => {
  setEnvironment(t, { GH_TOKEN: "test-token" });
  const image = "ghcr.io/openclaw/openclaw-enterprise-controller";
  // GHCR can omit repository even for connected packages. The real validator
  // must accept that response without consulting deployment review history.
  let pkg: PackageMetadata = {
    name: "openclaw-enterprise-controller",
    package_type: "container",
    visibility: "public",
  };
  t.mock.method(globalThis, "fetch", async (input: Parameters<typeof fetch>[0]) => {
    const path = new URL(input instanceof Request ? input.url : input).pathname;
    if (path.endsWith("/versions")) {
      return Response.json([]);
    }
    if (path.endsWith("/packages/container/openclaw-enterprise-controller")) {
      return Response.json(pkg);
    }
    throw new Error(`Unexpected metadata request: ${path}`);
  });
  await verifyGhcr(image, digest, `sha-${sourceSha}`);
  pkg.repository = null;
  await verifyGhcr(image, digest, `sha-${sourceSha}`);
  for (const [patch, guard] of [
    [{ visibility: "private" }, publicOnly],
    [{ visibility: undefined }, publicOnly],
    [{ name: "other" }, { actual: "other", expected: "openclaw-enterprise-controller" }],
    [{ repository: { ...repo, full_name: "openclaw/other" } }, linkFirst],
    [{ repository: { ...repo, private: true } }, { actual: true, expected: false }],
    [{ repository: {} }, linkFirst],
  ] satisfies [Partial<PackageMetadata>, Rejection][]) {
    const original = pkg;
    pkg = { ...pkg, ...patch };
    await assert.rejects(verifyGhcr(image, digest, `sha-${sourceSha}`), guard);
    pkg = original;
  }
  // Explicit correct repository metadata remains valid.
  pkg.repository = repo;
  await verifyGhcr(image, digest, `sha-${sourceSha}`);
});

function successfulCi() {
  // Shapes follow the Actions workflow, workflow-run, and attempt-jobs REST responses.
  const workflow = { id: 123, path: ".github/workflows/ci.yml", state: "active" };
  const run = {
    id: 456,
    workflow_id: 123,
    path: workflow.path,
    repository: repo,
    head_repository: repo,
    head_sha: sourceSha,
    head_branch: "main",
    event: "push",
    status: "completed",
    conclusion: "success",
    run_attempt: 2,
  };
  const required = {
    name: "CI Required",
    head_sha: sourceSha,
    conclusion: "success",
    status: "completed",
  };
  return { workflow, run, required };
}

test("container release requires exact successful CI identity and its aggregate job", () => {
  const { workflow, run, required } = successfulCi();
  const jobs = [required];
  type RunPatch = Omit<Partial<typeof run>, "repository" | "head_repository"> & {
    repository?: Pick<typeof repo, "full_name">;
    head_repository?: Pick<typeof repo, "full_name">;
  };
  validateCi(run, workflow, jobs, sourceSha, "456", "2");
  const pushOnly = { message: /^PR and arbitrary dispatch checks are not release evidence\./ };
  const other = { full_name: "other/enterprise" };
  for (const [patch, guard] of [
    [{ id: 999 }, { actual: "999", expected: "456" }],
    [{ workflow_id: 999 }, { message: /^CI workflow identity must match, not just its name\./ }],
    [{ path: ".github/workflows/other.yml" }, { actual: ".github/workflows/other.yml" }],
    [{ repository: other }, { actual: other.full_name, expected: repository }],
    [{ head_repository: other }, { actual: other.full_name, expected: repository }],
    [{ head_sha: "b".repeat(40) }, { message: /^CI must have tested this exact source\./ }],
    [{ head_branch: "feature" }, { actual: "feature", expected: "main" }],
    [{ event: "pull_request" }, pushOnly],
    [{ event: "workflow_dispatch" }, pushOnly],
    [{ status: "in_progress" }, { actual: "in_progress", expected: "completed" }],
    [{ conclusion: "failure" }, { message: /^The entire CI run must succeed\./ }],
    [{ run_attempt: 3 }, { actual: "3", expected: "2" }],
  ] satisfies [RunPatch, Rejection][]) {
    assert.throws(
      () => validateCi({ ...run, ...patch }, workflow, jobs, sourceSha, "456", "2"),
      guard,
    );
  }
  assert.throws(() => validateCi(run, workflow, jobs, sourceSha, "latest", "2"), {
    operator: "match",
    actual: "latest",
  });
  assert.throws(
    () =>
      validateCi({ ...run, run_attempt: "latest" }, workflow, jobs, sourceSha, "456", undefined),
    {
      operator: "match",
      actual: "latest",
    },
  );
  for (const [patch, actual, expected] of [
    [{ path: ".github/workflows/other.yml" }, ".github/workflows/other.yml", workflow.path],
    [{ state: "disabled_manually" }, "disabled_manually", "active"],
  ] satisfies [Partial<typeof workflow>, string, string][]) {
    assert.throws(() => validateCi(run, { ...workflow, ...patch }, jobs, sourceSha, "456", "2"), {
      actual,
      expected,
    });
  }
  const oneRequired = { message: /^Exactly one CI Required aggregate job is required\./ };
  for (const [invalidJobs, guard] of [
    [[], oneRequired],
    [[...jobs, ...jobs], oneRequired],
    [[{ ...required, conclusion: "skipped" }], { actual: "skipped", expected: "success" }],
    [[{ ...required, status: "in_progress" }], { actual: "in_progress", expected: "completed" }],
    [[{ ...required, head_sha: "b".repeat(40) }], { actual: "b".repeat(40), expected: sourceSha }],
  ] satisfies [typeof jobs, Rejection][]) {
    assert.throws(() => validateCi(run, workflow, invalidJobs, sourceSha, "456", "2"), guard);
  }
});

const { workflow: sourceWorkflow, run: sourceRun, required: aggregate } = successfulCi();
const sourceJob = { ...aggregate, run_id: sourceRun.id, run_attempt: sourceRun.run_attempt };
const mainRef = { ref: "refs/heads/main", object: { sha: sourceSha } };
const movedTip = { ...mainRef, object: { sha: "b".repeat(40) } };
const movedTipError =
  /Review the current main tip b{40} for Enterprise Containers\. If a full release is appropriate, Release OCE can rehearse a reviewed earlier main commit\./;
const invalidRefError = /^Could not verify the Enterprise main ref\. Check the ref in GitHub\.\n$/;
const runsPath = `actions/workflows/ci.yml/runs?branch=main&event=push&head_sha=${sourceSha}&per_page=100`;
const jobsPath = "actions/runs/456/attempts/2/jobs?per_page=100";
const inspectAttempt =
  "Inspect https://github.com/openclaw/openclaw-enterprise/actions/runs/456/attempts/2\n";
const genericRefusal = `CI does not qualify this commit. ${inspectAttempt}`;
const failedRun = { ...sourceRun, conclusion: "failure" };

for (const scenario of [
  { name: "prints the stable SHA and CI run", calls: 6 },
  {
    name: "accepts a reviewed ancestor with its own completed CI",
    publisher: true,
    initialTip: { status: "ahead" },
    tip: { status: "ahead" },
    calls: 6,
  },
  {
    name: "rejects a source removed from main after CI lookup",
    publisher: true,
    initialTip: { status: "identical" },
    tip: { status: "diverged" },
    calls: 6,
    error: "Source must remain in main history.\n",
  },
  {
    name: "identifies the current main tip before CI lookup",
    initialTip: movedTip,
    error: movedTipError,
    calls: 1,
  },
  {
    name: "refuses a moved main tip after CI lookup",
    tip: movedTip,
    error: movedTipError,
    calls: 6,
  },
  {
    name: "refuses a malformed tip without printing its value",
    initialTip: { ...mainRef, object: { sha: "untrusted text\non a second line" } },
    error: invalidRefError,
    calls: 1,
  },
  {
    name: "refuses an unexpected ref even if it reports a full SHA",
    initialTip: { ...movedTip, ref: "refs/heads/unexpected" },
    error: invalidRefError,
    calls: 1,
  },
  {
    name: "links to the active CI attempt for the reviewed source",
    initialRun: { ...sourceRun, id: 789, run_attempt: 4, status: "in_progress", conclusion: null },
    error:
      "Wait for the whole CI run to finish, even if CI Required has already passed. Watch https://github.com/openclaw/openclaw-enterprise/actions/runs/789/attempts/4 and recheck the same source.\n",
    calls: 3,
  },
  {
    name: "refuses a rerun started during lookup",
    currentRun: { ...sourceRun, run_attempt: 3, status: "in_progress", conclusion: null },
    error: /CI run or attempt changed/,
    calls: 5,
  },
  {
    name: "reports a failed workflow despite a successful CI Required job",
    initialRun: failedRun,
    currentRun: failedRun,
    error: `CI does not qualify this commit. The workflow failed. The CI Required job passed. ${inspectAttempt}`,
    calls: 5,
  },
  {
    name: "refuses a successful run with a skipped CI Required job",
    jobs: [{ ...sourceJob, conclusion: "skipped" }],
    error: `CI does not qualify this commit. The workflow passed. The CI Required job was skipped. ${inspectAttempt}`,
    calls: 5,
  },
  {
    name: "reports a missing CI Required job on a complete jobs page",
    jobs: [],
    error: `CI does not qualify this commit. The workflow passed. The CI Required job is missing. ${inspectAttempt}`,
    calls: 5,
  },
  {
    name: "links to the attempt without repeating an unknown job conclusion",
    jobs: [{ ...sourceJob, conclusion: "untrusted feedback\non a second line" }],
    error: genericRefusal,
    calls: 5,
  },
  {
    name: "withholds the diagnosis when the workflow identity changes after a failure",
    initialRun: failedRun,
    currentRun: { ...failedRun, workflow_id: 999 },
    error: genericRefusal,
    calls: 5,
  },
  {
    name: "reports cancellation without treating a cancelled job as a test failure",
    initialRun: { ...sourceRun, conclusion: "cancelled" },
    currentRun: { ...sourceRun, conclusion: "cancelled" },
    jobs: [{ ...sourceJob, conclusion: "cancelled" }],
    error: `CI does not qualify this commit. The workflow was cancelled. The CI Required job was cancelled. ${inspectAttempt}`,
    calls: 5,
  },
  {
    name: "links to the attempt without reporting a conflicting workflow conclusion",
    currentRun: failedRun,
    error: genericRefusal,
    calls: 5,
  },
  {
    name: "refuses a job from another attempt",
    jobs: [{ ...sourceJob, run_attempt: 1 }],
    error: /CI jobs do not match the completed source and attempt/,
    calls: 4,
  },
]) {
  test(`container source ${scenario.name}`, async (t) => {
    const directory = await temporaryDirectory(t, "oce-container-source-");
    const calls = join(directory, "calls");
    const jobs = scenario.jobs ?? [sourceJob];
    // The API stand-in can change either identity between the two reads.
    const mainCheck = scenario.publisher ? `compare/${sourceSha}...main` : "git/ref/heads/main";
    const replies: [string, unknown][] = [
      [mainCheck, scenario.initialTip ?? mainRef],
      ["actions/workflows/ci.yml", sourceWorkflow],
      [runsPath, { total_count: 1, workflow_runs: [scenario.initialRun ?? sourceRun] }],
      [jobsPath, { total_count: jobs.length, jobs }],
      [runsPath, { total_count: 1, workflow_runs: [scenario.currentRun ?? sourceRun] }],
      [mainCheck, scenario.tip ?? mainRef],
    ];
    const cases = replies.map(
      ([path, response], index) =>
        `${index}) expected='repos/${repository}/${path}'; response='${JSON.stringify(response)}' ;;`,
    );
    await writeCommand(
      directory,
      "gh",
      [
        "count=0",
        'if [ -f "$CALLS" ]; then read -r count < "$CALLS"; fi',
        'printf "%s\\n" "$((count + 1))" > "$CALLS"',
        'case "$count" in',
        ...cases,
        "*) exit 1 ;;",
        "esac",
        '[ "$#" -eq 6 ] && [ "$*" = "api --hostname github.com --method GET $expected" ] || exit 1',
        'printf "%s\\n" "$response"',
      ].join("\n"),
    );
    const entry = fileURLToPath(new URL("../../scripts/ci/container-source.ts", import.meta.url));
    const result = spawnSync(process.execPath, [entry, sourceSha], {
      encoding: "utf8",
      env: {
        PATH: directory,
        CALLS: calls,
        GITHUB_WORKFLOW_REF: scenario.publisher
          ? `${repository}/${imagePublishWorkflow}@refs/heads/main`
          : "",
      },
    });
    assert.equal(await readFile(calls, "utf8"), `${scenario.calls}\n`);
    assert.ifError(result.error);
    if (scenario.error) {
      assert.equal(result.status, 1);
      assert.equal(result.stdout, "");
      if (typeof scenario.error === "string") {
        assert.equal(result.stderr, scenario.error);
      } else {
        assert.match(result.stderr, scenario.error);
      }
      assert.equal(result.stderr.trimEnd().split("\n").length, 1);
    } else {
      assert.equal(result.status, 0);
      assert.equal(result.stderr, "");
      assert.deepEqual(JSON.parse(result.stdout), { source_sha: sourceSha, ci_run_id: "456" });
    }
  });
}

test("container publication requires main-only environments and public matching packages", () => {
  const environment: {
    name: string;
    can_admins_bypass: boolean | undefined;
    protection_rules: unknown[];
    deployment_branch_policy: { custom_branch_policies: boolean; protected_branches: boolean };
  } = {
    name: "container-publish",
    can_admins_bypass: false,
    protection_rules: [],
    deployment_branch_policy: { custom_branch_policies: true, protected_branches: false },
  };
  const policies = [{ name: "main", type: "branch" }];
  validateEnvironment(environment, policies);
  const branchPolicy = (patch: Partial<typeof environment.deployment_branch_policy>) => ({
    ...environment,
    deployment_branch_policy: { ...environment.deployment_branch_policy, ...patch },
  });
  const noBypass = { message: /^Disable administrator environment bypass\./ };
  for (const [changed, guard] of [
    [
      { ...environment, name: "other" },
      { actual: "other", expected: "container-publish" },
    ],
    [{ ...environment, can_admins_bypass: true }, noBypass],
    [{ ...environment, can_admins_bypass: undefined }, noBypass],
    [branchPolicy({ custom_branch_policies: false }), { actual: false, expected: true }],
    [branchPolicy({ protected_branches: true }), { actual: true, expected: false }],
  ] satisfies [typeof environment, Rejection][]) {
    assert.throws(() => validateEnvironment(changed, policies), guard);
  }
  for (const changed of [[{ name: "*", type: "branch" }], [{ name: "main", type: "tag" }]]) {
    assert.throws(() => validateEnvironment(environment, changed), {
      message: /^The publishing environment must allow only the main branch, not tags\./,
    });
  }
  const image = "ghcr.io/openclaw/openclaw-enterprise/controller";
  const pkg = {
    name: "openclaw-enterprise/controller",
    package_type: "container",
    visibility: "public",
    repository: repo,
  };
  validatePackage(pkg, image);
  // Missing linkage is allowed explicitly; reported conflicting linkage still fails.
  for (const repository of [undefined, null]) {
    const unreported = { ...pkg, repository };
    assert.throws(() => validatePackage(unreported, image), linkFirst);
    assert.equal(validatePackage(unreported, image, { allowMissingRepository: true }), false);
    assert.throws(
      () =>
        validatePackage({ ...unreported, visibility: "private" }, image, {
          allowMissingRepository: true,
        }),
      publicOnly,
    );
  }
  for (const [patch, guard] of [
    [{ visibility: "private" }, publicOnly],
    [{ repository: { ...repo, private: true } }, { actual: true, expected: false }],
    [{ repository: { full_name: "openclaw/openclaw" } }, linkFirst],
    [{ name: "other" }, { actual: "other", expected: "openclaw-enterprise/controller" }],
    [{ package_type: "npm" }, { actual: "npm", expected: "container" }],
  ] satisfies [Partial<PackageMetadata>, Rejection][]) {
    assert.throws(() => validatePackage({ ...pkg, ...patch }, image), guard);
  }
  for (const destination of [
    "",
    "ghcr.io/other/controller",
    `${image}:latest`,
    `${image}@${digest}`,
    "docker.io/openclaw/controller",
  ]) {
    assert.throws(() => ghcrPackageName(destination), {
      message:
        /^Set an explicit GHCR image in the openclaw organization, without a tag or digest\./,
    });
  }
});

test("private packages are accepted only for explicit marker bootstrap", () => {
  const image = "ghcr.io/openclaw/openclaw-enterprise-controller";
  const pkg = {
    name: "openclaw-enterprise-controller",
    package_type: "container",
    repository: repo,
  };
  for (const visibility of ["public", "private"]) {
    validatePackage({ ...pkg, visibility }, image, { allowPrivateBootstrap: true });
  }
  assert.throws(() => validatePackage({ ...pkg, visibility: "private" }, image), publicOnly);
  for (const [patch, guard] of [
    [{ visibility: "internal" }, publicOnly],
    [{ visibility: undefined }, publicOnly],
    [{ repository: { ...repo, private: true } }, { actual: true, expected: false }],
    [{ repository: { ...repo, full_name: "other/repository" } }, linkFirst],
    [{ name: "other" }, { actual: "other", expected: "openclaw-enterprise-controller" }],
  ] satisfies [Partial<PackageMetadata>, Rejection][]) {
    assert.throws(
      () =>
        validatePackage({ ...pkg, visibility: "private", ...patch }, image, {
          allowPrivateBootstrap: true,
        }),
      guard,
    );
  }
});

// OCI provenance, transport, and startup coverage
test("prepared OCI metadata cannot cross source, image, attempt, CI or base-image boundaries", () => {
  const expected = {
    sourceSha,
    workflowSha: sourceSha,
    runId: "123",
    attempt: "2",
    ciRunId: "456",
    ciAttempt: "1",
    nodeBaseImage: `docker.io/library/node:24-bookworm@${digest}`,
    image: "controller",
  };
  const metadata = {
    ...expected,
    platforms: ["linux/amd64", "linux/arm64"],
    digest,
    archiveSha256: "c".repeat(64),
  };
  validatePreparedImage(metadata, expected);
  for (const key of Object.keys(expected)) {
    assert.throws(() => validatePreparedImage({ ...metadata, [key]: "different" }, expected), {
      message: new RegExp(`^Prepared image ${key} does not match this run\\.`),
    });
  }
  for (const platforms of [["linux/amd64"], ["linux/arm64"], ["linux/amd64", "linux/amd64"]]) {
    assert.throws(() => validatePreparedImage({ ...metadata, platforms }, expected), {
      actual: platforms,
      expected: metadata.platforms,
    });
  }
  for (const field of ["digest", "archiveSha256"]) {
    assert.throws(() => validatePreparedImage({ ...metadata, [field]: "latest" }, expected), {
      operator: "match",
      actual: "latest",
    });
  }
});

type BlobIdentity = { digest: string; size: number };
type PlatformDescriptor = BlobIdentity & {
  mediaType: string;
  platform: { os: string; architecture: string; variant?: string };
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function record(value: unknown): Record<string, unknown> {
  assert.ok(isRecord(value));
  return value;
}

async function writeOciBlob(layout: string, value: object): Promise<BlobIdentity> {
  const bytes = Buffer.from(JSON.stringify(value));
  const hash = createHash("sha256").update(bytes).digest("hex");
  await writeFile(join(layout, "blobs/sha256", hash), bytes);
  return { digest: `sha256:${hash}`, size: bytes.length };
}

async function writeProjectionDocker(
  directory: string,
  image: string,
  digests: { index: string; amd64: string; arm64: string },
) {
  // Replace only Docker I/O. The real verifier parses the hashed OCI export,
  // and the real extractor parses the tar returned for the exact image path.
  const container = "9".repeat(64);
  await writeCommand(
    directory,
    "docker",
    `
import json, os, pathlib, signal, sys
root = pathlib.Path(__file__).parent
args = sys.argv[1:]
owned = root / "container-label"
platform = os.environ.get("FIXTURE_PLATFORM", "linux/arm64")
architecture = platform.split("/")[1]
children = {"linux/amd64": "${digests.amd64}", "linux/arm64": "${digests.arm64}"}
if args[:2] == ["image", "inspect"]:
    assert args[2:] in [["${image}"], ["--platform", platform, "${image}"]]
    selected = "--platform" in args
    digest = children[platform] if selected else "${digests.index}"
    print(json.dumps([{"Descriptor": {"digest": digest}, "Os": "linux", "Architecture": architecture}]))
elif args == ["image", "save", "--platform", platform, "${image}"]:
    sys.stdout.buffer.write((root / "image.tar").read_bytes())
elif args[0] == "create":
    assert args[-5:] == ["--platform", platform, "--pull=never", "${image}", "/bin/true"]
    with (root / "create.log").open("a") as log:
        log.write("create\\n")
    owned.write_text(args[args.index("--label") + 1].split("=", 1)[1])
    if os.environ.get("INTERRUPT_CREATE") == "1":
        os.kill(os.getppid(), signal.SIGTERM)
        signal.pause()
    print("${container}")
elif args == ["cp", "${container}:/opt/oce/runtime/provenance.json", "-"]:
    sys.stdout.buffer.write((root / "metadata.tar").read_bytes())
elif args[0] == "ps":
    if owned.exists():
        print("${container}")
elif args[:2] == ["container", "inspect"] and args[-1] == "${container}":
    print(owned.read_text())
elif args == ["rm", "--volumes", "${container}"]:
    owned.unlink()
else:
    sys.exit(2)
`,
    { interpreter: "python3" },
  );
}

async function writeProjectionActions(
  preload: string,
  name: string,
  selectedSource: string,
  publisherCommit: string,
) {
  // Stub GitHub transport alongside the fixture's Docker commands. The CLI
  // still verifies the sealed image and reads its executable provenance.
  await writeFile(
    preload,
    `
import assert from "node:assert/strict";
import { MessageChannel } from "node:worker_threads";
const { FIXTURE_ARTIFACT, FIXTURE_ATTEMPT, FIXTURE_PUBLISH, FIXTURE_INTERRUPT, GH_TOKEN } = process.env;
const repo = { id: 456, full_name: ${JSON.stringify(repository)}, private: false };
const workflow = { id: 345, path: process.env.FIXTURE_WORKFLOW_SHA ? ${JSON.stringify(imagePublishWorkflow)} : ${JSON.stringify(publishWorkflow)}, state: "active" };
const run = {
  id: 123, run_attempt: Number(FIXTURE_ATTEMPT ?? "1"), workflow_id: workflow.id, path: workflow.path,
  repository: repo, head_repository: repo, head_branch: "main", head_sha: process.env.FIXTURE_WORKFLOW_SHA ?? "${selectedSource}",
  event: "workflow_dispatch", status: "completed", conclusion: "success",
};
const job = { head_sha: run.head_sha, status: "completed", conclusion: "success" };
const prefix = "/repos/" + repo.full_name + "/actions";
const responses = new Map([
  [prefix + "/runs/123", run],
  [prefix + "/workflows/" + workflow.path.split("/").at(-1), workflow],
  ["/repos/" + repo.full_name + "/compare/${selectedSource}...${publisherCommit}", { status: "ahead" }],
  [prefix + "/runs/123/attempts/1/jobs?per_page=100&page=1", { jobs: [
    { ...job, name: "Publish exact OCI digests to public GHCR", conclusion: FIXTURE_PUBLISH ?? job.conclusion },
    ...(process.env.FIXTURE_AMBIGUOUS_PUBLISH ? [{ ...job, name: "Publish exact OCI digests to public GHCR / Publish exact OCI digests to public GHCR" }] : []),
    { ...job, name: "prepare / Smoke runtime (amd64)", started_at: "2026-11-14T10:00:00Z", completed_at: "2026-11-14T10:40:00Z" },
  ] }],
  [prefix + "/runs/123/artifacts?name=${name}&per_page=100&page=1", { artifacts: JSON.parse(FIXTURE_ARTIFACT) }],
]);
globalThis.fetch = async (url, options) => {
  const { origin, pathname, search } = new URL(url);
  assert.equal(origin, "https://api.github.com");
  assert.equal(options.headers.Authorization, "Bearer " + GH_TOKEN);
  if (FIXTURE_INTERRUPT === "1" && pathname.endsWith("/artifacts")) {
    const { port1, port2 } = new MessageChannel();
    port1.ref();
    return new Promise((_, reject) => {
      options.signal.addEventListener("abort", () => {
        port1.close();
        port2.close();
        reject(options.signal.reason);
      }, { once: true });
      process.kill(process.pid, "SIGTERM");
    });
  }
  return responses.has(pathname + search)
    ? Response.json(responses.get(pathname + search))
    : new Response(null, { status: 404 });
};
`,
  );
}

test("offline download client projection binds image metadata to the selected publication platform", async (t) => {
  const directory = await temporaryDirectory(t, "oce-runtime-download-projection-");
  await mkdir(join(directory, "blobs/sha256"), { recursive: true });
  const selectedPath = "/opt/tools/bin/example";
  const selectionFile = "deploy/runtime/additional-download-clients.json";
  await mkdir(join(directory, "deploy/runtime"), { recursive: true });
  const selectionPath = join(directory, selectionFile);
  await writeFile(selectionPath, JSON.stringify([selectedPath]));
  const { commit } = initFixtureGit(directory);
  const selectedSource = commit("Select the runtime clients", selectionFile);
  // Give the publisher and the dirty checkout distinct selections. Only the
  // reviewed source commit should match the provenance in the published image.
  await writeFile(selectionPath, JSON.stringify(["/opt/tools/bin/publisher"]));
  const publisherCommit = commit("Later publisher", selectionFile);
  await writeFile(selectionPath, JSON.stringify(["/opt/tools/bin/unreviewed"]));
  const nodeBaseImage = `docker.io/library/node:24.22.1@sha256:${"a".repeat(64)}`;
  const platformRecords = await Promise.all(
    (["amd64", "arm64"] as const).map(async (architecture) => {
      const config = await writeOciBlob(directory, {
        os: "linux",
        architecture,
        config: { Labels: { "org.opencontainers.image.revision": selectedSource } },
        rootfs: { type: "layers", diff_ids: [] },
      });
      const mediaType = "application/vnd.oci.image.manifest.v1+json";
      const manifest = await writeOciBlob(directory, {
        schemaVersion: 2,
        mediaType,
        config: { ...config, mediaType: "application/vnd.oci.image.config.v1+json" },
        layers: [],
      });
      return {
        manifest: { ...manifest, mediaType, platform: { os: "linux", architecture } },
        seal: {
          platform: `linux/${architecture}`,
          digest: manifest.digest,
          configDigest: config.digest,
        },
      };
    }),
  );
  const index = await writeOciBlob(directory, {
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.index.v1+json",
    manifests: platformRecords.map(({ manifest }) => manifest),
  });
  const platformDigests = platformRecords.map(({ seal }) => seal);
  const [amd64, arm64] = platformDigests;
  assert.ok(amd64 && arm64);
  const image = `${runtimeReceipt.destination}@${index.digest}`;
  const publication = {
    sourceSha: selectedSource,
    workflowSha: selectedSource,
    tag: `sha-${selectedSource}`,
    nodeBaseImage,
    platforms: platformDigests.map((row) => row.platform),
    archiveSha256: "f".repeat(64),
  };
  const controller = { ...controllerReceipt, ...publication };
  const runtime = { ...runtimeReceipt, ...publication, digest: index.digest, platformDigests };
  const receipt = [controller, runtime];
  const receiptPath = join(directory, "publication.json");
  const metadataPath = join(directory, "provenance.json");
  const metadataTar = join(directory, "metadata.tar");
  const imageTar = join(directory, "image.tar");
  execFileSync("tar", ["-cf", imageTar, "-C", directory, "blobs"]);
  const apt = { resolvedBinary: "/usr/lib/apt/methods/http", binarySha256: "3".repeat(64) };
  const downloadClients = {
    [selectedPath]: { resolvedBinary: selectedPath, binarySha256: "6".repeat(64) },
    "/usr/bin/curl": { resolvedBinary: "/usr/bin/curl", binarySha256: "2".repeat(64) },
    "/usr/lib/apt/methods/http": apt,
    "/usr/lib/apt/methods/https": apt,
    "/usr/local/bin/node": { resolvedBinary: "/usr/local/bin/node", binarySha256: "4".repeat(64) },
  };
  async function archiveMetadata(clients: Record<string, typeof apt>, architecture = "arm64") {
    await writeFile(
      metadataPath,
      JSON.stringify({ platform: "linux", architecture, downloadClients: clients }),
    );
    execFileSync("tar", ["--format=ustar", "-cf", metadataTar, "-C", directory, "provenance.json"]);
  }
  await writeFile(receiptPath, JSON.stringify(receipt));
  await archiveMetadata(downloadClients);
  const extractLog = join(directory, "create.log");
  await writeProjectionDocker(directory, image, {
    index: index.digest,
    amd64: amd64.digest,
    arm64: arm64.digest,
  });
  const project = (extraEnv: NodeJS.ProcessEnv = {}, nativePreload?: string) =>
    spawnSync(
      process.execPath,
      [
        ...(nativePreload ? ["--import", nativePreload] : []),
        fileURLToPath(
          new URL("../../scripts/ci/runtime-download-client-projection.ts", import.meta.url),
        ),
        receiptPath,
        ...(nativePreload ? [amd64.platform, "--native-selection"] : [arm64.platform]),
      ],
      {
        encoding: "utf8",
        timeout: 15_000,
        cwd: directory,
        env: {
          ...process.env,
          PATH: commandPath(directory),
          SOURCE_SHA: selectedSource,
          PUBLICATION_RUN_ID: "123",
          PUBLICATION_ATTEMPT: "1",
          NODE_BASE_IMAGE: nodeBaseImage,
          GHCR_RUNTIME_IMAGE: runtimeReceipt.destination,
          ...extraEnv,
        },
      },
    );
  function assertRefused(result: ReturnType<typeof project>, diagnostic: RegExp) {
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, diagnostic);
  }
  const projected = project();
  assert.equal(projected.status, 0, projected.stderr);
  assert.deepEqual(JSON.parse(projected.stdout), {
    sourceImage: image,
    platformImage: `${runtimeReceipt.destination}@${arm64.digest}`,
    platform: arm64.platform,
    downloadClients,
  });

  // An incorrect platform seal must fail before a container can be created.
  const mismatchedSeal = [
    controller,
    { ...runtime, platformDigests: [amd64, { ...arm64, configDigest: digest }] },
  ];
  await writeFile(receiptPath, JSON.stringify(mismatchedSeal));
  assertRefused(project(), /differs from the publication platform seal/);
  assert.equal(await readFile(extractLog, "utf8"), "create\n");

  await writeFile(receiptPath, JSON.stringify(receipt));
  // Valid provenance in the first member must not admit an unexpected second member.
  execFileSync("tar", [
    "--format=ustar",
    "-cf",
    metadataTar,
    "-C",
    directory,
    "provenance.json",
    selectionFile,
  ]);
  assertRefused(project(), /Image file archive contains nonzero padding or additional data/);
  await assert.rejects(readFile(join(directory, "container-label")), { code: "ENOENT" });

  const { [selectedPath]: selectedClient, ...remainingClients } = downloadClients;
  for (const [clients, diagnostic] of [
    [
      {
        ...downloadClients,
        "/usr/lib/apt/methods/https": { ...apt, binarySha256: "5".repeat(64) },
      },
      /Executable aliases disagree/,
    ],
    [
      { ...remainingClients, "/opt/tools/bin/unreviewed": selectedClient },
      /Missing runtime download client provenance/,
    ],
    [
      {
        ...downloadClients,
        [selectedPath]: { ...selectedClient, resolvedBinary: "/usr/local/bin/node" },
      },
      /resolves to an unexpected path/,
    ],
  ] as const) {
    await archiveMetadata(clients);
    assertRefused(project(), diagnostic);
  }

  // Simulate Docker creating the resource while the CLI loses its create reply.
  // Shutdown must reconcile the owned container before exiting without a projection.
  const interrupted = project({ INTERRUPT_CREATE: "1" });
  assert.equal(interrupted.status, 143, interrupted.stderr);
  assert.equal(interrupted.stdout, "");
  await assert.rejects(readFile(join(directory, "container-label")), { code: "ENOENT" });

  await t.test(
    "optional native selection joins the protected smoke ZIP to the publication",
    async () => {
      await archiveMetadata(downloadClients, "x64");
      const preload = join(directory, "actions.mjs");
      const name = "platform-runtime-amd64-123-1";
      const zipDigest = "8".repeat(64);
      const actions = {
        id: 234,
        name,
        expired: false,
        digest: `sha256:${zipDigest}`,
        created_at: "2026-11-14T10:30:00Z",
        workflow_run: {
          id: 123,
          repository_id: 456,
          head_repository_id: 456,
          head_branch: "main",
          head_sha: selectedSource,
        },
      };
      await writeProjectionActions(preload, name, selectedSource, publisherCommit);
      const select = (
        artifacts: readonly Record<string, unknown>[],
        extraEnv: NodeJS.ProcessEnv = {},
      ) =>
        project(
          {
            FIXTURE_PLATFORM: amd64.platform,
            FIXTURE_ARTIFACT: JSON.stringify(artifacts),
            GH_TOKEN: "synthetic-actions-read-token",
            ...extraEnv,
          },
          preload,
        );
      const expected = {
        sourceImage: image,
        platformImage: `${runtimeReceipt.destination}@${amd64.digest}`,
        configDigest: amd64.configDigest,
        archive: "platform.zip",
        archiveSha256: zipDigest,
        artifactId: "234",
        artifactName: name,
        sourceSha: selectedSource,
        workflowSha: selectedSource,
        runId: "123",
        attempt: "1",
        ciRunId: "456",
        ciAttempt: "1",
        nodeBaseImage,
      };
      const historicalReceipt = receipt.map((image) => ({
        ...image,
        workflowSha: publisherCommit,
      }));
      await writeFile(receiptPath, JSON.stringify(historicalReceipt));
      const historicalArtifact = {
        ...actions,
        workflow_run: { ...actions.workflow_run, head_sha: publisherCommit },
      };
      const historical = select([historicalArtifact], { FIXTURE_WORKFLOW_SHA: publisherCommit });
      assert.equal(historical.status, 0, historical.stderr);
      assert.deepEqual(JSON.parse(historical.stdout), {
        ...expected,
        workflowSha: publisherCommit,
      });
      await writeFile(receiptPath, JSON.stringify(receipt));
      const admitted = select([actions]);
      assert.deepEqual([admitted.status, admitted.stderr], [0, ""]);
      assert.deepEqual(JSON.parse(admitted.stdout), expected);
      const cases = [
        [[], /exactly one Actions artifact/, {}],
        [[{ ...actions, name: "container-runtime-123-1" }], /exactly one Actions artifact/, {}],
        [[actions, { ...actions, id: 235 }], /exactly one Actions artifact/, {}],
        [[{ ...actions, expired: true }], /unexpired native runtime artifact/, {}],
        [[{ ...actions, digest: undefined }], /GitHub Actions ZIP digest/, {}],
        [
          [{ ...actions, workflow_run: { ...actions.workflow_run, id: 124 } }],
          /unbound to the original publication run/,
          {},
        ],
        [
          [{ ...actions, created_at: "2026-11-14T09:30:00Z" }],
          /not uploaded during the selected smoke job/,
          {},
        ],
        [[actions], /image publication job must succeed/, { FIXTURE_PUBLISH: "skipped" }],
        [[actions], /Require the exact image publication job/, { FIXTURE_AMBIGUOUS_PUBLISH: "1" }],
        [[actions], /'2' !== '1'/, { FIXTURE_ATTEMPT: "2" }],
      ] as const;
      for (const [artifacts, diagnostic, extraEnv] of cases) {
        assertRefused(select(artifacts, extraEnv), diagnostic);
      }
      const interrupted = select([actions], { FIXTURE_INTERRUPT: "1" });
      assert.deepEqual([interrupted.status, interrupted.stdout], [143, ""], interrupted.stderr);
      assert.match(interrupted.stderr, /Interrupted by SIGTERM/);
      await writeFile(
        receiptPath,
        JSON.stringify({
          schemaVersion: 1,
          images: receipt,
          preparation: { artifacts: [] },
          publication: { runId: "125", attempt: "1" },
        }),
      );
      assertRefused(select([actions]), /authenticated direct publication receipt/);
    },
  );
});

function scratchConfig(architecture: string) {
  return {
    architecture,
    os: "linux",
    config: {},
    rootfs: { type: "layers", diff_ids: [] },
  };
}

function scratchManifest(config: BlobIdentity) {
  return {
    schemaVersion: 2,
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config },
    layers: [],
  };
}

test("OCI archive validation binds both platforms to their real manifest and config blobs", async (t) => {
  const directory = await temporaryDirectory(t, "enterprise-oci-platforms-");
  await mkdir(join(directory, "blobs/sha256"), { recursive: true });
  const blob = (value: object) => writeOciBlob(directory, value);
  // These are actual OCI scratch-image configs/manifests in a tar archive.
  // No replacement tar, Docker, or registry implementation decides the outcome.
  async function writePlatform(architecture: Architecture) {
    const config = await blob(scratchConfig(architecture));
    const manifest = await blob(scratchManifest(config));
    const descriptor: PlatformDescriptor = {
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      ...manifest,
      platform: { os: "linux", architecture },
    };
    return { descriptor, configDigest: config.digest };
  }
  const amd64 = await writePlatform("amd64");
  const arm64 = await writePlatform("arm64");
  const manifests = [amd64.descriptor, arm64.descriptor];
  async function archive(
    entries: PlatformDescriptor[],
  ): Promise<[path: string, indexDigest: string]> {
    const index = {
      schemaVersion: 2,
      mediaType: "application/vnd.oci.image.index.v1+json",
      manifests: entries,
    };
    const descriptor = await blob(index);
    await writeFile(
      join(directory, "index.json"),
      JSON.stringify({
        ...index,
        manifests: [{ mediaType: index.mediaType, ...descriptor }],
      }),
    );
    await writeFile(join(directory, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}');
    const path = join(directory, "image.tar");
    execFileSync("tar", ["-cf", path, "-C", directory, "blobs", "index.json", "oci-layout"]);
    return [path, descriptor.digest];
  }
  assert.deepEqual(
    readArchivePlatforms(...(await archive([...manifests].reverse()))),
    [amd64, arm64].map(({ descriptor, configDigest }) => ({
      platform: `linux/${descriptor.platform.architecture}`,
      digest: descriptor.digest,
      configDigest,
    })),
  );
  const both = ["linux/amd64", "linux/arm64"];
  const withArm64 = (patch: Partial<PlatformDescriptor>) => [
    amd64.descriptor,
    { ...arm64.descriptor, ...patch },
  ];
  for (const [invalid, guard] of [
    [[amd64.descriptor], { actual: ["linux/amd64"], expected: both }],
    [[arm64.descriptor], { actual: ["linux/arm64"], expected: both }],
    [
      [amd64.descriptor, amd64.descriptor],
      { actual: ["linux/amd64", "linux/amd64"], expected: both },
    ],
    [
      withArm64({ platform: { os: "linux", architecture: "s390x" } }),
      { message: /^Unexpected image platform: linux\/s390x/ },
    ],
    // The descriptor claims amd64 for the arm64 manifest; its config blob decides.
    [
      withArm64({ platform: { os: "linux", architecture: "amd64" } }),
      { message: /^Config platform mismatch\./ },
    ],
    [
      withArm64({ platform: { os: "linux", architecture: "arm64", variant: "v9" } }),
      { message: /^Unsupported platform variant\./ },
    ],
    [
      withArm64({ mediaType: "application/vnd.docker.distribution.manifest.v2+json" }),
      { actual: "application/vnd.docker.distribution.manifest.v2+json" },
    ],
    [withArm64({ digest: "sha256:arm64" }), { operator: "match", actual: "sha256:arm64" }],
  ] satisfies [PlatformDescriptor[], Rejection][]) {
    const input = await archive(invalid);
    assert.throws(() => readArchivePlatforms(...input), guard);
  }
  // Replacing an architecture's blob without updating its digest must fail, even when the
  // replacement is a valid config for the same platform.
  const replacement = JSON.stringify({ architecture: "arm64", os: "linux", replaced: true });
  await writeFile(join(directory, "blobs/sha256", arm64.configDigest.slice(7)), replacement);
  const corrupt = await archive(manifests);
  assert.throws(() => readArchivePlatforms(...corrupt), {
    actual: `sha256:${createHash("sha256").update(replacement).digest("hex")}`,
    expected: arm64.configDigest,
  });
});

test("metadata GET transport retries are bounded, diagnostic and do not retry denials", async (t) => {
  t.mock.method(globalThis, "setTimeout", (resolve: () => void) => queueMicrotask(resolve));
  const lookup = () => github(packagePath);
  const fail = async () => {
    throw new TypeError("fetch failed with a secret diagnostic");
  };
  // Headers arrived, but consuming the response body must retry the GET.
  const interrupted = async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.error(new Error("body interrupted"));
        },
      }),
    );
  const { mock, rejectStatus } = mockMetadata(t, async () =>
    Response.json({ visibility: "public" }),
  );
  mock.mockImplementationOnce(fail, 0);
  mock.mockImplementationOnce(interrupted, 1);
  assert.deepEqual(await lookup(), { visibility: "public" });
  assert.equal(mock.callCount(), 3);
  mock.resetCalls();
  mock.mockImplementation(fail);
  await assert.rejects(lookup(), {
    message: `GitHub GET ${packagePath} transport failed after 3 attempts.`,
  });
  assert.equal(mock.callCount(), 3);
  for (const status of metadataStatuses) {
    await rejectStatus(status, lookup);
  }
});

const architectures = ["amd64", "arm64"] as const;
type Architecture = (typeof architectures)[number];
const exportFaults = [
  ["platform", /Exported platform configuration mismatch/],
  ["output-digest", /Build output digest mismatch/],
  ["layer", /OCI blob digest mismatch/],
  ["layer-size", /OCI blob size mismatch/],
  ["source", /Platform receipt sourceSha mismatch/],
  ["attempt", /Platform receipt attempt mismatch/],
  ["image", /Platform receipt image mismatch/],
  ["emulated", /Platform must pass smoke on its native runner/],
] as const;
type ExportFault = (typeof exportFaults)[number][0];

test("native platform exports verify offline and assemble into a digest-bound archive", async (t) => {
  const directory = await temporaryDirectory(t, "container-platform-assembly-");
  const layerContents = {
    shared: { content: "retained layer bytes" },
    amd64: { content: "amd64 layer bytes" },
    arm64: { content: "arm64 layer bytes" },
  };
  async function prepare(name: string, fault?: ExportFault, created = "2026-09-25T07:23:02Z") {
    const output = join(directory, name);
    const env = {
      ...process.env,
      GITHUB_WORKFLOW_REF: `${repository}/${publishWorkflow}@refs/heads/main`,
      GITHUB_OUTPUT: join(output, "outputs"),
      IMAGE: "runtime",
      SOURCE_SHA: sourceSha,
      GITHUB_WORKFLOW_SHA: sourceSha,
      GITHUB_RUN_ID: "123",
      GITHUB_RUN_ATTEMPT: "1",
      CI_RUN_ID: "456",
      CI_ATTEMPT: "1",
      NODE_BASE_IMAGE: `docker.io/library/node:24@sha256:${"c".repeat(64)}`,
    } satisfies NodeJS.ProcessEnv;
    async function writePlatform(arch: Architecture) {
      const layout = join(output, arch);
      await mkdir(join(layout, "blobs/sha256"), { recursive: true });
      await writeFile(join(layout, "oci-layout"), '{"imageLayoutVersion":"1.0.0"}');
      const blob = async (value: object, mediaType: string) => ({
        ...(await writeOciBlob(layout, value)),
        mediaType,
      });
      const config = await blob(
        { os: "linux", architecture: fault === "platform" ? "amd64" : arch },
        "application/vnd.oci.image.config.v1+json",
      );
      const layerType = "application/vnd.oci.image.layer.v1.tar";
      const sharedLayer = await blob(layerContents.shared, layerType);
      const platformLayer = await blob(layerContents[arch], layerType);
      const manifest = await blob(
        {
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          config,
          layers: [sharedLayer, platformLayer],
        },
        "application/vnd.oci.image.manifest.v1+json",
      );

      // BuildKit may export a manifest directly or wrap it in a one-platform index.
      const platformDescriptor = {
        ...manifest,
        annotations: {
          "org.opencontainers.image.created": created,
          "org.opencontainers.image.ref.name": "latest",
        },
      };
      const descriptor =
        arch === "amd64"
          ? platformDescriptor
          : await blob(
              {
                schemaVersion: 2,
                mediaType: "application/vnd.oci.image.index.v1+json",
                manifests: [platformDescriptor],
              },
              "application/vnd.oci.image.index.v1+json",
            );
      await writeFile(
        join(layout, "index.json"),
        JSON.stringify({ schemaVersion: 2, manifests: [descriptor] }),
      );
      await writeFile(
        join(layout, "platform.json"),
        JSON.stringify({
          sourceSha: fault === "source" ? "b".repeat(40) : sourceSha,
          workflowSha: sourceSha,
          runId: "123",
          attempt: fault === "attempt" ? "2" : "1",
          ciRunId: "456",
          ciAttempt: "1",
          nodeBaseImage: `docker.io/library/node:24@sha256:${"c".repeat(64)}`,
          image: fault === "image" ? "controller" : "runtime",
          platforms: ["linux/amd64", "linux/arm64"],
          platform: `linux/${arch}`,
          native: fault === "emulated" ? undefined : true,
          digest: fault === "output-digest" ? `sha256:${"a".repeat(64)}` : descriptor.digest,
        }),
      );
      if ((fault === "layer" || fault === "layer-size") && arch === "arm64") {
        await writeFile(
          join(layout, "blobs/sha256", sharedLayer.digest.slice(7)),
          fault === "layer-size" ? "short" : Buffer.alloc(sharedLayer.size),
        );
      }
      return {
        rootDigest: descriptor.digest,
        expected: {
          platform: `linux/${arch}`,
          digest: manifest.digest,
          configDigest: config.digest,
        },
      };
    }
    const platforms = { amd64: await writePlatform("amd64"), arm64: await writePlatform("arm64") };
    return { output, env, platforms };
  }
  function runRelease(command: string, path: string, env: NodeJS.ProcessEnv) {
    return execFileSync(process.execPath, ["scripts/ci/container-release.ts", command, path], {
      env,
      encoding: "utf8",
      stdio: "pipe",
    });
  }
  function assemble(input: Awaited<ReturnType<typeof prepare>>) {
    return runRelease("assemble", input.output, input.env);
  }
  // Build handoff retains bytes and provenance but cannot qualify an image before native smoke.
  const untested = await prepare("untested");
  function buildCommand(
    command: "record-build" | "verify-build",
    arch: Architecture,
    overrides: NodeJS.ProcessEnv = {},
  ) {
    return runRelease(command, join(untested.output, arch), {
      ...untested.env,
      PLATFORM: `linux/${arch}`,
      IMAGE_DIGEST: command === "record-build" ? untested.platforms[arch].rootDigest : undefined,
      ...overrides,
    });
  }
  for (const arch of architectures) {
    await unlink(join(untested.output, arch, "platform.json"));
    buildCommand("record-build", arch);
    const buildPath = join(untested.output, arch, "build.json");
    const originalBuild = await readFile(buildPath, "utf8");
    const build = record(JSON.parse(originalBuild));
    assert.equal(build.native, false);
    buildCommand("verify-build", arch);
    await assert.rejects(readFile(join(untested.output, arch, "platform.json")), {
      code: "ENOENT",
    });
    for (const overrides of [
      { SOURCE_SHA: "d".repeat(40) },
      { GITHUB_WORKFLOW_SHA: "e".repeat(40) },
      { GITHUB_RUN_ID: "124" },
      { GITHUB_RUN_ATTEMPT: "2" },
      { CI_RUN_ID: "457" },
      { CI_ATTEMPT: "2" },
      { NODE_BASE_IMAGE: `node@sha256:${"d".repeat(64)}` },
      { PLATFORM: arch === "amd64" ? "linux/arm64" : "linux/amd64" },
    ]) {
      assert.throws(() => buildCommand("verify-build", arch, overrides), /mismatch/);
    }
    await writeFile(buildPath, JSON.stringify({ ...build, native: true }));
    assert.throws(() => buildCommand("verify-build", arch), /Untested builds/);
    await writeFile(buildPath, originalBuild);
    const rootPath = join(
      untested.output,
      arch,
      "blobs/sha256",
      untested.platforms[arch].rootDigest.slice(7),
    );
    const originalRoot = await readFile(rootPath);
    await writeFile(rootPath, Buffer.alloc(originalRoot.length));
    assert.throws(() => buildCommand("verify-build", arch), /blob digest mismatch/);
    await writeFile(rootPath, originalRoot);
    await writeFile(join(untested.output, arch, "platform.json"), "{}");
    assert.throws(() => buildCommand("verify-build", arch), /must not contain platform.json/);
    await unlink(join(untested.output, arch, "platform.json"));
  }
  assert.throws(() => assemble(untested), /platform.json/);
  const valid = await prepare("valid");
  function verify(arch: Architecture, overrides: NodeJS.ProcessEnv = {}): unknown {
    const { expected, rootDigest } = valid.platforms[arch];
    return JSON.parse(
      runRelease("verify-platform", join(valid.output, arch), {
        ...valid.env,
        PLATFORM: expected.platform,
        IMAGE_DIGEST: rootDigest,
        ...overrides,
      }),
    );
  }
  const snapshot = () => execFileSync("tar", ["-cf", "-", "-C", valid.output, "amd64", "arm64"]);
  execFileSync("chmod", ["-R", "a-w", valid.output]);
  try {
    const before = snapshot();
    for (const arch of architectures) {
      const {
        expected: { platform, digest, configDigest },
        rootDigest,
      } = valid.platforms[arch];
      assert.deepEqual(verify(arch), {
        platform,
        rootDigest,
        manifestDigest: digest,
        configDigest,
      });
    }
    for (const overrides of [
      { GITHUB_RUN_ID: "124" },
      { GITHUB_RUN_ATTEMPT: "2" },
      { SOURCE_SHA: "d".repeat(40) },
      { GITHUB_WORKFLOW_SHA: "e".repeat(40) },
      { IMAGE: "controller" },
      { PLATFORM: "linux/arm64" },
      { IMAGE_DIGEST: valid.platforms.arm64.rootDigest },
    ]) {
      assert.throws(() => verify("amd64", overrides), /mismatch/);
    }
    assert.throws(() => verify("amd64", { PLATFORM: "linux/s390x" }), /Expected linux/);
    assert.throws(() => verify("amd64", { IMAGE_DIGEST: undefined }), /native build output digest/);
    assert.deepEqual(snapshot(), before);
  } finally {
    execFileSync("chmod", ["-R", "u+w", valid.output]);
  }
  const manual = { CI_RUN_ID: "", CI_ATTEMPT: "" };
  const receiptPath = join(valid.output, "amd64/platform.json");
  const original = await readFile(receiptPath, "utf8");
  const receipt = record(JSON.parse(original));
  await writeFile(receiptPath, JSON.stringify({ ...receipt, ciRunId: "", ciAttempt: "" }));
  verify("amd64", manual);
  assert.throws(() => verify("amd64", { ...manual, CI_ATTEMPT: "1" }), /Expected a CI run ID/);
  await writeFile(
    receiptPath,
    JSON.stringify({ ...receipt, ciRunId: undefined, ciAttempt: undefined }),
  );
  assert.throws(() => verify("amd64", manual), /receipt ciRunId mismatch/);
  assert.throws(
    () => verify("amd64", { CI_RUN_ID: undefined, CI_ATTEMPT: undefined }),
    /Expected a CI run ID/,
  );
  // Release OCE can smoke an older source in a newer trusted workflow. Its
  // receipt binds both commits and cannot borrow standalone push CI evidence.
  const release = {
    GITHUB_WORKFLOW_REF: `${repository}/${releaseWorkflow}@refs/heads/main`,
    GITHUB_WORKFLOW_SHA: "e".repeat(40),
    CI_RUN_ID: undefined,
    CI_ATTEMPT: undefined,
  };
  const unified = {
    ...receipt,
    workflowSha: release.GITHUB_WORKFLOW_SHA,
    ciRunId: undefined,
    ciAttempt: undefined,
  };
  await writeFile(receiptPath, JSON.stringify(unified));
  verify("amd64", release);
  await writeFile(receiptPath, JSON.stringify({ ...unified, ciRunId: "456", ciAttempt: "1" }));
  assert.throws(() => verify("amd64", release), /does not use push CI receipts/);
  await writeFile(receiptPath, original);
  for (const entry of ["oci-layout", "blobs/sha256"]) {
    const path = join(valid.output, "amd64", entry);
    const outside = join(valid.output, "outside");
    await rename(path, outside);
    await symlink(outside, path);
    assert.throws(() => verify("amd64"), /Expected (a regular OCI file|an OCI layout directory)/);
    await unlink(path);
    await rename(outside, path);
  }
  assemble(valid);
  const digest = (await readFile(valid.env.GITHUB_OUTPUT, "utf8")).trim().slice("digest=".length);
  runRelease("seal", valid.output, { ...valid.env, IMAGE_DIGEST: digest });
  const sealed = record(JSON.parse(await readFile(join(valid.output, "metadata.json"), "utf8")));
  assert.deepEqual(
    sealed.platformDigests,
    architectures.map((arch) => valid.platforms[arch].expected),
  );
  assert.equal(sealed.digest, digest);
  const readBlob = (hash: string) =>
    execFileSync("tar", ["-xOf", join(valid.output, "image.tar"), `blobs/sha256/${hash}`]);
  // The seal checks manifests and configs. Read the shared layer and each platform's
  // own layer from the archive to prove their bytes survived removal of the source layouts.
  for (const layer of Object.values(layerContents)) {
    const bytes = Buffer.from(JSON.stringify(layer));
    const hash = createHash("sha256").update(bytes).digest("hex");
    assert.deepEqual(readBlob(hash), bytes);
  }
  const index = record(JSON.parse(readBlob(digest.slice(7)).toString("utf8")));
  assert.ok(Array.isArray(index.manifests));
  assert.deepEqual(
    index.manifests.map((descriptor: unknown) => Object.keys(record(descriptor))),
    [
      ["mediaType", "digest", "size", "platform"],
      ["mediaType", "digest", "size", "platform"],
    ],
  );
  const repeated = await prepare("repeated", undefined, "2026-09-25T07:39:43Z");
  assemble(repeated);
  const repeatedDigest = (await readFile(repeated.env.GITHUB_OUTPUT, "utf8"))
    .trim()
    .slice("digest=".length);
  assert.equal(repeatedDigest, digest);
  for (const path of ["amd64", "arm64", "combined"]) {
    await assert.rejects(readFile(join(valid.output, path, "index.json")), { code: "ENOENT" });
  }
  for (const [fault, diagnostic] of exportFaults) {
    const invalid = await prepare(fault, fault);
    assert.throws(() => assemble(invalid), diagnostic);
    await assert.rejects(readFile(invalid.env.GITHUB_OUTPUT), { code: "ENOENT" });
  }
});

test("the runtime release smoke runs every Image Runtime Startup file", () => {
  const manifest = record(
    loadTestSuites(fileURLToPath(new URL("../../scripts/ci/test-suites.json", import.meta.url))),
  );
  const lanes = Object.entries(record(manifest.lanes)).map(([name, lane]) => {
    const { files } = record(lane);
    assert.ok(Array.isArray(files), `Expected files in ${name}.`);
    const paths = files.map((file: unknown) => {
      const { path } = record(file);
      assert.ok(typeof path === "string", `Expected a file path in ${name}.`);
      return path;
    });
    return { name, paths };
  });
  // Find runtime image files by path in every lane, so a file under a lane with any name
  // cannot drop out of the smoke silently.
  const runtimeImageFiles = [
    ...new Set(
      lanes.flatMap(({ paths }) =>
        paths.filter((path) => path.startsWith("tests/integration/runtime-image-")),
      ),
    ),
  ];
  // Runtime image files the release smoke does not run, why, and the lane that holds them
  // (null: any lane).
  const notInSmoke = {
    // Drives the image helpers against a stand-in docker binary; it needs no image.
    "tests/integration/runtime-image-failure-output.test.ts": null,
    // Model probe files: the release smoke has never run them. The contention case runs
    // in Image Runtime Startup 3 and the outcomes in Image Runtime Startup 2.
    "tests/integration/runtime-image-model-probe.test.ts": "images-runtime-startup-3",
    "tests/integration/runtime-image-model-probe-outcomes.test.ts": "images-runtime-startup-2",
  };
  for (const [path, lane] of Object.entries(notInSmoke)) {
    const holders = lanes.filter(({ paths }) => paths.includes(path)).map(({ name }) => name);
    assert.ok(
      lane === null ? holders.length > 0 : holders.includes(lane),
      `${path} is no longer in ${lane ?? "a lane"}; review whether the release smoke should run it.`,
    );
  }
  // Keep the non-prefixed inventory independent so simultaneous omission from
  // the production smoke list and the startup lanes still fails.
  const nonPrefixedSmokeFiles = [
    "tests/helpers/workspace-gateway-relay-container.test.ts",
    "tests/integration/codex-plugin-stdio-real.test.ts",
    // Its OpenShell initializer case executes the pinned native workspace initializer.
    "tests/integration/sandbox-driver-startup.test.ts",
    "tests/integration/sandbox-driver-workspace-admission.test.ts",
    "tests/integration/sandbox-driver-startup-validation.test.ts",
    "tests/integration/sandbox-driver-installation-configuration.test.ts",
    "tests/integration/sandbox-driver-ipv6-endpoints.test.ts",
    "tests/integration/sandbox-driver-codex-app-server.test.ts",
    "tests/integration/workspace-files-native.test.ts",
  ];
  assert.deepEqual(
    [...runtimeImageSmokeTests].sort(),
    [
      ...runtimeImageFiles.filter((path) => !Object.hasOwn(notInSmoke, path)),
      ...nonPrefixedSmokeFiles,
    ].sort(),
    "Keep the release smoke list equal to the runtime image files; drop a notInSmoke entry once the smoke runs it.",
  );

  // Second check, by lane name: every Image Runtime Startup part, and every file in them.
  const startupLanes = lanes.filter(({ name }) => /^images-runtime-startup(?:-\d+)?$/.test(name));
  assert.deepEqual(startupLanes.map(({ name }) => name).sort(), [
    "images-runtime-startup",
    "images-runtime-startup-2",
    "images-runtime-startup-3",
  ]);
  const laneFiles = startupLanes.flatMap(({ paths }) => paths);
  assert.deepEqual(
    [...runtimeImageSmokeTests].sort(),
    laneFiles.filter((path) => !Object.hasOwn(notInSmoke, path)).sort(),
    "Keep the release smoke list equal to the Image Runtime Startup lane files.",
  );
});

test("an unavailable Gateway peak fails required measurement but still skips locally", async (t) => {
  // Run the real nested assertion in a separate test process. Native smoke relies
  // on that process failing before it writes the platform receipt.
  const directory = await temporaryDirectory(t, "oce-smoke-memory-");
  // A host cgroup can expose a low peak even though it has no Gateway limit.
  const docker = await writeCommand(directory, "docker", "printf 'max\\n123\\n'");
  const probe = join(directory, "peak.test.ts");
  const helper = new URL("../helpers/runtime-image-memory.ts", import.meta.url);
  await writeFile(
    probe,
    `import test from "node:test";
import { assertGatewayFirstTurnMemory, gatewayMemoryPeak } from ${JSON.stringify(helper.href)};
test("first turn", async (t) => assertGatewayFirstTurnMemory(t, await gatewayMemoryPeak("gateway")));
`,
  );
  const run = (required: string | undefined) =>
    spawnSync(process.execPath, ["--test", "--test-reporter=tap", probe], {
      env: {
        HOME: directory,
        TMPDIR: directory,
        OCC_DOCKER_BIN: docker,
        OCC_TEST_REQUIRE_GATEWAY_MEMORY_PEAK: required,
      },
      encoding: "utf8",
      timeout: 30_000,
    });
  const local = run(undefined);
  assert.equal(local.status, 0, `${local.stdout}${local.stderr}`);
  assert.match(local.stdout, /# SKIP .*budget is unchecked: .*memory.max is max/);
  const required = run("1");
  assert.equal(required.status, 1, `${required.stdout}${required.stderr}`);
  assert.match(required.stdout, /budget is unchecked: .*memory.max is max/);
  assert.doesNotMatch(required.stdout, /# SKIP|above its .* budget/);
});

test("native smoke rejects a transported image with another configuration before startup", async (t) => {
  const directory = await temporaryDirectory(t, "oce-smoke-config-");
  const binary = join(directory, "bin");
  const blobs = join(directory, "blobs/sha256");
  await mkdir(binary);
  await mkdir(blobs, { recursive: true });
  const blob = (value: object) => writeOciBlob(directory, value);
  const architecture = process.arch === "x64" ? "amd64" : process.arch;
  const config = scratchConfig(architecture);
  const original = await blob(config);
  const replacement = await blob({ ...config, config: { Cmd: ["unexpected"] } });
  const sealed = await blob(scratchManifest(original));
  const transported = await blob(scratchManifest(replacement));
  const descriptor = {
    mediaType: "application/vnd.oci.image.manifest.v1+json",
    ...transported,
  };
  await writeFile(join(directory, "index.json"), JSON.stringify({ manifests: [sealed] }));
  await writeFile(
    join(directory, "inspect.json"),
    JSON.stringify([
      { Id: transported.digest, Descriptor: descriptor, Os: "linux", Architecture: architecture },
    ]),
  );
  execFileSync("tar", ["-cf", join(directory, "export.tar"), "-C", directory, "blobs"]);
  // Command stand-ins supply a real hash-addressed OCI metadata archive. The
  // supported smoke command and Python verifier must reject its substituted
  // config; this checks identity admission, not a Docker load or runtime.
  await writeCommand(
    binary,
    "skopeo",
    `
case "$1" in
  inspect) cat "$SMOKE_FIXTURE/blobs/sha256/${sealed.digest.slice(7)}" ;;
  copy) ;;
  *) exit 91 ;;
esac`,
  );
  await writeCommand(
    binary,
    "docker",
    `
case "$2" in
  inspect) cat "$SMOKE_FIXTURE/inspect.json" ;;
  save) cat "$SMOKE_FIXTURE/export.tar" ;;
  rm) ;;
  *) exit 92 ;;
esac`,
  );
  const result = spawnSync(
    process.execPath,
    ["scripts/ci/container-release.ts", "smoke", directory],
    {
      env: {
        ...process.env,
        PATH: `${binary}:${process.env.PATH}`,
        SMOKE_FIXTURE: directory,
        IMAGE: "controller",
        PLATFORM: `linux/${architecture}`,
        IMAGE_DIGEST: sealed.digest,
      },
      encoding: "utf8",
      timeout: 30000,
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Loaded image configuration differs from the sealed OCI export/);
  assert.equal(result.stdout.includes("Smoke controller"), false);
});
