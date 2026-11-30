# In-Pod Strands Box

Select single-cluster Kubernetes Compute with Gateway routing. Enable
`strandsBox.workerReadiness` in the installation Helm values and configure the
Strands control-plane peer to select that release's worker Pods. The chart grants
the worker TCP 18791 to Strands Agent Pods in its routed namespaces and read access to individual ReplicaSets for Pod ownership checks. The provider
creates tenant resources and uses the installation's DNS peer and Gateway route.

Before deployment, verify `/opt/oce/runtime/provenance.json` in the Gateway image.
The `source` field must be `https://github.com/openclaw/openclaw`, and `commit` must match
`deploy/runtime/openclaw-source.json` from the controller revision. Pin the
Gateway image by digest and use it as the companion base. Gateway readiness does
not establish provenance.

The first Gateway issues workspace-node setup. The trusted file node reports
migration or baseline failures through a private socket. The supervisor exposes
that failure on the authenticated diagnostic Service and starts Box only after
workspace setup succeeds.

Use a Gateway runtime that supports the Codex plugin setting `appServer.tlsPeerCertificate`. The worker checks the Pod's Deployment and ReplicaSet ownership before recording its public certificate in an immutable revision ConfigMap. The Gateway and worker verify that certificate on each connection to the supervisor before sending the transport bearer. Port 18791 accepts only the revision readiness request. Port 18790 accepts the Gateway upgrade. Both reach the same supervisor TLS server. The file node and contained workload receive neither the listener key nor the revision bearer.

A replacement Pod or restarted supervisor cannot reuse the recorded execution identity. Admit a new revision to resume after execution loss. Use API key authentication for the model and workspace workflow.

## Default container receiver

The receiver requires a version-compatible Box build with the container-agent
feature. The unmodified stock release cannot replace that receiver build. The
contained Agent can read its model credential. Managed Codex plugins require a
ChatGPT workspace credential. The contained
launcher can install a selected plugin on first boot. A model turn also requires
the workspace to permit the Harness permission profile, `:danger-full-access`.
End-to-end qualification with managed plugins is pending.
Box records denied destinations in its network policy audit.

## Stock launcher preview

Use a separate, operator-controlled installation for this preview. In the
`strands-box-sandbox` Driver configuration, keep the node selector and
control-plane peer. Set these fields, replacing `team-test` with the exact
Kubernetes tenant name.

```yaml
kubernetes:
  stockLauncher:
    namespace: team-test
  seccompProfile: oce-strands-box-v0.3.1.json
policy:
  network:
    endpoints:
      - host: api.openai.com
        ports: [443]
```

This installation refuses other tenants. Select a dedicated Codex Agent using
an OpenAI API key and the Responses endpoint. The stock preview targets unmodified
Box v0.3.3. Verify the [release distribution](../../flows/strands-box-companion.md#stock-launcher)
and requalify the existing profiles before use. The trusted launcher receives
the key and passes it to Box. Box replaces the placeholder with the key on
HTTPS `POST api.openai.com/v1/responses`. The Agent and its children run inside
Box in the same container. They must be unable to recover the key from either
the launcher or Box. Every process in the Agent may use this route. The caller
controls the model, body and hosted tools. Use a dedicated provider project with spending limits.

The saved revision uses a distinct Sandbox identity and ordinary
`unprotected` admission. Git, GitHub App issuance, staged Sources, additional
endpoints, standalone search and managed plugins are unavailable. The preview has
no managed credential issuer, live OCE withdrawal or protected Credential Source
grant. Stop the old Agent and confirm retirement with the original Worker before
switching launchers. Cleanup can revisit earlier revisions. If an older preview
used the ordinary driver ID, keep its original Worker available for retirement.
Use a fresh Agent and key for the stock preview. Revoke any previously exposed key.
Rotation requires a fresh revision. For immediate withdrawal, revoke at the provider.

Read the [deployment and isolation requirements](../../flows/strands-box-companion.md#stock-launcher)
before enabling the preview. Omit `stockLauncher` to keep the receiver.
