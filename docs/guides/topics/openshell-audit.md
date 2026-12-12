# OpenShell network decision audit availability

The bundled managed OpenShell Sandbox Driver does not export supervisor network
decisions to OpenClaw Control Plane (OCC). A managed Sandbox ID can span Agent
revisions, but the receiver needs to attribute each decision to one revision.
Leave `controlPlaneAudit.openShellExporterSecret` unset. Helm rejects a
non-empty value before it installs or upgrades OCC.

This does not disable OpenShell network policy enforcement. Use the
[Agent audit log](audit-log.md#read-an-agents-audit-events) for supported
control-plane and [Gateway runtime events](agent-runtime-audit.md).
