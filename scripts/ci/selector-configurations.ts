import assert from "node:assert/strict";

import matrix from "./test-suites/qa-matrix.json" with { type: "json" };
import { loadTestSuites } from "./test-suites.ts";

// An alias of a mixed file selects one registration. Do not infer that every
// other test in the file ran or give the alias a second set of owners.
export function aliasCase(path: string, cases: Record<string, unknown>, selected: unknown) {
  const names = Object.keys(cases);
  const title = selected ?? (names.length === 1 ? names[0] : undefined);
  assert.ok(
    typeof title === "string" && Object.hasOwn(cases, title),
    `${path}: select one registered alias case`,
  );
  return { path, title, owners: cases[title] };
}

type Selector = {
  scenario?: string;
  outcomes?: Record<string, string>;
  targetWorkflow?: string;
  aliasOf?: string;
  aliasCase?: string;
  calls?: string[];
  fullIntegration: string[];
  advisory?: string[];
  advisoryLabels?: Record<string, string>;
  otherConfigurations?: string[];
};

// A preset can occur in both an automatic and an explicit request. Keep the
// requests visible without counting either the wrapper or the outcome twice.
export function selectorConfigurations() {
  const { lanes } = loadTestSuites("scripts/ci/test-suites.json") as {
    lanes: Record<
      string,
      { files: { path: string; ownership?: { cases?: Record<string, unknown> } }[] }
    >;
  };
  const files = new Map(
    Object.values(lanes).flatMap((lane) => lane.files.map((file) => [file.path, file] as const)),
  );
  const wrapper = matrix.files[0]!;
  const selectors: Record<string, Selector> = wrapper.ownership.selectors;
  return Object.entries(selectors).flatMap(([name, selector]) => {
    const {
      aliasOf,
      calls,
      scenario,
      outcomes,
      fullIntegration,
      advisory = [],
      advisoryLabels = {},
      otherConfigurations = [],
    } = selector;
    const cases = aliasOf
      ? [aliasCase(aliasOf, files.get(aliasOf)?.ownership?.cases ?? {}, selector.aliasCase)]
      : calls
        ? calls.map((path) => ({ path, owners: scenario }))
        : [{ path: wrapper.path, title: name, owners: scenario ?? outcomes }];
    const labels = Object.entries(advisoryLabels);
    const configurations = new Set([
      ...fullIntegration,
      ...advisory,
      ...Object.values(advisoryLabels),
      ...otherConfigurations,
    ]);
    return [...configurations].map((configuration) => ({
      selector: name,
      configuration,
      executor: selector.targetWorkflow ?? "qa-matrix",
      cases,
      fullIntegration: fullIntegration.includes(configuration),
      advisory: advisory.includes(configuration),
      labels: labels.filter(([, preset]) => preset === configuration).map(([label]) => label),
      explicit: otherConfigurations.includes(configuration),
    }));
  });
}
