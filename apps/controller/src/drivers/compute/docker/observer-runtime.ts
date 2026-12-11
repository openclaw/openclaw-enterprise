import { ObserverExecutorFailure } from "@openclaw-enterprise/contracts";
import type {
  ObserverAbsenceEvidence,
  ObserverCleanupEvidence,
  ObserverContainerEvidence,
  ObserverCreateDispatchEvidence,
  ObserverCreationReconciliation,
  ObserverExecutionContext,
  ObserverObservationResult,
  ObserverReadinessEvidence,
  ObserverTerminalEvidence,
  ObserverTargetResolutionEvidence,
} from "@openclaw-enterprise/contracts";

import {
  AGENT_LABEL,
  COMPUTE_DRIVER_LABEL,
  DOCKER_OBSERVER_BACKEND_VERSION,
  MANAGED_LABEL,
  NAMESPACE_LABEL,
  OBSERVER_BACKEND_LABEL,
  OBSERVER_EXPIRES_LABEL,
  OBSERVER_INVOCATION_LABEL,
  OBSERVER_TARGET_IDENTITY_LABEL,
  OBSERVER_TARGET_ROLE_LABEL,
  REVISION_LABEL,
  ROLE_LABEL,
  dockerObserverContainerCreateRequest,
} from "./observer-container-contract.ts";

import {
  decodeObserverAttachFrames,
  decodeObserverLifecycleRecords,
  decodeObserverReadinessRecord,
} from "./observer-attach.ts";

export type DockerObserverEngine = (
  method: string,
  path: string,
  body: unknown,
  expected: readonly number[],
  timeoutMs?: number,
) => Promise<unknown>;

export interface ActiveObserverAttach {
  readonly readiness: Promise<Buffer>;
  readonly completion: Promise<Buffer>;
  readonly abort: (reason: unknown) => void;
}

export type DockerObserverAttach = (
  containerId: string,
  bounds: Readonly<{ maximumStdoutBytes: number; maximumStderrBytes: number }>,
  signal: AbortSignal,
) => Promise<Readonly<ActiveObserverAttach>>;

export interface DockerObserverRuntimeOptions {
  readonly engine: DockerObserverEngine;
  readonly attach?: DockerObserverAttach;
  readonly targetContainerName: (context: Readonly<ObserverExecutionContext>) => string;
  readonly namespaceNetworkName: (namespaceId: string) => string;
  readonly now?: () => Date;
}

interface DockerObserverContainerInspect {
  readonly Id?: string;
  readonly Image?: string;
  readonly Created?: string;
  readonly Config?: {
    readonly Image?: string;
    readonly Labels?: Readonly<Record<string, string>>;
    readonly Containers?: Readonly<Record<string, unknown>>;
  };
  readonly State?: {
    readonly Running?: boolean;
  };
  readonly HostConfig?: {
    readonly NetworkMode?: string;
  };
  readonly NetworkSettings?: {
    readonly Networks?: Readonly<
      Record<
        string,
        {
          readonly NetworkID?: string;
        }
      >
    >;
  };
}

interface DockerObserverNetworkInspect {
  readonly Id?: string;
  readonly Name?: string;
  readonly Labels?: Readonly<Record<string, string>>;
  readonly Containers?: Readonly<Record<string, unknown>>;
}

interface DockerObserverContainerListEntry {
  readonly Id?: string;
}

interface DockerObserverImageInspect {
  readonly Id?: string;
}

const CONTAINER_ID = /^[0-9a-f]{64}$/;
const IMAGE_ID = /^sha256:[0-9a-f]{64}$/;
const IMAGE_DIGEST = /@sha256:[0-9a-f]{64}$/;
const MANAGED_VALUE = "true";

async function inspectImageId(engine: DockerObserverEngine, reference: string): Promise<string> {
  const image = (await engine(
    "GET",
    "/images/" + encodeURIComponent(reference) + "/json",
    undefined,
    [200],
  )) as DockerObserverImageInspect;
  if (!IMAGE_ID.test(image.Id ?? "")) {
    throw new Error("Docker returned an invalid observer image identity.");
  }
  return image.Id!;
}

