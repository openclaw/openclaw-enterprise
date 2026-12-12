# Repository access across worker replacement

Before a controller-only upgrade, run
`occ --output json installation deployment-inventory` against the installed
API. If any Agent has `deploymentInProgress` set to `true`, wait for pending
deployments to finish and run the command again.

In the complete inventory, check `repositoryWorkerRestart` for each active
Agent with `desiredRuntimeState` set to `running` and an `activeRevisionId`.
The candidate controller cannot assess its own upgrade.

| Result                     | Meaning                                                                                             | Passes this check |
| -------------------------- | --------------------------------------------------------------------------------------------------- | ----------------- |
| `not-applicable`           | Repository access has no dependency on the original worker.                                         | Yes               |
| `reverification-supported` | The replacement can verify the saved evidence. It must still check the execution and its authority. | Yes               |
| `original-worker-required` | Repository access depends on the original worker.                                                   | No                |
| `unknown`                  | The API could not establish whether repository access depends on the original worker.               | No                |

A missing or unrecognized value also blocks retention. An older API can omit
the field even for an Agent without Git access. The helper reports a missing
value as `assessment-unavailable`. If a complete inventory shows
no revisions to retain, skip this check. Resolve a failed or denied inventory
read before proceeding.

If retention fails, stop and settle the affected Agents during authorized
downtime or plan [revision replacement](../../guides/deploy/production-upgrade.md#upgrade-agent-runtimes).
Keep the dispatch journal for replacement. The [upgrade helper](../../guides/deploy/production-upgrade.md#prepare-the-release)
also checks the saved Harness settings. Keep other deployments paused. The
helper checks the inventory again before stopping writers. Prepare again if
the inventory changes.

## What current Drivers report

The bundled Drivers yield only `not-applicable` or `unknown`. Kubernetes
Compute assesses the saved revision directly. Protected execution or any saved
`egressPlan` gives `unknown`. Otherwise, Kubernetes must confirm Namespace
ownership and one of the following conditions to report `not-applicable`.

- The revision has no `repositoryCredentials`.
- The revision uses staged, Source-backed Git. Its saved execution settings
  pass validation and match the selected OpenShell Sandbox, credential
  delivery registration and Credential Proxy.

Other repository delivery modes, including broker delivery and Strands Box,
give `unknown`. The assessment leaves credentials and execution unchanged.
Check Git access and [token renewal](../../guides/repository-credentials/openshell-git-renewal.md)
separately. With OCC custody, scheduled renewal needs the API. If the token
expires during the interruption, Git can fail until delivery succeeds.

## How the API checks the fleet

You need `administer` on the Installation and `read` on each Namespace and
Agent. For each eligible revision, you also need Agent `deploy` and Agent
revision `read`. The upgrade guide lists the other permissions.

The API gives the selected Compute Driver ten seconds across all assessments
outside the State transaction. A missing Compute assessment method, a
mismatched Compute Driver, an unreadable revision snapshot, a failed
observation or a timeout yields `unknown` for the affected revision.
Database or authorization failures can fail the whole read. The API reads
the inventory again and rechecks permissions. If the inventory or Driver
selection differs, the API rejects the read. Run the command again.
