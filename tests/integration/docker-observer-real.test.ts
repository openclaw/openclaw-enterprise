import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import test from "node:test";
import { DockerObserverRuntime } from "../../apps/controller/src/drivers/compute/docker/observer-runtime.ts";
import type { DockerObserverEngine } from "../../apps/controller/src/drivers/compute/docker/observer-runtime.ts";
import { createDockerObserverAttach } from "../../apps/controller/src/drivers/compute/docker/observer-attach-transport.ts";
import type { ObserverExecutionContext } from "../../packages/contracts/src/index.ts";
import { docker, nonempty } from "./docker-compute-test-engine.ts";

const podmanSelected = process.env.OCC_TEST_PODMAN_COMPUTE_REAL === "1";
const TARGET_IMAGE_DIGEST =
  "sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e";
const TARGET_IMAGE = `docker.io/library/debian:bookworm-slim@${TARGET_IMAGE_DIGEST}`;
const OBSERVER_IMAGE_DIGEST =
  "sha256:2c24ffed57f813752b04e3a2bface7aa5e10059fc0fd996875f93db72c26acc1";
const OBSERVER_IMAGE = `localhost/oce-podman-observer@${OBSERVER_IMAGE_DIGEST}`;

function observerContext(
  imageReference: string,
  imageDigest: string,
): Readonly<ObserverExecutionContext> {
  const suffix = randomUUID().replaceAll("-", "");
  return {
    workId: `observer-work-${suffix}`,
    namespaceId: `namespace-observer-${suffix}`,
    agentId: `agent-observer-${suffix}`,
    revisionId: `revision-observer-${suffix}`,
    targetRole: "agent",
    plan: {
      backendVersion: "docker-observer-container-v1",
      qualificationId: "qualification-v1",
      image: {
        reference: imageReference,
        digest: imageDigest,
        qualificationId: "observer-image-v1",
      },
      observationScope: { kind: "dns", interfaceName: "eth0", filterIdentity: "dns-filter-v1" },
      limits: {
        maximumDurationMs: 1_000,
        maximumCapturedRecords: 100,
        maximumEncodedOutputBytes: 100_000,
      },
      cancellation: { kind: "claim_abort", gracePeriodMs: 5_000 },
      evidenceDestination: {
        contractId: "observer-evidence-v1",
        destinationId: "observer-destination-v1",
      },
      cleanupPolicy: "observer_first",
      securityProfile: {
        profileId: "observer-security-v1",
        capabilities: ["NET_RAW"],
        privileged: false,
      },
    },
  };
}

class ObserverEngineApiError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function observerEngine(socketPath: string): DockerObserverEngine {
  return async (method, path, body, expected, timeoutMs = 10_000) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    return await new Promise<unknown>((resolve, reject) => {
      const request = httpRequest(
        {
          socketPath,
          method,
          path,
          timeout: timeoutMs,
          ...(payload === undefined
            ? {}
            : {
                headers: {
                  "content-type": "application/json",
                  "content-length": Buffer.byteLength(payload),
                },
              }),
        },
        (response) => {
          const chunks: Buffer[] = [];
          let responseBytes = 0;
          const contentLength = response.headers["content-length"];
          if (typeof contentLength === "string" && Number(contentLength) > 4 * 1024 * 1024) {
            response.destroy(new Error("Podman API response is too large."));
            return;
          }
          response.once("error", reject);
          response.on("data", (chunk: Buffer | string) => {
            const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            responseBytes += bytes.length;
            if (responseBytes > 4 * 1024 * 1024) {
              response.destroy(new Error("Podman API response is too large."));
              return;
            }
            chunks.push(bytes);
          });
          response.on("end", () => {
            const status = response.statusCode ?? 0;
            const text = Buffer.concat(chunks).toString("utf8");
            if (!expected.includes(status)) {
              reject(
                new ObserverEngineApiError(status, text || `Podman API returned HTTP ${status}.`),
              );
              return;
            }
            const contentType = response.headers["content-type"];
            if (
              typeof contentType === "string" &&
              contentType.includes("application/json") &&
              text.length > 0
            ) {
              try {
                resolve(JSON.parse(text));
              } catch {
                reject(new Error("Podman API returned invalid JSON."));
              }
              return;
            }
            resolve(text);
          });
        },
      );
      request.once("error", reject);
      request.once("timeout", () => request.destroy(new Error("Podman API request timed out.")));
      if (payload !== undefined) request.write(payload);
      request.end();
    });
  };
}