async function inspectContainer(
  engine: DockerObserverEngine,
  identifier: string,
): Promise<DockerObserverContainerInspect | undefined> {
  try {
    return (await engine(
      "GET",
      "/containers/" + encodeURIComponent(identifier) + "/json",
      undefined,
      [200],
    )) as DockerObserverContainerInspect;
  } catch (error) {
    if (
      error instanceof Error &&
      Object.hasOwn(error, "statusCode") &&
      (error as Error & { statusCode?: number }).statusCode === 404
    ) {
      return undefined;
    }
    throw error;
  }
}

async function inspectNetwork(
  engine: DockerObserverEngine,
  name: string,
): Promise<DockerObserverNetworkInspect | undefined> {
  try {
    return (await engine(
      "GET",
      "/networks/" + encodeURIComponent(name),
      undefined,
      [200],
    )) as DockerObserverNetworkInspect;
  } catch (error) {
    if (
      error instanceof Error &&
      Object.hasOwn(error, "statusCode") &&
      (error as Error & { statusCode?: number }).statusCode === 404
    ) {
      return undefined;
    }
    throw error;
  }
}

async function observerCandidateIds(
  engine: DockerObserverEngine,
  context: Readonly<ObserverExecutionContext>,
  invocationId: string,
): Promise<readonly string[]> {
  const labels = [
    MANAGED_LABEL + "=" + MANAGED_VALUE,
    COMPUTE_DRIVER_LABEL + "=docker",
    NAMESPACE_LABEL + "=" + context.namespaceId,
    AGENT_LABEL + "=" + context.agentId,
    REVISION_LABEL + "=" + context.revisionId,
    ROLE_LABEL + "=observer",
    OBSERVER_BACKEND_LABEL + "=" + DOCKER_OBSERVER_BACKEND_VERSION,
    OBSERVER_TARGET_ROLE_LABEL + "=" + context.targetRole,
    OBSERVER_INVOCATION_LABEL + "=" + invocationId,
  ];
  const filters = encodeURIComponent(JSON.stringify({ label: labels }));
  const listed = (await engine(
    "GET",
    "/containers/json?all=true&filters=" + filters,
    undefined,
    [200],
  )) as readonly DockerObserverContainerListEntry[];
  if (!Array.isArray(listed)) {
    throw new Error("Docker observer discovery returned an invalid container list.");
  }
  const ids = listed.map((entry) => entry.Id);
  if (ids.some((id) => !CONTAINER_ID.test(id ?? ""))) {
    throw new Error("Docker observer discovery returned an invalid container identity.");
  }
  return Object.freeze(ids as string[]);
}

function expectedTargetLabels(
  context: Readonly<ObserverExecutionContext>,
): Readonly<Record<string, string>> {
  return {
    [MANAGED_LABEL]: MANAGED_VALUE,
    [COMPUTE_DRIVER_LABEL]: "docker",
    [NAMESPACE_LABEL]: context.namespaceId,
    [AGENT_LABEL]: context.agentId,
    [REVISION_LABEL]: context.revisionId,
    [ROLE_LABEL]: context.targetRole,
  };
}

function verifyLabels(
  actual: Readonly<Record<string, string>> | undefined,
  expected: Readonly<Record<string, string>>,
  description: string,
): void {
  for (const [name, value] of Object.entries(expected)) {
    if (actual?.[name] !== value) {
      throw new Error("Refusing " + description + " with mismatched Docker ownership.");
    }
  }
}

function expectedObserverLabels(
  context: Readonly<ObserverExecutionContext>,
  target: Readonly<ObserverTargetResolutionEvidence>,
  invocationId: string,
  expiresAt: string,
): Readonly<Record<string, string>> {
  return {
    [MANAGED_LABEL]: MANAGED_VALUE,
    [COMPUTE_DRIVER_LABEL]: "docker",
    [NAMESPACE_LABEL]: context.namespaceId,
    [AGENT_LABEL]: context.agentId,
    [REVISION_LABEL]: context.revisionId,
    [ROLE_LABEL]: "observer",
    [OBSERVER_BACKEND_LABEL]: DOCKER_OBSERVER_BACKEND_VERSION,
    [OBSERVER_TARGET_ROLE_LABEL]: context.targetRole,
    [OBSERVER_INVOCATION_LABEL]: invocationId,
    [OBSERVER_EXPIRES_LABEL]: expiresAt,
    [OBSERVER_TARGET_IDENTITY_LABEL]: target.targetIdentity,
  };
}

