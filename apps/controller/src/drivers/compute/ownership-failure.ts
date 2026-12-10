/** A definitive Compute resource ownership refusal, independent of the selected Driver. */
export class OwnershipFailure extends Error {}

/**
 * A revision's immutable snapshot already holds content other than what this pass renders: an
 * input the snapshot embeds changed after an earlier pass wrote it, or the object was replaced.
 * The Driver never rewrites it and no retry changes the rendering. A new revision gets a new
 * snapshot (issue 8494).
 */
export class RevisionSnapshotConflict extends OwnershipFailure {
  readonly code = "REVISION_SNAPSHOT_CONFLICT";
}
