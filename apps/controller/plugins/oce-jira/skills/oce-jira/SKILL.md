---
name: oce-jira
description: Read and manage work on the Jira Cloud site selected for this Agent.
---

# Jira Cloud

Use the `jira` CLI when the user asks to read or change work on the Agent's selected Jira Cloud site. The selected account's Jira permissions and the Connection Template determine which operations succeed.

- Read one issue with `jira issue view ISSUE-KEY --raw`.
- Search with `jira issue list -p PROJECT -q 'project = PROJECT' --raw`.
- Create an issue with `jira issue create -p PROJECT -t Task -s 'Summary' --no-input`.
- Pass the project and issue type explicitly when creating work. The bundled config has no default project or site-specific issue types.
- Edit an issue with `jira issue edit ISSUE-KEY -s 'New summary' --no-input`.
- Add a comment with `jira issue comment add ISSUE-KEY 'Comment' --no-input`.
- Use `jira issue --help`, `jira epic --help`, `jira sprint --help`, `jira board --help`, `jira project --help`, or `jira release --help` for other commands. Check the target and requested change before a destructive operation.
- Use the site and account already configured for the Agent. Do not run `jira init`, change the config file, set `JIRA_API_TOKEN`, or use `--debug`.

If an operation is denied, report the command and the denial without printing credential values.
