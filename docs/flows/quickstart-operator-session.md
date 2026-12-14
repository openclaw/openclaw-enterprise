---
created: "2026-12-13"
updated: "2026-12-13"
last_updated_session: authoring-run/c1b2faec-5300-4f59-a0f7-13a562b2fa01
---

# Quickstart operator session

## Overview

The quickstart checks each lookup before it uses the result. A failed command can
print a valid Pod name, HTTP status or Agent revision. The helper stops the
dependent step and leaves recovery to the operator.

## Entry Points

- `docs/snippets/openshell-quickstart/operator-session.sh:_read_api_pod` uses
  the saved Kubernetes context and release. The operator needs Pod read and
  exec access. REST calls also require a service key with the relevant OCC permissions.
- `scripts/ci/k3d-quickstart/teardown.sh:7` checks the local installation after
  a CI run, including a partial setup.

## Flow

```mermaid
graph TD
  A["CI with verified state<br/>and saved session"] --> B{"Read Agent"}
  B -->|Successful 404| E["Run occ dev down"]
  B -->|Successful 200| C["Request deletion"]
  B -->|Read error| F["Stop before shutdown"]
  C -->|Accepted| D["Poll up to 120 times<br/>Repeat only after<br/>a successful 200"]
  C -->|Failed| F
  D -->|Successful 404| E
  D -->|Read error or timeout| F
```

## Execution Trace

### 1. Select the API Pod

[Setup](../snippets/openshell-quickstart/stage-session.sh) copies the helpers
into the private run directory. Older sessions still source their own copies.

`docs/snippets/openshell-quickstart/operator-session.sh:_read_api_pod` requires
a successful list with exactly one nonterminating Pod whose API container is ready. Discovery
leaves standard input available for the request body. A failed list stops the
request, chat turn or upgrade before it uses the selected Pod.

### 2. Confirm a deployment

`docs/snippets/openshell-quickstart/operator-session.sh:deploy_and_wait` saves
the returned ID in `requested-revision` after submission. After network setup,
`wait_deployment` requires a successful status read showing `succeeded`, then
a successful Agent read with the same `activeRevisionId`. A failed read or a
different ID leaves the deployment unconfirmed. OCC may already have accepted it.

### 3. Remove the local CI installation

`scripts/ci/k3d-quickstart/teardown.sh:7` skips shutdown without `state.json`
in CI and succeeds only if k3d lists no clusters. With state, the saved cluster must
match the kubeconfig context. Without `session.sh`, CI skips the Agent check
and proceeds to shutdown.

With a session, CI verifies the platform and state directory, then follows the
diagram. A failed lookup stops shutdown even if it prints 200 or 404. A read
error means the lookup failed or returned a status other than 200 or 404.

After the deletion request succeeds, CI polls up to 120 times. Each successful
200 triggers a five-second wait. CI polls again only if attempts remain. Only
a successful 404 confirms absence. A failed deletion request, a read error or
a timeout stops shutdown. After `occ dev down`, CI verifies that the state
directory and named cluster are gone.

## Debugging and Verification

If submission fails, `requested-revision` can be missing or contain an earlier
ID. The Agent can still show that earlier revision while a new one is queued.
Check both `request GET "$base/agents/$agent/revisions"` and
`request GET "$base/agents/$agent"`. The list shows only revisions you can
read. An empty list does not prove that submission failed. If you can identify
the submitted revision, run `wait_deployment ID` with its ID. If the outcome
remains unclear, stop without resubmitting.

If CI teardown stops, verify the original cluster and context. Before
[local cleanup](../guides/deploy/local-cleanup.md), confirm Agent absence
with `request_status GET "$base/agents/$agent"`. The command must succeed
and return exactly `404`. A failed command proves nothing, even if it prints `404`.

## Related docs

- [Use the quickstart operator session](../guides/deploy/quickstart-session.md)
- [Check the local k3d quickstart](../testing/ci/k3d-quickstart.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-13 02:05: Trace quickstart lookups, deployment confirmation and CI shutdown. (authoring-run/c1b2faec-5300-4f59-a0f7-13a562b2fa01 - 5735abf27e27540a833e4498ddc0418bcc429aa8)