test(
  "Podman observer qualification has a selected real-engine harness",
  {
    skip: podmanSelected
      ? false
      : "Set OCC_TEST_PODMAN_COMPUTE_REAL=1 for real Podman observer qualification.",
  },
  async (testContext) => {
    const { stdout } = await docker(["info", "--format", "{{.Host.RemoteSocket.Path}}"], {
      timeoutMs: 30_000,
    });
    const socketPath = nonempty(stdout.trim().replace(/^unix:\/\//, ""), "Podman API socket path");
    assert.equal(socketPath.startsWith("/"), true, "Podman API socket path must be absolute");
    const context = observerContext(OBSERVER_IMAGE, OBSERVER_IMAGE_DIGEST);
    const suffix = context.workId.slice("observer-work-".length);
    const targetName = `oce-podman-observer-target-${suffix}`;
    const networkName = `oce-podman-observer-network-${suffix}`;
    testContext.after(async () => {
      const observerIds = (
        await docker(
          [
            "ps",
            "-aq",
            "--filter",
            `label=org.openclaw.enterprise.observer-invocation-id=${context.workId}`,
          ],
          { timeoutMs: 30_000 },
        ).catch(() => ({ stdout: "", stderr: "" }))
      ).stdout
        .trim()
        .split(/\s+/)
        .filter(Boolean);
      for (const observerId of observerIds) {
        await docker(["rm", "-f", observerId], { timeoutMs: 30_000 }).catch(() => {});
      }
      await docker(["rm", "-f", targetName], { timeoutMs: 30_000 }).catch(() => {});
      await docker(["network", "rm", networkName], { timeoutMs: 30_000 }).catch(() => {});
    });
    await docker(
      [
        "network",
        "create",
        "--label",
        "org.openclaw.enterprise.managed=true",
        "--label",
        "org.openclaw.enterprise.compute-driver=docker",
        "--label",
        `org.openclaw.enterprise.namespace-id=${context.namespaceId}`,
        networkName,
      ],
      { timeoutMs: 30_000 },
    );
    await docker(["network", "inspect", networkName], { timeoutMs: 30_000 });
    await docker(
      [
        "create",
        "--name",
        targetName,
        "--network",
        networkName,
        "--label",
        "org.openclaw.enterprise.managed=true",
        "--label",
        "org.openclaw.enterprise.compute-driver=docker",
        "--label",
        `org.openclaw.enterprise.namespace-id=${context.namespaceId}`,
        "--label",
        `org.openclaw.enterprise.agent-id=${context.agentId}`,
        "--label",
        `org.openclaw.enterprise.revision-id=${context.revisionId}`,
        "--label",
        `org.openclaw.enterprise.role=${context.targetRole}`,
        TARGET_IMAGE,
        "sh",
        "-c",
        "sleep 600",
      ],
      { timeoutMs: 30_000 },
    );
    await docker(["network", "inspect", networkName], { timeoutMs: 30_000 });
    await docker(["start", targetName], { timeoutMs: 30_000 });
    assert.equal(await observerEngine(socketPath)("GET", "/_ping", undefined, [200]), "OK");
    const version = (await observerEngine(socketPath)("GET", "/version", undefined, [200])) as {
      Components?: readonly { Name?: string }[];
    };
    assert.equal(
      version.Components?.some((component) => component.Name === "Podman Engine"),
      true,
    );
    const runtime = new DockerObserverRuntime({
      engine: observerEngine(socketPath),
      attach: createDockerObserverAttach(socketPath),
      targetContainerName: () => targetName,
      namespaceNetworkName: () => networkName,
    });
    assert.ok(runtime instanceof DockerObserverRuntime);
    const target = await runtime.resolveTarget(context, AbortSignal.timeout(30_000));
    assert.match(target.targetContainerId, /^[0-9a-f]{64}$/);
    assert.match(target.namespaceNetworkId, /^[0-9a-f]{64}$/);
    assert.equal(target.targetIdentity, target.targetContainerId);
    assert.equal(Number.isFinite(Date.parse(target.observedAt)), true);
    const observer = await runtime.createObserver(context, target, AbortSignal.timeout(30_000));
    assert.match(observer.observerContainerId, /^[0-9a-f]{64}$/);
    assert.equal(Number.isFinite(Date.parse(observer.createdAt)), true);
    const readiness = await runtime.awaitReadiness(
      context,
      target,
      observer,
      AbortSignal.timeout(30_000),
    );
    assert.equal(readiness.targetContainerId, target.targetContainerId);
    assert.equal(readiness.interfaceName, context.plan.observationScope.interfaceName);
    assert.equal(readiness.filterIdentity, context.plan.observationScope.filterIdentity);
    assert.equal(Number.isFinite(Date.parse(readiness.readyAt)), true);
    const observation = await runtime.observe(
      context,
      target,
      observer,
      readiness,
      AbortSignal.timeout(30_000),
    );
    assert.equal(observation.terminal.startOutcome, "succeeded");
    assert.equal(observation.terminal.stopOutcome, "succeeded");
    assert.equal(Number.isFinite(Date.parse(observation.terminal.startedAt)), true);
    assert.equal(Number.isFinite(Date.parse(observation.terminal.captureDeadlineAt)), true);
    assert.equal(Number.isFinite(Date.parse(observation.terminal.captureStoppedAt)), true);
    assert.equal(Number.isFinite(Date.parse(observation.terminal.terminalCompletedAt)), true);
    assert.equal(observation.terminal.capturedRecordCount, observation.captures.length);
    assert.equal(observation.terminal.encodedOutputBytes, observation.captureBytes.length);
    const cleanup = await runtime.cleanup(context, target, observer, AbortSignal.timeout(30_000));
    assert.equal("forceRemovalOutcome" in cleanup, true);
    assert.equal(cleanup.targetTeardownAuthorized, true);
    if (!("forceRemovalOutcome" in cleanup))
      assert.fail("observer cleanup returned absence evidence");
    assert.equal(cleanup.forceRemovalOutcome, "removed");
    assert.equal(Number.isFinite(Date.parse(cleanup.terminationRequestedAt)), true);
    assert.equal(Number.isFinite(Date.parse(cleanup.graceDeadline)), true);
    assert.equal(Number.isFinite(Date.parse(cleanup.removalCompletedAt ?? "")), true);
    assert.equal(Number.isFinite(Date.parse(cleanup.absenceVerifiedAt)), true);
    await assert.rejects(
      observerEngine(socketPath)(
        "GET",
        "/containers/" + encodeURIComponent(observer.observerContainerId) + "/json",
        undefined,
        [200],
      ),
      (error: unknown) => error instanceof ObserverEngineApiError && error.statusCode === 404,
    );
  },
);