function observerImageMatches(
  observer: DockerObserverContainerInspect,
  reference: string,
  expectedImageId: string,
): boolean {
  return (
    observer.Config?.Image === reference ||
    (IMAGE_ID.test(expectedImageId) && observer.Image === expectedImageId)
  );
}

function observerEvidence(
  context: Readonly<ObserverExecutionContext>,
  target: Readonly<ObserverTargetResolutionEvidence>,
  invocationId: string,
  expiresAt: string,
  observer: DockerObserverContainerInspect,
  expectedImageId: string,
): Readonly<ObserverContainerEvidence> {
  const expectedLabels = expectedObserverLabels(context, target, invocationId, expiresAt);
  const actualLabels = observer.Config?.Labels;
  const createdAt = observer.Created;
  if (
    !CONTAINER_ID.test(observer.Id ?? "") ||
    !createdAt ||
    !Number.isFinite(Date.parse(createdAt)) ||
    !observerImageMatches(observer, context.plan.image.reference, expectedImageId) ||
    observer.HostConfig?.NetworkMode !== "container:" + target.targetContainerId ||
    actualLabels === undefined
  ) {
    throw new Error("Docker observer container identity is invalid.");
  }
  verifyLabels(actualLabels, expectedLabels, "observer container");
  return Object.freeze({
    observerContainerId: observer.Id!,
    createdAt,
  });
}

function verifiedObserverForCleanup(
  context: Readonly<ObserverExecutionContext>,
  target: Readonly<ObserverTargetResolutionEvidence>,
  persisted: Readonly<ObserverContainerEvidence>,
  current: DockerObserverContainerInspect,
  expectedImageId: string,
): Readonly<ObserverContainerEvidence> {
  const expiresAt = current.Config?.Labels?.[OBSERVER_EXPIRES_LABEL];
  if (expiresAt === undefined || !Number.isFinite(Date.parse(expiresAt))) {
    throw new Error("Docker observer cleanup requires a valid observer expiry.");
  }
  const verified = observerEvidence(
    context,
    target,
    context.workId,
    expiresAt,
    current,
    expectedImageId,
  );
  if (
    verified.observerContainerId !== persisted.observerContainerId ||
    verified.createdAt !== persisted.createdAt
  ) {
    throw new Error("Docker observer changed after durable creation evidence.");
  }
  return verified;
}

function verifiedTarget(
  context: Readonly<ObserverExecutionContext>,
  target: DockerObserverContainerInspect,
  network: DockerObserverNetworkInspect,
  expectedNetworkName: string,
  observedAt: string,
): Readonly<ObserverTargetResolutionEvidence> {
  if (
    !CONTAINER_ID.test(target.Id ?? "") ||
    target.State?.Running !== true ||
    !CONTAINER_ID.test(network.Id ?? "") ||
    network.Name !== expectedNetworkName
  ) {
    throw new Error("Docker observer target identity is unavailable.");
  }
  verifyLabels(target.Config?.Labels, expectedTargetLabels(context), "observer target");
  verifyLabels(
    network.Labels,
    {
      [MANAGED_LABEL]: MANAGED_VALUE,
      [COMPUTE_DRIVER_LABEL]: "docker",
      [NAMESPACE_LABEL]: context.namespaceId,
    },
    "observer Namespace network",
  );
  const networks = target.NetworkSettings?.Networks;
  const targetNetworkId = networks?.[expectedNetworkName]?.NetworkID;
  const linkedByNetworkId = targetNetworkId === network.Id;
  const linkedByReverseMembership =
    target.Id !== undefined && Object.hasOwn(network.Containers ?? {}, target.Id);
  if (
    networks === undefined ||
    Object.keys(networks).length !== 1 ||
    targetNetworkId === undefined ||
    (!linkedByNetworkId && !linkedByReverseMembership)
  ) {
    throw new Error(
      "Docker observer target is not exclusively attached to its owned Namespace network.",
    );
  }
  return Object.freeze({
    targetContainerId: target.Id!,
    namespaceNetworkId: network.Id!,
    targetIdentity: target.Id!,
    observedAt,
  });
}

