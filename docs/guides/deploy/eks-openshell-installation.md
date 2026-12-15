# Install OCE on a prepared EKS cluster

Complete [EKS preparation](eks-openshell-setup.md) first. Continue in the **same
protected Bash session**, from the same OCE checkout, with the staged `$RUN_DIR`,
private `$KUBECONFIG`, selected `$CONTEXT`, image/chart references and network
inventory. Do not restart the session setup or replace its protected files.

Use this workflow for evaluation. [OpenShell production qualification remains incomplete](../../reference/drivers/openshell-sandbox.md#remaining-qualification-work).
**[Managed Agent deployment is blocked](../../reference/drivers/credential-proxy.md#limits).**

## Check network policy coverage

Set `CHANNEL_EXCLUDED_CIDRS` to a JSON array of [protected cluster ranges](../../reference/drivers/kubernetes-compute/configuration.md#network),
including Pod and Service CIDRs and all node IP addresses. OpenShell needs
these exclusions even with channels disabled.

List each Kubernetes API address in `cluster.cidrs` and each database address
in `database.cidrs`. Use one IPv4 `/32` entry per address and keep both lists
current. The chart uses them for initialization Pod egress. The bundled Collector also uses `cluster.cidrs`. The chart allows
**all outbound traffic from the OCC API and Worker Pods**. Kubernetes combines
the allowances of every NetworkPolicy selecting a Pod. If you need narrower
access, adding another allowlist leaves that broad rule in effect.

[AWS requires matching Service and container ports for VPC CNI network policies](https://docs.aws.amazon.com/eks/latest/userguide/cni-network-policy.html).
Named ports must also share a name. Check these mappings when planning the
installation.

- With default [private Gateway routing](workspace-routing.md), OCE expects
  Envoy Gateway to forward Service port 443 to Pod port 10443.
- The optional [repository credential broker](../repository-credentials/installation.md)
  maps Service port `https` (443) to Worker port `repository-tls` (8443).

Both mappings fall outside that documented requirement. Confirm support for
your cluster and policy engine before relying on either path. Changing just
the Service can break routing or credential admission. Inspect the generated
Services, Pod ports and policies together. Before sending credentials, verify
that the intended client can connect and that a client you intend to exclude
cannot reach the same healthy endpoint.

## Prepare database access

<a id="configure-the-protected-copies-and-install"></a>

Confirm the database endpoint from your infrastructure outputs; EKS does not select RDS automatically. For RDS, obtain its [approved CA bundle](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/PostgreSQL.Concepts.General.SSL.html). The templates use Secret `occ-database-ca`, key `ca.pem`, mounted at `/etc/openclaw/database-ca`. Both database URLs must use the database hostname and `sslmode=verify-full&sslrootcert=/etc/openclaw/database-ca/ca.pem`. Use the provider’s verified CA for other PostgreSQL services. Keep exact database and API egress addresses current through failover; security groups do not replace NetworkPolicies.

<!-- GitHub uses these names. The expanded steps supply the matching IDs on the site. -->

<a name="2-install-openshell-and-bootstrap-occ"></a>
<a name="set-the-production-browser-origins-before-installing-occ"></a>
<a name="configure-browser-access"></a>
<a name="read-the-protected-initial-owner-files"></a>
<a name="install-the-loopback-tls-listener"></a>
<a name="3-authenticate-and-prepare-the-namespace"></a>

GitHub omits steps 2 and 3. In a separate shell, start the [local preview](../../local-preview.md#start-the-preview) from this checkout. Return to your protected Bash session to run the steps.

<Snippet file="../../snippets/openshell-quickstart/cluster-installation.md" />

<a id="4-enroll-linear-and-protected-git"></a>
<a id="5-deploy-and-open-the-owners-agent"></a>

## 4. Prepare the operator session

Continue in the same Bash shell to [Deploy your first Agent](deploy-first-agent.md).

## Verify workspace routing

After activation, check accepted/programmed Gateway and HTTPRoute status, ready certificates and an accepted API-key SecurityPolicy. Follow the [routing checks](workspace-routing.md#verify-routing-and-file-access) to verify invalid operator keys are rejected and dedicated Harnesses cannot bypass Envoy to reach the native Gateway.

In the Console **Workspace files** tab, read all four paths, save and reload a harmless change, then restore the original. Previously absent files should report `NOT_FOUND` with editable fields, not `DEPENDENCY_UNAVAILABLE`. A bound PVC or healthy OCC API alone does not prove routing. Across Pod replacement, compare PVC identities and existing session IDs to verify retained Gateway state. Record resource ownership, backups, credential renewal and recovery responsibilities using [production handoff](production-handoff.md).

For later upgrades, first repeat the [API and webhook policy refresh](eks-openshell-setup.md#refresh-api-network-policies-after-the-node-groups-join). Then use [Upgrade production images](production-upgrade.md), its [checklist](upgrade-checklist.md) and [baseline](upgrade-baseline.md). Helm rollback does not undo committed migrations or restore Agent-volume data; use [upgrade recovery](production-upgrade-recovery.md) after a failure.

To finish, [delete the Agent](quickstart-delete-agent.md), then clean up the installation with [Amazon EKS cleanup](eks-cleanup.md).
