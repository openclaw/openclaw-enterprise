# OCC metrics

The production Helm chart enables metrics on each OpenClaw Control Plane (OCC)
API and worker by default; direct process and development defaults remain off.
Each enabled process serves `GET /metrics` on a private listener. Use the
[development walkthrough](../testing/local.md#metrics-and-observability-tests) for Prometheus and Grafana,
or [production scraping](../guides/observability/metrics.md) for Kubernetes.

## Configuration and access

| Setting               | Contract                                                                                   |
| --------------------- | ------------------------------------------------------------------------------------------ |
| `OCC_METRICS_ENABLED` | `true` or `false`; defaults to `false`.                                                    |
| `OCC_METRICS_HOST`    | Required when enabled: `127.0.0.1` or `::1` in development; explicit Pod IP in production. |
| `OCC_METRICS_PORT`    | Required when enabled: integer 1–65535, distinct from the API port.                        |

Supplying host or port while disabled fails startup. An invalid configuration or
failed bind fails startup. Listener shutdown follows process shutdown. Metrics
are independent of log level and the logging Collector's port 8888.

When `repositoryCredentials.enabled` is `true`, the production chart also rejects
`metrics.port=8443`: the repository service reserves that port in the worker Pod.
The default metrics port 9464 remains available.

The listener serves no sessions or resource operations and does not invoke IAM.
Network isolation protects the aggregate operational data. Exposition uses
Prometheus text, `Cache-Control: no-store`, and the client content type. Other
paths return 404; other methods on `/metrics` return 405. The listener admits
at most 16 concurrent scrapes and 16 admitted responses per connection, plus
at most one closing refusal. Host and Expect refusals share this response limit.
A scrape keeps its slot until collection settles and its response finishes or
its socket closes. Overflow receives at most one 503 with `Connection: close`; further
pipelined requests terminate that connection. The connection also closes after
one second if the refusal cannot drain. Earlier queued responses can be lost.
The listener retains its 16-connection cap and five-second socket/request limits.
No public ingress.

## Application families

All families have `service="api|worker"`. No tenant, Agent, request, Agent revision,
actor, credential, Driver-instance, payload, raw URL, or user-defined labels.

| Family                                        | Type      | Additional labels                 | Meaning                                                                                  |
| --------------------------------------------- | --------- | --------------------------------- | ---------------------------------------------------------------------------------------- |
| `occ_http_requests_total`                     | Counter   | `route`, `method`, `status_class` | Completed API-process responses, including auth, console, denied and failing requests.   |
| `occ_http_responses_total`                    | Counter   | `status_class`, `process_run_id`  | The same completed API responses across all routes and methods.                          |
| `occ_http_request_duration_seconds`           | Histogram | `route`, `method`                 | Request-hook to response-completion seconds.                                             |
| `occ_reconciliation_attempts_total`           | Counter   | `work_kind`, `outcome`            | Finished passes processing claimed work.                                                 |
| `occ_reconciliation_attempt_duration_seconds` | Histogram | `work_kind`                       | Processing seconds, including Driver calls and finalization.                             |
| `occ_work_pending`                            | Gauge     | None                              | Shared PostgreSQL count of queued/claimed work, including delayed retries.               |
| `occ_agents`                                  | Gauge     | `lifecycle_state`                 | Persisted Agent reconciliation lifecycle; see below.                                     |
| `occ_agent_operation_duration_seconds`        | Histogram | `operation`                       | Admission to successful deployment or stop completion, including queue wait and retries. |
| `occ_work_oldest_pending_age_seconds`         | Gauge     | None                              | Age since admission of the oldest queued/claimed item; zero when no work is pending.     |
| `occ_sign_in_unmatched_callbacks_total`       | Counter   | `provider`                        | API sign-in callbacks refused before matching a pending attempt; see below.              |
| `occ_agent_chat_interruptions_total`          | Counter   | `reason`, `stage`                 | Interrupted API Agent HTTP chat relays by bounded reason and delivery stage.             |

HTTP excludes health probes, metrics scrapes, and disconnected requests without
a completed response. `route` is the registered template or `unmatched`; wildcard
routes stay templates. Methods are `GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|OTHER`;
status classes are `1xx|2xx|3xx|4xx|5xx|other`. Status classes cannot distinguish
401/403 from other 4xx failures. These are not model-turn or WebSocket durations.

Use `occ_http_responses_total` for rates across routes. Each API registry
generates one random UUID (`process_run_id`) for its six status counters.
All six start at zero. The ID stays fixed across requests and scrapes. A new
registry gets a different ID even if it reuses the same Pod IP and port.
No other family carries this label.

A rate can include the first response of a class if Prometheus scrapes the same
run before and after it within the rate window. Responses before the first
scrape can be missed. `occ_http_requests_total` exposes each route, method and
status class only after its first response. Do not add the two counters.

`provider` is `google|oidc`; both start at zero. A callback counts
when it is malformed or its state and browser cookie match no pending, unexpired
attempt (unknown, replayed or expired). Its sender is unauthenticated and can mint
both values, so these callbacks write no audit event; this counter is their only
aggregate record. Callbacks that match an attempt are audited, not counted. See
[external sign-in](authentication/external-sign-in.md#external-sign-in-profile).

Work kinds are `namespace_ensure`, `namespace_delete`, `agent_provisioning`,
`agent_revision`, `agent_stop`, `agent_delete`, `agent_credential_withdrawal`,
`agent_sandbox_policy`, and `agent_repository_cleanup`. Repository session cleanup
and runtime retirement use `agent_repository_cleanup`, including retained work
after Agent deletion. These passes do not record deployment or stop completion
durations. Outcomes are
`success|pending|retry|permanent|claim_lost|error`. Pending convergence, retries,
maintenance, and superseded work may generate multiple passes per deployment.
Durations exclude queue wait and time between passes. Idle polling and stale
recovery without a claimed processing pass are excluded. Process death can lose
observations; these counters are not durable audit evidence.

HTTP histogram boundaries in seconds: `0.005, 0.01, 0.025, 0.05, 0.1, 0.25,
0.5, 1, 2.5, 5, 10`. Work boundaries: `0.01, 0.1, 0.5, 1, 5, 15, 30, 60,
120, 300, 900`. Both add `+Inf`, count, and sum.

## Shared snapshots and outages

Each worker scrape collects all gauges in one read-only PostgreSQL statement
against the singleton Installation. Every lifecycle category exists even at zero;
each Agent counts once. The projection uses desired runtime state, the latest
saved version, and deployment/stop/delete work:

| State       | Meaning                                                                                                                                 |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `draft`     | No version, stop, or deletion request has been admitted.                                                                                |
| `deploying` | Running is desired and the latest deployment is pending or not selected. Includes redeployment while an older version remains selected. |
| `running`   | The selected latest deployment has completed. This does not prove continuous runtime health.                                            |
| `stopping`  | Deletion is pending, or stopped is desired with an active pointer or unfinished deployment/stop work.                                   |
| `stopped`   | Stop has converged; version history and Agent records remain.                                                                           |
| `failed`    | The latest operation for the desired state failed permanently. Includes retained Agents whose deletion cleanup failed.                  |

Successful deletion removes the Agent from inventory.

Maintenance work does not change these lifecycle categories. Collection never
polls Compute or updates resource state. Queue depth and oldest age include
delayed retries and scheduled maintenance, even before their next eligible time.
Age uses the original work admission timestamp, not the latest attempt, and is
clamped at zero for clock skew.

Operation durations have `operation="deploy|stop"`. The completing worker records
one observation after successful queue finalization, including final activation
and predecessor retirement for deployments. Retry and convergence delays count;
maintenance, superseded operations, and permanent failures do not. Repeated stops
that find the Agent already stopped still count as completed stop requests.
Both operation label values, `deploy` and `stop`, start at zero so the first completion can
contribute to rates. Buckets in seconds are `0.1, 0.5, 1, 2, 5, 10, 15, 20, 30,
45, 60, 90, 120, 180, 240, 300, 450, 600, 900, 1800` plus `+Inf`, count, and
sum, resolving deployments from one second to the 900-second convergence
deadline. Per-phase deployment timing is in the worker's
[`worker.completed` log](controller.md#observability). The timer uses wall-clock admission time and clamps
negative elapsed time to zero. Process death between commit and observation can
lose a sample; observations are operational metrics, not durable audit evidence.

Worker startup supplies a separate read-only application-role pool with maximum
one connection, a 500 ms connection deadline, and 1500 ms query/statement
deadlines. These settings take precedence over conflicting database URL parameters.
Concurrent scrapes share collection. Failed collections destroy the
affected connection and return 503 without partial exposition or a stale-value
fallback. Reconciliation uses its own pool and continues. API scrapes do not
query the database.

## Process families and series budget

The pinned `@prometheus-io/client@0.16.1` supplies defaults. OCC retains only:

- `occ_process_cpu_user_seconds_total`, `occ_process_cpu_system_seconds_total`,
  `occ_process_cpu_seconds_total`, `occ_process_start_time_seconds`,
  `occ_process_resident_memory_bytes`.
- `occ_nodejs_heap_size_total_bytes`, `occ_nodejs_heap_size_used_bytes`,
  `occ_nodejs_external_memory_bytes`.
- `occ_nodejs_eventloop_lag_seconds` and
  `occ_nodejs_eventloop_lag_{min,max,mean,stddev,p50,p90,p99}_seconds`.
- `occ_nodejs_version_info` with version metadata in the fixed `version`, `major`, `minor`, `patch`
  labels; `occ_nodejs_gc_duration_seconds` with
  `kind="major|minor|incremental|weakcb"` and boundaries
  `0.001, 0.01, 0.1, 1, 2, 5` seconds plus `+Inf`, count, and sum.

Unsupported platform measurements may be absent. No handle/resource breakdowns,
heap-space labels, custom labels, configurable buckets, or exemplars. Client
upgrades must explicitly review this list; new defaults are filtered out.

For `R` observed route/method pairs, including up to eight unmatched pairs,
HTTP has at most `6 + 20R` series per API process. Six status counters exist at
startup. Each pair adds up to six detailed counters and fourteen histogram series.
`occ_sign_in_unmatched_callbacks_total` adds two series per API
registry, one for `google` and one for `oidc`. Both start at zero.
`occ_agent_chat_interruptions_total` adds eleven pre-initialized series per API
registry (`reason` in
`client_disconnect|deadline|recheck_timeout|recheck_failed|upstream|upstream_truncated`,
`stage` in `pre_headers|post_headers`, excluding pre-header
`upstream_truncated`). The total application budget per API registry is
`19 + 20R` series.

This budget covers one live registry. For a fixed set of target labels,
`G` API runs scraped during the retention period create `6G` distinct status
series. Restarts do not multiply the per-route series by `G`.

In one worker registry with a successful six-state snapshot, application metrics
expose exactly `54 + 14K + P` series. `K` is the number of observed work kinds;
`P` is the number of distinct observed `(work_kind, outcome)` pairs. The fixed
54 comprises 46 operation-duration series (two initialized operations, each with
20 finite buckets, `+Inf`, count, and sum) and eight gauges (six lifecycle states,
pending work, and oldest pending age). Each observed work kind adds 14
pass-duration series: 11 finite buckets, `+Inf`, count, and sum. Each observed
kind/outcome pair adds one counter series.

With `K <= 9` and `P <= 6K`, use 234 application series per worker registry as a
conservative label-domain budget. This budget does not imply that every kind can
produce all six outcomes or that 234 is a reachable maximum. For example, one
success per kind exposes `54 + 14 × 9 + 9 = 189` application series, without
process collectors.

Process collectors add at most 53 series per process. Do not preallocate the route/status Cartesian product.

## Replica aggregation

Prometheus scrapes every Pod directly and assigns instance/deployment labels.
Sum `rate()` of counters; sum histogram buckets before `histogram_quantile()`.
Use `max` for duplicated shared gauges, filtering targets by `up == 1` and
retaining deployment identity. Independent snapshot times can temporarily
overestimate decreasing values; missing/failed targets mean unknown, not zero.
Memory can be summed for fleet use or maximized for the largest process.
Inspect event-loop percentiles per process; do not average them.

See [production queries and discovery](../guides/observability/metrics.md).
The [metrics testing page](../testing/local.md#metrics-and-observability-tests) owns fixtures and proof limits.
