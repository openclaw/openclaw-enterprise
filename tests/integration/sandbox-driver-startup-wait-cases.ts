import assert from "node:assert/strict";
import test from "node:test";
import {
  SandboxHarnessRuntime,
  type HarnessResources,
} from "../../apps/controller/src/drivers/compute/kubernetes/harness/runtime.ts";
import { OpenShellGatewayUnavailableError } from "../../apps/controller/src/drivers/sandbox/openshell-gateway-errors.ts";
import { storedSandbox } from "./sandbox-driver-gateway-response-fixture.ts";
import { openShellDriver } from "./sandbox-driver-openshell-fixture.ts";
import { completeWorkspaceRevision } from "./sandbox-driver-revision-fixture.ts";
import { buildSandboxInstallation } from "./sandbox-driver-startup-installation-fixture.ts";
import {
  KubernetesObjectApi,
  harnessService,
  namespaceContext,
  ownedWorkspace,
  runtimeSandboxFixture,
} from "./sandbox-driver-startup-orchestration.ts";
import { workspaceGatewayClient } from "./sandbox-workspace-gateway-fixture.ts";

function stubHarnessResources(
  readHarnessTransportToken?: HarnessResources<unknown>["readHarnessTransportToken"],
): HarnessResources<unknown> {
  const unexpected = () => {
    throw new Error("unexpected HarnessResources call");
  };
  return {
    ensureWorkspace: unexpected,
    deleteWorkspace: unexpected,
    workspaceClaimName: unexpected,
    reconcileWorkload: unexpected,
    readWorkload: unexpected,
    workloadReady: unexpected,
    deleteWorkload: unexpected,
    waitForPods: unexpected,
    podsReady: unexpected,
    sandboxContext: unexpected,
    harnessStatusContext: unexpected,
    ...(readHarnessTransportToken === undefined ? {} : { readHarnessTransportToken }),
  };
}

