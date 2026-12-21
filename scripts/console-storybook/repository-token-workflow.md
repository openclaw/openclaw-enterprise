# Verify configured GitHub repository token setup

1. Open **Pages/Credentials → Enroll a GitHub repository token**. Select
   **GitHub repository token**. Check the write-only credential field and the
   repository access ceiling.
2. Enter a dummy credential and example/handbook:read. Create the Source.
   Check that the inventory shows **GitHub repository token** and **Ready**.
3. Open **Pages/Agent detail → Use a GitHub repository token**. Select **GitHub
   repository token** and check **example/handbook**. Check that **Read-only
   Git** is available and the GitHub App Client field is absent.
4. Save repository access. Check the saved state and the read selection.
5. Add **example/runbooks**. Check that different registry permissions disable
   Save. Replace it with **example/examples**. Confirm Save becomes available
   even though the repositories have different Git access ceilings.
6. Switch to **Per-repository access** and select **Repository automation**.
   Check that the PAT selections stay visible and disable Save. Remove them and
   select **example/website** to save with the App.

These fixtures simulate Source enrollment and repository selection. The
repository admission suite checks the real API and PostgreSQL. A private Git
fetch from a deployed OpenShell Sandbox is a separate verification.
