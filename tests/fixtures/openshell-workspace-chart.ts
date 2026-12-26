import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { asRecord } from "../../packages/utils/src/index.ts";

type WorkspaceResource = Record<string, unknown> & {
  metadata: Record<string, unknown> & { name: string };
};

function isWorkspaceResource(value: unknown): value is WorkspaceResource {
  const metadata = asRecord(asRecord(value)?.metadata);
  return typeof metadata?.name === "string";
}

// Rendering runs the quickstart's real jq program, so cases that read the chart
// skip without jq on PATH, as Helm-rendered profile cases do without Helm.
function jqSkipReason(): false | string {
  try {
    execFileSync("jq", ["--version"], { stdio: "ignore" });
    return false;
  } catch {
    return "Install jq on PATH to render the quickstart workspace chart.";
  }
}

export const openShellWorkspaceChartSkip = jqSkipReason();
export const quickstartExcludedCidrs = ["10.42.0.0/16", "10.43.0.0/16", "192.0.2.10/32"];

const installation = fileURLToPath(
  new URL("../../docs/snippets/openshell-quickstart/kubernetes/installation.jq", import.meta.url),
);

export function renderOpenShellQuickstartInstallation(): unknown {
  const document = execFileSync(
    "jq",
    [
      "-n",
      "--arg",
      "cluster",
      "quickstart",
      "--argjson",
      "proxyCidrs",
      '["127.0.0.1/32"]',
      "--argjson",
      "excludedCidrs",
      JSON.stringify(quickstartExcludedCidrs),
      "--arg",
      "runtime",
      "registry.example/runtime@sha256:" + "a".repeat(64),
      "--arg",
      "openshellIP",
      "10.43.0.50",
      "--arg",
      "storageClass",
      "gp3",
      "-f",
      installation,
    ],
    { encoding: "utf8" },
  );
  return JSON.parse(document);
}

// Read the resources the quickstart installs. Packaged-chart parity is checked
// independently by the openshell_chart_integration Go test in occdev.
export function openShellWorkspaceChartResources(): WorkspaceResource[] {
  const parsed = renderOpenShellQuickstartInstallation();
  const drivers = asRecord(asRecord(parsed)?.drivers);
  const sandbox = asRecord(drivers?.sandbox);
  const configuration = asRecord(sandbox?.configuration);
  const rendered = asRecord(configuration?.gateway)?.operatorWorkspaceResources;
  const resources: unknown[] | undefined = Array.isArray(rendered) ? rendered : undefined;
  assert.ok(
    resources !== undefined && resources.every(isWorkspaceResource),
    "Quickstart operatorWorkspaceResources must contain named Kubernetes resource records.",
  );
  return resources;
}
