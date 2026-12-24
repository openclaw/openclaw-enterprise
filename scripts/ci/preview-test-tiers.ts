import assert from "node:assert/strict";

import { selectQaMatrix } from "../../tests/helpers/qa-selection.mjs";
import { directTestPlan } from "./direct-tests.ts";
import smokeScenarios from "./first-agent-smoke/scenarios.json" with { type: "json" };
import matrix from "./full-integration-lanes.json" with { type: "json" };
import {
  fullEnd2EndLane,
  fullIntegrationJobs,
  scheduledFullJobs,
} from "./full-integration-plan.ts";
import { fullIntegrationLanes } from "./full-integration-preflight.ts";
import { planEvent } from "./qa-advisory.mjs";
import { advisoryJobs } from "./qa-matrix-jobs.mjs";
import {
  defaultManifestPath,
  loadRunnerManifest,
  type RunnerManifest,
  scheduledFullLane,
  selectLane,
  startOrder,
} from "./runner-inputs.ts";
import { selectorConfigurations } from "./selector-configurations.ts";
import { lanesCoveredByCiAndQuality, predecessorUpgrade, upgradeLane } from "./suite-selection.ts";
import suites from "./test-suites.json" with { type: "json" };
import { ciLanes } from "./test-suites.ts";

// One row is one job. Within a matrix job, one installation serves all its
// listed presets. No other job may use that live installation.
type Installations = Record<string, Record<string, string[]>>;

function fixture(manifest: RunnerManifest, job: string, name: string, file?: string) {
  const { lane, issues } = selectLane(manifest, name, file || undefined);
  assert.deepEqual(issues, []);
  assert.ok(lane);
  return {
    job,
    lane: name,
    executor: name === fullEnd2EndLane ? "end2end" : "qa-matrix",
    // Only the upgrade reads this input. The other files share the same
    // configuration on pushes and schedules.
    ...(name === upgradeLane && {
      upgradeFrom: job === "pr-safe" ? "push.before" : "HEAD^1",
    }),
    engine: "docker",
    // Both image matrices normally consume the successful same-run producer.
    runtime:
      job === "image-lanes" || job === "image-lanes-same-sha" ? "same-run-artifact" : "job-default",
    files: lane.files.map(({ path }) => path),
    fileConcurrency: lane.fileConcurrency,
    parallelStartOrder: startOrder(lane.parallelFiles, manifest.durations),
  };
}

type Row = ReturnType<typeof fixture> & {
  configuration?: string;
  installations?: Installations;
};

function fullRows(manifest: RunnerManifest, jobs: Record<string, string[]>): Row[] {
  return Object.entries(jobs).flatMap(([job, names]) =>
    names.map((name) => {
      const row: Row = fixture(manifest, job, name);
      if (name === "qa-matrix") {
        const selection = selectQaMatrix({
          OCC_TEST_QA_INSTALLATION: "all",
          OCC_TEST_QA_CUSTOM_PERMISSION_PROFILES: "0",
        });
        const installations: Installations = {};
        for (const cell of selection.cells) {
          assert.ok("preset" in cell && cell.scenarios.length);
          const { installation, preset, scenarios } = cell;
          const presets = (installations[installation] ??= {});
          assert.ok(!Object.hasOwn(presets, preset));
          presets[preset] = scenarios;
        }
        row.installations = installations;
        row.configuration = "integration-main/shared-presets";
      } else if (job === "openshell") {
        row.configuration = "integration-main";
        row.runtime = "openshell-image-cache";
      } else if (name === "gateway-routing") {
        row.configuration = "integration-main";
        row.runtime = "configured-or-same-run-artifact";
      } else if (name === "docker-model" || name === "production-tui") {
        row.runtime = "same-run-artifact";
      } else if (name === "dev-up-k3d") {
        row.runtime = "source";
      }
      return row;
    }),
  );
}

