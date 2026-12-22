---
rfc: ../rfcs/20261221-agent-traces-in-console.md
---

# Implementation plan: View Agent traces in the Console

- **ID** RFC-20261221-agent-traces-in-console
- **Delivery status** In progress
- **Authority** [RFC review #8993](https://github.com/openclaw/openclaw-enterprise/pull/8993)
- **Source baseline** `fedce5300c3c`

## Outcome and scope

An authorized person can inspect sampled turn timing on a deployed version
from Agent detail. Trace collection and viewing each require explicit
Installation configuration. A Tempo outage leaves Agent execution available.

## Implementation

1. Extend Agent authorization with `read_traces` and add it to the PostgreSQL
   restriction constraint. Require a binding to the specific Agent in the
   authorization and grant-coverage checks. Use the existing Agent and
   AgentRevision reads to resolve and authorize each view.
2. Compose the Tempo reader from trusted OCC API startup settings. Read v2
   trace responses, check resource scope, and project the span fields needed
   by Agent detail. Query at most ten candidates per list call, with a
   five-second deadline and a two-mebibyte cap per backend response.
   Signal a full candidate batch and let users change the window length and
   end time.
3. Add the version-scoped Traces tab, permission presentation, and Storybook
   evidence. Document Helm CA and token mounts, the OpenShift gateway
   endpoint, and recovery from a backend outage in the
   [Agent tracing guide](../../docs/guides/observability/agent-tracing.md).

## Verification

| Outcome | Real check | Status |
| --- | --- | --- |
| List and inspect a real turn on the Red Hat stack (AC-1) | Deploy and turn an Agent on a disposable OpenShift Installation with the OpenTelemetry and Tempo Operators. Read the timeline through OCC. | OpenShift qualification pending. |
| Scope, revocation, and audit evidence (AC-2) | Run the PostgreSQL Agent trace integration with a disposable Tempo instance and fixture spans. | Passed with Tempo 2.9.0 and PostgreSQL. |
| Search limit (AC-4) | Export more than ten matching traces to Tempo and query a shorter window through OCC. | Passed with Tempo 2.9.0 and PostgreSQL. |
| Optional configuration and outage (AC-3) | Deploy without a reader or with missing query credentials. Repeat on an enabled OpenShift Installation while withdrawing Collector and Tempo access. | Both PostgreSQL deployment cases passed. The live OpenShift outage check remains pending. |

## Delivery record

The RFC was submitted before changing the IAM Driver contract. The
[trace flow](../../docs/flows/agent-turn-tracing.md) describes the current
source path. The [integration suite](../../tests/integration/postgres-agent-traces.test.ts)
passed three cases with no skips on the feature branch using real PostgreSQL
and unmodified Tempo 2.9.0. It uses an Agent workflow with a Compute fixture
and submits fixture spans to Tempo. The read test verifies that a Namespace-wide
trace grant cannot authorize an Agent trace read and that narrowing the time
window returns the expected sample. Storybook verifies the limit notice,
timeline, outage, empty window, and permission states. A signed-in Console
regression verifies that a refused trace refresh rechecks Agent access before
restoring Configuration. PostgreSQL 18.6 verified the new catalog and upgrades
from the supported logical-restore prefixes.

Live OpenShift operator authentication, real model turns through the Console
query path, and Collector and Tempo outage recovery on that installation
remain pending. The [first-Agent test procedure](../../docs/testing/ci/observability-demo.md#results-and-limits)
covers the real turn query when selected.

## Manual Notes

## Changelog

- 2026-12-21: Added the delivery plan for the submitted RFC (`e0d1b57fd7`).
