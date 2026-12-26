import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import type {
  InstallationDeploymentInventory,
  InstallationDeploymentInventoryAgent,
  InstallationDeploymentInventoryNamespace,
} from "@openclaw-enterprise/contracts";
import { optionalField, record, type RecoveryState } from "./production-upgrade-recovery-state.ts";
import { execute, newController } from "./production-upgrade-recovery-tools.ts";

// The command fixture also accepts deliberately malformed JSON and raw stdout.
// Undefined object fields are omitted when the fixture serializes its state.
type JsonObject = { readonly [key: string]: JsonValue | undefined };
type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;

type FixtureOptions = {
  agent?: true;
  controllerOnly?: true;
  candidates?: true;
  inventoryRequiresApi?: true;
  activeRevisionResponse?: JsonObject | string;
  inventoryNamespaces?: readonly (InstallationDeploymentInventoryNamespace | JsonObject)[];
  inventoryResponses?: readonly (InstallationDeploymentInventory | JsonObject | string)[];
};

type UpgradeFixture = {
  directory: string;
  evidence: string;
  run(...args: string[]): Promise<unknown>;
  failNext(fault: string): Promise<void>;
  state(): Promise<RecoveryState>;
  events(): Promise<string[]>;
};

const emptyInventory: InstallationDeploymentInventory = {
  installationId: "ins_test",
  namespaces: [],
};

const readyNamespace = {
  id: "ns_test",
  status: "ready",
} satisfies Pick<InstallationDeploymentInventoryNamespace, "id" | "status">;

const retainedAgent = {
  id: "agt_test",
  status: "active",
  desiredRuntimeState: "running",
  executionMode: "embedded",
  activeRevisionId: "rev_old",
  deploymentInProgress: false,
} satisfies InstallationDeploymentInventoryAgent;

export function restartInventory(
  repositoryWorkerRestart:
    | InstallationDeploymentInventoryAgent["repositoryWorkerRestart"]
    | "missing" = "reverification-supported",
  revision = retainedAgent.activeRevisionId,
): InstallationDeploymentInventory {
  const agent: InstallationDeploymentInventoryAgent = {
    ...retainedAgent,
    activeRevisionId: revision,
    ...(repositoryWorkerRestart === "missing" ? {} : { repositoryWorkerRestart }),
  };
  return {
    ...emptyInventory,
    namespaces: [{ ...readyNamespace, agents: [agent] }],
  };
}

function assertWritersUntouched(state: RecoveryState): void {
  assert.equal(state.version, 1);
  assert.equal(state.api, 1);
  assert.equal(state.worker, 1);
  assert.equal(state.dispatches, 0);
}

