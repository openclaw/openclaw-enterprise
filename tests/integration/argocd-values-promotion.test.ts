import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { temporaryDirectorySync } from "../helpers/temporary-directory.ts";

const example = "deploy/examples/argocd/occ";
const missing = ["jq", "yq"].find((tool) => spawnSync(tool, ["--version"]).status !== 0);

test(
  "a bound Argo Application advances only to reviewed site settings",
  { skip: missing ? `Install ${missing} to run the Argo promotion example.` : false },
  (t) => {
    const root = temporaryDirectorySync(t, "argo-promotion-");
    const env = { PATH: process.env.PATH, HOME: root, GIT_CONFIG_GLOBAL: "/dev/null" };
    const git = (...args: string[]) =>
      execFileSync("git", args, {
        cwd: root,
        encoding: "utf8",
        env,
      }).trim();
    git("init", "-q", "--object-format=sha1");
    git("config", "user.name", "Site operator");
    git("config", "user.email", "operator@example.invalid");
    git("remote", "add", "origin", "https://git.example.invalid/site.git");
    mkdirSync(join(root, "oce"));
    const values = join(root, "oce/values.yaml");
    const commit = (contents: string) => {
      writeFileSync(values, contents);
      git("add", "oce/values.yaml");
      git("commit", "-qm", "Review site settings");
      return git("rev-parse", "HEAD");
    };
    const settings = `
installation:
  argoCD: {phase: verify}
  secretName: occ-installation-r2
controlPlane: {installationChecksum: ${"a".repeat(64)}}
gatewayRouting: {envoyImage: registry.example.invalid/envoy@sha256:${"b".repeat(64)}}
channelEgress: {enabled: false}
metrics: {port: 9464}
`;
    const old = commit(settings);
    const next = commit(settings.replace("9464", "9465"));
    const bound = readFileSync(join(example, "application.yaml"), "utf8")
      .replace("REPLACE_WITH_CHART_COMMIT", "c".repeat(40))
      .replace(
        "REPLACE_WITH_APPROVED_CONTROLLER_DIGEST_REFERENCE",
        `registry.example.invalid/occ@sha256:${"d".repeat(64)}`,
      )
      .replace('installationId: ""', "installationId: ins_11111111-1111-4111-8111-111111111111")
      .replace("platform/cluster.git", "site.git")
      .replace("REPLACE_WITH_VALUES_COMMIT", `"${old}"  # Keep the approved history`);
    const app = join(root, "application.yaml");
    const run = (input: string, revision: string, name: string) => {
      writeFileSync(app, input);
      const result = spawnSync(
        "bash",
        [join(example, "promote-values.sh"), app, root, revision, join(root, name)],
        { encoding: "utf8", env },
      );
      assert.ifError(result.error);
      assert.equal(readFileSync(app, "utf8"), input);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /private-marker/u);
      return result;
    };

    // The proposal must reflect the committed file, even with local work pending.
    writeFileSync(values, "private-marker");
    const success = run(bound, next, "proposal");
    assert.equal(success.status, 0, success.stderr);
    const proposal = join(root, "proposal/application.yaml");
    assert.equal(readFileSync(proposal, "utf8"), bound.replace(old, next));
    assert.equal(readFileSync(values, "utf8"), "private-marker");
    writeFileSync(proposal, "operator edit");
    assert.notEqual(run(bound, next, "proposal").status, 0);
    assert.equal(readFileSync(proposal, "utf8"), "operator edit");

    const refuse = (input: string, revision: string) => {
      assert.notEqual(run(input, revision, "refused").status, 0);
      assert.equal(existsSync(join(root, "refused")), false);
    };
    refuse(bound, "HEAD");
    refuse(bound, old);
    refuse(bound.replace("site.git", "other.git"), next);
    refuse(bound.replace("ref: site", "ref: other"), next);
    refuse(bound.replace("syncOptions:", "automated: {}\n    syncOptions:"), next);
    refuse(bound.replace(/installationId: ins_.+/u, 'installationId: ""'), next);
    refuse(bound, commit(settings.replace("verify", "bootstrap")));
    refuse(bound, commit(settings.replace("occ-installation-r2", "other-installation")));
    refuse(bound, commit(settings.replace("envoy@", "different@")));
    refuse(bound, commit(settings + "installation: {argoCD: {phase: bootstrap}}\n"));
    refuse(bound, commit(settings + "private-marker: [invalid\n"));

    // A real commit at HEAD can still predate the currently approved pin.
    git("checkout", "-q", "--detach", old);
    refuse(bound.replace(old, next), old);
  },
);
