# Use a GitHub repository token

Use OCC TokenService and the OpenShell Sandbox and Credential Proxy. Enroll a
[fine-grained token](../../reference/credential-sources/managed-static.md#github-repository-token)
in the Agent's Namespace. Keep the prepared repository sender disabled for a
Git-only token installation.

1. Set `credentialSource` to the returned Source ID in each approved Namespace
   row of the configured GitHub registry. Use `nativeGit: v1`, the single
   `github-repository` profile, and Metadata and Contents permissions only.
   Use full lowercase repository names. Each selected repository must use
   the same Source and permissions.
2. Set the Installation repository ceiling and create the Agent draft. Grant
   `credential_source:operate` on the Source to the deployer and Agent's
   service principal.
3. Save the Agent's `repositoryAccess` with `defaultProfile: github-repository`
   and a `repositoryRef` and `access` of `read` or `write` for each selection.
   Leave the GitHub App Client field empty. Deploy and verify the approved
   Git operation from the Agent.

The Worker renews each revision's Provider before its 15-minute loan expires.
A Source PATCH replaces the credential in custody. The running Sandbox takes
the replacement on a later renewal. For immediate revocation, revoke the
token in GitHub.

If a Provider write has an unknown outcome, stop or redeploy the affected
Agent and wait for Provider retirement before retrying replacement. To remove
the Source, stop the Agents that use it and remove its registry entries.
DELETE waits until the Worker confirms retirement of their Provider copies.
