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
must have a selected version and a reachable gateway. Saving also requires a
durable workspace setup record, which creating the Agent with workspace files
supplies. An Agent created without initial workspace files has none, so its
workspace is re-initialized with the stock files when its runtime is recreated;
OCE refuses the save instead of losing the edit. Recreate such an Agent with
workspace files if you need to edit them.
Platform workspace access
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
- **A save is refused as a conflict:** the Agent may be stopping, have no
  running version, or have no durable workspace setup record. The last case
  needs an Agent created with workspace files; retrying the save cannot make it
  durable.
- **The request is rejected:** check that the file has one of the four supported
  names. For a load, check Agent `read` permission. For a save, check Agent
  `operate` permission and the text size.

For automation, the [workspace file API](../../reference/agents.md#workspace-files)
documents the paths, limits, and errors.
