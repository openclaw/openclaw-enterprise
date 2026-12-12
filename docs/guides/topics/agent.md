# Agents

An Agent is an AI workload that you create and deploy inside a
[Namespace](../../reference/namespaces.md). It has its own identity and, once
deployed, its own gateway. Its [Harness](../../reference/harness-execution.md)
calls the model and runs tools. If you are new to OpenClaw Enterprise,
[set up an OpenShell Codex Agent](../deploy/local-setup.md) and verify that it can answer.

## How an Agent runs

1. **Create the Agent.** Give it a name and choose an execution mode,
   Configuration and model credential. If the Console says it will provision
   and deploy, **Create Agent** requests the first deployment. In that case,
   skip to step 3.
2. **Deploy a saved draft.** Deployment saves a new Agent revision and queues
   work to start it. Later edits take effect on the next deployment. If the
   outcome is uncertain, [check the request](agent-revisions.md#update-and-deploy)
   before deploying again.
3. **Check the result.** A selected version can still be starting. The **Logs** tab
   shows Pod status, restarts, Events and container output. On Kubernetes,
   diagnostics can report Slack checks, startup failures and Sandbox status.
   For [browser chat](../deploy/native-admin.md), select **Open chat** or
   **Open Agent UI** when available. Send a message there or through another
   supported client. Check that the model replies.
4. **Stop when needed.** Stopping ends execution and routing but preserves
   version history, credentials, and persistent state. Deploying again starts
   a new version. To remove the Agent and its versions,
   [delete it](../../reference/agents.md#deletion). There is no rollback endpoint.

## Work with an Agent

- [Compute](agent-compute.md): choose embedded OpenClaw or dedicated Codex and
  see which infrastructures support them.
- [Agent revisions](agent-revisions.md): update configuration, deploy, and
  inspect what changed.
- [Workspace files](workspace-files.md): edit the running Agent's instructions
  and identity files.
- [Repository development](repository-development.md): check code changes in a
  prepared Agent workspace.
- [Plugins](plugins.md): add selected tools and decide which actions require
  approval.
- [Troubleshoot](agent-troubleshoot.md): investigate deployment, model access,
  and uncertain requests.

For exact permissions, API behavior, and credential rules, use the
[Agent reference](../../reference/agents.md).
