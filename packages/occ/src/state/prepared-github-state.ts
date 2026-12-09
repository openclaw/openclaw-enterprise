import type { GitHubMetadataGrant } from "@openclaw-enterprise/contracts";

export const preparedGitHubRejectedMaterialMatch = `r.namespace_id=f.source #>> '{key,namespaceId}'
  AND r.secret_driver_id=f.source #>> '{key,provider,id}'
  AND r.material_id=f.source_id AND r.material_version=a.material_version::text`;

/** Admission persisted by the GitHub metadata family owner. */
export interface PreparedGitHubMetadataAdmission {
  readonly familyId: string;
  readonly issuerAuthority: string;
  readonly generation: number;
  readonly ownerEpoch: number;
  readonly inputVersion: string;
  readonly grant: GitHubMetadataGrant & Readonly<{ id: string }>;
}
