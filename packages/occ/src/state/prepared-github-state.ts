export const preparedGitHubRejectedMaterialMatch = `r.namespace_id=f.source #>> '{key,namespaceId}'
  AND r.secret_driver_id=f.source #>> '{key,provider,id}'
  AND r.material_id=f.source_id AND r.material_version=a.material_version::text`;
