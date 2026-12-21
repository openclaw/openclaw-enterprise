# Use a GitHub repository token

Use OCC TokenService and the OpenShell Sandbox and Credential Proxy. Enroll a
[fine-grained token](../../reference/credential-sources/managed-static.md#github-repository-token)
in the Agent's Namespace. In **Credentials → Create Credential Source**, select
**GitHub repository token**. Enter a name, a repository access ceiling such as
`acme/docs:read`, and the write-only PAT. The preset appears when the
Installation has configured native Git with OCC TokenService and OpenShell.
Keep the prepared repository sender disabled for a Git-only token installation.

1. Set `credentialSource` to the returned Source ID in each approved Namespace
   row of the configured GitHub registry. Use `nativeGit: v1`, the single
   `github-repository` profile, and Metadata and Contents permissions only.
   Use full lowercase repository names. Each selected repository must use
   the same Source and permissions.
2. Set the Installation repository ceiling and create the Agent draft. Grant
   `credential_source:operate` on the Source to the deployer and Agent's
   service principal.
3. In the saved Agent's draft, open **Repositories** and select **GitHub
   repository token** under **Repository access mode**. Choose repositories
   backed by one Source and select **Read-only Git** or **Read/write Git**.
   Save repository access, deploy, and verify the approved Git operation
   from the Agent. For API setup, save `repositoryAccess` with
   `defaultProfile: github-repository` and an explicit `access` per repository.

The Worker renews each revision's Provider before its 15-minute loan expires.
A Source PATCH replaces the credential in custody. The running Sandbox takes
the replacement on a later renewal. For immediate revocation, revoke the
token in GitHub.

If a Provider write has an unknown outcome, stop or redeploy the affected
Agent and wait for Provider retirement before retrying replacement. To remove
the Source, stop the Agents that use it and remove its registry entries.
DELETE waits until the Worker confirms retirement of their Provider copies.