export function registerSandboxDriverStartupWaitCases(): void {
  test("OpenShell ends a configured startupDelayMs wait once a new Codex Harness answers", async (t) => {
    const createScenario = (options: {
      readonly startupDelayMs: number;
      readonly harnessId?: "codex" | "openclaw";
      readonly readToken?: (signal: AbortSignal) => Promise<string>;
      readonly getService?: (
        workspace: string,
        sandbox: string,
        name: string,
        signal: AbortSignal,
      ) => ReturnType<ReturnType<typeof workspaceGatewayClient>["getService"]>;
      readonly readiness?: (
        url: string,
        bearer: string,
        requirePatAuth: boolean,
        signal: AbortSignal,
      ) => ReturnType<ReturnType<typeof workspaceGatewayClient>["serviceCodexReadinessStatus"]>;
      readonly statusDocument?: () => ReturnType<
        ReturnType<typeof workspaceGatewayClient>["getServiceDocument"]
      >;
    }) => {
      const gatewayClient = workspaceGatewayClient();
      let serviceCalls = 0;
      let statusCalls = 0;
      let tokenReads = 0;
      gatewayClient.createSandbox = async (request) =>
        storedSandbox(structuredClone(request), {
          serviceUrls:
            request.serviceExposures && request.serviceExposures.length > 0
              ? { "": `https://${request.name}.openshell.localhost` }
              : {},
        });
      gatewayClient.getService = async (workspace, sandbox, name, signal) => {
        serviceCalls += 1;
        if (options.getService !== undefined) {
          return options.getService(workspace, sandbox, name, signal);
        }
        return harnessService(sandbox, name, `https://${sandbox}.openshell.localhost`);
      };
      gatewayClient.serviceCodexReadinessStatus = async (url, bearer, requirePatAuth, signal) => {
        statusCalls += 1;
        if (options.readiness !== undefined) {
          return options.readiness(url, bearer, requirePatAuth, signal);
        }
        return "serving";
      };
      gatewayClient.getServiceDocument = async () => {
        if (options.statusDocument !== undefined) {
          return options.statusDocument();
        }
        return { status: 502 };
      };
      const base = buildSandboxInstallation().drivers.sandbox.configuration;
      const driver = openShellDriver(gatewayClient, {
        ...base,
        startupDelayMs: options.startupDelayMs,
      });
      const {
        context,
        revision: fixtureRevision,
        requirements,
      } = runtimeSandboxFixture(driver, { harnessId: options.harnessId ?? "codex" });
      const revision = completeWorkspaceRevision(fixtureRevision, requirements);
      const harnessContext = { ...context, revision, requirements };
      const readToken = options.readToken;
      const runtime = new SandboxHarnessRuntime(
        stubHarnessResources(
          readToken === undefined
            ? undefined
            : async (_revision, signal) => {
                tokenReads += 1;
                return readToken(signal);
              },
        ),
        driver,
      );
      return {
        driver,
        runtime,
        harnessContext,
        counts: () => ({ serviceCalls, statusCalls, tokenReads }),
      };
    };

    await t.test("fast-ready Codex Harness completes well before startupDelayMs", async () => {
      const scenario = createScenario({
        startupDelayMs: 5_000,
        readToken: async () => "codex-transport-token",
        readiness: async (_url, bearer) => {
          assert.equal(bearer, "codex-transport-token");
          return "serving";
        },
      });
      const started = performance.now();
      await scenario.runtime.prepare(scenario.harnessContext);
      const elapsedMs = performance.now() - started;
      assert.ok(
        elapsedMs < 2_500,
        `expected early wake well inside the 5s bound, observed ${elapsedMs.toFixed(1)}ms`,
      );
      assert.deepEqual(scenario.counts(), { serviceCalls: 1, statusCalls: 1, tokenReads: 1 });
    });

    await t.test("serving after two refused handshakes uses fast initial backoff", async () => {
      let attempt = 0;
      const scenario = createScenario({
        startupDelayMs: 5_000,
        readToken: async () => "codex-transport-token",
        readiness: async () => (++attempt >= 3 ? "serving" : "unavailable"),
      });
      const started = performance.now();
      await scenario.runtime.prepare(scenario.harnessContext);
      const elapsedMs = performance.now() - started;
      // 100 ms + 200 ms progressive backoff instead of 5000 ms blind sleep.
      assert.ok(
        elapsedMs >= 250 && elapsedMs < 2_500,
        `expected ~300ms progressive backoff, observed ${elapsedMs.toFixed(1)}ms`,
      );
      assert.deepEqual(scenario.counts(), { serviceCalls: 3, statusCalls: 3, tokenReads: 1 });
    });

    await t.test("unreadable exposure at first keeps waiting until serving", async () => {
      let attempt = 0;
      const scenario = createScenario({
        startupDelayMs: 5_000,
        readToken: async () => "codex-transport-token",
        getService: async (_workspace, sandbox, name) => {
          if (++attempt === 1) {
            throw new OpenShellGatewayUnavailableError("exposure not ready", 14);
          }
          return harnessService(sandbox, name, `https://${sandbox}.openshell.localhost`);
        },
      });
      const started = performance.now();
      await scenario.runtime.prepare(scenario.harnessContext);
      const elapsedMs = performance.now() - started;
      assert.ok(elapsedMs < 2_500, `expected fast recovery, observed ${elapsedMs.toFixed(1)}ms`);
      assert.deepEqual(scenario.counts(), { serviceCalls: 2, statusCalls: 1, tokenReads: 1 });
    });

    await t.test("held startup failure ends wait immediately", async () => {
      const scenario = createScenario({
        startupDelayMs: 5_000,
        readToken: async () => "codex-transport-token",
        readiness: async () => "unavailable",
        statusDocument: async () => ({
          status: 200,
          json: { runtimeFailure: { code: "RUNTIME_STARTUP_FAILED" } },
        }),
      });
      const started = performance.now();
      await scenario.runtime.prepare(scenario.harnessContext);
      const elapsedMs = performance.now() - started;
      assert.ok(
        elapsedMs < 2_500,
        `expected early failure wake, observed ${elapsedMs.toFixed(1)}ms`,
      );
      assert.deepEqual(scenario.counts(), { serviceCalls: 1, statusCalls: 1, tokenReads: 1 });
    });

    await t.test("permanent readiness refusal ends wait early for Compute to report", async () => {
      const scenario = createScenario({
        startupDelayMs: 5_000,
        readToken: async () => "codex-transport-token",
        readiness: async () => "requirements-too-large",
      });
      const started = performance.now();
      await scenario.runtime.prepare(scenario.harnessContext);
      const elapsedMs = performance.now() - started;
      assert.ok(
        elapsedMs < 2_500,
        `expected early refusal wake, observed ${elapsedMs.toFixed(1)}ms`,
      );
      assert.deepEqual(scenario.counts(), { serviceCalls: 1, statusCalls: 1, tokenReads: 1 });
    });

    await t.test("Harness that never answers respects the startupDelayMs bound", async () => {
      const scenario = createScenario({
        startupDelayMs: 120,
        readToken: async () => "codex-transport-token",
        readiness: async () => "unavailable",
      });
      const started = performance.now();
      await scenario.runtime.prepare(scenario.harnessContext);
      const elapsedMs = performance.now() - started;
      assert.ok(
        elapsedMs >= 100 && elapsedMs < 2_000,
        `expected ~120ms bound, observed ${elapsedMs.toFixed(1)}ms`,
      );
      assert.ok(scenario.counts().statusCalls >= 1);
    });

    await t.test("hung token read stays inside startupDelayMs without polling status", async () => {
      let observedSignal: AbortSignal | undefined;
      const scenario = createScenario({
        startupDelayMs: 60,
        readToken: (signal) => {
          observedSignal = signal;
          // Intentionally ignore signal to prove the driver bounds the wait anyway.
          return new Promise<string>(() => {});
        },
      });
      const started = performance.now();
      await scenario.runtime.prepare(scenario.harnessContext);
      const elapsedMs = performance.now() - started;
      assert.ok(
        elapsedMs >= 45 && elapsedMs < 2_000,
        `expected ~60ms bound, observed ${elapsedMs.toFixed(1)}ms`,
      );
      assert.equal(observedSignal?.aborted, true);
      assert.deepEqual(scenario.counts(), { serviceCalls: 0, statusCalls: 0, tokenReads: 1 });
    });

    await t.test(
      "caller abort during hung token read rejects before release and runs no status polls",
      async () => {
        let releaseToken!: (token: string) => void;
        const scenario = createScenario({
          startupDelayMs: 40,
          readToken: () =>
            new Promise<string>((resolve) => {
              releaseToken = resolve;
            }),
        });
        const caller = new AbortController();
        const abortReason = new Error("caller aborted during token read");
        scenario.harnessContext.signal = caller.signal;
        const pending = scenario.runtime.prepare(scenario.harnessContext);
        setTimeout(() => caller.abort(abortReason), 10);
        await assert.rejects(pending, (error) => error === abortReason);
        // Even if the underlying Secret read resolves after the deadline, no status poll starts.
        releaseToken("late-transport-token");
        await new Promise((resolve) => setTimeout(resolve, 60));
        assert.deepEqual(scenario.counts(), { serviceCalls: 0, statusCalls: 0, tokenReads: 1 });
      },
    );

    await t.test("unreadable token falls back to the remaining plain delay", async () => {
      const scenario = createScenario({
        startupDelayMs: 60,
        readToken: async () => {
          throw new Error("Secret temporarily unreadable");
        },
      });
      const started = performance.now();
      await scenario.runtime.prepare(scenario.harnessContext);
      const elapsedMs = performance.now() - started;
      assert.ok(
        elapsedMs >= 45 && elapsedMs < 2_000,
        `expected ~60ms fallback delay, observed ${elapsedMs.toFixed(1)}ms`,
      );
      assert.deepEqual(scenario.counts(), { serviceCalls: 0, statusCalls: 0, tokenReads: 1 });
    });

    await t.test(
      "native OpenClaw with token reader keeps the plain delay with no reads",
      async () => {
        const scenario = createScenario({
          startupDelayMs: 60,
          harnessId: "openclaw",
          readToken: async () => "unused-token",
        });
        const started = performance.now();
        await scenario.runtime.prepare(scenario.harnessContext);
        const elapsedMs = performance.now() - started;
        assert.ok(
          elapsedMs >= 45 && elapsedMs < 2_000,
          `expected ~60ms plain delay, observed ${elapsedMs.toFixed(1)}ms`,
        );
        assert.deepEqual(scenario.counts(), { serviceCalls: 0, statusCalls: 0, tokenReads: 0 });
      },
    );

    await t.test(
      "direct provisionHarness without a token reader keeps the plain delay",
      async () => {
        const scenario = createScenario({ startupDelayMs: 60 });
        const started = performance.now();
        await scenario.driver.provisionHarness(scenario.harnessContext);
        const elapsedMs = performance.now() - started;
        assert.ok(
          elapsedMs >= 45 && elapsedMs < 2_000,
          `expected ~60ms plain delay, observed ${elapsedMs.toFixed(1)}ms`,
        );
        assert.deepEqual(scenario.counts(), { serviceCalls: 0, statusCalls: 0, tokenReads: 0 });
      },
    );
  });

  test("OpenShell gateway readiness backs off from 100 ms by default and honors explicit pollIntervalMs", async (t) => {
    const runReadiness = async (options: {
      readonly pollIntervalMs?: number;
      readonly readyOnAttempt: number;
      readonly signal?: AbortSignal;
    }) => {
      const context = namespaceContext();
      if (options.signal !== undefined) {
        context.signal = options.signal;
      }
      let podLists = 0;
      const client = {
        async patch<Resource>(resource: Resource) {
          return resource;
        },
        async read(resource: { kind?: string; metadata?: { name?: string } }) {
          if (resource.kind === "Service") {
            return resource;
          }
          return { metadata: { name: context.namespace.name } };
        },
        async list() {
          podLists += 1;
          return {
            items:
              podLists >= options.readyOnAttempt
                ? [{ status: { conditions: [{ type: "Ready", status: "True" }] } }]
                : [{ status: { conditions: [{ type: "Ready", status: "False" }] } }],
          };
        },
      };
      Object.setPrototypeOf(client, KubernetesObjectApi.prototype);
      context.kubernetes = client;
      const base = buildSandboxInstallation().drivers.sandbox.configuration;
      const gatewayClient = workspaceGatewayClient([
        ownedWorkspace(context.namespace.name, context.namespace.id),
      ]);
      const driver = openShellDriver(gatewayClient, {
        ...base,
        gateway: {
          ...base.gateway,
          readiness: {
            serviceName: "openshell-gateway",
            podSelector: { app: "openshell-gateway" },
            timeoutMs: 5_000,
            ...(options.pollIntervalMs === undefined
              ? {}
              : { pollIntervalMs: options.pollIntervalMs }),
          },
        },
      });
      const started = performance.now();
      await driver.ensureNamespace(context);
      return { elapsedMs: performance.now() - started, podLists };
    };

    await t.test(
      "default readiness detects a fast-ready Pod in ~100 ms instead of 1000 ms",
      async () => {
        const result = await runReadiness({ readyOnAttempt: 2 });
        assert.equal(result.podLists, 2);
        assert.ok(
          result.elapsedMs >= 80 && result.elapsedMs < 900,
          `expected ~100ms initial backoff, observed ${result.elapsedMs.toFixed(1)}ms`,
        );
      },
    );

    await t.test("explicit pollIntervalMs is preserved as configured", async () => {
      const result = await runReadiness({ pollIntervalMs: 180, readyOnAttempt: 2 });
      assert.equal(result.podLists, 2);
      assert.ok(
        result.elapsedMs >= 150 && result.elapsedMs < 2_000,
        `expected ~180ms explicit interval, observed ${result.elapsedMs.toFixed(1)}ms`,
      );
    });

    await t.test("caller abort ends readiness wait immediately", async () => {
      const controller = new AbortController();
      const abortReason = new Error("readiness cancelled");
      setTimeout(() => controller.abort(abortReason), 20);
      await assert.rejects(
        runReadiness({ readyOnAttempt: 100, signal: controller.signal }),
        (error) =>
          error === abortReason ||
          (error instanceof Error && error.name === "AbortError" && error.cause === abortReason),
      );
    });
  });
}
