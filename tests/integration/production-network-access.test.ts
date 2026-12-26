import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { explicitK3dSelection } from "../helpers/kubernetes-real.ts";
import { createProductionNetworkAccess } from "../helpers/production-network-access.mjs";
import { temporaryDirectory } from "../helpers/temporary-directory.mjs";

const selection = explicitK3dSelection();
const image = process.env.OCC_TEST_KUBERNETES_IMAGE;
const requested = [...Object.values(selection), image].some(Boolean);
const probeConcurrency = 4;

test("saved cluster sessions check the Gateway before preparing network policies", async (t) => {
  const directory = await temporaryDirectory(t, "oce-gateway-session-");
  const helpers = fileURLToPath(
    new URL("../../docs/snippets/openshell-quickstart/", import.meta.url),
  );
  await copyFile(join(helpers, "operator-session.sh"), join(directory, "operator-session.sh"));

  function shell(script: string) {
    return spawnSync("bash", ["--noprofile", "--norc", "-eu", "-c", script], {
      cwd: join(helpers, "../../.."),
      env: { PATH: process.env.PATH, RUN_DIR: directory, PLATFORM_NS: "oce-system" },
      encoding: "utf8",
      timeout: 5_000,
    });
  }

  const load = 'source "$RUN_DIR/session.sh"';
  const stage = "source docs/snippets/openshell-quickstart/stage-fixed-gateway.sh";
  const general = `install -m 600 docs/snippets/openshell-quickstart/platform-kubernetes.sh "$RUN_DIR/platform.sh"`;
  const setup = `
    source "$RUN_DIR/operator-session.sh"
    namespace=example
    base=/namespaces/example
    agent=example
  `;
  // Observe the renderer arguments and the file handed to apply. Never contact a cluster.
  const record = `
    kube() {
      if [[ $1 == get && $2 == ns ]]; then
        [[ $* == 'get ns -l openclaw.dev/namespace=example -o json' ]] || return 1
        printf '%s\\n' '{"items":[{"metadata":{"name":"selected-tenant"}}]}'
      elif [[ $1 == apply ]]; then cat "$3"; else echo discovery >&2; fi
    }
    python3() {
      echo render >&2
      local tenant="" gateway=""
      while (( $# >= 2 )); do
        case $1 in
          --tenant) tenant=$2 ;;
          --openshell-namespace) gateway=$2 ;;
        esac
        shift
      done
      printf '%s %s\\n' "$tenant" "$gateway"
    }
  `;
  function check(script: string, gateway: string | null) {
    const commands = gateway
      ? ["deployment_network", "repository_network"]
      : ["deployment_preflight", "deployment_network", "repository_network"];
    for (const command of commands) {
      const result = shell(`${script}\n${record}\n${command}`);
      const detail = `${command}: ${result.stderr}`;
      if (gateway) {
        assert.equal(result.status, 0, detail);
        assert.equal(result.stdout, `selected-tenant ${gateway}\n`);
      } else {
        assert.equal(result.status, 1, detail);
        assert.match(result.stderr, /Both namespaces must be oce-system/);
        assert.doesNotMatch(result.stderr, /discovery|render/);
        assert.equal(result.stdout, "");
      }
    }
  }
  function run(script: string) {
    const result = shell(script);
    assert.equal(result.status, 0, result.stderr);
  }

  // Resume the early checkpoint in a fresh shell before saving the selected tenant.
  run(`${setup}\n${stage}\nsave_session`);
  run(`${load}
    [[ $namespace == example && $OPENSHELL_NAMESPACE == oce-system && -z \${TENANT_NAMESPACE:-} ]]
    TENANT_NAMESPACE=selected-tenant
    save_session
  `);
  check(`${load}\n[[ $OPENSHELL_NAMESPACE == oce-system ]]`, "oce-system");
  check(`${load}\nPLATFORM_NS=stale`, null);
  run(`${load}\nunset OPENSHELL_NAMESPACE\nsave_session`);
  check(load, "oce-system");
  check(`OPENSHELL_NAMESPACE=stale\n${load}`, null);

  for (const previous of ["", "OPENSHELL_NAMESPACE=stale"]) {
    run(`${setup}\n${general}\n${previous}\nsave_session`);
    const failed = shell(`${load}\ninstall() { return 1; }\n${stage} || exit 1\necho continued`);
    assert.equal(failed.status, 1);
    assert.equal(failed.stdout, "");

    // Recover the original tenant once, before saving. Check both the active shell and
    // the next shell so merely updating a variable or copying a file cannot pass.
    const refresh = `${load}\nTENANT_NAMESPACE=selected-tenant\n${stage}\nsave_session >/dev/null`;
    check(`${refresh}\nOPENSHELL_NAMESPACE=stale`, null);
    check(`${load}\n[[ $OPENSHELL_NAMESPACE == oce-system ]]`, "oce-system");
    check(`${load}\nOPENSHELL_NAMESPACE=stale`, null);
    run(`${load}\nOPENSHELL_NAMESPACE=stale\nsave_session`);
    check(load, null);
  }

  run(`${setup}
    ${general}
    TENANT_NAMESPACE=selected-tenant
    OPENSHELL_NAMESPACE=managed
    save_session
  `);
  check(load, "managed");

  // Exercise the real deploy caller with matching peers. A refusal only after the
  // POST is too late: older custom-Gateway sessions can predate tenant creation.
  await mkdir(join(directory, "kubernetes"));
  await writeFile(join(directory, "kubernetes/trusted-envoy-peers.sh"), "printf '[]\\n'\n");
  await writeFile(join(directory, "trusted-peers.json"), "[]\n");
  const requests = join(directory, "deploy-requests");
  const transport = `
    request() {
      printf '%s %s\\n' "$1" "$2" >> "$RUN_DIR/deploy-requests"
      case "$1 $2" in
        'POST /namespaces/example/agents/example/deploy') printf '%s\\n' '{"data":{"id":"revision"}}' ;;
        'GET /namespaces/example/agents/example/deployments/revision') printf '%s\\n' '{"data":{"status":"succeeded"}}' ;;
        'GET /namespaces/example/agents/example') printf '%s\\n' '{"data":{"activeRevisionId":"revision"}}' ;;
        *) return 1 ;;
      esac
    }
  `;
  for (const platform of [general, stage]) {
    for (const tenant of ["unset TENANT_NAMESPACE", "TENANT_NAMESPACE="]) {
      run(
        `${setup}\n${platform}\nOPENSHELL_NAMESPACE=${platform === general ? "managed" : "oce-system"}\n${tenant}\nsave_session`,
      );
      await writeFile(requests, "");
      const refused = shell(`${load}\n${record}\n${transport}\ndeploy_and_wait`);
      assert.equal(await readFile(requests, "utf8"), "", "missing tenant must prevent deploy POST");
      assert.equal(refused.status, 1, refused.stderr);
      assert.match(refused.stderr, /TENANT_NAMESPACE/u);
      assert.doesNotMatch(refused.stderr, /discovery|render/u);
    }
  }

  // Reuse the documented tenant lookup and general-Gateway save, then deploy
  // from another shell. The helper must retain both verified namespace choices.
  function guide(command: string) {
    const result = spawnSync(
      process.execPath,
      [
        "scripts/ci/k3d-quickstart/guide-bash.ts",
        "docs/guides/deploy/quickstart-session.md",
        command,
      ],
      { cwd: join(helpers, "../../.."), encoding: "utf8" },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }
  run(`${setup}\n${general}\nOPENSHELL_NAMESPACE=managed\nsave_session`);
  run(
    `${load}\n${record}\n${guide("tenant=$(kube get ns")}\n${guide('TENANT_NAMESPACE="$tenant"')}\n${guide(general)}`,
  );
  await writeFile(requests, "");
  const deployed = shell(
    `${load}\n[[ $TENANT_NAMESPACE == selected-tenant && $OPENSHELL_NAMESPACE == managed ]]\n${record}\n${transport}\ndeploy_and_wait`,
  );
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.equal(deployed.stdout, "selected-tenant managed\n");
  assert.equal(
    (await readFile(requests, "utf8")).split("\n").filter((line) => line.startsWith("POST "))
      .length,
    1,
  );
  assert.equal(await readFile(join(directory, "requested-revision"), "utf8"), "revision\n");
});

async function runBounded<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  let firstError: unknown;
  let failed = false;
  // Settle all in-flight probes before propagating a failure into namespace cleanup.
  await Promise.all(
    Array.from({ length: Math.min(limit, queue.length) }, async () => {
      while (!failed) {
        const item = queue.shift();
        if (item === undefined) {
          return;
        }
        try {
          await worker(item);
        } catch (error) {
          if (!failed) {
            failed = true;
            firstError = error;
          }
          return;
        }
      }
    }),
  );
  if (failed) {
    throw firstError;
  }
}

