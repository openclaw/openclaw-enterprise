-- The Worker retains the confirmed snapshot separately from the editable policy.
ALTER TABLE occ.sandbox_policies
  DROP CONSTRAINT sandbox_policies_document_valid,
  ADD CONSTRAINT sandbox_policies_document_valid CHECK (
    occ.sandbox_policy_is_valid((document - 'repositoryNetworkPolicy') #- '{applied,snapshot}', id, namespace_id, agent_id, version)
    AND (
      NOT (document ? 'repositoryNetworkPolicy')
      OR occ.sandbox_repository_grants_are_valid(document->'repositoryNetworkPolicy')
    )
  );
