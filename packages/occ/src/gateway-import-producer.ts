import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  GatewayImportInventory,
  GatewayImportReport,
  GatewayImportSourceReview,
  GatewayImportTarget,
  isGatewayConfigurationRecovery,
  isName,
  validateConfiguration,
  type AuditEvent,
  type ComputeImportPreviewEvidence,
  type ComputeImportPreviewFailure,
  type ComputeImportPreviewOwner,
  type ComputeImportPreviewReservation,
  type ComputeImportPreviewTarget,
  type GatewayImportPreviewResponse,
} from "@openclaw-enterprise/contracts";
import { asRecord } from "@openclaw-enterprise/utils";
import type { ProvisioningRequestDependencies } from "./agent-provisioning-requests.ts";
import {
  canonicalProvisioningJson,
  normalizeProvisioningConfiguration,
  supportsProvisioningIAM,
} from "./agent-provisioning.ts";
import { refuseTakenAgentName } from "./agent-drafts.ts";
import {
  GATEWAY_MANAGED_MODE_UNSUPPORTED,
  requireDedicatedNativeSupport,
  requireSandboxExecutionMode,
  requireSandboxOpenClawMode,
  supportsGatewayManagedMode,
  validateComputeAgentProvisioning,
} from "./agent-harness-topology.ts";
import { resolveConfiguredHarness } from "./configured-harness.ts";
import {
  NamespaceNotReadyError,
  ResourceStateConflictError,
  ScopeViolationError,
} from "./errors.ts";
import {
  supportsGatewayImportSelection,
  type FrozenGatewayImportPreview,
} from "./gateway-import.ts";
import {
  gatewayImportDestinationBinding,
  gatewayImportDestinationDigest,
  requireGatewayImportSource,
} from "./gateway-import-destination.ts";
import { freezeGatewayImportPreview } from "./gateway-import-freeze.ts";
import type { PlatformUnitOfWork } from "./ports/platform-unit-of-work.ts";
import { lockNamespace } from "./resource-scope.ts";

const refusals = {
  unavailable:
    "Gateway import is unavailable. Ask the Installation operator to verify protected staging and restore support, then create a new preview.",
  capacity: "The destination does not have the required protected capacity.",
  quota: "The backup exceeds a protected staging limit.",
  expired:
    "No current Gateway import preview is available. Create a new preview for this destination before applying.",
  changed: "The selected destination or verified Gateway import changed. Create a new preview.",
  unsupported_layout: "The backup layout is not supported for Gateway import.",
  invalid_archive: "Compute could not verify the backup.",
  incomplete_history: "Compute could not account for the complete session history.",
} as const;
function refused(reason: keyof typeof refusals, message: string = refusals[reason]) {
  return new ResourceStateConflictError(message, [
    { path: "/importPreview", code: "INVALID_VALUE", message: reason },
  ]);
}
const releaseVersion = /^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{1,6}|-(?:alpha|beta|rc)\.\d{1,6})?$/u;
function fail(result: ComputeImportPreviewFailure): never {
  if (result.reason === "version_mismatch") {
    const { sourceVersion, targetVersion } = result;
    if (
      typeof sourceVersion === "string" &&
      typeof targetVersion === "string" &&
      releaseVersion.test(sourceVersion) &&
      releaseVersion.test(targetVersion) &&
      sourceVersion !== targetVersion
    ) {
      throw new ResourceStateConflictError(
        "The backup and target OpenClaw package versions differ. Select a matching image or upgrade a separate source copy and create a new verified backup.",
        [
          { path: "/importPreview", code: "INVALID_VALUE", message: "version_mismatch" },
          { path: "/sourceVersion", code: "INVALID_VALUE", message: sourceVersion },
          { path: "/targetVersion", code: "INVALID_VALUE", message: targetVersion },
        ],
      );
    }
    throw refused("invalid_archive");
  }
  throw refused(Object.hasOwn(refusals, result.reason) ? result.reason : "unavailable");
}

