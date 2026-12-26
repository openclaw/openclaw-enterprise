# Verify Codex PAT Source selection

Build Storybook from the changed source using the
[Storybook instructions](../../docs/contributing/console-storybook.md).
The account, its issued PAT Source, and the API responses are simulated.

1. Open **Components/Credentials → ChatGPT service account**.
2. Choose **Issued ChatGPT service account** and select **Research service**.
3. Select **Save authentication source**. Confirm the saved authentication is
   a **Credential Source**. The Agent saves the returned Source ID and uses
   ordinary Source permissions.
4. Check **No issued service accounts** and **Issued service accounts
   unavailable**. An empty or refused list cannot supply a new selection.

Capture the account selection, saved Source, and refusal. The preview starts
after simulated issuance, so use the PostgreSQL issuance test for the actual
provider and custody boundary.
