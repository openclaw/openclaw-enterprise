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

These fixtures simulate Source enrollment and repository selection. The
repository admission suite checks the real API and PostgreSQL. A private Git
fetch from a deployed OpenShell Sandbox is a separate verification.
