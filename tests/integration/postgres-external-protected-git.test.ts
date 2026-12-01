import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  installationDriverConfigurations,
  loadInstallationConfiguration,
  loadStartupConfigurationSnapshot,
} from "../../apps/controller/src/composition/installation-config.ts";
import { GitHubRepositoryPolicy } from "../../apps/controller/src/drivers/repo/github/policy.ts";
import { protectedDriverPackage } from "../helpers/protected-driver-package.ts";
import { standingGitOrigin } from "../helpers/prepared-standing-git-peer.ts";
import {
  externalGitJourney,
  journeyOptions,
  repositoryConfiguration,
} from "./postgres-external-protected-git-support.ts";

test(
  "protected Codex artifact admission freezes the acknowledged subset and refuses unsupported or ignored purpose",
  journeyOptions,
  externalGitJourney(import.meta.url, "repository", true),
);

test(
  "an installed external Driver fetches private Git across rotation and receives the next fetch after withdrawal",
  journeyOptions,
  externalGitJourney(import.meta.url, "repository"),
);

test(
  "an installed external Driver uses an explicit GitHub installation for private Git fetch, push, REST and GraphQL until withdrawal",
  journeyOptions,
  externalGitJourney(import.meta.url, "installation"),
);

test(
  "built-in repository policy admits authenticated native Git, survives worker restart, and denies withdrawn access",
  journeyOptions,
  externalGitJourney(import.meta.url, "built-in-installation"),
);