export class DockerObserverRuntime {
  readonly backendVersion = DOCKER_OBSERVER_BACKEND_VERSION;

  private readonly engine: DockerObserverEngine;
  private readonly attach: DockerObserverAttach | undefined;
  private readonly activeAttaches = new Map<string, Readonly<ActiveObserverAttach>>();
  private readonly targetContainerName: DockerObserverRuntimeOptions["targetContainerName"];
  private readonly namespaceNetworkName: DockerObserverRuntimeOptions["namespaceNetworkName"];
  private readonly now: () => Date;

  constructor(options: Readonly<DockerObserverRuntimeOptions>) {
    this.engine = options.engine;
    this.attach = options.attach;
    this.targetContainerName = options.targetContainerName;
    this.namespaceNetworkName = options.namespaceNetworkName;
    this.now = options.now ?? (() => new Date());
  }

  abortActiveAttach(observerContainerId: string, reason: unknown): undefined {
    const active = this.activeAttaches.get(observerContainerId);
    if (active === undefined) {
      return undefined;
    }
    this.activeAttaches.delete(observerContainerId);
    active.abort(reason);
    return undefined;
  }

  async revalidateActiveAttach(
    observerContainerId: string,
    context: Readonly<ObserverExecutionContext>,
    target: Readonly<ObserverTargetResolutionEvidence>,
    signal: AbortSignal,
  ): Promise<undefined> {
    signal.throwIfAborted();
    const active = this.activeAttaches.get(observerContainerId);
    if (active === undefined) {
      throw new Error("Docker observer active attach is unavailable.");
    }
    const observer = await inspectContainer(this.engine, observerContainerId);
    signal.throwIfAborted();
    if (observer === undefined) {
      const error = new Error("Docker observer container disappeared during active attach.");
      this.abortActiveAttach(observerContainerId, error);
      return undefined;
    }
    try {
      const expectedImageId = await inspectImageId(this.engine, context.plan.image.reference);
      signal.throwIfAborted();
      const expiresAt = observer.Config?.Labels?.[OBSERVER_EXPIRES_LABEL];
      if (expiresAt === undefined || !Number.isFinite(Date.parse(expiresAt))) {
        throw new Error("Docker observer active attach requires a valid observer expiry.");
      }
      observerEvidence(context, target, context.workId, expiresAt, observer, expectedImageId);
    } catch (error) {
      this.abortActiveAttach(observerContainerId, error);
      throw error;
    }
    return undefined;
  }

  private async revalidateTarget(
    context: Readonly<ObserverExecutionContext>,
    persisted: Readonly<ObserverTargetResolutionEvidence>,
    signal: AbortSignal,
  ): Promise<Readonly<ObserverTargetResolutionEvidence>> {
    signal.throwIfAborted();
    verifyObserverPlan(context);

    if (
      !CONTAINER_ID.test(persisted.targetContainerId) ||
      !CONTAINER_ID.test(persisted.namespaceNetworkId) ||
      persisted.targetIdentity !== persisted.targetContainerId
    ) {
      throw new Error("Persisted Docker observer target evidence is invalid.");
    }

    const networkName = this.namespaceNetworkName(context.namespaceId);
    const [target, network] = await Promise.all([
      inspectContainer(this.engine, persisted.targetContainerId),
      inspectNetwork(this.engine, networkName),
    ]);

    signal.throwIfAborted();
    if (target === undefined || network === undefined) {
      throw new Error("Docker observer target or Namespace network disappeared.");
    }

    const verified = verifiedTarget(
      context,
      target,
      network,
      networkName,
      this.now().toISOString(),
    );
    if (
      verified.targetContainerId !== persisted.targetContainerId ||
      verified.namespaceNetworkId !== persisted.namespaceNetworkId ||
      verified.targetIdentity !== persisted.targetIdentity
    ) {
      throw new Error("Docker observer target changed after durable resolution.");
    }
    return verified;
  }

