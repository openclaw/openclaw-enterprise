# Agent automations

Use the Console or the Agent automation API to create and manage native
OpenClaw cron jobs.
The Agent must be running. Every operation, including reading run history,
requires `operate` on that Agent.

- With a human session, send the trusted Console Origin for mutations.
- With a [service API key](authentication/service-api-keys.md#use-a-service-key),
  send `x-api-key`. The non-Agent ServicePrincipal needs `manage_automations`
  and `operate` on the same Agent. The person who issues the key must also be
  authorized for those grants. A Namespace key works only in its own Namespace.

## Manage automations in the Console

Open a running Agent, select **Automations**, then select **New automation**.
Enter a name, prompt, and schedule. Clear **Enabled** to save a paused job.
From the list, open **Run history** or edit, enable, pause, or delete a job.

For **One time**, choose a future time in the browser's time zone. The Console
rejects times skipped by a daylight-saving transition. For **Repeating
interval**, enter a duration that converts to a positive whole number of
milliseconds. For example, 1.001 seconds is 1001 milliseconds. For **Cron
expression**, leave **Time zone** blank to use the Gateway's time zone, or
enter the time zone in which the schedule should run.

OCC does not configure notifications for the automations it creates. Open
**Run history** for the run status and any recorded summary. If the Console does not support a
job's prompt or schedule, it does not show **Edit** for that job.

The Console saves jobs in the Agent's native Gateway. Teammates with
`agent:administer` can see the same jobs in the OpenClaw Control UI's
**Automations** tab. Scheduled jobs created through OCC use the Gateway's
native execution policy under its machine identity.

## API operations

All paths start with
`/namespaces/{namespaceId}/agents/{agentId}/automations`.

| Method and path            | Action                                                                     |
| -------------------------- | -------------------------------------------------------------------------- |
| POST collection            | Create a native cron job from `name`, `enabled`, `schedule`, and `prompt`. |
| GET collection             | List native jobs; accepts optional `offset` and `limit`.                   |
| GET `/{automationId}`      | Read a native job.                                                         |
| PATCH `/{automationId}`    | Update editable fields with `expectedConfigRevision`.                      |
| DELETE `/{automationId}`   | Delete a job with the `expectedConfigRevision` query.                      |
| GET `/{automationId}/runs` | Read native run history; accepts optional `offset` and `limit`.            |

`automationId` is the opaque job ID returned by native cron. Use one of
these schedules. OpenClaw validates and normalizes it.

| `schedule.kind` | Fields in `schedule`                                                                  |
| --------------- | ------------------------------------------------------------------------------------- |
| `at`            | `at` date-time string, up to 64 characters                                            |
| `every`         | `everyMs` integer interval in milliseconds, 1 to 9007199254740991                     |
| `cron`          | `expr` cron expression (1–256 characters), optional `tz` time zone (1–128 characters) |

Read the job's current `configRevision` and send it as `expectedConfigRevision`.
For PATCH, include it in the body with at least one of `name`, `enabled`,
`schedule`, or `prompt`. For DELETE, pass it in the query. See the
[HTTP API reference](api.md) for examples.

Authorized callers can manage all native jobs for the Agent, regardless of who
created them. They can create persistent trusted native runs that use the
Agent's native tools. OCC uses a shared Gateway machine identity with
`operator.admin` and keeps its credentials private. The API does not
enforce creator-only access or guarantee caller-equivalent execution authority.

OCC does not store job definitions or creator ownership. Native cron owns
execution, delivery, deletion, and history retention. Jobs created through
this API use `delivery.mode` of `none`. PATCH cannot change delivery.
Check the job's run history. These routes do not add tool
permission checks or qualify scheduled MCP use.

Session mutations retain Origin and CSRF checks. A stale revision returns
a conflict. A stopped or unavailable Agent cannot serve these requests.

## Unanswered automation mutations

If you lose the response or OCC returns `UNKNOWN_OUTCOME`, the change may
have taken effect. This includes a PATCH whose Gateway reply omits the
configuration revision or fails to identify the job you edited.

After POST, if you have no job ID, list the Agent's jobs,
check all pages, and inspect possible matches. If none match, the create
outcome remains unknown. An enabled one-time `at` job can run successfully
and be removed before you list jobs. After PATCH or DELETE, read the job by
ID to check its current settings or whether it still exists.
These reads cannot prove which request made a change. Do not repeat the
mutation while its outcome is unclear.

See the [runtime flow](../flows/agent-automations.md) for implementation details.
