# Verify Actions downloads through real Agents

**[Managed GitHub delivery is unavailable](../reference/drivers/credential-proxy.md#limits).**
Neither bundled pair currently satisfies this lane's prerequisites.

Run the [`sandbox-github-actions` lane](../../scripts/ci/test-suites/sandbox-github-actions.json)
against two disposable, idle, dedicated Codex Agents: OpenShell and stock Strands
Box. Each model turn downloads a job log and artifact through its existing OCE
managed GitHub credential. The runner compares the actual files with references
obtained independently from GitHub. A live provider can charge for the turns.

## Prepare the installations and references

Both Agents need a successful deployment, HTTP chat enabled, a managed model
Source, and eligible [Repository Access](../reference/repository-credentials.md)
with Actions read permission. Enable [download grants](../reference/repository-credentials/access-levels.md#github-actions-download-egress)
on both Drivers before deployment.

Use a completed job and an unexpired artifact in an authorized repository.
Download the raw job log and artifact ZIP outside the Agents. Record each byte
count and SHA-256 digest, then record the same values for one ZIP entry. Keep
these references outside prompts and Agent workspaces. Do not inject observer
credentials or pre-signed download URLs into either Agent.

The runner needs Node.js 24, `kubectl`, Python 3, and existing operator permission
to read the selected Pods and run `kubectl exec` in their trusted outer
containers. This access reads files only; it does not make download requests.
Select disposable loopback k3d clusters and preserve the default kubeconfig.

## Configure the private input file

Set `OCC_TEST_SANDBOX_ACTIONS_INPUT_FILE` to an absolute, mode-`0600` JSON file.
Use these fields:

| Field                                    | Value                                                         |
| ---------------------------------------- | ------------------------------------------------------------- |
| `repository`                             | Lowercase `owner/repo`.                                       |
| `runId`, `jobId`, `artifactId`           | Positive decimal strings for the reference downloads.         |
| `artifactEntry`                          | One relative ZIP entry name, without `..` segments.           |
| `expected.log`                           | `{ "bytes": <count>, "sha256": "<digest>" }` for the raw log. |
| `expected.archive`                       | The same shape for the complete artifact ZIP.                 |
| `expected.entry`                         | The same shape for the selected uncompressed entry.           |
| `agents.openshell`, `agents.strands-box` | Prepared Agent inputs described below.                        |

Each Agent input contains:

| Field                                  | Value                                                                                                              |
| -------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `apiOrigin`                            | Numeric loopback HTTP origin of its OCE API.                                                                       |
| `serviceKeyFile`                       | Absolute path to a plain service key or CLI JSON response. The caller needs exact Agent read and chat permissions. |
| `namespaceId`, `agentId`, `revisionId` | The selected OCE identifiers.                                                                                      |
| `kubeconfig`, `context`                | Absolute kubeconfig path and explicit `k3d-*` context.                                                             |
| `kubernetesNamespace`, `pod`           | The selected Harness Pod and namespace: OpenShell-owned for OpenShell, OCE-managed for Box.                        |
| `container`, `workspacePath`           | OpenShell: `agent`, `/sandbox/oce/workspace`. Box: `box-workload`, `/home/node/workspace`.                         |

Reference files and the selected uncompressed entry must each be at most 8 MiB.
The test sends no service key, cluster credential or expected digest to an Agent.

### Find a failed job from a pull request

By default, each Agent receives the run and job IDs. To test discovery, use
Agents that also have pull request read access. Add an optional `pullRequest`
object to the private input. Set `number`, `workflowId` and `attempt` to positive
decimal strings and `headSha` to the 40 lowercase hexadecimal digits of the
pull request head commit. Obtain these values and the top-level `runId` and
`jobId` independently from GitHub.

Select a commit with at most 100 runs and an attempt with at most 100 jobs.
Exactly one `pull_request` run must match the pull request and workflow. It
must have finished with `failure` and have exactly one `failure` or `timed_out`
job in the current attempt. Incomplete pages and duplicate IDs fail the test.

The command includes the repository, pull request number, workflow ID and
artifact ID. In the same turn, each Agent finds the head commit, run, attempt
and job, downloads the files, then reads the head and searches for runs again.
The test rejects a changed selection and checks the discovered values against
the private references. The artifact remains a separate download by ID.

## Run and interpret the proof

From the repository root:

```sh
OCC_TEST_SANDBOX_ACTIONS_INPUT_FILE=/absolute/private/actions-input.json \
  node scripts/ci/run-tests.ts run sandbox-github-actions --lifecycle complete
```

Both cases must pass without skips. The exclusive QA scenario
`sandbox-github-actions` selects the same cases with
`OCC_TEST_QA_INSTALLATION=kubernetes` and `OCC_TEST_QA_PRESET=Codex`.
This manually prepared lane has no hosted workflow; ordinary CI cannot replace
its runtime proof.

Each Agent uses the shipped `gh api` with its managed placeholder to read run
metadata, list artifacts, and download the selected log and ZIP. GitHub
redirects stay inside that client: the test does not capture or print response
headers or signed URLs. For the two raw downloads, `--allow-escape-sequences`
preserves log control characters and ZIP bytes while stdout is redirected to
private files; those bytes never go to the terminal or model response. A fresh
private workspace directory prevents reuse of
previous output. The observer checks the Pod and Agent revision before and after,
reads the downloaded bytes, and extracts only the selected ZIP entry in memory.
Expected digests come from the runner, not the model's response.

Managed OpenShell keeps Agent labels across revisions. OCC's Harness status
verifies the native revision and loaded policy; the observer also checks the
Pod's native Sandbox owner UID and supplier identity. Box retains its revision
Pod-label check. Both cases refuse a changed Pod UID.

The test removes its output directory and preserves the supplied Agents and
installations. If identity changes, it refuses cleanup on the replacement Pod;
inspect the original task directory before removing the fixture. Retire Sources
and credentials through OCE before deleting either disposable installation.

An HTTP refusal, incomplete marker, missing file, or digest mismatch fails the
case. Keep response bodies and stderr private during diagnosis. A model reply
alone is not proof of a successful download. The suite verifies the two selected
real downloads; focused policy tests cover other methods, destinations and
credential-isolation boundaries.
