# Agent workspace files

Use the console to set initial `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, and
`USER.md` contents when creating an Agent, then edit them in its live workspace
after deployment. These files are separate from the Configuration draft and
AgentRevision.

## Set files when creating an Agent

1. Open **Agents** in the intended Namespace and start creating an Agent.
2. Select the **Workspace files** tab. Review the prefilled
   OpenClaw defaults and edit the files you want to customize. Leaving the text
   unchanged submits that default; clearing a field submits an empty file. Each
   field accepts up to 16 KiB of UTF-8 text. The browser uses LF newlines.
3. Select **Create Agent**. Where the installation supports Dedicated
   provisioning, a Dedicated Agent starts provisioning and its first
   deployment. Otherwise, including every Embedded Agent, creation saves an
   undeployed draft; deploy it with **Deploy new version** on its Agent page.
   Creation saves the inputs privately, and the first deployment applies them
   before execution starts.
4. Once the selected version has a reachable gateway, open **Workspace files** on the Agent and reload
   the files to check the contents.

If creation says that defaults changed, reload the form and review the defaults
again. If deployment cannot initialize the workspace, have an operator check
runtime compatibility and durable storage before retrying. Setup refuses to
overwrite conflicting edits during an incomplete attempt. After completion,
restarting or redeploying preserves subsequent workspace edits.

You cannot edit staged inputs on an undeployed Agent. To correct them, delete
the Agent (**Delete Agent** on its page, or the API; both need Agent `delete`)
and create it again. The [initial contents reference](../../reference/agents.md#initial-contents-at-creation)
defines API omission, empty values, and the pinned defaults contract.

## Edit a file

You need `read` on the Agent to load files and `operate` to save them. The Agent
must have a selected version and a reachable gateway. Platform workspace access
is documented for [Kubernetes](../deploy/workspace-routing.md#agent-workspace-files);
it is not available with the bundled [SSH Driver](../../reference/drivers/ssh-compute.md#credentials-and-supported-boundaries).

1. Open **Agents**, select the Agent in the intended Namespace, and open
   **Workspace files**.
2. Choose **Instructions** (`AGENTS.md`), **Personality** (`SOUL.md`), **Identity**
   (`IDENTITY.md`), or **User context** (`USER.md`). On a phone, use the
   **Workspace file** dropdown. Read the description above the editor to check
   the file's role. Switching files keeps unsaved edits. Use **Reload** before
   editing if another person might have changed the file; reloading discards
   that file's unsaved changes.
3. Edit the text, then select **Save** for that file. Saving creates or replaces
   only the selected file. Each file can contain up to 16 KiB of UTF-8 text.
4. Reload the file to confirm the expected content was stored.

There is no version check: if two people edit a file, the last write wins. Do
not put credentials in these files. Use a
[Credential Source](../../reference/configuration/secrets.md) for credential values.

## If files cannot be loaded or saved

- **After deployment or a gateway restart:** confirm OCC selected the expected
  [version](agent-revisions.md) and its gateway is reachable. If a separate node
  serves the workspace, it may still be reconnecting even when the gateway is
  Ready. Use **Retry** for the files listed in the notice. If the console says
  a file could not be reread, it may still show the old text. Copy any edits,
  then select **Reload** for that file before you continue editing. Compare
  your copy with the current contents before saving. If access stays
  unavailable, ask an operator to check [workspace routing](../deploy/workspace-routing.md#troubleshooting).
- **A save has an unknown outcome:** it may have succeeded. Keep a copy of your
  edit before you select **Reload** for the affected file. Compare the result
  with your copy before deciding whether to save again. A failure for one file
  does not establish what happened to the others.
- **The request is rejected:** check that the file has one of the four supported
  names. For a load, check Agent `read` permission. For a save, check Agent
  `operate` permission and the text size.

For automation, the [workspace file API](../../reference/agents.md#workspace-files)
documents the paths, limits, and errors.

## Check pending files before an upgrade

A stopped Agent can have initial files waiting for its first deployment.
The Console saves the defaults ID with those files. A release with different
defaults can refuse setup even when its database checks pass and a new Agent
starts successfully.

Before switching controllers, pause new Agent creation and provisioning
requests, retries and other writes to workspace inputs. Let provisioning
settle. Take a fresh [database dump](../deploy/upgrade-baseline.md#record-the-database)
in a separate protected directory and restore it to an empty, isolated
database. The earlier rehearsal can miss later requests. Keep these writes
paused through cutover. After any corrective work or other relevant change,
repeat the pause, dump, restore and check.

Use Bash and the required Node.js version from the root of the **target**
release checkout. Set `INSTALLATION_ID` to the expected Installation ID.
Point `psql` at the isolated copy as `occ_app` using the rehearsal's protected
connection settings. Keep tracing off. The query reports counts only.

```bash
(
  set -euo pipefail
  defaults=$(node --input-type=module -e '
    import { WORKSPACE_DEFAULTS_ID } from "./packages/contracts/src/workspace-defaults.ts";
    console.log(WORKSPACE_DEFAULTS_ID)') || exit 1
  [[ $defaults =~ ^[0-9a-f]{64}$ ]] || exit 1
  result=$(psql -XqAt -F '|' -v ON_ERROR_STOP=1 -v wanted="$defaults" \
    -v expected="${INSTALLATION_ID:?}" <<'SQL'
BEGIN READ ONLY;
WITH requests AS (
  SELECT work_id, actor_id, status FROM occ.agent_provisioning_work
  WHERE agent_id IS NULL AND completed_phase = 'admitted'
    AND status IN ('queued', 'running', 'failed')
    AND plan->>'workspaceDefaultsId' <> :'wanted'
    AND jsonb_typeof(plan->'initialWorkspaceFiles') = 'object'
    AND plan->'initialWorkspaceFiles' <> '{}'::jsonb
)
SELECT (SELECT count(*) FROM occ.workspace_setups
        WHERE NOT completed AND defaults_id <> :'wanted'),
       count(*) FILTER (WHERE status IN ('queued', 'running')),
       count(*) FILTER (WHERE status = 'failed')
FROM requests
HAVING (SELECT count(*) = 1 AND min(id) = :'expected' FROM occ.installation);
ROLLBACK;
SQL
  ) || exit 1
  [[ $result =~ ^[0-9]+\|[0-9]+\|[0-9]+$ ]] || exit 1
  printf 'Pending setups|queued or running requests|failed requests: %s\n' "$result"
  [[ $result == '0|0|'* ]] || exit 1
  [[ $result == '0|0|0' ]] || exit 2
)
```

The counts cover mismatched defaults IDs. An absent ID does not count.
Keep the original release available if the check fails.

- **Exit 0 (`0|0|0`)** clears this check. It cannot prove that the runtime
  matches the controller or that earlier writes left the workspace intact.
- **Exit 1** stops the upgrade. Check the connection, Installation and schema
  if counts are missing. Resolve pending setups and queued or running requests
  before checking again.
- **Exit 2 (`0|0|N`, where `N` is positive)** requires a decision for each
  failed request. Only the initiating actor can retry it. On the same restore,
  privately list `work_id` and `actor_id` using the same request filters with
  `status = 'failed'`. Record the decision for each work ID in the
  private upgrade record. Proceed only if every actor declines retry.
  Hold for any planned retry or unknown decision. Leave stored plans unchanged.

For a planned retry, keep the upgrade on hold until the initiating actor
resolves the request on the original release. A request that failed before
Agent creation has no Agent to stop or recreate.

For a pending setup, reconcile previous attempts first. A matching completion
marker can prevent replay after a lost acknowledgment. Preserve the files,
marker and saved ID.

Where authorized, finish the first deployment with the original release
and verify the files before upgrading. Otherwise keep the change on hold
until the owner can recover the original inputs and decide whether to
[recreate the Agent](#set-files-when-creating-an-agent). Stopping an Agent
does not update its staged files.
