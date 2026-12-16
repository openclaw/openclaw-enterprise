# Agent workload identity

The experimental [Agent workload listener](../../flows/agent-workload-identity.md)
accepts only `GET /namespaces/{namespaceId}/agents/{agentId}` for the calling
dedicated Codex Agent. Bind a role with `read` on the `agent` resource to
its `servicePrincipalId`, scoped to that Agent's ID. The response is the
full Agent record, including `data.activeRevisionId`. No service key is issued.

**Leave this off on released OpenShell images.** The proxy must reserve the
client certificate for the OCC destination and report its installation over
the authenticated gateway. OpenShell 0.1.11 lacks that functionality. The
chart does not install the required SPIRE integration or Kubernetes policy.

## Configure an isolated test

In an isolated deployment, `OCC_AGENT_WORKLOAD` is a JSON object.
The API and worker require the same `host`, `port`, `trustDomain`,
`gatewayId` and `supervisorImage`. Compute supplies the Agent image. Pin both
images by digest. The API also requires control-plane auditing, a private `listenPort`
and an absolute `tlsDirectory` containing `tls.crt`, `tls.key` and
`bundle.pem`. The bundle must contain only this installation's SPIRE roots.
OCC reloads the files every five seconds and checks the loaded roots on open
connections. Keep the TLS connection intact up to OCC.

Use one Kubernetes cluster and trust domain per installation, managed
Namespaces and dedicated OpenShell supervisors. Limit the API to `get` on
workspace pods. This exposes their full specifications. The worker also needs
to read the Sandbox and patch its supervisor. Kubernetes admission must
reserve `openclaw.dev/workload-uid` for the worker, prevent label changes and
confine the worker's patch to that label. SPIRE must bind the identity to the
supervisor's pod UID and container, using the label for the Agent pod UID.
Only the supervisor mounts the SPIFFE Workload API socket. Configure SPIRE
to issue the following URI as the certificate's sole subject alternative name.

```text
spiffe://<trustDomain>/ns/<workspace-namespace>/agent-pod/<agent-pod-uid>/via/<supervisor-pod-uid>
```

OpenShell must inspect and allow the Agent's request before presenting this
credential to OCC. Other destinations continue to use their own egress rules.

## Disable workload access

To disable reads, remove the setting and restart all API and worker replicas.
Stop affected Agents to retire outstanding assignments before re-enabling
the listener. Remove the corresponding SPIRE registrations without deleting
the Agents, principals or IAM bindings.
