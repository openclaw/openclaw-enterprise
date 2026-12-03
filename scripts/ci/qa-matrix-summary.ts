import { constants } from "node:fs";
import { appendFile, open, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";

interface SelectionCell {
  cell: string;
  scenarios: string[];
  unselected: string[];
}

interface StageOutcome {
  cell: string;
  scenario?: string | null;
  stage: string;
  outcome: string;
}

interface QaReport {
  scope: string;
  selection: SelectionCell[];
  outcomes: StageOutcome[];
}

async function summarizeAdvisory() {
  let evidence: string | undefined;
  try {
    evidence = await readFile(
      join(process.env.RUNNER_TEMP!, "qa-matrix-evidence/matrix.json"),
      "utf8",
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw error;
    }
  }

  const report = evidence === undefined ? undefined : parseReport(evidence);
  if (evidence !== undefined && report === undefined) {
    console.error(
      "Malformed QA matrix evidence: expected a JSON report with scope, selection, and outcomes.",
    );
    process.exitCode = 1;
  } else {
    await appendFile(process.env.GITHUB_STEP_SUMMARY!, formatSummary(report));
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item: unknown) => typeof item === "string");
}

function isSelectionCell(value: unknown): value is SelectionCell {
  return (
    isRecord(value) &&
    typeof value.cell === "string" &&
    isStringList(value.scenarios) &&
    isStringList(value.unselected)
  );
}

function isStageOutcome(value: unknown): value is StageOutcome {
  return (
    isRecord(value) &&
    typeof value.cell === "string" &&
    (value.scenario === undefined ||
      value.scenario === null ||
      typeof value.scenario === "string") &&
    typeof value.stage === "string" &&
    typeof value.outcome === "string"
  );
}

function isReport(value: unknown): value is QaReport {
  return (
    isRecord(value) &&
    typeof value.scope === "string" &&
    Array.isArray(value.selection) &&
    value.selection.every(isSelectionCell) &&
    Array.isArray(value.outcomes) &&
    value.outcomes.every(isStageOutcome)
  );
}

function parseReport(evidence: string): QaReport | undefined {
  let report: unknown;
  try {
    report = JSON.parse(evidence);
  } catch {
    return undefined;
  }
  return isReport(report) ? report : undefined;
}

function formatSummary(report: QaReport | undefined): string {
  const lines = [
    "## QA matrix advisory",
    "",
    "This check is not required for merging. Selected coverage only; Git and Slack are not selected.",
    "",
  ];
  if (report === undefined) {
    lines.push(
      "No scenario results were produced. Inspect setup and credential steps; this is not a passing QA run.",
    );
  } else {
    lines.push(
      `Scope: ${report.scope}`,
      "",
      "| Cell | Selected scenarios | Unselected scenarios |",
      "| --- | --- | --- |",
    );
    for (const cell of report.selection) {
      lines.push(
        `| ${cell.cell} | ${cell.scenarios.join(", ") || "none"} | ${cell.unselected.join(", ") || "none"} |`,
      );
    }
    if (report.outcomes.length === 0) {
      lines.push(
        "",
        "No stage outcomes were recorded for the selected scenarios. Job status includes test and cleanup failures.",
      );
    } else {
      lines.push("", "| Cell | Scenario | Stage | Outcome |", "| --- | --- | --- | --- |");
      for (const row of report.outcomes) {
        lines.push(`| ${row.cell} | ${row.scenario ?? "setup"} | ${row.stage} | ${row.outcome} |`);
      }
      lines.push(
        "",
        "Stages absent from this table have no recorded completion. Job status includes test and cleanup failures.",
      );
    }
  }
  return lines.join("\n") + "\n";
}

// Full QA reports can contain sensitive free text. Only these fixed labels may
// reach a public step name. Several workers can fail in any order.
const stages = new Map([
  ["shipped startup, default Namespace, presets and both plugin catalogs", "installation"],
  ["authenticated console login", "console login"],
  ["check preset prerequisites", "preset prerequisites"],
  ["preset deployment and supported authentication", "deployment"],
  ["human and service HTTP turns and isolated conversations", "HTTP chat"],
  ["authorized Agent reads and linked deployment audit records", "audit"],
  ["console Secret lifecycle, Agent references and Namespace deletion blockers", "Console Secrets"],
  ["real model nonce, unauthenticated denial and exact identity", "model turn"],
  ["embedded configured-provider Secret and real model turn", "configured provider"],
  ["trusted native UI and live WebSocket model response", "native UI"],
  ["Source authorization, native Gateway delivery and revision cleanup", "Gateway delivery"],
  ["ordinary Agent cleanup", "Agent cleanup"],
]);

async function readSnapshot(): Promise<QaReport | undefined> {
  // This CLI opens the file relative to the checked directory even if its
  // original path is later replaced. Refuse redirects, pipes and large inputs.
  const directory = join(await realpath(process.env.RUNNER_TEMP!), "qa-matrix-evidence");
  process.chdir(directory);
  if (process.cwd() !== directory) {
    return;
  }
  const file = await open(
    "matrix.json",
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 1024 * 1024) {
      return;
    }
    const bytes = Buffer.alloc(stat.size + 1);
    if ((await file.read(bytes)).bytesRead !== stat.size) {
      return;
    }
    return parseReport(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, stat.size)),
    );
  } finally {
    await file.close();
  }
}

function recordedStages(report: QaReport | undefined): string {
  if (!report) {
    return "unavailable";
  }
  const failed = new Set<string>();
  let blocked = false;
  for (const row of report.outcomes) {
    if (row.outcome === "failed") {
      failed.add(stages.get(row.stage) ?? "other");
    } else if (row.outcome === "blocked") {
      blocked = true;
    } else if (row.outcome !== "passed") {
      return "unavailable";
    }
  }
  const result = failed.size ? `failed ${[...failed].sort().join(", ")}` : "no failed rows";
  return blocked ? `${result} / blocked rows present` : result;
}

if (process.argv.length === 2) {
  await summarizeAdvisory();
} else if (process.argv.length === 3 && process.argv[2] === "--recorded-stages") {
  const output = resolve(process.env.GITHUB_OUTPUT!);
  const report = await readSnapshot().catch(() => undefined);
  const result = recordedStages(report);
  await appendFile(output, `stages=${result}\n`);
} else {
  process.exitCode = 1;
}
