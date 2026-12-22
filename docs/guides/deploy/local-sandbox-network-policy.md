# Supply network policy during local OpenShell startup

Use a YAML file with `occ dev up` or `scripts/dev-up` to select built-in network
rules, add custom rules, or both. Select Kubernetes Compute and OpenShell.
Either Compose or Kubernetes can host OCC. Follow the
[local OpenShell prerequisites](local-kubernetes-development.md#start-the-openshell-fail-closed-profile).

```bash
OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes \
OCC_DEVELOPMENT_CONTROL_PLANE=compose \
OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell \
./scripts/dev-up --sandbox-network-policy-file ./network-policy.yaml
```

Put custom rules under `networkPolicies`. Use the
[OpenShell Driver shape](../../reference/drivers/openshell-sandbox.md#configuration).
Replace the executable and host with the resolved path in the runtime image
and an approved endpoint. Omit `binaries` only to grant access to every process
in the Sandbox.

```yaml
networkPolicies:
  - name: tool-network
    binaries:
      - path: /absolute/resolved/tool
    endpoints:
      - host: permitted.example.test
        ports: [443]
        tls: skip
```

Startup rejects missing files, files larger than 1 MiB, multiple YAML documents,
unknown fields, invalid Driver settings and duplicate rule names before creating resources. Node.js
and the installed workspace dependencies are required for Driver validation.

The launcher reads each node's Pod ranges and IP addresses and the cluster's
Service ranges, including when managed channel egress is off. Setup stops if
discovery is incomplete. Check that the operator can list `nodes` and
`servicecidrs` in the disposable cluster. Inspect
[`network.excludedCidrs`](../../reference/drivers/kubernetes-compute/configuration.md#network)
in the generated Installation before deploying.

Your rules add Driver defaults. They leave model approvals, workspace
transport, filesystem and process policy, and Kubernetes NetworkPolicies intact.
[Agent additions](../../reference/sandbox-policies.md) have a separate policy.

The launcher saves the selection and custom rules in private `state.json` and
renders them into `installation.yaml` for the API and Worker. Editing the input
file leaves a running stack unchanged.

**Recreate only a disposable stack.** [Local cleanup](local-cleanup.md) deletes
the cluster and its database, including saved grants. Previously issued GitHub
tokens can remain valid until expiry.

Inspect current decisions using the Agent's existing Sandbox Logs view or
`occ agent logs ID --source sandbox --revision REVISION_ID`. See
[Agent logs](../topics/agent-logs.md) for permissions, retention, and follow limits,
and the [startup flow](../../flows/openshell-sandbox-provisioning.md#0-create-the-development-control-plane)
for implementation ownership.

## Turn off public Git reads

New eligible revisions can clone and fetch public GitHub repositories over
HTTPS by default. To disable optional built-ins, pass a file containing just
this setting, or add it alongside your existing `networkPolicies` list.

```yaml
sandboxNetworkPolicyDefaults: []
```

The launcher copies this list to the top level of the Installation. Omit it
to follow supported recommendations. OpenShell skips the public Git rule
if it conflicts with an operator rule. To pin the selection, use
`sandboxNetworkPolicyDefaults: [github-public-git]`. Startup rejects an explicit
conflict, an unsupported or unknown name, or a duplicate.

Within an Installation, the list changes only optional built-ins. Custom
rules, required runtime traffic, delegation ceilings and
[managed GitHub grants](../repository-credentials.md#register-the-app) still
apply. Check other rules that permit GitHub traffic. The built-in supplies no
OCE credential to unselected repositories. With public reads enabled, Git
can reach GitHub for a private repository and receive an authentication
challenge. GitHub decides what it serves if the caller supplies credentials.

## Delegate per-Agent additions

A fresh Installation starts with an empty ceiling unless you supply one.
Model requests use their [preset or Connection Template](../../reference/sandbox-policies.md#managed-requests).
To let authorized editors request ordinary network access, pass a ceiling file.

```sh
OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes \
OCC_DEVELOPMENT_CONTROL_PLANE=compose \
OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell \
./scripts/dev-up --sandbox-network-policy-ceiling-file ./ceiling.yaml
```

```yaml
grants:
  - id: approved-service
    binary: /usr/bin/python3.11
    host: service.example.com
    ports:
      - from: 443
        to: 443
```

This input requires Kubernetes Compute and a Sandbox Driver. It is validated
before resources are created and saved into the shared Installation startup
configuration as `sandboxNetworkPolicyCeiling`. It grants no access and does not
enable Agent editing. Defaults and ceiling files may be supplied together.
The ceiling initializes persistent state once; later Local Setup restarts preserve
its saved value. Use **Settings → Network policy ceiling** for administrator
changes. Recreate Local Setup to change Sandbox defaults. See
[per-Agent policies](../../reference/sandbox-policies.md) and the
[console/CLI workflow](../topics/agent-sandbox-policy.md).