  async awaitReadiness(
    context: Readonly<ObserverExecutionContext>,
    target: Readonly<ObserverTargetResolutionEvidence>,
    observer: Readonly<ObserverContainerEvidence>,
    signal: AbortSignal,
  ): Promise<Readonly<ObserverReadinessEvidence>> {
    signal.throwIfAborted();
    verifyObserverPlan(context);
    if (
      !CONTAINER_ID.test(observer.observerContainerId) ||
      !observer.createdAt ||
      !Number.isFinite(Date.parse(observer.createdAt))
    ) {
      throw new Error("Persisted Docker observer evidence is invalid.");
    }
    await this.revalidateActiveAttach(observer.observerContainerId, context, target, signal);
    const active = this.activeAttaches.get(observer.observerContainerId);
    if (active === undefined) {
      throw new Error("Docker observer active attach is unavailable.");
    }
    try {
      const framed = await active.readiness;
      signal.throwIfAborted();
      const decoded = decodeObserverAttachFrames(framed, {
        maximumStdoutBytes: 4096,
        maximumStderrBytes: 4096,
      });
      if (decoded.stderr.length !== 0) {
        throw new Error("Docker observer readiness produced stderr output.");
      }
      const readiness = decodeObserverReadinessRecord(decoded.stdout);
      if (readiness.targetContainerId !== target.targetContainerId) {
        throw new Error("Docker observer readiness identifies a different target.");
      }
      if (readiness.interfaceName !== context.plan.observationScope.interfaceName) {
        throw new Error("Docker observer readiness identifies a different interface.");
      }
      if (readiness.filterIdentity !== context.plan.observationScope.filterIdentity) {
        throw new Error("Docker observer readiness identifies a different filter.");
      }
      return readiness;
    } catch (error) {
      this.abortActiveAttach(observer.observerContainerId, error);
      throw error;
    }
  }

  async observe(
    context: Readonly<ObserverExecutionContext>,
    target: Readonly<ObserverTargetResolutionEvidence>,
    observer: Readonly<ObserverContainerEvidence>,
    readiness: Readonly<ObserverReadinessEvidence>,
    signal: AbortSignal,
  ): Promise<Readonly<ObserverObservationResult>> {
    signal.throwIfAborted();
    verifyObserverPlan(context);
    await this.revalidateActiveAttach(observer.observerContainerId, context, target, signal);
    const active = this.activeAttaches.get(observer.observerContainerId);
    if (active === undefined) {
      throw new Error("Docker observer active attach is unavailable.");
    }
    try {
      const framed = await active.completion;
      signal.throwIfAborted();
      const decoded = decodeObserverAttachFrames(framed, {
        maximumStdoutBytes: context.plan.limits.maximumEncodedOutputBytes + 8192,
        maximumStderrBytes: 4096,
      });
      if (decoded.stderr.length !== 0) {
        throw new Error("Docker observer lifecycle produced stderr output.");
      }
      const lifecycle = decodeObserverLifecycleRecords(decoded.stdout, {
        maximumCaptureBytes: context.plan.limits.maximumEncodedOutputBytes,
        maximumDurationMs: context.plan.limits.maximumDurationMs,
        maximumCapturedRecords: context.plan.limits.maximumCapturedRecords,
        maximumEncodedOutputBytes: context.plan.limits.maximumEncodedOutputBytes,
      });
      if (
        lifecycle.readiness.targetContainerId !== readiness.targetContainerId ||
        lifecycle.readiness.interfaceName !== readiness.interfaceName ||
        lifecycle.readiness.filterIdentity !== readiness.filterIdentity ||
        lifecycle.readiness.readyAt !== readiness.readyAt
      ) {
        throw new Error(
          "Docker observer lifecycle readiness does not match accepted readiness evidence.",
        );
      }
      this.activeAttaches.delete(observer.observerContainerId);
      const terminal = lifecycle.terminal;
      const captures = Object.freeze(
        lifecycle.captures.map((capture) =>
          Object.freeze({
            observedAt: capture.observedAt as string,
            queryName: capture.queryName as string,
            queryType: capture.queryType as number,
          }),
        ),
      );
      return Object.freeze({
        captures,
        captureBytes: lifecycle.captureBytes,
        terminal: Object.freeze({
          startedAt: terminal.startedAt as string,
          captureDeadlineAt: terminal.captureDeadlineAt as string,
          captureStoppedAt: terminal.captureStoppedAt as string,
          terminalCompletedAt: terminal.terminalCompletedAt as string,
          startOutcome: terminal.startOutcome as ObserverTerminalEvidence["startOutcome"],
          stopOutcome: terminal.stopOutcome as ObserverTerminalEvidence["stopOutcome"],
          boundsReached: Object.freeze([
            ...(terminal.boundsReached as ObserverTerminalEvidence["boundsReached"]),
          ]),
          capturedRecordCount: terminal.capturedRecordCount as number,
          encodedOutputBytes: terminal.encodedOutputBytes as number,
        }),
      });
    } catch (error) {
      this.abortActiveAttach(observer.observerContainerId, error);
      throw error;
    }
  }