function advisoryRows(manifest: RunnerManifest, event: string, label?: string): Row[] {
  const { invocations } = planEvent(label ? { pull_request: { labels: [{ name: label }] } } : {}, {
    GITHUB_EVENT_NAME: event,
    GITHUB_REF: "refs/heads/main",
  });
  const { jobs, consumers } = advisoryJobs(invocations);
  return Object.entries(jobs).flatMap(([job, requests]) =>
    requests.map((request: (typeof invocations)[number]) => {
      const row: Row = fixture(manifest, job, request.lane, request.file);
      row.engine = request.podman ? "podman" : "docker";
      if ("matrix" in request) {
        const { installation, preset, scenarios } = request.matrix;
        row.installations = { [installation]: { [preset]: scenarios.split(",") } };
        row.configuration = "integration-qa-pr/isolated-preset";
        if (request.podman) {
          row.configuration = "integration-qa-pr/Podman/OpenShell";
        } else if (scenarios === "vault-gateway-startup-credentials") {
          row.configuration = "integration-qa-pr/Vault";
        } else if ("focused" in request.matrix && request.matrix.focused) {
          row.configuration = "integration-qa-pr/focused-preset";
        }
      } else if (request.lane === "openshell" || request.lane === "gateway-routing") {
        row.configuration = "integration-qa-pr";
        row.runtime = consumers.has(request) ? "same-run-artifact" : "source";
      } else if (request.lane === "dev-up-k3d" || request.lane === "dev-up-podman") {
        row.runtime = "source";
      }
      return row;
    }),
  );
}

// These jobs select whole files except for the QA wrapper. Count its selectors
// once per placement, even when one selector proves two outcomes.
function selections(row: Row) {
  const { installations, files } = row;
  const configuration = [row.executor, row.engine, row.runtime, row.configuration];
  if (!installations) {
    return files.map((file) =>
      JSON.stringify([
        file,
        configuration,
        file === predecessorUpgrade ? row.upgradeFrom : undefined,
      ]),
    );
  }
  assert.equal(files.length, 1);
  return Object.entries(installations).flatMap(([installation, presets]) =>
    Object.entries(presets).flatMap(([preset, selectors]) =>
      selectors.map((name) =>
        JSON.stringify([files[0], configuration, installation, preset, name]),
      ),
    ),
  );
}

function unique(rows: Row[]) {
  const selected = new Set<string>();
  for (const row of rows) {
    const keys = selections(row);
    assert.ok(keys.length, `Empty fixture for ${row.lane}`);
    for (const key of keys) {
      assert.ok(!selected.has(key), `Duplicate test configuration: ${key}`);
      selected.add(key);
    }
  }
  return selected;
}

type Tiers = { mandatory: Row[]; quality: Row[]; full: Row[] };

export function automaticTestTiers({ mandatory, quality, full }: Tiers) {
  // Compare individual configurations before grouping by fixture. The only
  // permitted partial match is the baseline with its first-parent upgrade.
  const faster = unique([...mandatory, ...quality]);
  unique(full);
  const duplicated = lanesCoveredByCiAndQuality(ciLanes);
  const remaining = full.flatMap((row) => {
    const keys = selections(row);
    const overlap = keys.filter((key) => faster.has(key));
    if (row.lane === upgradeLane) {
      const baseline = mandatory.find((item) => item.lane === upgradeLane);
      assert.deepEqual(baseline?.files, row.files, "Mandatory must cover the complete baseline");
      const files = row.files.filter((_, index) => {
        const key = keys[index];
        assert.ok(key);
        return !faster.has(key);
      });
      assert.deepEqual(files, [predecessorUpgrade], "Unexpected scheduled baseline coverage");
      const parallelStartOrder = row.parallelStartOrder.filter((path) => files.includes(path));
      return [{ ...row, files, parallelStartOrder }];
    }
    assert.ok(!overlap.length || overlap.length === keys.length, `Split fixture: ${row.lane}`);
    if (overlap.length) {
      assert.ok(duplicated.delete(row.lane), `Unexpected overlap: ${row.lane}`);
    }
    return overlap.length ? [] : [row];
  });
  assert.equal(duplicated.size, 0, `Missing automatic coverage: ${[...duplicated].join(", ")}`);
  return { mandatory, quality, full: remaining };
}

