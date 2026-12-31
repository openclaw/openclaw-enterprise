/** A definitive Compute resource ownership refusal, independent of the selected Driver. */
export class OwnershipFailure extends Error {}

/** The known Job must be cleaned up. Not permission to retry CREATE or remove a gate. */
export class GatewayPodAdmissionWaitEnded extends Error {
  readonly jobUid: string;
  constructor(jobUid: string) {
    super("Gateway inspection yielded before Pod admission.");
    this.jobUid = jobUid;
  }
}

// Only fixed evidence categories cross the Compute boundary. Neither the image
// reference nor a failed helper's termination message belongs in a work record.
const versionFailures = [
  "GATEWAY_VERSION_COMMISSIONING_REQUIRED",
  "GATEWAY_VERSION_JOB_IDENTITY",
  "GATEWAY_VERSION_POD_IDENTITY",
  "GATEWAY_VERSION_POD_PHASE",
  "GATEWAY_VERSION_POD_EXIT",
  "GATEWAY_VERSION_PACKAGE",
  "GATEWAY_VERSION_IMAGE_IDENTITY",
  "GATEWAY_VERSION_MANIFEST",
  "GATEWAY_VERSION_TERMINATION_MESSAGE",
  "GATEWAY_VERSION_JOB_COMPLETION",
  "GATEWAY_VERSION_ISOLATION",
] as const;

type VersionFailure = (typeof versionFailures)[number];

export class GatewayVersionEvidenceFailure extends OwnershipFailure {
  readonly code: VersionFailure;

  constructor(code: VersionFailure) {
    super("Gateway package measurement was not verified.");
    this.code = code;
  }

  static codeFor(error: unknown): VersionFailure | undefined {
    return error instanceof GatewayVersionEvidenceFailure
      ? versionFailures.find((code) => code === error.code)
      : undefined;
  }
}

/**
 * A revision's immutable snapshot already holds content other than what this pass renders: an
 * input the snapshot embeds changed after an earlier pass wrote it, or the object was replaced.
 * The Driver never rewrites it and no retry changes the rendering. A new revision gets a new
 * snapshot (issue 8494).
 */
export class RevisionSnapshotConflict extends OwnershipFailure {
  readonly code = "REVISION_SNAPSHOT_CONFLICT";
}