export function registerRetainedFleetPreflightTests(
  fixture: (t: TestContext, options: FixtureOptions) => Promise<UpgradeFixture>,
  injectedFault: { code: number },
): void {
  // Run the actual upgrade shell with independent command responses and real JSON tools.
  // This protects refusal before quiescence; it does not prove a live cluster upgrade.
  test("combined replacement accepts a revision from before saved Harness overrides", async (t) => {
    const f = await fixture(t, {
      agent: true,
      activeRevisionResponse: {
        namespaceId: "ns_test",
        agentId: "agt_test",
        id: "rev_old",
        harness: { id: "openclaw", version: "1", mode: "embedded" },
      },
    });
    await f.run("--controller-image", newController, "--preflight-only");
    assertWritersUntouched(await f.state());
    const summary = join(f.evidence, "inventory", "ns_test--agt_test--rev_old.json");
    assert.deepEqual(JSON.parse(await readFile(summary, "utf8")), {
      namespaceId: "ns_test",
      agentId: "agt_test",
      revisionId: "rev_old",
    });
  });

  test("controller-only upgrades refuse incompatible active Harness snapshots before writes", async (t) => {
    const snapshot = {
      id: "rev_old",
      namespaceId: "ns_test",
      agentId: "agt_test",
      configuration: { privateSetting: "tenant-native-value" },
      harness: { id: "codex", version: "1", mode: "dedicated", overrides: {}, configuration: {} },
    };
    for (const [name, response, readFailure = false] of [
      [
        "missing settings",
        { ...snapshot, harness: { id: "codex", version: "1", mode: "dedicated" } },
      ],
      ["null settings", { ...snapshot, harness: { ...snapshot.harness, configuration: null } }],
      ["array overrides", { ...snapshot, harness: { ...snapshot.harness, overrides: [] } }],
      ["invalid Sandbox Driver ID", { ...snapshot, sandboxDriverId: [] }],
      ["wrong revision", { ...snapshot, id: "rev_other" }],
      [
        "unreadable snapshot",
        {
          id: snapshot.id,
          namespaceId: snapshot.namespaceId,
          agentId: snapshot.agentId,
          configurationReadError: { code: "SAVED_CONFIGURATION_UNREADABLE", field: "plugins" },
        },
      ],
      ["denied read", "denied"],
      ["empty snapshot output", ""],
      ["malformed snapshot output", "{"],
      ["failed read after valid output", snapshot, true],
      ["duplicate snapshots", `${JSON.stringify(snapshot)}\n${JSON.stringify(snapshot)}`],
      [
        "invalid snapshot followed by valid snapshot",
        `${JSON.stringify({ ...snapshot, id: "rev_other" })}\n${JSON.stringify(snapshot)}`,
      ],
    ] as const) {
      await t.test(name, async (t) => {
        const f = await fixture(t, {
          agent: true,
          controllerOnly: true,
          activeRevisionResponse: response,
        });
        if (readFailure) {
          await f.failNext("revision-read-failure");
        }
        await assert.rejects(
          f.run(),
          readFailure || response === "denied"
            ? /cannot read active revision/u
            : /missing or unreadable saved Harness settings/u,
        );
        assert.deepEqual(await f.events(), ["revision-read rev_old"]);
        const state = await f.state();
        assertWritersUntouched(state);
        assert.deepEqual(optionalField(state.preflight, "created") ?? [], []);
        const inventoryFiles = await readdir(join(f.evidence, "inventory"));
        if (readFailure) {
          assert.deepEqual(
            inventoryFiles.filter((file) => file.endsWith(".json")),
            ["deployment-inventory.json", "restart-preflight.json"],
          );
        }
        for (const file of inventoryFiles) {
          assert.doesNotMatch(
            await readFile(join(f.evidence, "inventory", file), "utf8"),
            /tenant-native-value/u,
          );
        }
      });
    }
    const agent = {
      id: "agt_valid",
      status: "active",
      desiredRuntimeState: "stopped",
      executionMode: "dedicated",
      activeRevisionId: "rev_old",
      deploymentInProgress: false,
    } satisfies InstallationDeploymentInventoryAgent;
    const namespace = {
      ...readyNamespace,
      agents: [agent],
    } satisfies InstallationDeploymentInventoryNamespace;
    // One valid row must not hide another row whose state cannot be classified.
    for (const [name, field, value] of [
      ["missing deployment state", "deploymentInProgress", undefined],
      ["null deployment state", "deploymentInProgress", null],
      ["nonboolean deployment state", "deploymentInProgress", "false"],
      ["missing desired runtime state", "desiredRuntimeState", undefined],
      ["unknown desired runtime state", "desiredRuntimeState", "unknown"],
      ["missing Agent status", "status", undefined],
      ["missing Agent ID", "id", undefined],
      ["unknown execution mode", "executionMode", "unknown"],
      ["null active revision", "activeRevisionId", null],
    ] as const) {
      await t.test(name, async (t) => {
        const invalid = {
          ...agent,
          id: "agt_test",
          desiredRuntimeState: "running",
          [field]: value,
        };
        const f = await fixture(t, {
          controllerOnly: true,
          inventoryNamespaces: [{ ...namespace, agents: [invalid, agent] }],
        });
        await assert.rejects(f.run(), /deployment inventory/u);
        assert.deepEqual(await f.events(), []);
        const state = await f.state();
        assert.deepEqual(optionalField(state.preflight, "created") ?? [], []);
        assertWritersUntouched(state);
      });
    }
    for (const [name, namespaces] of [
      ["missing Namespaces", undefined],
      ["nonarray Namespaces", {}],
      ["missing Agents", [{ ...namespace, agents: undefined }]],
      ["missing Namespace ID", [{ ...namespace, id: undefined }]],
      ["unknown Namespace status", [{ ...namespace, status: "unknown" }]],
    ] as const) {
      await t.test(name, async (t) => {
        // The same common inventory gate protects runtime upgrades as well.
        const f = await fixture(t, {
          inventoryResponses: [{ installationId: "ins_test", namespaces }],
        });
        await assert.rejects(f.run(), /deployment inventory/u);
        assert.deepEqual(await f.events(), []);
        const state = await f.state();
        assert.deepEqual(optionalField(state.preflight, "created") ?? [], []);
        assertWritersUntouched(state);
      });
    }
    const pendingDedicatedNamespace: InstallationDeploymentInventoryNamespace = {
      ...readyNamespace,
      agents: [
        {
          id: "agt_test",
          status: "active",
          desiredRuntimeState: "running",
          executionMode: "dedicated",
          activeRevisionId: "rev_old",
          deploymentInProgress: true,
        },
      ],
    };
    await t.test(
      "pending deployment refuses before reading an about-to-change snapshot",
      async (t) => {
        const f = await fixture(t, {
          controllerOnly: true,
          inventoryNamespaces: [pendingDedicatedNamespace],
        });
        await assert.rejects(f.run(), /nonterminal Agent work/u);
        assert.deepEqual(await f.events(), []);
        const state = await f.state();
        assertWritersUntouched(state);
        assert.deepEqual(optionalField(state.preflight, "created") ?? [], []);
      },
    );
    await t.test("a stopped Agent may omit its active revision", async (t) => {
      const { activeRevisionId, ...stopped } = agent;
      const f = await fixture(t, {
        controllerOnly: true,
        inventoryNamespaces: [{ ...namespace, agents: [stopped] }],
      });
      await f.run();
      assert.ok(existsSync(join(f.evidence, "completed")));
      assert.equal(
        (await f.events()).some((event) => event.startsWith("revision-read")),
        false,
      );
    });
    const boxNamespace: InstallationDeploymentInventoryNamespace = {
      ...readyNamespace,
      agents: [
        { ...retainedAgent, executionMode: "dedicated", repositoryWorkerRestart: "not-applicable" },
      ],
    };
    // Stop and deletion can leave a Pod and credential copy without a Git assessment.
    const stopping = { ...agent, id: snapshot.agentId };
    const managed = { ...snapshot, sandboxDriverId: "strands-box-sandbox-stock-model-source-v1" };
    for (const [name, target, rehearsal] of [
      ["running", boxNamespace, false],
      ["stopping", { ...readyNamespace, agents: [stopping] }, false],
      ["deleting", { ...readyNamespace, agents: [{ ...stopping, status: "deleting" }] }, true],
    ] as const) {
      const action = rehearsal ? "rehearsal" : "apply";
      await t.test(
        `managed Box blocks controller ${action} for a ${name} Agent without Git`,
        async (t) => {
          const f = await fixture(t, {
            controllerOnly: true,
            inventoryNamespaces: [target],
            activeRevisionResponse: managed,
          });
          await assert.rejects(f.run(...(rehearsal ? ["--preflight-only"] : [])), {
            code: 1,
            message: /ns_test.*agt_test.*rev_old.*managed Box/u,
          });
          assertWritersUntouched(await f.state());
          assert.deepEqual(await f.events(), ["revision-read rev_old"]);
          assert.equal(existsSync(join(f.evidence, "prepared")), false);
          assert.equal(
            existsSync(join(f.evidence, "preflight-blocked-original-worker")),
            rehearsal,
          );
        },
      );
    }
    await t.test(
      "a requested runtime replacement happens too late to retire managed Box",
      async (t) => {
        const f = await fixture(t, {
          inventoryNamespaces: [boxNamespace],
          activeRevisionResponse: managed,
        });
        await assert.rejects(f.run("--controller-image", newController), /uses managed Box/u);
        assertWritersUntouched(await f.state());
        assert.deepEqual(await f.events(), ["revision-read rev_old"]);
      },
    );
    await t.test("a retained revision must be readable while Stop is pending", async (t) => {
      const f = await fixture(t, {
        controllerOnly: true,
        inventoryNamespaces: [{ ...readyNamespace, agents: [stopping] }],
        activeRevisionResponse: "denied",
      });
      await assert.rejects(f.run(), /cannot read active revision/u);
      assertWritersUntouched(await f.state());
      assert.deepEqual(await f.events(), ["revision-read rev_old"]);
    });
    await t.test("a dedicated Box key permits controller-only retention", async (t) => {
      const f = await fixture(t, {
        inventoryNamespaces: [boxNamespace],
        controllerOnly: true,
        activeRevisionResponse: {
          ...snapshot,
          sandboxDriverId: "strands-box-sandbox-stock-model-credential-preview-v1",
        },
      });
      await f.run();
      assert.equal((await f.state()).dispatches, 0);
      assert.ok(existsSync(join(f.evidence, "completed")));
      assert.equal((await f.events())[0], "revision-read rev_old");
      const files = await readdir(join(f.evidence, "inventory"));
      const summaries = files.filter(
        (file) =>
          file.endsWith(".json") &&
          ![
            "deployment-inventory.json",
            "restart-preflight.json",
            "before-stop.json",
            "before-stop-selection.json",
          ].includes(file),
      );
      assert.equal(summaries.length, 1);
      assert.deepEqual(
        JSON.parse(await readFile(join(f.evidence, "inventory", summaries[0]!), "utf8")),
        {
          namespaceId: "ns_test",
          agentId: "agt_test",
          revisionId: "rev_old",
          savedHarnessSettings: "readable",
        },
      );
    });
  });

  test("standalone controller preflight checks the candidate while the original worker is required", async (t) => {
    const f = await fixture(t, {
      agent: true,
      controllerOnly: true,
      inventoryResponses: [restartInventory("original-worker-required")],
    });
    await assert.rejects(f.run("--preflight-only"), {
      code: 1,
      message: /Candidate startup and migration checks passed.*upgrade remains blocked/su,
    });
    for (const component of ["api", "worker", "migration"]) {
      assert.ok(existsSync(join(f.evidence, `preflight-${component}.log`)));
    }
    const repository = fileURLToPath(new URL("../..", import.meta.url));
    const { stdout } = await execute(
      "scripts/upgrade-production",
      ["status", "--evidence-dir", f.evidence],
      { cwd: repository },
    );
    assert.match(stdout, /Candidate startup and migration checks passed/u);
    assert.match(stdout, /blocked because retained Agent revisions require their original worker/u);
    assert.match(stdout, /No deployment was prepared/u);
    for (const marker of [".upgrade-lock", "prepared", "helm-started", "completed"]) {
      assert.equal(existsSync(join(f.evidence, marker)), false, marker);
    }
    const state = await f.state();
    assertWritersUntouched(state);
    assert.deepEqual(optionalField(state.preflight, "jobs"), {});
    assert.deepEqual(optionalField(state.preflight, "secrets"), {});
    assert.deepEqual(await f.events(), ["revision-read rev_old"]);
    await assert.rejects(f.run("--resume"), /not a prepared deployment/u);
  });

  test("standalone preflight refuses unknown assessments among known original-worker requirements", async (t) => {
    const f = await fixture(t, {
      controllerOnly: true,
      inventoryNamespaces: [
        {
          ...readyNamespace,
          // The omitted Agent blocks candidate checks. The operator must still see why.
          agents: [
            ...Array.from({ length: 10 }, (_, index) => ({
              ...retainedAgent,
              id: `agt_${index}`,
              repositoryWorkerRestart: "original-worker-required" as const,
            })),
            { ...retainedAgent, repositoryWorkerRestart: "unknown" },
          ],
        },
      ],
    });
    const inventory = join(f.evidence, "inventory", "deployment-inventory.json");
    await assert.rejects(f.run("--preflight-only"), (error: unknown) => {
      assert.ok(error instanceof Error && "code" in error && "stderr" in error);
      assert.equal(error.code, 1);
      assert.ok(typeof error.stderr === "string");
      assert.match(error.stderr, /cannot safely pass the repository worker-restart preflight/u);
      assert.match(
        error.stderr,
        /Candidate startup and migration checks did not run because at least one restart assessment is unknown or missing\./u,
      );
      assert.equal(
        error.stderr.split("\n").filter((line) => line.startsWith("  Namespace ")).length,
        10,
      );
      assert.doesNotMatch(error.stderr, /Agent "agt_test"/u);
      assert.ok(error.stderr.includes(`Inspect ${inventory} for the complete inventory.`));
      assert.match(error.stderr, /No additional OCC writer was stopped\./u);
      return true;
    });
    assert.deepEqual(await f.events(), []);
    const state = await f.state();
    assert.deepEqual(optionalField(state.preflight, "created") ?? [], []);
    assertWritersUntouched(state);
  });

  // These cases exercise the shipped shell and real jq against external command
  // responses. Driver integration separately proves the server's assessment.
  test("repository restart preflight refuses unsafe or incomplete retained fleets before writes", async (t) => {
    const disposition = (reason: string) =>
      new RegExp(`Namespace "ns_test", Agent "agt_test", revision "rev_old": ${reason}`, "u");
    const unsafeDisposition = disposition("unknown");
    const futureInventory = {
      ...emptyInventory,
      namespaces: [
        {
          ...readyNamespace,
          agents: [{ ...retainedAgent, repositoryWorkerRestart: "future-value" }],
        },
      ],
    };
    for (const [name, response, expected] of [
      [
        "original-worker-required",
        restartInventory("original-worker-required"),
        disposition("original-worker-required"),
      ],
      ["unknown", restartInventory("unknown"), unsafeDisposition],
      // An older controller omits the field. The refusal must say so and link the recovery reference.
      [
        "missing",
        restartInventory("missing"),
        /assessment-unavailable[\s\S]*does not report this assessment[\s\S]*worker-replacement\.md/u,
      ],
      ["future-value", futureInventory, unsafeDisposition],
      ["denied", "denied", /cannot read the complete deployment inventory/u],
      ["empty output", "", /inventory is incomplete/u],
      [
        "multiple documents",
        JSON.stringify(restartInventory()) + "\n" + JSON.stringify(restartInventory()),
        /inventory is incomplete/u,
      ],
      // A later valid document must not hide an earlier ownership mismatch.
      [
        "invalid inventory followed by valid inventory",
        JSON.stringify({ installationId: "ins_other", namespaces: [] }) +
          "\n" +
          JSON.stringify(restartInventory()),
        /inventory is incomplete/u,
      ],
    ] as const) {
      await t.test(name, async (t) => {
        const f = await fixture(t, { controllerOnly: true, inventoryResponses: [response] });
        await assert.rejects(f.run(), expected);
        assert.deepEqual(await f.events(), []);
        const state = await f.state();
        assert.deepEqual(optionalField(state.preflight, "created") ?? [], []);
        assertWritersUntouched(state);
      });
    }
  });

  test("repository restart preflight refreshes selections immediately before stopping writers", async (t) => {
    for (const [name, initial, fresh] of [
      [
        "new revision",
        restartInventory(),
        restartInventory("reverification-supported", "rev_changed"),
      ],
      ["changed assessment", restartInventory(), restartInventory("not-applicable")],
      [
        "requires original worker",
        restartInventory(),
        restartInventory("original-worker-required"),
      ],
      ["new Agent", emptyInventory, restartInventory()],
      ["lost access", restartInventory(), "denied"],
    ] as const) {
      await t.test(name, async (t) => {
        const f = await fixture(t, {
          controllerOnly: true,
          inventoryResponses: [initial, fresh],
        });
        await assert.rejects(
          f.run(),
          /inventory selections or repository restart assessments changed|cannot read the complete deployment inventory|original-worker-required/u,
        );
        const state = await f.state();
        assert.equal(state.inventoryReadCount, 2);
        assertWritersUntouched(state);
        assert.equal(
          (await f.events()).some((event) => event.startsWith("scale-")),
          false,
        );
      });
    }
  });

  test("repository restart preflight permits positively assessed or empty fleets without deploying", async (t) => {
    for (const [name, inventory] of [
      ["supported", restartInventory()],
      ["no repository access", restartInventory("not-applicable")],
      ["empty", emptyInventory],
    ] as const) {
      await t.test(name, async (t) => {
        const f = await fixture(t, {
          controllerOnly: true,
          inventoryResponses: [inventory, inventory],
        });
        await f.run();
        const state = await f.state();
        assert.equal(state.inventoryReadCount, 2);
        assert.equal(state.dispatches, 0);
        assert.equal(state.version, 2);
        assert.equal((await f.events()).filter((event) => event.startsWith("scale-")).length, 2);
      });
    }
  });

  test("worker quiescence refuses a zero replica count without this upgrade's stop acknowledgement", async (t) => {
    for (const [scenario, fault, events] of [
      ["fresh", null, []],
      ["external stop", "fail-scale-worker", ["scale-api"]],
      ["lost acknowledgement", "lost-worker-stop-response", ["scale-api", "scale-worker"]],
    ] as const) {
      await t.test(scenario, async (t) => {
        const f = await fixture(t, { controllerOnly: true, candidates: true });
        if (fault) {
          await f.failNext(fault);
          await assert.rejects(f.run(), injectedFault);
        }
        const stopFiles = ["current-worker-deployment.json", "quiescence-worker-patch.json"].map(
          (name) => join(f.evidence, name),
        );
        const originalStop = fault && (await Promise.all(stopFiles.map((path) => readFile(path))));
        const state = await f.state();
        assert.equal(state.worker, scenario === "lost acknowledgement" ? 0 : 1);
        if (scenario !== "lost acknowledgement") {
          // Scale to zero outside the upgrade while retaining the same Deployment.
          state.worker = 0;
          state.deploymentIdentities = {
            ...record(state.deploymentIdentities ?? {}, "Deployment identities"),
            worker: { uid: "worker-deployment-uid", generation: 2, resourceVersion: "2" },
          };
          await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
        }
        assert.deepEqual(await f.events(), events);
        const refusal = f.run(...(scenario === "fresh" ? [] : ["--resume"]));
        await assert.rejects(
          refusal,
          /worker Deployment .* is at zero replicas without a confirmed stop/u,
        );
        // A fresh refusal leaves no request. Resume retains the original one-to-zero request.
        if (originalStop) {
          assert.deepEqual(
            await Promise.all(stopFiles.map((path) => readFile(path))),
            originalStop,
            "resume must preserve the original Worker stop request and observation",
          );
        } else {
          assert.deepEqual(
            stopFiles.map((path) => existsSync(path)),
            [false, false],
          );
        }
        await assert.rejects(refusal, /worker-stop-confirmed\.json/u);
        const observed: unknown = JSON.parse(
          await readFile(join(f.evidence, "observed-worker-deployment.json"), "utf8"),
        );
        assert.equal(optionalField(optionalField(observed, "spec"), "replicas"), 0);
        assert.deepEqual(await f.events(), events);
        const refused = await f.state();
        assert.equal(refused.api, scenario === "fresh" ? 1 : 0);
        assert.equal(refused.worker, 0);
        assert.equal(refused.version, 1);
        assert.deepEqual(refused.secret, state.secret);
        assert.equal(refused.dispatches, 0);
        for (const name of [
          "worker-stop-confirmed.json",
          "helm-started",
          "database-migration-handoff.json",
        ]) {
          assert.equal(existsSync(join(f.evidence, name)), false);
        }
      });
    }
  });

  test("worker quiescence refuses a stale stop acknowledgement on resume", async (t) => {
    for (const change of ["replacement UID", "same UID scaled up and down"] as const) {
      await t.test(change, async (t) => {
        const f = await fixture(t, { controllerOnly: true, candidates: true });
        await f.failNext("lost-secret-response");
        await assert.rejects(f.run(), injectedFault);
        const state = await f.state();
        assert.equal(state.worker, 0);
        const identities = record(state.deploymentIdentities, "Deployment identities");
        const worker = record(identities.worker, "worker identity");
        if (change === "replacement UID") {
          worker.uid = "replacement-worker-uid";
        } else {
          worker.generation = Number(worker.generation) + 2;
        }
        worker.resourceVersion = String(Number(worker.resourceVersion) + 2);
        await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
        const events = await f.events();
        await assert.rejects(f.run("--resume"), {
          message:
            /worker Deployment .* is at zero replicas without a confirmed stop[\s\S]*selected release, mounted Installation Secret, and database migration history are compatible before taking any recovery action/u,
        });
        assert.deepEqual(await f.events(), events);
        assert.equal((await f.state()).version, 1);
        assert.equal(existsSync(join(f.evidence, "helm-started")), false);
      });
    }
  });

  test("worker quiescence refuses generation drift after drain", async (t) => {
    const f = await fixture(t, { controllerOnly: true, candidates: true });
    const before = await f.state();
    await f.failNext("drift-worker-generation-after-drain");
    await assert.rejects(
      f.run(),
      /worker Deployment .* is at zero replicas without a confirmed stop/u,
    );

    const readEvidence = async (name: string): Promise<unknown> =>
      JSON.parse(await readFile(join(f.evidence, name), "utf8"));
    const receipt = record(await readEvidence("worker-stop-confirmed.json"), "worker stop receipt");
    const initial = record(await readEvidence("current-worker-deployment.json"), "initial worker");
    const drained = record(
      await readEvidence("quiescence-worker-deployment.json"),
      "drained worker",
    );
    const generation = Number(optionalField(initial.metadata, "generation"));
    assert.equal(receipt.generation, generation + 1);
    assert.deepEqual(await readEvidence("quiescence-pods.json"), { items: [] });
    const live = record(drained.metadata, "drained Worker metadata");
    assert.equal(optionalField(drained.spec, "replicas"), 0);

    // Refusal keeps both writers stopped without handing off, replacing the Secret, or applying Helm.
    assert.deepEqual(await f.events(), ["scale-api", "scale-worker"]);
    const refused = await f.state();
    const stopped = record(
      optionalField(refused.deploymentIdentities, "worker"),
      "persisted Worker identity",
    );
    assert.equal(stopped.uid, receipt.uid);
    assert.equal(stopped.generation, generation + 2);
    assert.equal(
      stopped.resourceVersion,
      String(Number(optionalField(initial.metadata, "resourceVersion")) + 2),
    );
    assert.equal(live.uid, stopped.uid);
    assert.equal(live.generation, stopped.generation);
    assert.equal(live.resourceVersion, stopped.resourceVersion);
    assert.equal(refused.api, 0);
    assert.equal(refused.worker, 0);
    assert.equal(refused.version, 1);
    assert.deepEqual(refused.secret, before.secret);
    assert.equal(refused.dispatches, 0);
    for (const name of ["helm-started", "database-migration-handoff.json"]) {
      assert.equal(existsSync(join(f.evidence, name)), false);
    }
  });

  test("repository restart preflight resumes prospectively only while the worker still runs", async (t) => {
    await t.test(
      "stopped API must be available for fresh inventory before the remaining stop",
      async (t) => {
        const inventory = restartInventory();
        const f = await fixture(t, {
          controllerOnly: true,
          inventoryRequiresApi: true,
          inventoryResponses: [
            inventory,
            inventory,
            inventory,
            restartInventory("original-worker-required"),
            inventory,
          ],
        });
        await f.failNext("fail-scale-worker");
        await assert.rejects(f.run(), injectedFault);
        assert.deepEqual(
          (await f.events()).filter((event) => event.startsWith("scale-")),
          ["scale-api"],
        );
        await assert.rejects(
          f.run("--resume"),
          /cannot read the complete deployment inventory before stopping the worker.*restore the existing API under exclusive maintenance only after verifying compatibility/u,
        );
        assert.equal((await f.state()).api, 0);
        assert.equal((await f.state()).worker, 1);
        assert.equal((await f.state()).version, 1);
        assert.equal((await f.state()).dispatches, 0);
        // Once the operator restores the old API, an unsafe fresh assessment still
        // refuses. Earlier positive evidence cannot authorize the remaining stop.
        const state = await f.state();
        state.api = 1;
        await writeFile(join(f.directory, "state.json"), JSON.stringify(state));
        await assert.rejects(f.run("--resume"), /original-worker-required/u);
        assert.equal((await f.state()).api, 1);
        await f.run("--resume");
        assert.equal((await f.state()).dispatches, 0);
        assert.equal((await f.events()).filter((event) => event === "scale-worker").length, 1);
      },
    );
    await t.test(
      "after stopping both writers recovery does not replay stops or reread inventory",
      async (t) => {
        const inventory = restartInventory();
        const f = await fixture(t, {
          controllerOnly: true,
          candidates: true,
          inventoryResponses: [inventory, inventory, "denied"],
        });
        await f.failNext("lost-secret-response");
        await assert.rejects(f.run(), injectedFault);
        const count = (await f.state()).inventoryReadCount;
        assert.equal((await f.state()).worker, 0);
        assert.equal(existsSync(join(f.evidence, "helm-started")), false);
        await f.run("--resume");
        const [retry] = (await readdir(f.evidence)).filter((name) =>
          name.startsWith("upgrade-preflight-resume."),
        );
        assert.ok(retry && existsSync(join(f.evidence, retry, "startup-preflight-passed")));
        assert.equal((await f.state()).inventoryReadCount, count);
        assert.equal((await f.events()).filter((event) => event.startsWith("scale-")).length, 2);
        assert.equal((await f.state()).dispatches, 0);
      },
    );
  });
}