// These are CNI access checks against chart policies, not database, provider, or controller startup.
test(
  "production Helm policies enforce workload network access levels",
  {
    skip: requested
      ? false
      : "Select OCC_TEST_KUBERNETES_KUBECONFIG, CONTEXT, and IMAGE to verify access on disposable k3d.",
    timeout: 600_000,
  },
  async (t) => {
    const access = await createProductionNetworkAccess(t, { selection, image });
    const dependencies = ["dns", "database", "cluster"];
    const discovery = ["authentication", "catalog"];
    const optional = ["provider", "envoy", ...discovery];
    const discoveryWrongPorts = ["authenticationWrongPort", "catalogWrongPort"];
    const unrelated = [
      "unexpected",
      "databaseWrongPort",
      "clusterWrongPort",
      "exporterWrongPort",
      ...discoveryWrongPorts,
    ];
    const all = [...dependencies, "exporter", ...optional, ...unrelated, "providerWrongPort"];

    // Pre-install hooks run before the ordinary release policies exist.
    await access.install("bootstrap");
    await t.test("bootstrap reaches only DNS and its database", async () => {
      await access.verify({
        source: "initialization",
        allow: ["dns", "database"],
        deny: all.filter((target) => !["dns", "database"].includes(target)),
      });
    });

    // Apply every release policy, including the retained bootstrap hook: grants are additive.
    // All scenarios below run read-only CNI probes across distinct source Pods against
    // the same installed NetworkPolicy set, so bounded concurrency is safe.
    await access.install("installed");
    await t.test("installed access", { concurrency: probeConcurrency }, async (sub) => {
      await Promise.all(
        [
          ...["api", "worker"].map((source) => ({
            source,
            allow: all,
            deny: source === "worker" ? ["api"] : [],
          })),
          {
            source: "initialization",
            allow: dependencies,
            deny: ["exporter", ...optional, ...unrelated, "providerWrongPort"],
          },
          {
            source: "collector",
            allow: ["dns", "cluster", "exporter"],
            deny: ["database", ...optional, ...unrelated],
          },
          ...["unknown", "missing"].map((source) => ({ source, deny: all })),
          // An unrelated release is outside this release's selector, not implicitly default-denied.
          { source: "otherRelease", allow: all, deny: ["api"] },
          { source: "operator", allow: ["api"] },
          { source: "foreign", deny: ["api"] },
        ].map((scenario) =>
          sub.test(`installed access for ${scenario.source}`, () => access.verify(scenario)),
        ),
      );
    });

    // Optional destinations do not alter unrestricted control-plane egress. Their
    // own ingress policies still restrict which callers can connect.
    await access.install("optional");
    await t.test("optional routes", { concurrency: probeConcurrency }, async (sub) => {
      await Promise.all(
        [
          ...["api", "worker"].map((source) => ({ source, allow: all })),
          ...["initialization", "collector", "unknown", "missing", "otherRelease"].map(
            (source) => ({
              source,
              deny: optional,
            }),
          ),
        ].map((scenario) =>
          sub.test(`optional routes for ${scenario.source}`, () => access.verify(scenario)),
        ),
      );
    });

    await t.test(
      "public Gateway peers and preview egress follow the enabled purposes",
      async () => {
        await access.setGatewayPurposes(["sandbox", "channels"]);
        await access.verify({ source: "operator", allow: ["publicEnvoy"], deny: ["envoy"] });
        // The API matches only the namespace and the foreign operator matches only
        // the Pod labels. Neither may reach the public port.
        for (const source of ["api", "foreign"]) {
          await access.verify({ source, deny: ["publicEnvoy"] });
        }
        await access.verify({ source: "envoy", allow: ["gateway", "preview"] });

        await access.setGatewayPurposes(["channels"]);
        await access.verify({ source: "operator", allow: ["publicEnvoy"] });
        await access.verify({ source: "envoy", allow: ["gateway"], deny: ["preview"] });

        // Switching purposes restores preview egress without changing public peers.
        await access.setGatewayPurposes(["sandbox"]);
        await access.verify({ source: "operator", allow: ["publicEnvoy"] });
        await access.verify({ source: "envoy", allow: ["gateway", "preview"] });

        await access.setGatewayPurposes([]);
        // The proxy can still reach its own listener after all external peers lose access.
        await access.verify({ source: "operator", deny: ["publicEnvoy"], controlSource: "envoy" });
        await access.verify({ source: "api", allow: ["envoy"] });
        await access.verify({ source: "envoy", allow: ["gateway"], deny: ["preview"] });
      },
    );

    // Exercise the actual Compute-generated revision policy against the CNI.
    await access.installPublicReaderRevisions();
    await t.test("only the selected revision reaches the exact public reader peer", async () => {
      await runBounded(
        [
          {
            source: "selectedreader",
            allow: ["publicReader"],
            deny: ["publicReaderWrongPort", "unexpected"],
          },
          { source: "oldreader", deny: ["publicReader", "publicReaderWrongPort"] },
        ],
        probeConcurrency,
        (scenario) => access.verify(scenario),
      );
    });

    await t.test(
      "the public OpenShell quickstart preserves scoped management access across tenants",
      async (t) => {
        // Real listeners, Services, renderer output and CNI enforce this boundary. These
        // probes do not run OpenShell, an Agent lifecycle, or a model turn.
        await access.installOpenShellManagement(0);
        const ports = {
          allow: ["management"],
          deny: ["managementWrongPort"],
          controlSource: "management",
        };
        // Observe isolation before checking grants so policy propagation cannot make
        // an unrestricted connection look like a successful renderer allowance. The
        // same-release initialization Pod must not inherit the API/worker grant.
        await runBounded(
          [
            "ordinary",
            "tenantsupervisor",
            "foreignsupervisor",
            "supervisor1",
            "managementinitialization",
          ],
          probeConcurrency,
          (source) =>
            access.verify({
              source,
              deny: ["management", "managementWrongPort"],
              controlSource: "management",
            }),
        );
        await runBounded(
          ["supervisor0", "gateway0", "managementapi", "managementworker"],
          probeConcurrency,
          (source) => access.verify({ source, ...ports }),
        );

        // Wait for the second tenant's grant before rechecking the first. An overwritten
        // policy must not pass while the CNI still serves the previous policy.
        await access.installOpenShellManagement(1);
        await runBounded(["supervisor1", "gateway1"], probeConcurrency, (source) =>
          access.verify({ source, ...ports }),
        );
        await runBounded(
          [
            { source: "supervisor0", ...ports },
            { source: "gateway0", ...ports },
            {
              source: "foreignsupervisor",
              deny: ["management"],
              controlSource: "management",
            },
          ],
          probeConcurrency,
          (scenario) => access.verify(scenario),
        );

        await access.confirmManagementPortControls();

        await t.test(
          "Git-enabled management egress preserves DNS and current API endpoints",
          async () => {
            await access.installManagementRepositoryAccess();
            const allowed = [
              "dns",
              "dnsTcp",
              "kubernetesApi",
              "managementApi",
              "withdrawnManagementApi",
              "managementGit",
              "managementGitService",
            ];
            const denied = [
              "managementApiWrongPort",
              "withdrawnManagementApiWrongPort",
              "managementGitWrongPort",
              "unexpected",
            ];
            // Observe the newly installed management egress policy before sampling
            // gateway denials so CNI propagation cannot let the gateway check pass
            // against the previous policy.
            await access.verify({ source: "management", allow: allowed, deny: denied });
            // The Agent's tenant gateway must not inherit management-only API or Git
            // grants even though repository_network also emits supervisor policies.
            await access.verify({
              source: "gateway0",
              deny: [
                "managementApi",
                "withdrawnManagementApi",
                "managementGit",
                "managementGitService",
              ],
            });
            await access.withdrawManagementApiEndpoint();
            await access.verify({
              source: "management",
              allow: allowed.filter((name) => name !== "withdrawnManagementApi"),
              deny: [...denied, "withdrawnManagementApi"],
            });
            // A controlled discovery snapshot contains only the acknowledged
            // proxy slice; the native cluster API endpoints remain unchanged.
            // Re-admit both backends before each withdrawal: readiness=false and
            // an empty placeholder slice must each remove previously live grants.
            for (const empty of [false, true]) {
              await access.useOwnedManagementApiDiscovery();
              await access.verify({
                source: "management",
                allow: allowed.filter((name) => name !== "kubernetesApi"),
                deny: denied,
              });
              await access.withdrawAllManagementApiEndpoints({ empty });
              await access.verify({
                source: "management",
                allow: ["dns", "dnsTcp", "managementGit", "managementGitService"],
                deny: [...denied, "managementApi", "withdrawnManagementApi"],
              });
            }
          },
        );

        // Withdrawing one supervisor policy must preserve both the other tenant and
        // the independent per-Agent gateway grant.
        await access.withdrawSupervisorGrant(1);
        await access.verify({
          source: "supervisor1",
          deny: ["management"],
          controlSource: "management",
        });
        await runBounded(["supervisor0", "gateway1"], probeConcurrency, (source) =>
          access.verify({ source, ...ports }),
        );

        // Each ingress grant depends on its own namespace identity, not just Pod labels.
        // Remove the Workspace label first and confirm the independent Gateway remains allowed.
        await access.removeWorkspaceOwnership(0);
        await access.verify({
          source: "supervisor0",
          deny: ["management"],
          controlSource: "management",
        });
        await access.verify({ source: "gateway0", ...ports });
        await access.removeTenantOwnership(0);
        await access.verify({
          source: "gateway0",
          deny: ["management"],
          controlSource: "management",
        });
        // Uninstall consumes the policy sets recorded by both deployments.
        await access.removeRecordedServicePolicies();
      },
    );
  },
);