  async cleanup(
    context: Readonly<ObserverExecutionContext>,
    target: Readonly<ObserverTargetResolutionEvidence> | undefined,
    observer: Readonly<ObserverContainerEvidence> | undefined,
    signal: AbortSignal,
  ): Promise<Readonly<ObserverCleanupEvidence | ObserverAbsenceEvidence>> {
    signal.throwIfAborted();
    verifyObserverPlan(context);
    if (observer === undefined) {
      if (target === undefined) {
        throw new Error("Docker observer absence verification requires persisted target evidence.");
      }
      await this.revalidateTarget(context, target, signal);
      const candidates = await observerCandidateIds(this.engine, context, context.workId);
      signal.throwIfAborted();
      if (candidates.length !== 0) {
        throw new Error("Docker observer absence verification found an observer candidate.");
      }
      return Object.freeze({
        reason: "observer_not_created" as const,
        absenceVerifiedAt: this.now().toISOString(),
        targetTeardownAuthorized: true as const,
      });
    }
    if (target === undefined) {
      throw new Error("Docker observer cleanup requires persisted target evidence.");
    }
    await this.revalidateTarget(context, target, signal);
    const expectedImageId = await inspectImageId(this.engine, context.plan.image.reference);
    signal.throwIfAborted();
    const currentObserver = await inspectContainer(this.engine, observer.observerContainerId);
    signal.throwIfAborted();
    if (currentObserver === undefined) {
      throw new Error("Docker observer disappeared before verified cleanup.");
    }
    verifiedObserverForCleanup(context, target, observer, currentObserver, expectedImageId);
    const terminationRequestedAt = this.now().toISOString();
    const graceDeadline = observerGraceDeadline(context, terminationRequestedAt);
    const stopTimeoutSeconds = observerStopTimeoutSeconds(context);
    await this.engine(
      "POST",
      "/containers/" +
        encodeURIComponent(observer.observerContainerId) +
        "/stop?t=" +
        stopTimeoutSeconds,
      undefined,
      [204, 304, 404],
      context.plan.cancellation.gracePeriodMs + 10_000,
    );
    signal.throwIfAborted();
    const stoppedObserver = await inspectContainer(this.engine, observer.observerContainerId);
    signal.throwIfAborted();
    if (stoppedObserver === undefined) {
      throw new Error("Docker observer disappeared before ownership-verified removal.");
    }
    verifiedObserverForCleanup(context, target, observer, stoppedObserver, expectedImageId);
    await this.engine(
      "DELETE",
      "/containers/" + encodeURIComponent(observer.observerContainerId) + "?force=true&v=true",
      undefined,
      [204, 404],
    );
    signal.throwIfAborted();
    const removedObserver = await inspectContainer(this.engine, observer.observerContainerId);
    signal.throwIfAborted();
    if (removedObserver !== undefined) {
      throw new Error("Docker observer still exists after removal.");
    }
    const removalCompletedAt = this.now().toISOString();
    return Object.freeze({
      terminationRequestedAt,
      graceDeadline,
      forceRemovalOutcome: "removed" as const,
      removalCompletedAt,
      absenceVerifiedAt: removalCompletedAt,
      targetTeardownAuthorized: true as const,
    });
  }