// Preview a full CI push and the first eligible tick of each schedule. CI Impact
// still chooses the actual mandatory subset. The preview never dispatches jobs.
export function previewTestTiers() {
  const ordinary = loadRunnerManifest(defaultManifestPath, "default");
  const hosted = loadRunnerManifest(defaultManifestPath, "full-integration");
  const mandatory: Row[] = ciLanes.map((lane) => {
    let job = "pr-safe";
    if (lane.startsWith("images-")) {
      job = "image-lanes";
    } else if (lane === "runtime-image-fixture") {
      job = lane;
    }
    return fixture(ordinary, job, lane);
  });
  const quality = advisoryRows(ordinary, "schedule");
  const all = fullIntegrationJobs(suites, matrix, "all");
  const qualification = fullRows(hosted, all);
  const upgrade = "openshell-populated-upgrade";
  const scheduledUpgrade = fixture(hosted, upgrade, upgrade);
  // Expand the actual schedule independently of the configuration comparison.
  const scheduled = {
    ...hosted,
    lanes: new Map([...hosted.lanes].map(([name, lane]) => [name, scheduledFullLane(lane)])),
  };
  const full = [...fullRows(scheduled, scheduledFullJobs(suites, matrix)), scheduledUpgrade];
  const expected = automaticTestTiers({
    mandatory,
    quality,
    full: [...qualification, scheduledUpgrade],
  });
  assert.deepEqual(
    full,
    expected.full,
    "Scheduled jobs must match the expanded test configurations",
  );
  const focused = Object.fromEntries(
    fullIntegrationLanes
      .filter((lane) => lane !== "all")
      .map((lane) => [lane, fullIntegrationJobs(suites, matrix, lane)]),
  );
  const labels = [
    "full-qa",
    "qa-openshell-compose",
    "qa-openshell-k3d",
    "qa-keycloak-installation",
    "qa-openclaw-model-ui",
  ];
  const direct = directTestPlan();
  // Smoke runs only in full CI. It shares the image producer with the image
  // lanes, but owns a single installation and a separate publication check.
  const smoke = direct.find(({ id }) => id === "first-agent-smoke");
  assert.ok(smoke && smoke.executor === "qa-matrix" && !smoke.tags.length);
  const outsideGate = [
    {
      job: smoke.id,
      executor: smoke.executor,
      runtime: "same-run-artifact",
      fixture: smoke.selection,
      scenarios: smokeScenarios,
    },
  ];
  const fullCi = { jobs: mandatory.length + outsideGate.length, outsideGate };
  return {
    live: { mandatory, quality, full, fullCi },
    explicit: {
      all,
      qualification,
      // A coordinated release at this checkout. The trusted preflight
      // continues to read older lanes and groups from their own source.
      release: all,
      imagesOnlyRelease: {},
      focused,
      advisory: advisoryRows(ordinary, "workflow_dispatch"),
      labels: {
        "full-integ": all,
        ...Object.fromEntries(
          labels.map((name) => [name, advisoryRows(ordinary, "pull_request", name)]),
        ),
      },
    },
    direct,
    selectors: selectorConfigurations(),
  };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  assert.ok(!args.length || (args.length === 1 && args[0] === "--summary"));
  const preview = previewTestTiers();
  const counts = ({ fullCi, ...tiers }: typeof preview.live) => ({
    fullCi: { jobs: fullCi.jobs, outsideGate: fullCi.outsideGate.map((row) => row.job) },
    ...Object.fromEntries(
      Object.entries(tiers).map(([tier, rows]) => [
        tier,
        {
          jobs: rows.length,
          fileRuns: rows.flatMap((row) => row.files).length,
          selectorRuns: rows.filter((row) => row.installations).flatMap(selections).length,
        },
      ]),
    ),
  });
  const report = args.length
    ? {
        live: counts(preview.live),
        explicitFull: {
          jobs: preview.explicit.qualification.length,
          fileRuns: preview.explicit.qualification.flatMap((row) => row.files).length,
        },
        direct: preview.direct.length,
        selectors: preview.selectors.length,
      }
    : preview;
  console.log(JSON.stringify(report, null, 2));
}
