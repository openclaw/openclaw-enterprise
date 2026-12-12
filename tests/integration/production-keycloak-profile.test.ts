import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { temporaryDirectorySync } from "../helpers/temporary-directory.ts";
import {
  chartTooling,
  parseProductionChart,
  productionValues,
  renderProductionChart,
} from "../helpers/production-chart.ts";

type Data = Record<string, unknown>;

function record(value: unknown): Data {
  assert.ok(isRecord(value));
  return value;
}

function isRecord(value: unknown): value is Data {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function array(value: unknown): unknown[] {
  assert.ok(Array.isArray(value));
  return value;
}

function occurrences(value: unknown, expected: string): number {
  if (value === expected) {
    return 1;
  }
  if (Array.isArray(value)) {
    return value.reduce((count, item) => count + occurrences(item, expected), 0);
  }
  if (value !== null && typeof value === "object") {
    return Object.values(value).reduce<number>(
      (count, item) => count + occurrences(item, expected),
      0,
    );
  }
  return 0;
}

const tooling = await chartTooling();

test(
  "production Keycloak example renders an attached-only pilot through the chart",
  tooling,
  async (t) => {
    const directory = temporaryDirectorySync(t, "oce-keycloak-profile-");
    const rendered = spawnSync(
      process.execPath,
      [
        "scripts/render-installation-profile.ts",
        "--profile",
        "openclaw",
        "--input",
        "deploy/examples/production/keycloak-profile-input.json",
        "--out-dir",
        directory,
      ],
      { encoding: "utf8" },
    );
    assert.equal(rendered.status, 0, rendered.stderr || rendered.stdout);
    const preflight = JSON.parse(readFileSync(join(directory, "preflight.json"), "utf8"));
    assert.equal(preflight.ok, true);
    assert.deepEqual(preflight.errors, []);
    assert.deepEqual(preflight.warnings, []);

    // Helm template omits release notes. Expose the chart's actual NOTES.txt separately
    // so the NetworkPolicy comment cannot satisfy the release-note check (or vice versa).
    const chartDirectory = join(directory, "chart");
    cpSync("deploy/helm/openclaw-enterprise", chartDirectory, { recursive: true });
    writeFileSync(
      join(chartDirectory, "templates/notes-probe.yaml"),
      'apiVersion: v1\nkind: ConfigMap\nmetadata: {name: notes-probe}\ndata:\n  notes: {{ include (print .Template.BasePath "/NOTES.txt") . | quote }}\n',
    );
    const profile = {
      chartDirectory,
      valuesFiles: [join(directory, "values.yaml")],
      omit: Object.keys(productionValues),
    };
    const { stdout: manifests } = await renderProductionChart({}, profile);
    const documents = (await parseProductionChart(manifests)).map(record);
    const api = documents.find(
      (document) =>
        document.kind === "Deployment" &&
        record(document.metadata).name === "openclaw-enterprise-api",
    );
    assert.ok(api, "the API Deployment must render");
    // Helm can retain either provider’s settings during an upgrade, even for a disabled provider.
    const controlPlaneEgress = (document: Data) =>
      document.kind === "NetworkPolicy" &&
      record(document.metadata).name === "openclaw-enterprise-control-plane-egress";
    const policy = documents.find(controlPlaneEgress);
    assert.ok(policy);
    assert.deepEqual(record(policy.spec).egress, [{}]);
    assert.doesNotMatch(manifests, /egressCidrs/);
    for (const provider of ["oidc", "google"]) {
      const key = `auth.${provider}.egressCidrs`;
      const { stdout: legacy } = await renderProductionChart(
        { [`${key}[0]`]: "192.0.2.50/32" },
        { ...profile, isUpgrade: true },
      );
      assert.doesNotMatch(legacy, /192\.0\.2\.50/);
      const resources = (await parseProductionChart(legacy)).map(record);
      const policyIndex = resources.findIndex(controlPlaneEgress);
      assert.deepEqual(resources[policyIndex], policy);
      // Parsing drops comments. Check the raw document at the same position.
      const rawDocuments = legacy.split(/^---$/m).filter((document) => document.trim());
      assert.equal(rawDocuments.length, resources.length);
      const policyDocument = rawDocuments[policyIndex];
      assert.ok(policyDocument);
      const probe = resources.find(
        (document) =>
          document.kind === "ConfigMap" && record(document.metadata).name === "notes-probe",
      );
      assert.ok(probe);
      const notes = record(probe.data).notes;
      assert.ok(typeof notes === "string");
      for (const [surface, text] of [
        ["control-plane NetworkPolicy", policyDocument],
        ["Helm release notes", notes],
      ] as const) {
        assert.ok(text.includes(key), `${surface} must warn about ${key}`);
        assert.match(text, /WARNING: .*unrestricted egress.*verify .*independently/i, surface);
      }
    }

    const pod = record(record(record(api.spec).template).spec);
    const apiContainer = array(pod.containers)
      .map(record)
      .find((container) => container.name === "api");
    assert.ok(apiContainer, "the API container must render");
    const env = array(apiContainer.env).map(record);
    const enrollment = env.find((entry) => entry.name === "OCC_AUTH_OIDC_ENROLLMENT");
    assert.ok(enrollment && typeof enrollment.value === "string");
    assert.deepEqual(JSON.parse(enrollment.value), {
      additionalScopes: [],
      admission: { anyOf: ["/oce-pilot"], groupsClaim: "groups" },
      createAccount: { enabled: false, requireVerifiedEmail: true },
      groupIds: [],
    });
    assert.equal(
      env.find((entry) => entry.name === "OCC_AUTH_OIDC_ISSUER")?.value,
      "https://sso.example.com/realms/acme",
    );
    for (const [name, key] of [
      ["OCC_AUTH_OIDC_CLIENT_ID", "client-id"],
      ["OCC_AUTH_OIDC_CLIENT_SECRET", "client-secret"],
    ]) {
      const entry = env.find((item) => item.name === name);
      assert.ok(entry, `${name} must be configured on the API container`);
      const reference = record(record(entry.valueFrom).secretKeyRef);
      assert.equal(reference.name, "occ-oidc-login");
      assert.equal(reference.key, key);
    }
    assert.equal(
      occurrences(documents, "occ-oidc-login"),
      2,
      "only the two API environment variables may consume the OIDC credential Secret",
    );
  },
);