  async createObserver(
    context: Readonly<ObserverExecutionContext>,
    target: Readonly<ObserverTargetResolutionEvidence>,
    signal: AbortSignal,
  ): Promise<Readonly<ObserverContainerEvidence>> {
    signal.throwIfAborted();
    try {
      verifyObserverPlan(context);
    } catch {
      throw new ObserverExecutorFailure({
        phase: "observer_creation",
        kind: "refused",
        code: "OBSERVER_PLAN_REFUSED",
      });
    }
    await this.revalidateTarget(context, target, signal);
    const expectedImageId = await inspectImageId(this.engine, context.plan.image.reference);
    signal.throwIfAborted();

    const dispatchedAt = this.now().toISOString();
    const expiresAt = observerExpiresAt(context, dispatchedAt);
    const request = dockerObserverContainerCreateRequest({
      image: context.plan.image.reference,
      immutableTargetContainerId: target.targetContainerId,
      interfaceName: context.plan.observationScope.interfaceName,
      filterIdentity: context.plan.observationScope.filterIdentity,
      maximumDurationMs: context.plan.limits.maximumDurationMs,
      maximumCapturedRecords: context.plan.limits.maximumCapturedRecords,
      maximumEncodedOutputBytes: context.plan.limits.maximumEncodedOutputBytes,
      ownership: {
        namespaceId: context.namespaceId,
        agentId: context.agentId,
        revisionId: context.revisionId,
        targetRole: context.targetRole,
        invocationId: context.workId,
        expiresAt,
        targetIdentity: target.targetIdentity,
      },
    });

    const created = (await this.engine("POST", "/containers/create", request, [201])) as {
      readonly Id?: string;
    };
    signal.throwIfAborted();
    if (!CONTAINER_ID.test(created?.Id ?? "")) {
      throw new Error("Docker observer creation returned an invalid container identity.");
    }

    if (this.attach !== undefined) {
      const activeAttach = await this.attach(
        created.Id!,
        {
          maximumStdoutBytes: context.plan.limits.maximumEncodedOutputBytes + 8192,
          maximumStderrBytes: 4096,
        },
        signal,
      );
      signal.throwIfAborted();
      this.activeAttaches.set(created.Id!, activeAttach);
      try {
        const attachedObserver = await inspectContainer(this.engine, created.Id!);
        signal.throwIfAborted();
        if (attachedObserver === undefined) {
          throw new Error("Docker observer container disappeared after attach establishment.");
        }
        observerEvidence(
          context,
          target,
          context.workId,
          expiresAt,
          attachedObserver,
          expectedImageId,
        );
      } catch (error) {
        this.abortActiveAttach(created.Id!, error);
        throw error;
      }
    }

    await this.engine(
      "POST",
      "/containers/" + encodeURIComponent(created.Id!) + "/start",
      undefined,
      [204, 304],
    );
    signal.throwIfAborted();

    const observer = await inspectContainer(this.engine, created.Id!);
    signal.throwIfAborted();
    if (observer === undefined || observer.Id !== created.Id) {
      throw new Error("Docker observer container disappeared after creation.");
    }
    return observerEvidence(context, target, context.workId, expiresAt, observer, expectedImageId);
  }

  async reconcileObserverCreation(
    context: Readonly<ObserverExecutionContext>,
    target: Readonly<ObserverTargetResolutionEvidence>,
    dispatch: Readonly<ObserverCreateDispatchEvidence>,
    signal: AbortSignal,
  ): Promise<Readonly<ObserverCreationReconciliation>> {
    signal.throwIfAborted();
    verifyObserverPlan(context);
    if (dispatch.invocationId !== context.workId) {
      throw new Error("Docker observer dispatch does not identify the admitted invocation.");
    }

    await this.revalidateTarget(context, target, signal);
    const expiresAt = observerExpiresAt(context, dispatch.dispatchedAt);
    const candidates = await observerCandidateIds(this.engine, context, dispatch.invocationId);
    signal.throwIfAborted();

    if (candidates.length === 0) {
      return Object.freeze({ outcome: "unresolved" as const });
    }
    if (candidates.length !== 1) {
      throw new Error("Docker observer creation reconciliation is ambiguous.");
    }

    const observer = await inspectContainer(this.engine, candidates[0]!);
    signal.throwIfAborted();
    if (observer === undefined) {
      return Object.freeze({ outcome: "unresolved" as const });
    }

    const expectedImageId = await inspectImageId(this.engine, context.plan.image.reference);
    signal.throwIfAborted();

    return Object.freeze({
      outcome: "created" as const,
      observer: observerEvidence(
        context,
        target,
        dispatch.invocationId,
        expiresAt,
        observer,
        expectedImageId,
      ),
    });
  }