async function driverResult<T>(work: () => Promise<T | ComputeImportPreviewFailure>): Promise<T> {
  const result = await Promise.resolve()
    .then(work)
    .catch(() => {
      throw refused("unavailable");
    });
  if (asRecord(result)?.status !== "ready") {
    if (asRecord(result)?.status === "refused") {
      fail(result as ComputeImportPreviewFailure);
    }
    throw refused("unavailable");
  }
  return result as T;
}

function hash(value: unknown) {
  return createHash("sha256").update(canonicalProvisioningJson(value)).digest("hex");
}

function configuration(model: string, prefs?: ComputeImportPreviewEvidence["preferences"]) {
  const id = model.slice("openai/".length);
  if (
    prefs !== undefined &&
    ((prefs.thinkingDefault !== undefined &&
      ![
        "off",
        "minimal",
        "low",
        "medium",
        "high",
        "xhigh",
        "adaptive",
        "max",
        "ultra",
        "persistent",
      ].includes(prefs.thinkingDefault)) ||
      (prefs.verboseDefault !== undefined &&
        !["off", "on", "full"].includes(prefs.verboseDefault)) ||
      Object.keys(prefs).some((key) => key !== "thinkingDefault" && key !== "verboseDefault"))
  ) {
    throw refused("invalid_archive");
  }
  return normalizeProvisioningConfiguration({
    kind: "agent",
    values: {
      agents: {
        defaults: { model, models: { [model]: { agentRuntime: { id: "openclaw" } } }, ...prefs },
      },
      models: {
        providers: {
          openai: {
            api: "openai-responses",
            baseUrl: "https://api.openai.com/v1",
            models: [{ id, name: id }],
          },
        },
      },
    },
  });
}

function verifiedReservation(
  owner: ComputeImportPreviewTarget,
  reservation: ComputeImportPreviewReservation,
  now: number,
) {
  const { restoreId, imageDigest, expiresAt, stagingRetainedUntil, maxUploadBytes, ...bound } =
    reservation;
  const expiry = Date.parse(expiresAt);
  const retention = Date.parse(stagingRetainedUntil);
  if (
    !isDeepStrictEqual(bound, owner) ||
    typeof restoreId !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._~-]{0,127}$/u.test(restoreId) ||
    typeof imageDigest !== "string" ||
    !/^sha256:[a-f0-9]{64}$/u.test(imageDigest) ||
    !Number.isFinite(expiry) ||
    !Number.isFinite(retention) ||
    new Date(expiry).toISOString() !== expiresAt ||
    new Date(retention).toISOString() !== stagingRetainedUntil ||
    expiry <= now ||
    retention < expiry ||
    !Number.isSafeInteger(maxUploadBytes) ||
    maxUploadBytes < 1
  ) {
    throw refused("changed");
  }
}

const reviewGuidance = {
  kept: { reason: "Supported destination setting.", remedy: "Review before Apply." },
  replaced: {
    reason: "Controlled by the destination.",
    remedy: "Confirm destination settings before Apply.",
  },
  omitted: {
    reason: "Not transferred by Gateway import.",
    remedy: "Configure separately if needed.",
  },
} as const;

