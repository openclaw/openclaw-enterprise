# Agent workspace files

Use this reference to seed the workspace files of an [Agent](../agents.md) at
creation and to read or replace them in its live workspace. For procedures, see the
[workspace guide](../../guides/topics/workspace-files.md).

## Initial contents at creation

`POST /namespaces/:namespaceId/agents` accepts `initialWorkspaceFiles`, an optional
partial map of the four filenames below to strings. Replace the example Configuration ID:

```json
{
  "name": "Support assistant",
  "configurationId": "cfg_12345678-1234-4123-8123-123456789abc",
  "initialWorkspaceFiles": {
    "AGENTS.md": "Answer support questions.\n",
    "USER.md": ""
  }
}
```

Omission or `{}` uses native initialization; omitted filenames keep native
behavior. Empty strings create empty files. Values must satisfy the live-file
Unicode and 16 KiB limits below; other names and non-strings are rejected.
The API preserves whitespace and newlines. Create requests default to 448 KiB,
including JSON escaping; configured controller limits take precedence.

Creation uses existing permissions and stages inputs privately outside the
Agent, Configuration, and AgentRevision. The first deployment applies the files
before execution. Activation clears the file contents from the setup record
and records completion so later deployments preserve your edits.

[Guided provisioning](../console/create-and-deploy.md) also saves the original
file contents in the provisioning request. Activation leaves that copy in
place. OCE removes the setup record when it accepts Agent deletion. It
removes the provisioning request when deletion finishes.

The API cannot read or update pending files. If you lose the draft creation
response, a matching Agent name and Configuration cannot confirm which files
OCE staged. If you cannot verify the original submission, stop before
deploying the draft. To correct pending files, delete and recreate the Agent.

The optional `workspaceDefaultsId` is a SHA-256 defaults identity. Console sends
the contents of all four files, including any edits, and the identity of the
defaults it loaded. The controller rejects a stale identity with
`409 RESOURCE_CONFLICT`. If an Agent still has pending setup tied to the old defaults, finish its first deployment before switching to an image with different defaults. The new image refuses that pending setup. Agents with a matching completion marker keep their files.
See the [workspace guide](../../guides/topics/workspace-files.md) and
[setup flow](../../flows/workspace-files.md) for recovery and runtime requirements.

## Live file access

Read, create, or replace `AGENTS.md`, `SOUL.md`, `IDENTITY.md`, and `USER.md`
in an Agent's live workspace:

```text
/namespaces/:namespaceId/agents/:agentId/workspace/files/:name
```

| Method | Operation                  | Agent permission | Response `data`     |
| ------ | -------------------------- | ---------------- | ------------------- |
| `GET`  | Read the file              | `read`           | `{ name, content }` |
| `PUT`  | Create or replace the file | `operate`        | `{ name, size }`    |

Authenticate with a session or scoped service API key. Session `GET` and `PUT`
reject `Sec-Fetch-Site` set to `cross-site`. Session `PUT` also follows the
[CSRF checks](../authentication.md). It requires an `Origin` header that exactly
matches the configured public origin and, when supplied, `Sec-Fetch-Site` set to
`same-origin`. Scoped service API keys are exempt from these checks. The Agent
must have a selected version and a reachable gateway.

A `PUT` also requires a durable workspace setup record, which creation with
`initialWorkspaceFiles` supplies. An Agent created without initial files has no
record, so its workspace is re-initialized with the stock files when the runtime
is recreated; a live write would be silently lost. OCC therefore refuses the
write with `409 RESOURCE_CONFLICT` before contacting the runtime. Create the
Agent with initial workspace files, or use an Agent with durable workspace
storage. `GET` still returns the file the runtime currently serves. The refusal
and its audit-free outcome never include file content.

Embedded OpenClaw sole rosters follow the Gateway-announced default ID.
Other rosters retain the explicit main target; dedicated deployment requires it.

When a successful `agents.files.get` reply reports a missing file, OCC checks
the filename. If the reply names a different file, `GET` returns
`503 DEPENDENCY_UNAVAILABLE`. If the name matches or the reply omits it,
`GET` returns `404 NOT_FOUND`. A valid empty file returns `200`.

`PUT` accepts one `content` field:

```json
{ "content": "You are a support assistant.\n" }
```

`content` must be well-formed Unicode without NUL characters and fit within
16 KiB when encoded as UTF-8. The complete request body is limited to 97 KiB,
enough for 16 KiB written entirely in six-byte JSON escapes.
Success returns `200`. A successful `PUT` reports `size` in UTF-8 bytes and
records the Agent, file name, and outcome in the audit log.

| Error                        | Meaning                                                                                          |
| ---------------------------- | ------------------------------------------------------------------------------------------------ |
| `400 INVALID_REQUEST`        | Invalid file name or content.                                                                    |
| `404 NOT_FOUND`              | The requested Agent or file was not found.                                                       |
| `409 AGENT_DELETING`         | The Agent is being deleted.                                                                      |
| `409 RESOURCE_CONFLICT`      | The Agent is stopping, has no running version, or has no durable workspace setup (a `PUT` only). |
| `413 PAYLOAD_TOO_LARGE`      | The request body exceeds 97 KiB.                                                                 |
| `503 DEPENDENCY_UNAVAILABLE` | Workspace access is unavailable.                                                                 |
| `503 UNKNOWN_OUTCOME`        | OCC could not confirm the write or its audit record.                                             |

After `UNKNOWN_OUTCOME`, read the current file before deciding whether to submit
another write.

See [gateway routing](../gateway-routing.md) for transport,
[workspace-file setup](../../guides/deploy/workspace-routing.md#agent-workspace-files) to enable
access, the [HTTP API](../api.md#get-namespacesnamespaceidagentsagentidworkspacefilesname)
for schemas, and the [execution flow](../../flows/workspace-files.md) for implementation.
