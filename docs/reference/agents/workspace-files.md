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

Creation uses existing permissions and stages inputs privately
outside Agent, Configuration, and AgentRevision. First deployment applies them
before execution. Completion prevents replay over later edits. Staged bytes are
removed after activation or Agent deletion. Pending inputs have no read/update
API; correction requires deleting and recreating the Agent.

The optional `workspaceDefaultsId` is a SHA-256 defaults identity. Console sends
the contents of all four files, including any edits, and the identity of the
defaults it loaded. The controller rejects a stale identity with
`409 RESOURCE_CONFLICT`. A runtime mismatch blocks initial setup.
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

| Error                        | Meaning                                              |
| ---------------------------- | ---------------------------------------------------- |
| `400 INVALID_REQUEST`        | Invalid file name or content.                        |
| `404 NOT_FOUND`              | The requested Agent or file was not found.           |
| `409 AGENT_DELETING`         | The Agent is being deleted.                          |
| `409 RESOURCE_CONFLICT`      | The Agent is stopping, or has no running version.    |
| `413 PAYLOAD_TOO_LARGE`      | The request body exceeds 97 KiB.                     |
| `503 DEPENDENCY_UNAVAILABLE` | Workspace access is unavailable.                     |
| `503 UNKNOWN_OUTCOME`        | OCC could not confirm the write or its audit record. |

After `UNKNOWN_OUTCOME`, read the current file before deciding whether to submit
another write.

See [gateway routing](../gateway-routing.md) for transport,
[workspace-file setup](../../guides/deploy/workspace-routing.md#agent-workspace-files) to enable
access, the [HTTP API](../api.md#get-namespacesnamespaceidagentsagentidworkspacefilesname)
for schemas, and the [execution flow](../../flows/workspace-files.md) for implementation.

## Connection reuse

Each API instance retains up to 64 reusable Gateway WSS connections, sharing
one connection per Agent only while the selected version, target URL and
service key match. A connection accepts new operations for at most 30 seconds
and closes after 15 seconds idle. Superseded, evicted or expired connections
stay open only until their in-flight operations finish, so busy bursts across
more than 64 Agents can transiently exceed 64 sockets while draining; API
shutdown closes all open connections.

Each operation keeps its own IAM authorization, deadline, cancellation signal
and Hello-grant check. Cancelling one operation does not disturb other requests
on the same connection. A close after Hello stops SDK background reconnection for that session; a
connect error (refused connection, TLS failure, or rejected upgrade) discards
the connection and fails waiting callers immediately. A close before Hello
without a connect error withdraws the connection from reuse and lets the SDK
keep trying for callers already waiting, within their deadlines.
When a reused connection suffers a qualifying transport failure during a read
or before a write frame is sent (excluding Gateway RPC errors, SDK request
timeouts and caller cancellation) while time remains on the request deadline,
OCC re-resolves the target and retries once without replacing a newer pooled
slot (using a one-shot connection if cutover occurred). OCC never replays a
dispatched write. Native grants, sole-roster defaults and Envoy authentication
refresh on each new connection, so policy or roster changes can take up to 30
seconds to affect reused sessions.

Validated service-key bytes are reused only while the file's device, inode,
size, modification time and change time stay unchanged after settling past
filesystem timestamp granularity (2 seconds). Concurrent checks share one load
only for the same settled file generation, and missing, invalid or changed
files fail closed or reload without restart.