test("production composition separates repository policy from protected and explicitly selected native senders", async (t) => {
  const namespaceId = "composition-policy";
  const origin = await standingGitOrigin(t, namespaceId, 300_000);
  const id = "cedar-composition-fixture";
  const { directory } = await protectedDriverPackage(t, id, "repository-git");
  const registryPath = join(directory, "registry.json");
  const registry = {
    ...origin.registry,
    repositories: origin.registry.repositories.map((repository) => ({
      ...repository,
      namespaces: repository.namespaces.map((policy) => ({
        ...policy,
        transport: "git-and-draft-pr",
        pullRequestBase: "main",
        draftPullLimit: "one-per-grant",
      })),
    })),
  };
  await writeFile(registryPath, JSON.stringify(registry), { mode: 0o600 });
  const path = join(directory, "installation.json");
  const configuration = repositoryConfiguration({
    ...origin,
    id,
    registryPath,
    issuerCaPath: origin.tls.certFile,
    apiOrigin: origin.gh.origin,
    sandbox: {
      origin: origin.origin.origin,
      peerOrigin: "https://127.0.0.1:1",
      capabilityOrigin: "https://127.0.0.1:2",
      certFile: origin.tls.certFile,
      releaseKey: "unused-before-release",
    },
  });
  const load = async (value: unknown) => {
    await writeFile(path, JSON.stringify(value));
    return (await loadInstallationConfiguration({
      mode: "production",
      packageRoot: directory,
      environment: { OCC_CONFIG_PATH: path },
    }))!;
  };
  const unconfigured = await load({ ...configuration, backend: [], repository: undefined });
  assert.equal(unconfigured.repositoryAdmission, undefined);
  assert.equal(unconfigured.repositoryPolicy, undefined);
  assert.equal(unconfigured.repositoryGitDriver, undefined);
  assert.equal(unconfigured.nativeRepositorySender, undefined);
  await assert.rejects(
    load({ ...configuration, backend: [] }),
    /repository requires an owning backend/,
  );
  await assert.rejects(
    load({ ...configuration, repository: undefined }),
    /drivers\.repo requires repository/,
  );
  await assert.rejects(
    load({
      ...configuration,
      repository: { ...configuration.repository, policyMode: "custom-veto" },
    }),
    { name: "Error", message: 'repository.policyMode must be "built-in" when supplied.' },
  );
  await assert.rejects(
    load({
      ...configuration,
      repository: { ...configuration.repository, policy: "custom-veto" },
    }),
    { name: "Error", message: /repository.*policy/ },
  );
  const legacy = await load({
    ...configuration,
    repository: { ...configuration.repository, policyMode: "built-in" },
  });
  const protectedGit = await load(configuration);
  assert.ok(protectedGit.protectedDriver);
  assert.deepEqual(legacy.protectedDriver?.ref, protectedGit.protectedDriver.ref);
  assert.deepEqual(legacy.installation.repository, protectedGit.installation.repository);
  for (const loaded of [protectedGit, legacy]) {
    assert.equal(Object.hasOwn(loaded, "repositoryPolicy"), false);
    assert.equal(loaded.repositoryAdmission?.policyMode, "built-in");
    assert.equal(
      installationDriverConfigurations(loaded.installation).some(
        (entry) => entry.capability === "repo",
      ),
      false,
    );
  }
  const policy = protectedGit.repositoryAdmission!.policy;
  assert.equal((await policy.listCatalog({ namespaceId })).options.length, 1);
  assert.throws(
    () =>
      policy.resolveBindings({
        namespaceId,
        bindings: [{ repositoryRef: "not-authorized", profile: "git-write" }],
      }),
    { name: "ScopeViolationError", message: /not permitted/ },
  );
  const binding = policy.resolveBindings({
    namespaceId,
    bindings: [{ repositoryRef: "source", profile: "git-write" }],
  }).bindings[0]!;
  const scope = policy.standingApprovalScope!({ namespaceId, binding })!;
  assert.deepEqual(scope.pushRefAllowlist, ["refs/heads/review"]);
  assert.equal(scope.pullRequestBase, "main");
  assert.equal(scope.draftPullLimit, "one-per-grant");
  const startup = await loadStartupConfigurationSnapshot({
    mode: "production",
    environment: { OCC_CONFIG_PATH: path },
  });
  const loadSnapshot = (value: typeof configuration) =>
    loadInstallationConfiguration({
      mode: "production",
      packageRoot: directory,
      startupConfiguration: { ...startup, configuration: value },
    });
  const unknownPolicyField = {
    name: "ConfigurationValidationError",
    error: {
      details: [
        {
          path: "",
          code: "UNKNOWN_FIELD",
          message: "Configuration does not satisfy additionalProperties.",
        },
      ],
    },
  };
  for (const misplaced of [
    { controlSocket: "/unselected/control.sock" },
    { publicCaPath: "/unselected/public-ca.pem" },
  ]) {
    const invalid = {
      ...configuration,
      repository: {
        ...configuration.repository,
        configuration: { sessionDurationSeconds: 180, ...misplaced },
      },
    };
    await assert.rejects(load(invalid), unknownPolicyField);
  }
  for (const replacePolicy of [false, true]) {
    const mutable = {
      ...configuration,
      repository: {
        ...configuration.repository,
        configuration: { sessionDurationSeconds: 180 },
      },
    };
    let scheduled = false;
    const validate = GitHubRepositoryPolicy.validateConfiguration;
    const validation = t.mock.method(
      GitHubRepositoryPolicy,
      "validateConfiguration",
      (value: unknown) => {
        const errors = validate(value);
        if (!scheduled && errors.length === 0) {
          scheduled = true;
          // Mutate at the next loader await, after genuine validation of the policy copy.
          queueMicrotask(() => {
            if (replacePolicy) {
              mutable.repository.configuration = { sessionDurationSeconds: 90 };
            } else {
              Object.assign(mutable.repository.configuration, {
                sessionDurationSeconds: 90,
                note: "changed after validation",
              });
            }
          });
        }
        return errors;
      },
    );
    try {
      const captured = (await loadSnapshot(mutable))!;
      assert.equal(mutable.repository.configuration.sessionDurationSeconds, 90);
      assert.equal(
        captured.repositoryAdmission!.policy.resolveBindings({
          namespaceId,
          bindings: [{ repositoryRef: "source", profile: "git-write" }],
        }).sessionDurationSeconds,
        180,
      );
      assert.equal(
        captured.repositoryGitDriver!.ref.configurationId,
        protectedGit.repositoryGitDriver!.ref.configurationId,
      );
    } finally {
      validation.mock.restore();
    }
  }
  await assert.rejects(
    load({
      ...configuration,
      repository: {
        ...configuration.repository,
        nativeSender: {
          controlSocket: "/unselected/control.sock",
          publicCaPath: origin.tls.certFile,
        },
      },
    }),
    /cannot fall back/,
  );
  const { sandbox: _sandbox, credential_proxy: _proxy, ...nativeDrivers } = configuration.drivers;
  await assert.rejects(
    load({ ...configuration, drivers: nativeDrivers }),
    /explicitly selected protected/,
  );
  const native = await load({
    ...configuration,
    repository: {
      ...configuration.repository,
      nativeSender: {
        controlSocket: "/unselected/control.sock",
        publicCaPath: origin.tls.certFile,
      },
    },
    drivers: {
      ...nativeDrivers,
      compute: {
        ...nativeDrivers.compute,
        configuration: {
          ...nativeDrivers.compute.configuration,
          network: {
            ...nativeDrivers.compute.configuration.network,
            repositoryCredentials: {
              namespace: "occ-system",
              podLabels: { app: "repository" },
              port: 8443,
            },
          },
        },
      },
    },
  });
  assert.ok(native.nativeRepositorySender);
  assert.equal(native.repositoryPolicy, undefined);
  assert.equal(native.repositoryAdmission?.policyMode, "built-in");
  assert.equal(native.repositoryGitDriver, undefined);
  assert.equal(Object.hasOwn(native.installation.drivers, "repo"), false);
  assert.deepEqual(
    native.repositoryAdmission!.policy.resolveBindings({
      namespaceId,
      bindings: [{ repositoryRef: "source", profile: "git-write" }],
    }).bindings,
    [binding],
  );
  assert.deepEqual(
    native.repositoryAdmission!.policy.standingApprovalScope!({ namespaceId, binding }),
    scope,
  );
  // Installation-wide authority is never available through a native session, even with a prepared provider.
  await assert.rejects(
    native.nativeRepositorySender.open(
      {
        namespaceId,
        admissionId: "composition-only",
        binding: { ...binding, profile: "github-installation" },
        durationSeconds: 180,
        deadlineWallMs: Date.now() + 180_000,
      },
      t.signal,
    ),
    /requires the protected Credential Proxy/,
  );
});
