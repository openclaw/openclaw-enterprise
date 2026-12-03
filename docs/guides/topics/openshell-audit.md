# Record OpenShell network decisions

Use this procedure with OpenShell 0.1.8 or later (pinned release: `0.1.11`) in
the same Kubernetes cluster as OpenClaw Control Plane (OCC). The Sandbox Driver
must use `integrationMode: legacy`, which gives each Agent revision a separate
Sandbox ID. The exporter
uses this ID to identify the workload. In `service` mode, revisions share a
Sandbox ID. OCC rejects exporter configuration in this mode because a delayed
event could belong to the previous revision.

Enable Helm-managed Gateway routing. OpenShell must run each supervisor in a
separate Pod from the Agent workload. You need permission to update both Helm
releases, manage Secrets, and configure workspace network policies.

## Configure the private receiver

1. Select the Kubernetes context and set `OCC_NS` to the namespace of the OCC
   release. Generate a dedicated credential in a private temporary directory.

   ```sh
   umask 077
   audit_dir=$(mktemp -d)
   openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n' > "$audit_dir/token"
   printf 'authorization=Bearer %s\n' "$(cat "$audit_dir/token")" > "$audit_dir/headers"
   kubectl -n "$OCC_NS" create secret generic openshell-audit-receiver --from-file="$audit_dir/headers"
   ```

2. Apply these values to the OCC release with your existing Helm settings.

   ```yaml
   controlPlaneAudit:
     enabled: true
     openShellExporterSecret: openshell-audit-receiver
   ```

3. After cert-manager issues the certificate, retrieve the public root and
   the Service port (`10445`) for the exporter endpoint. Set `OS_NS` to the
   OpenShell Gateway namespace.

   ```sh
   kubectl -n "$OCC_NS" get secret openclaw-enterprise-runtime-audit-root -o 'jsonpath={.data.tls\.crt}' | openssl base64 -d -A > "$audit_dir/ca.crt"
   kubectl -n "$OCC_NS" get service openclaw-enterprise-runtime-audit -o 'jsonpath={.spec.ports[0].port}'
   kubectl -n "$OS_NS" create secret generic openshell-audit-exporter --from-file="$audit_dir/headers" --from-file="$audit_dir/ca.crt"
   rm "$audit_dir/token" "$audit_dir/headers" "$audit_dir/ca.crt"
   rmdir "$audit_dir"
   ```

## Configure the OpenShell exporter

Allow DNS and TCP egress from supervisor Pods to the OCC API Pods on the API
Pod `runtime-audit` target port (`10445`–`10448`, or named port `runtime-audit`).
The Service exposes port `10445` for the exporter `endpoint`, while the API Pod
target port can shift when `api.port`, `metrics.port`, or `egressAuthority.port`
uses `10445`. The OCC
chart accepts supervisor Pods with the labels
`openshell.ai/managed-by=openshell` and `openshell.ai/boundary-role=supervisor`
in namespaces labeled `openshell.ai/openclaw-workspace=true`. Restrict who
can assign these labels.

Merge the following values into the OpenShell Gateway release. Replace
`OCC_NAMESPACE` and `PORT` with the OCC namespace and Service port (`10445`).
Append the volume and mount to any existing entries. The exporter adds
`/v1/logs`. Keep OTLP HTTP compression disabled; the private receiver accepts
uncompressed `application/x-protobuf` payloads only.

```yaml
gatewayConfig:
  openshell.gateway.otlp.ocsf:
    enabled: true
    protocol: http/protobuf
    endpoint: https://openclaw-enterprise-runtime-audit.OCC_NAMESPACE.svc:PORT/internal/openshell-audit
    headers_file: /run/secrets/openshell-audit/headers
    ca_file: /run/secrets/openshell-audit/ca.crt
server:
  extraVolumes:
    - name: openshell-audit
      secret: { secretName: openshell-audit-exporter }
  extraVolumeMounts:
    - name: openshell-audit
      mountPath: /run/secrets/openshell-audit
      readOnly: true
```

Enabling the exporter puts Sandbox traffic into the
[audit storage limit](audit-log.md#manage-audit-storage). Each network
decision is one audit row, and nothing deletes audit rows. At 75 % of the limit
OCC refuses new decisions with HTTP 503 and logs
`openshell_audit.batch_rejected` with reason `AUDIT_HEADROOM_EXCEEDED`.
OpenShell retries, then drops the batch and reports the loss. Gateway runtime
events stop at 90 % (`gateway_runtime_audit_headroom`). Past 90 %, embedded
OpenClaw and dedicated Codex Agents (as well as Gateway-hosted and managed MCP
tools on dedicated OpenClaw) cannot run gated tools because synchronous tool
admission fails. Between 90 % and 100 %, only control-plane events, OCC
repository and egress send receipt issuance, and unobserved dedicated OpenClaw
worker Sandbox tools continue. Increase the limit or free space to record
decisions again.

OpenShell gives the exporter credential to each supervisor at launch. The
credential authenticates the OpenShell deployment. A compromised supervisor
could report decisions for other enrolled Sandboxes. Keep both Secrets out
of Agent workloads. To rotate the credential, update both Secrets, restart
the OCC API and OpenShell Gateway, then deploy fresh Sandboxes.

## Verify delivery

Deploy a new Agent revision and perform a tool call that opens a connection.
Read the [Agent audit log](audit-log.md#read-an-agents-audit-events). Look for
`openclaw.runtime.policy.decided` with `network_policy`, `allow` or `deny`,
and the Sandbox ID of the revision. Each row represents one supervisor
decision. One tool call can open multiple connections. Background traffic
can produce decisions outside a turn.

OpenShell exports after enforcement. A full queue or an extended outage can
lose decisions. Each API process handles one export at a time (up to 101 records
and 2 MiB per uncompressed `application/x-protobuf` batch; other media types
return HTTP 415), using at most one database connection for exports. While busy
it returns HTTP 503 (`receiver_busy`); traffic above the receiver rate limit
returns HTTP 429 (`RATE_LIMITED`). OpenShell retries refused batches and
eventually drops them.
OCC accepts records for an enrolled Sandbox while the revision has an active
audit grant. The local OCC API logs include the Sandbox ID and count when
available. To trace a loss to a Sandbox, read the local logs.

- `openshell_audit.batch_rejected` (API): OCC refused a batch. `status` and
  `reason` give the cause, for example `invalid_record`.
- `openshell_audit.records_dropped` (API): OpenShell reported `dropped`
  records lost since `since`. The audit log has no row for the loss.
- `openshell_audit.sandbox_unbound` (API): no active revision owns the
  Sandbox. OCC acknowledged and dropped its decisions.
- `worker.openshell-audit-unbound-warning` (worker): the revision has no
  audit grant, so OCC cannot enroll its Sandbox.

The bundled Collector exports the event names. For `openshell_audit.batch_rejected`,
it also exports recognized refusal codes as `occ.reason_code` and the HTTP status
as `http.response.status_code`. Sandbox IDs, counts, and loss timestamps stay in
the local API logs.

If records are missing, check these log events, the supervisor’s exporter
status, workspace egress, CA, and listener port. If
cert-manager replaces the root, copy the new public certificate into the
exporter Secret and restart the OpenShell Gateway and Sandboxes.
