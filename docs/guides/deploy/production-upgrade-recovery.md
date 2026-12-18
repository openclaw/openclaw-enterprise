# Recover a partial production upgrade

Keep one operator, the maintenance freeze, the original checkout and private
[evidence directory](production-upgrade.md). Aliases share its lock.
Live access requires unchanged directory identity and valid journals.

Separate the runtime journal `<evidence-directory>.dispatch-state` from evidence backups.
For [separate migrations](separate-database-upgrade.md#apply-and-verify-the-prepared-migration),
retain any `<evidence-directory>.migration-state.json` and keep writers
stopped through verification and cleanup.

Restored evidence can hide deployments. Check OCC history and audit records.
Without `prepared`, preserve evidence and reconcile prior actions. Confirm preparation
never finished before using fresh evidence.

`--preflight-only` keeps writers serving and cannot resume.
For immutable Secret refusal, [stage a successor before preparation](immutable-installation-upgrade.md)
or [preserve the prepared attempt](production-upgrade-command.md#stop-when-the-recorded-installation-secret-is-immutable).

Before [resuming](#resume-an-unfinished-prepared-upgrade), reconcile all process, Helm,
migration, rollout and dispatch outcomes.

Verify uncertain completion against live state. Preserve `completed`, which blocks
resume before live access. Clean up without repeating rollout or Doctor.
New upgrades need fresh evidence.

## Correct unusable comparison inputs

`Cannot compare upgrade YAML` does not prove drift. Retry with writable evidence
and readable YAML mappings (including candidates) without empty documents.

## Clean up preflight resources

After interruption, preserve evidence and `.upgrade-lock`. Once the helper, children
and accepted remote operations settle, [remove recorded Jobs and dependencies](production-preflight-cleanup.md).
Cleanup cannot authorize resume, unlock the upgrade or establish database state.

## Resume an unfinished prepared upgrade

Older helpers can overwrite case-only edits to protected Helm values.
Before `--resume`, confirm Bash starts the helper with `nocasematch` off.
Check exported `BASHOPTS` and `BASH_ENV` startup scripts.

Use unchanged paths, kubeconfig, OCC URL and chart with equivalent candidates.
Resume checks images, nodes, live state, any selected
`controller-compatibility-results.json` and both Secrets' UIDs and data on a
[reference switch](immutable-installation-upgrade.md).

Failed application identity or migration preflight blocks further stops and
Helm submission. Inspect the latest `upgrade-preflight-resume.*/preflight-{api,worker,migration}.log`
and `preflight-*-logs.err`. Reconcile connection or migration failures and
unknown creates. For older `migration-preflight-resume.*` attempts, run
`--cleanup-preflight` from the original checkout.

For `--verify-agent`, keep `agent-continuity.json` and review
`agent-continuity-after*.json`. Restore readiness for the recorded revision
and workload roles. Resume with the same selection. Recover and verify
replacement revisions separately.

Settle outstanding operations. Review `native-command-failures.tsv` and
`quiescence-<component>-preview.err`. Before retrying, privately back up journals,
`quiescence-<component>-patch.json`, `current-<component>-deployment.json`,
`observed-api-deployment.json` and `quiescence-api-deployment.json` if present.
Requests cannot prove acceptance.

Compare both Deployments with the evidence. Reconcile API UID changes first.
`--resume` rereads both Deployments and can stop the Worker if the replacement
requests zero replicas.

At zero Worker replicas, further shutdown requires this attempt's
`worker-stop-confirmed.json`. Never reconstruct it. Restore only an authentic private copy.

After handoff or possible SQL or Helm submission, keep both writers stopped.
Restarting either invalidates the handoff. Consult the release and database owners.

### Restore incumbent API access after partial quiescence

Before handoff or submission, the release owner can restore compatible writers
under exclusive maintenance. Check Helm, the mounted Installation Secret,
database history and outstanding work.

If only the API stopped, use one JSON Patch. Test the original UID, verified
resource version and zero replicas before restoring the recorded count.
Verify inventory access before resuming.

Preserve `channel-agent-operations.json`. A Stop marked `sending` blocks resume.
Reconcile Agent state, revisions and audit records. Resolve permission or admission denials.

### Reconcile Helm and migration

After Helm failure or disconnection, keep the freeze. Check live Helm history/status, initializer Job/Pod outcomes and database. `current-helm-status.json` may be stale. Confirm the client stopped. Resolve `pending-*` with the release owner. Revision checks cannot fence other clients.

Resume skips Helm when the expected revision is deployed with candidate values and Installation. Retry requires valid intent and the recorded prior or failed expected revision. For completed initialization, see [same-candidate recovery](production-helm-recovery.md). Outside that pair, preserve intent and evidence. The owner separately verifies the recovered manifest, values, Installation, hook outcomes and migration history.

Keep writers stopped. After the initializer Job and Pods terminate, run the [read-only check](separate-database-upgrade.md#run-a-selected-image-migration) against the retained database with its migrator credential and CA. Use the **candidate controller image** for both check and maintenance Job. Require exit zero and `migration.checked`. For failed revisions use the selected-image check. `occ installation upgrade migration check` requires a deployed release. [Separate migrations](separate-database-upgrade.md) require `--require-current`.

For the [Helm 4 replica conflict](https://github.com/openclaw/openclaw-enterprise/issues/8777), retain the original checkout and private evidence. Resume pins the helper and flow hashes. Before retrying, have the release owner review and reconcile `kubectl-patch` ownership of `.spec.replicas` on both original, stopped Deployments.

Resume with `--migration-history-checked`. At the original separate-mode revision, retain `database-migration-handoff.json` and keep writers stopped. Prefer a reviewed forward fix. Helm rollback preserves committed SQL.

Before an image-only return, keep writers stopped, preserve the database and
[reconcile accepted and uncertain operations](upgrade-baseline.md#restore-the-retained-candidate-database).
On an isolated copy, verify the return image reads retained state. For OpenShell,
[check saved policies](upgrade-dispositions.md#check-a-saved-openshell-policy).
For every runnable revision, verify enforcement and withdrawal of each binding.
If uncertain, do not switch.
If migration history is unsupported, [verify a compatible recovery point](upgrade-baseline.md#record-the-database).
Before reopening traffic, confirm all accepted writes survived.

Let interrupted Agent deployments settle. Compare the journal,
[revision history](../topics/agent-revisions.md), deployment status and audit records.
Permissions can hide revisions. Another request can use the same service key
and Configuration. If the journal is incomplete or any revision is uncertain,
preserve evidence and contact the release owner. Do not resume or redeploy.

For a confirmed match, keep intent, errors and partial responses. Set
`OCC_NAMESPACE`, `OCC_AGENT` and `REVISION_ID`. Set `DISPATCH_PREFIX` to
`dispatch/<namespace>--<agent>` under the private evidence directory.

```bash
umask 077
if test -n "$REVISION_ID" && test ! -e "$DISPATCH_PREFIX.json" && test ! -L "$DISPATCH_PREFIX.json" &&
  occ --output json --namespace "$OCC_NAMESPACE" agent deployment-status "$OCC_AGENT" "$REVISION_ID" > "$DISPATCH_PREFIX.confirmed-status.json" &&
  jq -e --arg namespace "$OCC_NAMESPACE" --arg agent "$OCC_AGENT" --arg revision "$REVISION_ID" \
    '.namespaceId == $namespace and .agentId == $agent and .deploymentId == $revision' "$DISPATCH_PREFIX.confirmed-status.json" &&
  response=$(mktemp "$DISPATCH_PREFIX.XXXXXXXX.tmp") &&
  jq -n --arg id "$REVISION_ID" '{id: $id}' > "$response"; then
  mv "$response" "$DISPATCH_PREFIX.json"
else
  printf '%s\n' 'No response recorded. Inspect the receipt and deployment status before resuming.' >&2
fi
```

If you already submitted a replacement before recording the original revision
in the journal, stop. Preserve evidence and contact the release owner.
Do not deploy again.

[Correct refusals and resume](#correct-a-refused-agent-deployment) with the original receipts.
Resume records confirmed IDs in the journal even for failed deployments.

Before an authorized manual replacement, verify the journal names the failed
revision. Inspect the failure and correct the drafts.
Save the original receipt and replacement response separately.
Verify the replacement follows that revision in history. Write
`{"id":"<replacement ID>","replacesDeploymentId":"<current journaled ID>"}`
to a private temporary file beside the receipt, then rename it to
`$DISPATCH_PREFIX.json`. Resume checks both deployments. It leaves restored
superseded receipts intact and uses the journal's current revision.

If the candidate API and worker refuse to start because of
[split-layout Gateway storage](../../reference/drivers/kubernetes-compute.md#existing-split-layout-installations),
`--resume` cannot succeed. Keep both namespaces and their storage.
Complete the image-only return checks above before switching controllers.
[Restore the retained candidate database](upgrade-baseline.md#restore-the-retained-candidate-database) if needed.
Preserve Agents, versions, PVCs and retained bootstrap credentials.
After return, [check the original conversation](production-handoff.md#check-conversation-continuity).

For stalled ReplicaSet creation, check [namespace object capacity](upgrade-checklist.md#check-replicaset-capacity).

## Correct a refused Agent deployment

First reconcile **all unknown deployments**, including
HTTP 408 and 5xx responses. If you cannot identify a revision, do not resume.

Startup preflight catches some errors before writers stop.
Correct each refusal in `dispatch/*.rejected`. These requests saved no revision.

- For an OCC refusal such as `HTTP 400 ... must use reviewed task actions`,
  correct the draft with `occ configuration update`.
- If `occ` could not determine the active revision's Harness overrides, it sent
  no deployment request. Resolve the reported error.
- If OCC rejected the service key, point `OCC_SERVICE_KEY_FILE` at a new key.

Use [profile resume](production-upgrade-command.md#recover-an-interrupted-run).
Without a profile, add `--resume` to the original command.
Resume retries each refusal once. Do not deploy these Agents yourself.

## Correct a Doctor failure

Doctor shares the gateway container's memory limit. At the default heap cap,
the command waits for two consecutive readings with at least 640 MiB free or
one with at least 1024 MiB free. Initially unavailable cgroup data produces a
warning and Doctor runs. Once insufficient memory is observed, missing or failed
reads cannot admit Doctor and reset consecutive evidence. Fresh sufficient
readings must arrive within that Doctor's `--timeout-seconds`. Wait for memory use
to settle, then resume; consider a larger gateway memory limit if it stays low.
These readings do not reserve memory or guarantee that the gateway avoids an OOM kill.

A Doctor failure reports its command exit separately from gateway restart
history. It also names each gateway or agent Pod evicted, deleted, replaced, restarted, or
not `Ready` since then: an eviction kills Doctor (exit 137) without a restart.
A higher restart count on the same Pod with last termination
`OOMKilled` means an OOM restart occurred after the Ready baseline; it does not
prove Doctor caused it. The restart history is unknown when the gateway Pod was
replaced, its container status is missing, or its restart count went down.
Wait until the gateway is `Ready` again, then resume; the resume runs Doctor
again without new deployments.

`did not stay on the same Ready Pod without restarts through OpenClaw Doctor`
means that every Doctor passed, but afterward a named Agent's gateway Pod, or a
dedicated Agent's `agent` Pod, was evicted, deleted, replaced, restarted, or not
`Ready`. Doctors run one at a time, but node memory pressure from other Pods can
still evict them. Inspect the node's events, wait until that Agent's Pods are
`Ready`, then resume. The resume runs Doctor in the current gateway without new
deployments.

`OpenClaw Doctor ran out of its 384 MiB heap` means Doctor reached its heap cap;
check the separate gateway restart observation. Repeat the command with
`--resume` and `--doctor-heap-mib 768`, doubling again if needed. Each extra MiB
of heap needs the same free gateway memory before Doctor starts, so raise the
gateway memory limit first if the command then waits for memory. The command
refuses a cap too large for its 64-bit memory arithmetic before it changes anything.

## Correct an invalid Installation name

The stored Installation name must follow the API Name rule: 1 to 200
characters, with no leading or trailing whitespace, control characters, or line
or paragraph separators. The upgrade command's startup preflight reads the name
through OCC and checks it with the selected controller image's rule before any
writer stops. A failure prints the rule and `INSTALLATION_NAME_INVALID`, attempts
best-effort deletion of preflight resources, and stops; the old release keeps
serving. Follow [safe cleanup](#clean-up-preflight-resources) before retrying. To check
before the maintenance window, run this from the candidate checkout:

```bash
occ --output json installation get | node --input-type=module -e '
import { isName, NAME_RULE } from "./packages/contracts/src/api/plain-text.ts";
let s = ""; for await (const c of process.stdin) s += c;
if (!isName(JSON.parse(s).name)) { console.error(NAME_RULE); process.exit(1); }'
```

No API renames an Installation, so correct `occ.installation.name` with the
dedicated migrator credential (`OCC_MIGRATION_DATABASE_URL` as in
[the upgrade baseline](upgrade-baseline.md)). Shell-quote the name; psql's
`:'name'` quotes it for SQL:

```bash
psql "$OCC_MIGRATION_DATABASE_URL" -v ON_ERROR_STOP=1 -v name='<intended name>' <<'SQL'
UPDATE occ.installation SET name = :'name';
SQL
```

psql prints `UPDATE 1`. The running API keeps the name it read at startup, so
restart it before you check again:

```bash
kubectl --kubeconfig /secure/occ/kubeconfig --context '<reviewed-context>' \
  --namespace openclaw-system rollout restart deployment/openclaw-enterprise-api
kubectl --kubeconfig /secure/occ/kubeconfig --context '<reviewed-context>' \
  --namespace openclaw-system rollout status deployment/openclaw-enterprise-api
```

The database accepts some names the rule refuses, so run the upgrade command
again with a new evidence directory; its preflight checks the name again. If
the candidate API and worker log
`INSTALLATION_NAME_INVALID` after the helper stopped OCC (the name changed after
the preflight), Helm's `--wait` has marked the candidate release `failed`:
rename as above, follow the Helm failure steps above, then repeat the command
with `--resume --migration-history-checked`.

## Correct values the candidate refuses

Before maintenance, use the candidate checkout with live release, namespace and values:

```bash
helm template --is-upgrade oce deploy/helm/openclaw-enterprise \
  --namespace openclaw-system \
  -f /secure/occ/values.yaml > /dev/null
```

The helper renders and runs its
[startup preflight](production-upgrade.md#upgrade-the-control-plane), refusing these
values while old writers serve. `helm template` cannot check every runtime value
in the mounted Installation; Compose has no chart. On a stock-chart upgrade, the
initialization Job runs `installation-check`, then the `migration` init container,
then `bootstrap`, before API and worker rollout. The check can refuse before migration
starts; later failures can follow a committed migration. Inspect the initialization
Job and its Pod's container statuses and logs, and the retained database's migration
history, before choosing recovery. Keep old controllers off a database that may have migrated.

The helper refuses these corrections in candidate files. Apply live values or Installation
YAML with the installed release's checkout per
[Apply other Installation changes](production-upgrade.md#apply-other-installation-changes),
keeping baseline files matched to live state.

| Refused value                                                                                                                                                                     | Correction                                                                                                                                                                                                      |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth.google.allowedDomains` set while Google is disabled                                                                                                                         | Remove the list.                                                                                                                                                                                                |
| `""` or `{}` for a sign-in allowlist                                                                                                                                              | Write `[]` or remove the key.                                                                                                                                                                                   |
| An IPv4-mapped `api.trustedProxy.cidrs` entry with a prefix from 97 to 128, such as `::ffff:a00:0/104`                                                                            | Write the IPv4 CIDR with the prefix minus 96: `10.0.0.0/8`. A Compose install's API refuses the same entry in `OCC_AUTH_TRUSTED_PROXY_CIDRS` at startup.                                                        |
| An IPv6 `api.trustedProxy.cidrs` entry that contains `::ffff:0:0/96`, such as `::ffff:0:0/96`, `::ffff:a00:0/64` or `::/64`                                                       | Such an entry trusts forwarded headers from every IPv4 peer. List your proxies' own CIDRs instead.                                                                                                              |
| A Unicode `auth.baseUrl` host, such as `https://bücher.example.com`, with a punycode Agent suffix                                                                                 | Write the host in punycode: `https://xn--bcher-kva.example.com`.                                                                                                                                                |
| An `auth.baseUrl` with a `/.` or `/%2e` path, a short loopback such as `http://127.1`, or U+200B (zero-width space)                                                               | Remove the path and invisible characters; write `127.0.0.1`.                                                                                                                                                    |
| An `auth.baseUrl` with a path or query, such as `https://example.com/occ`                                                                                                         | Serve OCC at the root of its own origin and set that origin, such as `https://occ.example.com`. Point browsers, CLI and API clients, and your proxy at the new origin.                                          |
| A `presets.files` Preset `name` with leading or trailing Unicode spaces (such as U+00A0), U+2028, U+2029 or C1 control characters                                                 | Correct the `name` in the file, or remove the entry. Startup adds a Preset with the corrected name; delete any saved copy with the old name you no longer need.                                                 |
| A Backend `id` with a C1 control character (U+0080 to U+009F)                                                                                                                     | Rename the Backend. No Agent can store such an ID, but ServiceAccounts created through that Backend keep it in a binding that cannot change: delete them before the rename and recreate them after the upgrade. |
| With `requireImmutableDigest: true`, an upper-case `gateway` or `agent` digest in the Installation's `drivers.compute.configuration.images`, such as `@sha256:ABC…` or `@SHA256:` | Write `sha256` and the hex digits in lower case; the digest is the same.                                                                                                                                        |

### OpenShell RuntimeClass refusal

For `UNKNOWN_FIELD` at `/kubernetes` or `/kubernetes/agentResourceOverrides/<index>`, inspect
`drivers.sandbox.configuration.kubernetes` for retired `runtimeClassName` or
`agentResourceOverrides[].runtimeClassName` settings. Record each Agent's intended
runtime and placement. Arrange runtime selection with Kubernetes and independently
managed OpenShell; see the
[OpenShell Sandbox reference](../../reference/drivers/openshell-sandbox.md#configuration).
Preserve CPU and memory overrides; verify scheduling and rendered resource requests
and limits before replacement. Remove keys through a reviewed Installation transition.
Stop and consult the release owner if the installed controller requires a key or
the image helper refuses its removal as protected. Do not delete configuration
blindly or alter running workloads to clear preflight.

## Roll back across human sign-in

Helm rollback does not reverse migration `0037`. Never run both controllers together.

If the target supports the configured provider and enforces session bindings,
keep that configuration. [Rehearse the return](upgrade-baseline.md#restore-the-retained-candidate-database).
Verify a fresh sign-in reaches the original account and a resource it could read before.

For a target that issues unbound sessions:

- Before activation, scale `deployment/openclaw-enterprise-api` to zero, wait
  for its Pods to disappear, roll back, then verify password sign-in before reopening ingress.
- After activation, fix forward: the database rejects unbound sessions; existing sessions
  expire within 8 hours. Returning to this target requires [stopped password-only maintenance](auth-maintenance.md#deactivate-external-sign-in).