  async resolveTarget(
    context: Readonly<ObserverExecutionContext>,
    signal: AbortSignal,
  ): Promise<Readonly<ObserverTargetResolutionEvidence>> {
    signal.throwIfAborted();
    verifyObserverPlan(context);

    const targetName = this.targetContainerName(context);
    const networkName = this.namespaceNetworkName(context.namespaceId);
    const [target, network] = await Promise.all([
      inspectContainer(this.engine, targetName),
      inspectNetwork(this.engine, networkName),
    ]);

    signal.throwIfAborted();
    if (target === undefined || network === undefined) {
      throw new ObserverExecutorFailure({
        phase: "target_resolution",
        kind: "unavailable",
        code: "OBSERVER_TARGET_UNAVAILABLE",
      });
    }

    return verifiedTarget(context, target, network, networkName, this.now().toISOString());
  }
}

function observerGraceDeadline(
  context: Readonly<ObserverExecutionContext>,
  terminationRequestedAt: string,
): string {
  const startedAt = Date.parse(terminationRequestedAt);
  const gracePeriodMs = context.plan.cancellation.gracePeriodMs;
  if (!Number.isFinite(startedAt) || !Number.isSafeInteger(gracePeriodMs) || gracePeriodMs < 1) {
    throw new Error("Docker observer cleanup deadline is invalid.");
  }
  return new Date(startedAt + gracePeriodMs).toISOString();
}

function observerStopTimeoutSeconds(context: Readonly<ObserverExecutionContext>): number {
  const gracePeriodMs = context.plan.cancellation.gracePeriodMs;
  if (!Number.isSafeInteger(gracePeriodMs) || gracePeriodMs < 1) {
    throw new Error("Docker observer cancellation grace period is invalid.");
  }
  return Math.max(1, Math.ceil(gracePeriodMs / 1000));
}

function observerExpiresAt(
  context: Readonly<ObserverExecutionContext>,
  dispatchedAt: string,
): string {
  const startedAt = Date.parse(dispatchedAt);
  const lifetimeMs =
    context.plan.limits.maximumDurationMs + context.plan.cancellation.gracePeriodMs;
  const expiresAt = startedAt + lifetimeMs;
  if (
    !Number.isFinite(startedAt) ||
    !Number.isSafeInteger(lifetimeMs) ||
    lifetimeMs < 2 ||
    !Number.isFinite(expiresAt)
  ) {
    throw new Error("Docker observer expiry cannot be derived from the admitted invocation.");
  }
  return new Date(expiresAt).toISOString();
}

function verifyObserverPlan(context: Readonly<ObserverExecutionContext>): void {
  const plan = context.plan;
  const digest = plan.image.digest;
  if (
    plan.backendVersion !== DOCKER_OBSERVER_BACKEND_VERSION ||
    !/^sha256:[0-9a-f]{64}$/.test(digest) ||
    !IMAGE_DIGEST.test(plan.image.reference) ||
    !plan.image.reference.endsWith("@" + digest) ||
    plan.image.qualificationId.length === 0 ||
    plan.cleanupPolicy !== "observer_first" ||
    plan.securityProfile.privileged !== false ||
    plan.securityProfile.capabilities.length !== 1 ||
    plan.securityProfile.capabilities[0] !== "NET_RAW"
  ) {
    throw new Error("Docker observer invocation plan is incompatible with the qualified backend.");
  }
}

export type {
  DockerObserverContainerInspect,
  DockerObserverContainerListEntry,
  DockerObserverNetworkInspect,
  ObserverContainerEvidence,
  ObserverTargetResolutionEvidence,
};
