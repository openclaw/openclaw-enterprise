# Clean up an interrupted production preflight

Use `scripts/upgrade-production-images --cleanup-preflight` from the original
source checkout to remove temporary Kubernetes resources recorded by an
interrupted [production image upgrade](production-upgrade.md). It checks the
original evidence, deletes acknowledged resources with UID preconditions, and
reports whether cleanup completed.

This command applies only to runs with a versioned `preflight-journal.json`. For
older or uncertain evidence, follow [manual reconciliation](#reconcile-unsupported-or-uncertain-evidence).
Never create a journal or fill missing receipts from current resource names.
The journal is bound to hashes of the original helper files and the chart’s
selected-image migration program. A newer checkout cannot clean up older
evidence merely because it recognizes that journal shape.
Retain the original checkout; do not update recorded hashes to bypass this check.

## Prepare the cleanup

Keep one operator and any existing maintenance freeze. Preserve the original
private evidence directory and `.upgrade-lock`. Before proceeding:

1. Confirm the previous helper and its child processes stopped. Reconcile
   requests they may have submitted, including operations still running remotely.
   A stopped local process does not establish that an accepted request finished.
2. Confirm this is the original evidence directory, with its original files.
   Do not use a restored backup, replace the directory, or edit receipts to make
   validation pass. A backup can omit an already-started create.
3. Use the original checkout with unchanged helper files and chart program.
   Retain the original kubeconfig path and contents, context, namespace and release from
   `parameters.json`. Current credentials must still authorize the cleanup.

The command requires Python 3, Node.js matching the release checkout's
`package.json` engine range, `jq`, `kubectl` and `mktemp`. Kubernetes
access must permit reading and deleting the recorded Jobs, Secrets and
NetworkPolicies, plus listing Pods and reading any recorded child Pod. No OCC
service key or candidate image is required. Cleanup does not run Helm, migrate
the database, scale workloads, create Kubernetes resources or dispatch Agents.
Cleanup applies the [kubectl preference and credential checks](production-upgrade-command.md#run-the-image-upgrade)
before cluster access.

## Run cleanup against the original evidence

Replace the example paths and target values with the original run's inputs.
Run from the root of that checkout:

```bash
scripts/upgrade-production-images --cleanup-preflight \
  --kubeconfig /secure/occ/kubeconfig \
  --context '<original-context>' \
  --namespace openclaw-system \
  --release openclaw-enterprise \
  --evidence-dir /secure/occ/upgrade-evidence \
  --previous-process-settled \
  --evidence-unrestored
```

The last two flags attest that you completed the checks above. They do not stop
processes or detect a restored backup. Cleanup accepts only these target and
evidence arguments and the two attestations; do not add `--resume`,
`--preflight-only`, image, values or other upgrade arguments.

An exclusive process lock prevents overlapping use of the evidence directory.
The helper checks its recorded target and source bindings, every registered
preflight attempt, each creation plan, started markers and identity receipts
before accessing Kubernetes. Invalid evidence exits with code `2` without
attempting Kubernetes cleanup.

Each accepted invocation creates a fresh `preflight-cleanup.XXXXXXXX/` directory
under the original evidence directory for its observations and result. After a
successful result write, the final notice gives the path to
`preflight-cleanup-result.json` when stderr is writable. The command keeps original
receipts and earlier results unchanged.

Record the existing `preflight-cleanup.XXXXXXXX/` directories before running the
command and capture its exit status. If the notice is missing, compare the
directory names before and after this invocation. Interpret the result only when
you can match one new directory to the invocation's confirmed exit status. If
the match is uncertain, preserve the evidence and reconcile with the release owner.

| Result                                                                           | Meaning                                                                                  | Next action                                                                                                                     |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Exit `0` with a written result of `complete: true`                               | Every recorded resource requiring cleanup is confirmed absent, with no uncertain create. | Return to the [upgrade recovery procedure](production-upgrade-recovery.md).                                                     |
| Exit `1` with a successfully written result of `complete: false`                 | A create is uncertain or resource cleanup could not be confirmed.                        | Inspect `unknown` and any `preflight-cleanup.err` in this invocation's directory. Reconcile before proceeding.                  |
| Exit `2` with an input, lock or evidence validation error                        | The command stopped before Kubernetes cleanup.                                           | Resolve the reported validation error and confirm prior work is settled before retrying.                                        |
| Any nonzero exit with a missing or unconfirmed result, including exit `1` or `2` | Cleanup may have run. The result is unconfirmed.                                         | Preserve the original evidence and the invocation's observations. Reconcile which operations ran before retrying or proceeding. |
| Interrupted invocation                                                           | Cleanup has not been established.                                                        | Settle its processes and remote operations before any new attempt.                                                              |

A failed write can leave parseable JSON with `complete: true`. Do not use that
file as proof of cleanup.

`complete: true` covers only temporary preflight Kubernetes resources. It does
not remove `.upgrade-lock`, resume an upgrade, prove release health, establish
migration outcomes or roll back the database. The release owner must finish
[partial-upgrade recovery](production-upgrade-recovery.md).

An interrupted upgrade can retain a private temporary kubeconfig. Once the operation
and all helper children are settled and no resume is planned, inspect each
`kubeconfig-snapshot.*` receipt in the original evidence. Verify the recorded
path differs from the original kubeconfig, then retire that temporary copy as
credential material. Retain the receipt with the evidence; keep the original
kubeconfig.

## Understand an incomplete result

Before a create can start, the helper saves a complete attempt plan and registers
it in the root journal, then saves that slot's started marker. A planned slot
without a started marker needs no cleanup. A started create without a valid
acknowledgement remains uncertain, even when no object currently has that name.

The helper can clean acknowledged Jobs while another create is uncertain. It
retains the candidate Secret and NetworkPolicy whenever a Job create is uncertain
or Job/child cleanup is unconfirmed. Any uncertain create prevents a complete
result. It never adopts a live object's UID to replace a missing acknowledgement.

Acknowledgements record the original kind, name and UID. A valid final receipt
in a journaled run remains usable if the original publisher failed after
publishing it: cleanup validates the complete evidence set and syncs its facts
before sending deletes. This rule does not apply to older, unjournaled runs.

Jobs are deleted with foreground propagation and UID preconditions. Their owned
and recorded child Pods must disappear before dependencies are removed. A failed
DELETE is settled only by a successful absence check. Accepted deletion alone is
insufficient; finalizers can delay removal. Polling allows 30 seconds per Job or
dependency. Read failures or changed UIDs prevent success, and replacements remain
untouched.

After resolving a transient Kubernetes failure, rerun the same cleanup command
with the original evidence and both truthful attestations. Already-absent
resources converge through fresh checks. Do not rerun creates or edit a missing
acknowledgement into place.

## Reconcile unsupported or uncertain evidence

Contact the release owner when a run lacks the versioned journal, evidence was
restored, or identities are missing, malformed, conflicting or uncertain.
Labels and names can locate candidates; they do not authorize deletion. Startup
resources use `app.kubernetes.io/instance=<release>` and
`app.kubernetes.io/component=upgrade-preflight`; migration Jobs use
`app.kubernetes.io/component=initialization`. Inspect `preflight-<resource>-create.err` for create
failures. Preserve all records and reconcile accepted requests without repeating
them.

Manual deletion requires an API-enforced `DeleteOptions.preconditions.uid` for
the original kind, namespace and name. Reading then deleting by name cannot
prevent replacement. Foreground-delete owned Jobs and confirm their children
are gone before deleting dependencies. Missing Job acknowledgements require
reconciling possible consumers; labels alone do not prove ownership.

For old unjournaled runs, failed or uncertain identity publication requires
manual reconciliation even when a file exists. A current successful GET cannot
repair the missing history. Return to upgrade recovery only after the release
owner resolves these uncertainties.