function relativeReviewPath(value: string): boolean {
  if (value.normalize("NFC") !== value || /[\\:\p{Cc}\p{Cf}]/u.test(value)) {
    return false;
  }
  return value.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

function requireOwnerInventory(inventory: GatewayImportInventory) {
  const paths = new Set<string>();
  const ids = new Set<string>();
  for (const file of inventory) {
    const path = file.path.toLowerCase();
    if (!relativeReviewPath(file.path) || paths.has(path)) {
      throw refused("invalid_archive");
    }
    paths.add(path);
    let omissions = 0;
    for (const option of file.options) {
      if (ids.has(option.optionId) || option.optionId === "." || option.optionId === "..") {
        throw refused("invalid_archive");
      }
      ids.add(option.optionId);
      if (option.action === "omit") {
        omissions++;
        if (option.destination !== undefined) {
          throw refused("invalid_archive");
        }
      } else if (!option.destination || !relativeReviewPath(option.destination)) {
        throw refused("invalid_archive");
      }
    }
    if (omissions !== 1) {
      throw refused("invalid_archive");
    }
  }
  for (const path of paths) {
    const components = path.split("/");
    while (components.length > 1) {
      components.pop();
      if (paths.has(components.join("/"))) {
        throw refused("invalid_archive");
      }
    }
  }
}

function verifiedResult(
  target: ComputeImportPreviewTarget,
  reservation: ComputeImportPreviewReservation,
  evidence: ComputeImportPreviewEvidence,
  archiveDigest: string,
): GatewayImportPreviewResponse {
  if (
    !isDeepStrictEqual(evidence.reservation, reservation) ||
    evidence.archiveDigest !== archiveDigest ||
    !/^[a-f0-9]{64}$/u.test(archiveDigest) ||
    !validateConfiguration({ ...GatewayImportReport }, evidence.report).success ||
    !validateConfiguration({ ...GatewayImportSourceReview }, evidence.sourceReview).success ||
    !validateConfiguration({ ...GatewayImportInventory }, evidence.inventory).success ||
    evidence.inventoryDigest !== hash(evidence.inventory) ||
    !asRecord(evidence.preferences)
  ) {
    throw refused("changed");
  }
  requireOwnerInventory(evidence.inventory);
  return {
    previewId: target.previewId,
    installationId: target.installationId,
    namespaceId: target.namespaceId,
    actorId: target.actorId,
    name: target.name,
    model: target.model,
    sourceId: target.sourceId,
    expiresAt: reservation.expiresAt,
    imageDigest: reservation.imageDigest,
    archiveDigest,
    inventoryDigest: evidence.inventoryDigest,
    sourceReview: structuredClone(evidence.sourceReview),
    report: evidence.report.map((row) => ({ ...row, ...reviewGuidance[row.decision] })),
    inventory: evidence.inventory,
  };
}

type ProducerDependencies = Pick<
  ProvisioningRequestDependencies,
  | "authority"
  | "installationId"
  | "transactions"
  | "harness"
  | "settings"
  | "selectedIAM"
  | "sandboxPolicy"
  | "sandboxRegistrationFor"
  | "runtimeCredentials"
  | "modelPolicyAgent"
  | "resourceValues"
  | "validateProvisioningModel"
  | "nativeWorkers"
>;

export function createGatewayImportProducer(
  d: ProducerDependencies,
  authorize: (actor: string, namespace: string) => Promise<void>,
) {
  const computeDriver = () => d.runtimeCredentials.runtimeCredentialComputeDriver("provision");
  function independent() {
    if (d.transactions.hasContext()) {
      throw refused("unavailable");
    }
  }
  async function authorizeTarget(
    owner: ComputeImportPreviewOwner,
    target: GatewayImportTarget,
    config: ReturnType<typeof configuration>,
    state: PlatformUnitOfWork,
  ) {
    const { namespaceId, actorId } = owner;
    await d.authority.holdAuthority(state);
    await authorize(actorId, namespaceId);
    const ns = await lockNamespace(state, namespaceId);
    if (ns.status !== "ready") {
      throw new NamespaceNotReadyError();
    }
    const source = requireGatewayImportSource(
      await d.harness.authorizeModelSource(state, actorId, namespaceId, target.sourceId),
    );
    await refuseTakenAgentName(state, namespaceId, target.name);
    const compute = computeDriver();
    const sandbox = d.sandboxPolicy.sandboxDriver();
    const settings = d.settings.selectedDriver();
    const iam = d.selectedIAM();
    const harness = { id: "openclaw", mode: "dedicated", version: "provisioning" } as const;
    const configured = resolveConfiguredHarness(config.values, d.modelPolicyAgent("dedicated"));
    if (configured.harnessId !== harness.id) {
      throw refused("changed");
    }
    if (sandbox) {
      requireSandboxExecutionMode(sandbox, "dedicated");
      requireSandboxOpenClawMode(sandbox, "dedicated");
      requireDedicatedNativeSupport(harness, sandbox, d.nativeWorkers, {
        configuration: config.values,
      });
      const auth = d.harness.credentialSourceHarnessAuthSnapshot(source, harness);
      d.harness.requireCredentialSourceDrivers(auth, sandbox);
      await d.validateProvisioningModel(
        state,
        { namespaceId, harnessAuth: { method: "credential_source", sourceId: source.id } },
        source,
        auth,
        compute,
        harness,
        configured,
        undefined,
      );
    }
    // An import always uses managed mode, even where ordinary Agent drafts default to off.
    if (!supportsGatewayManagedMode(compute)) {
      return {
        compute,
        refusal: `${GATEWAY_MANAGED_MODE_UNSUPPORTED} Select a Compute Driver that supports Gateway managed mode.`,
      };
    }
    if (!(await state.provisioning.supportsDurableGatewayImportPreviews())) {
      return {
        compute,
        refusal:
          "Gateway import requires durable preview storage. Use a PostgreSQL-backed Installation.",
      };
    }
    const registration = sandbox && d.sandboxRegistrationFor(sandbox);
    if (
      !sandbox ||
      !registration ||
      !supportsProvisioningIAM(iam) ||
      !isGatewayConfigurationRecovery(settings.gatewayImportRecovery) ||
      !supportsGatewayImportSelection(compute) ||
      typeof compute.getAgentRuntimeCredentialStatus !== "function" ||
      typeof compute.importPreview?.reserve !== "function" ||
      typeof compute.importPreview.read !== "function" ||
      typeof compute.importPreview.stage !== "function" ||
      typeof compute.importPreview.discard !== "function" ||
      typeof compute.validateAgentProvisioning !== "function" ||
      (compute.agentProvisioning !== undefined &&
        !compute.agentProvisioning.executionModes.includes("dedicated"))
    ) {
      return { compute, refusal: refusals.unavailable };
    }
    const binding = gatewayImportDestinationBinding(namespaceId, source, sandbox);
    return {
      compute,
      target: { ...owner, ...target, ...binding },
      destinationBindingDigest: gatewayImportDestinationDigest(binding, registration),
    };
  }
  // Validate the initial Configuration outside the transaction before reporting a missing
  // capability, so an independent provisioning error keeps its ordinary diagnostic.
  function requireAvailable(destination: Awaited<ReturnType<typeof authorizeTarget>>) {
    if (destination.target === undefined) {
      throw refused("unavailable", destination.refusal);
    }
    return destination;
  }

  function requireSameDestination(
    current: ReturnType<typeof requireAvailable>,
    reviewed: ReturnType<typeof requireAvailable>,
  ) {
    if (
      current.compute !== reviewed.compute ||
      current.destinationBindingDigest !== reviewed.destinationBindingDigest ||
      !isDeepStrictEqual(current.target, reviewed.target)
    ) {
      throw refused("changed");
    }
  }

  async function validateConfig(
    namespaceId: string,
    config: ReturnType<typeof configuration>,
    compute: ReturnType<typeof computeDriver>,
  ) {
    const settings = d.settings.selectedDriver();
    d.settings.validateConfigurationContent(
      config.values,
      undefined,
      {},
      d.modelPolicyAgent("dedicated"),
    );
    await settings.validateSize?.(config.values);
    await settings.validate({
      id: "cfg_00000000-0000-4000-8000-000000000000",
      namespaceId,
      kind: "agent",
      generation: 1,
      values: config.values,
      createdAt: d.resourceValues.timestamp(),
    });
    validateComputeAgentProvisioning(compute, "dedicated", config.values);
  }
  async function createGatewayImportPreview(
    actorId: string,
    namespaceId: string,
    metadata: GatewayImportTarget,
    prepareArchive: () => (active: AbortSignal) => AsyncIterable<Uint8Array>,
    signal: AbortSignal,
    audit: (previewId: string) => AuditEvent,
    declaredBytes?: number,
    transportLimit = Number.MAX_SAFE_INTEGER,
  ) {
    await authorize(actorId, namespaceId);
    if (
      !validateConfiguration({ ...GatewayImportTarget }, metadata).success ||
      !isName(metadata.name)
    ) {
      throw new ScopeViolationError("Invalid Gateway import metadata.");
    }
    const owner = {
      installationId: d.installationId,
      namespaceId,
      actorId,
      previewId: randomUUID(),
    };
    const initial = configuration(metadata.model);
    const destination = await d.transactions.transact((state) =>
      authorizeTarget(owner, metadata, initial, state),
    );
    independent();
    await validateConfig(namespaceId, initial, destination.compute);
    // Authorize the exact destination before reporting a transport limit. Preparing
    // the reader must not open it: only a protected Compute reservation can do that.
    const archive = prepareArchive();
    const reviewed = requireAvailable(destination);
    const { target, compute, destinationBindingDigest } = reviewed;
    const driver = compute.importPreview!;
    signal.throwIfAborted();
    async function reserveAndStage() {
      const { reservation } = await driverResult(() => driver.reserve(target, signal));
      verifiedReservation(target, reservation, Date.now());
      const deadline = AbortSignal.timeout(
        Math.min(2_147_483_647, Math.max(1, Date.parse(reservation.expiresAt) - Date.now())),
      );
      const active = AbortSignal.any([signal, deadline]);
      const quota = Math.min(transportLimit, reservation.maxUploadBytes);
      if (
        !Number.isSafeInteger(quota) ||
        quota < 1 ||
        (declaredBytes !== undefined &&
          (!Number.isSafeInteger(declaredBytes) || declaredBytes < 1 || declaredBytes > quota))
      ) {
        throw refused("quota");
      }
      async function reauthorize() {
        active.throwIfAborted();
        const fresh = await d.transactions.transact(async (state) =>
          requireAvailable(await authorizeTarget(owner, metadata, initial, state)),
        );
        requireSameDestination(fresh, reviewed);
      }
      await reauthorize();
      let delivered = 0;
      let digest: string | undefined;
      let refusedStream: Error | undefined;
      const hashBytes = createHash("sha256");
      const stageDone = new AbortController();
      const reading = AbortSignal.any([active, stageDone.signal]);
      async function* bytes() {
        for await (const chunk of archive(reading)) {
          active.throwIfAborted();
          if (!(chunk instanceof Uint8Array)) {
            refusedStream = refused("invalid_archive");
            throw refusedStream;
          }
          delivered += chunk.byteLength;
          if (!Number.isSafeInteger(delivered) || delivered > quota) {
            refusedStream = refused("quota");
            throw refusedStream;
          }
          hashBytes.update(chunk);
          yield chunk;
        }
        if (!delivered || (declaredBytes !== undefined && declaredBytes !== delivered)) {
          refusedStream = refused("invalid_archive");
          throw refusedStream;
        }
        digest = hashBytes.digest("hex");
      }
      let denial: unknown;
      let authorizedProcessing = false;
      const upload = bytes();
      const result = await driverResult(() =>
        driver.stage(
          reservation,
          upload,
          async () => {
            try {
              await reauthorize();
              authorizedProcessing = true;
            } catch (error) {
              denial = error;
              throw error;
            }
          },
          active,
        ),
      )
        .catch((error) => {
          throw denial ?? refusedStream ?? (deadline.aborted ? refused("expired") : error);
        })
        .finally(async () => {
          stageDone.abort();
          await upload.return(undefined);
        });
      if (denial || refusedStream) {
        throw denial ?? refusedStream;
      }
      if (deadline.aborted) {
        throw refused("expired");
      }
      if (!authorizedProcessing) {
        throw refused("changed");
      }
      if (!digest) {
        throw refused("invalid_archive");
      }
      const data = verifiedResult(target, reservation, result.evidence, digest);
      const config = configuration(data.model, result.evidence.preferences);
      await validateConfig(namespaceId, config, compute);
      return { active, config, data, reservation };
    }

    async function discardAfterFailure(error: unknown): Promise<never> {
      // Compute registered cleanup before reserve's first effect, even if its reply was lost.
      try {
        await driver.discard(owner, AbortSignal.timeout(5000));
      } catch {
        // Compute retries unresolved cleanup independently.
      }
      throw error;
    }

    const { active, config, data, reservation } =
      await reserveAndStage().catch(discardAfterFailure);
    await freezeGatewayImportPreview({
      transactions: d.transactions,
      signal: active,
      audit,
      discardAfterFailure,
      async verifiedPreview(state): Promise<FrozenGatewayImportPreview> {
        const fresh = requireAvailable(await authorizeTarget(owner, metadata, config, state));
        requireSameDestination(fresh, reviewed);
        active.throwIfAborted();
        verifiedReservation(target, reservation, Date.now());
        return {
          ...owner,
          name: data.name,
          sourceId: data.sourceId,
          configuration: { ...config },
          compute: { id: compute.id, implementation: compute.implementation },
          destinationBindingDigest,
          expiresAt: data.expiresAt,
          stagingRetainedUntil: reservation.stagingRetainedUntil,
          restoreId: reservation.restoreId,
          imageDigest: data.imageDigest,
          archiveDigest: data.archiveDigest,
          inventoryDigest: data.inventoryDigest,
        };
      },
    });
    return data;
  }

  async function getGatewayImportPreview(
    actorId: string,
    namespaceId: string,
    previewId: string,
    signal: AbortSignal,
  ) {
    const owner = { actorId, namespaceId, previewId, installationId: d.installationId };
    await authorize(actorId, namespaceId);
    const { preview, reviewed, metadata } = await d.transactions.transact(async (state) => {
      const preview = await state.provisioning.findGatewayImportPreview(owner);
      if (!preview) {
        throw refused("expired");
      }
      const values = normalizeProvisioningConfiguration(preview.configuration).values;
      const model = asRecord(asRecord(values.agents)?.defaults)?.model;
      if (typeof model !== "string") {
        throw refused("changed");
      }
      const metadata = { name: preview.name, model, sourceId: preview.sourceId };
      if (!validateConfiguration({ ...GatewayImportTarget }, metadata).success) {
        throw refused("changed");
      }
      const destination = await authorizeTarget(
        owner,
        metadata,
        normalizeProvisioningConfiguration(preview.configuration),
        state,
      );
      const reviewed = requireAvailable(destination);
      const { compute, destinationBindingDigest } = reviewed;
      if (
        preview.destinationBindingDigest !== destinationBindingDigest ||
        preview.compute.id !== compute.id ||
        preview.compute.implementation !== compute.implementation
      ) {
        throw refused("changed");
      }
      return { preview, reviewed, metadata };
    });
    const { target, compute } = reviewed;
    independent();
    const {
      restoreId,
      imageDigest,
      expiresAt,
      stagingRetainedUntil,
      archiveDigest,
      inventoryDigest,
    } = preview;
    signal.throwIfAborted();
    const remaining = Date.parse(expiresAt) - Date.now();
    if (!(remaining > 0)) {
      throw refused("expired");
    }
    const live = AbortSignal.any([signal, AbortSignal.timeout(Math.min(remaining, 2_147_483_647))]);
    const { evidence } = await driverResult(() =>
      compute.importPreview!.read(
        target,
        { restoreId, imageDigest, expiresAt, stagingRetainedUntil, archiveDigest, inventoryDigest },
        live,
      ),
    );
    const reservation = {
      ...target,
      restoreId,
      imageDigest,
      expiresAt,
      stagingRetainedUntil,
      maxUploadBytes: evidence.reservation.maxUploadBytes,
    };
    verifiedReservation(target, reservation, Date.now());
    const data = verifiedResult(target, reservation, evidence, archiveDigest);
    const config = configuration(metadata.model, evidence.preferences);
    if (
      data.inventoryDigest !== inventoryDigest ||
      !isDeepStrictEqual({ ...config }, preview.configuration)
    ) {
      throw refused("changed");
    }
    await validateConfig(namespaceId, config, compute);
    await d.transactions.transact(async (state) => {
      const fresh = requireAvailable(await authorizeTarget(owner, metadata, config, state));
      requireSameDestination(fresh, reviewed);
      if (!isDeepStrictEqual(await state.provisioning.findGatewayImportPreview(owner), preview)) {
        throw refused("changed");
      }
    });
    live.throwIfAborted();
    return data;
  }
  return { createGatewayImportPreview, getGatewayImportPreview };
}
