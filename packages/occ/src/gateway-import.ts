import { createHash } from "node:crypto";
import {
  GatewayImportProvisionBody,
  validateConfiguration,
  type ComputeDriver,
  type ComputeInitialStateReference,
} from "@openclaw-enterprise/contracts";
import { canonicalProvisioningJson } from "./agent-provisioning.ts";
import { ResourceStateConflictError, ScopeViolationError } from "./errors.ts";

export type ProvisionGatewayImportInput = GatewayImportProvisionBody & {
  readonly namespaceId: string;
};

export interface GatewayImportPreviewKey {
  readonly installationId: string;
  readonly namespaceId: string;
  readonly actorId: string;
  readonly previewId: string;
}

/** Nonsecret pins from private, verified staging. Choices belong to Apply, not to its producer. */
export interface FrozenGatewayImportPreview extends GatewayImportPreviewKey {
  readonly expiresAt: string;
  /** Protected staging retention; an admitted job cannot use it at or after this deadline. */
  readonly stagingRetainedUntil: string;
  readonly name: string;
  readonly configuration: Readonly<Record<string, unknown>>;
  readonly sourceId: string;
  readonly modelProviderId?: string;
  readonly compute: Readonly<Pick<ComputeDriver, "id" | "implementation">>;
  readonly destinationBindingDigest: string;
  readonly restoreId: string;
  readonly imageDigest: string;
  readonly archiveDigest: string;
  readonly inventoryDigest: string;
}

export const GATEWAY_IMPORT_HELD = "The Agent is held for its confirmed Gateway import.";
export const GATEWAY_RESTORE_EXPIRED = "The Gateway import job deadline has passed.";

/** Only OCC's database-clock fence raises this error. Never publish Driver error text. */
export class GatewayImportDeadlineError extends ResourceStateConflictError {
  constructor() {
    super(GATEWAY_RESTORE_EXPIRED);
  }
}

export function gatewayImportExpiryGuidance(agentId?: string): string {
  return agentId === undefined
    ? "The Gateway import job deadline has passed. Obtain a new preview and submit it with a new request ID."
    : "The Gateway import job deadline has passed. Delete the retained Agent before reusing its name, or choose a different name. Obtain a new preview and submit it with a new request ID.";
}

export function gatewayImportRetryExpired(agentId?: string): ResourceStateConflictError {
  return new ResourceStateConflictError(gatewayImportExpiryGuidance(agentId));
}

export interface AgentGatewayRestoreBinding {
  readonly workId: string;
  readonly initialState: ComputeInitialStateReference;
  readonly firstRevisionId?: string;
  readonly deadlineAt: string;
  /** Time remaining on PostgreSQL's clock for a held restore. Released work no longer uses staging. */
  readonly remainingMs?: number;
  readonly status: "held" | "released";
}

/** Capture once: no caller can mutate the body between fingerprinting and selection. */
export function gatewayImportRequest(input: ProvisionGatewayImportInput) {
  const { namespaceId, ...body } = input;
  if (!validateConfiguration({ ...GatewayImportProvisionBody }, body).success) {
    throw new ScopeViolationError("Invalid Gateway import confirmation.");
  }
  return {
    namespaceId,
    body: { ...body, optionIds: Object.freeze([...body.optionIds]) },
    fingerprint: createHash("sha256").update(canonicalProvisioningJson(body)).digest("hex"),
  };
}

export function supportsGatewayImportSelection(
  compute: ComputeDriver,
): compute is ComputeDriver &
  Required<Pick<ComputeDriver, "selectInitialStateWorkspace" | "verifyInitialStateReceipts">> {
  return (
    typeof compute.selectInitialStateWorkspace === "function" &&
    typeof compute.verifyInitialStateReceipts === "function"
  );
}

export function requireGatewayPreviewCompute(
  preview: FrozenGatewayImportPreview,
  compute: ComputeDriver,
): asserts compute is ComputeDriver &
  Required<Pick<ComputeDriver, "selectInitialStateWorkspace" | "verifyInitialStateReceipts">> {
  if (
    compute.id !== preview.compute.id ||
    compute.implementation !== preview.compute.implementation
  ) {
    throw new ResourceStateConflictError(
      "The selected Compute Driver no longer owns the Gateway import.",
    );
  }
  if (!supportsGatewayImportSelection(compute)) {
    throw new ResourceStateConflictError(
      "Compute does not support Gateway import selection and receipt verification.",
    );
  }
}
