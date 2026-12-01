---
searchable: false
---

# Set up repository access for a team

**Deprecated legacy setup.** This procedure configures a separate Kubernetes worker Token Service and runs without an OpenShell Sandbox. It does not register a GitHub App Credential Client or deliver a Source through OpenShell Credential Proxy. For a new OpenShell Agent, follow [OpenShell Git push](openshell-git-push.md). For the separate prepared sender, start with [repository access](../repository-credentials.md#use-the-prepared-repository-sender).

Connect one team repository to an organization-owned GitHub App, then ask a
dedicated Codex Agent to push a branch and open a draft PR. Start with an
existing [Kubernetes installation](../deploy/production-installation.md), an OCC
Namespace, and a repository approved for this exercise.

Repository access is opt-in: Helm's `repositoryCredentials.enabled` defaults to
`false`, Installation `repository.nativeSender` is optional, and an Agent must request a
repository binding. Workflows without those settings need no GitHub App. This
does not exempt a platform upgrade from its shared database prerequisites; follow
the [upgrade operations guidance](../../reference/settings/operations.md).

This path uses the App installation's authority. Personal GitHub user delegation
is not implemented. This procedure uses Kubernetes Compute, dedicated Codex, compatible Harness
authentication, and no Sandbox Driver. The separate
worker Token Service holds the App key and GitHub tokens. OCC gives the Agent
gateway session credentials with a time limit and repository permissions. Do not put keys, tokens, or gateway bearers
in Agent configuration, images, examples, or logs.

## Register and install the GitHub App

A GitHub organization owner or authorized App manager prepares the App; an OCC
administrator configures the platform and Namespace policy, creates each Agent,
and [grants team members access](../topics/iam.md#let-a-person-run-an-existing-agent)
to deploy and operate it. GitHub App installation does not grant a person OCC
access.

1. In the organization's **Settings → Developer settings → GitHub Apps**, create
   an App with a descriptive team name and your team's homepage. For an App used
   only by this organization, select **Only on this account**. Leave user OAuth
   authorization and device flow unused. This integration needs no webhook
   receiver: deselect webhook **Active**. Follow GitHub's
   [registration procedure](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app).
2. For this draft workflow, grant repository **Contents** and **Pull requests**
   read/write access and **Metadata** read access. Select `git-and-draft-pr`, one
   exact writable ref, and the intended base in the registry. Do not add issue
   management or a ruleset bypass for this workflow.
3. [Install the App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app)
   on the organization and select **Only select repositories**, including the
   intended repository. For an existing installation, have its administrator
   [approve changed permissions](https://docs.github.com/en/apps/maintaining-github-apps/modifying-a-github-app-registration#changing-the-permissions-of-a-github-app)
   before testing. Repository rules and branch protection still apply; do not
   grant a ruleset bypass for this exercise.
4. Record the numeric **App ID** from App settings, installation ID from its
   installation settings URL, and repository ID. Do not substitute the App client
   ID. In the administrator's already-authenticated workstation shell, obtain
   repository metadata without exposing credentials:

   ```sh
   gh api repos/example/project --jq '{repositoryId: (.id | tostring), repository: .full_name}'
   ```

5. [Generate an App private key](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps).
   Transfer the downloaded PEM through your approved secret-management process
   to the worker Token Service's protected input. Keep it out of the Agent, API,
   native sender, source tree, shell arguments, and diagnostic output.

`example/project`, the numeric IDs in the examples, and `agent@example.invalid`
are hypothetical placeholders. Replace them before contacting GitHub.

## Configure the platform

Run from the OCE checkout. Copy these nonsecret examples into the protected
operator directory used by the [installation procedure](installation.md):

```sh
install -d -m 700 /secure/occ/repositories
install -m 600 deploy/examples/repository-credentials/registry.json \
  /secure/occ/repositories/registry.json
install -m 600 deploy/examples/repository-credentials/service-config.json \
  /secure/occ/repositories/config.json
```

Edit `registry.json`: replace the three GitHub IDs, canonical `owner/repository`,
and `replace-with-occ-namespace-id` with the server-assigned ID from
`occ namespace list`. Keep `application` as the Agent-facing repository reference.
The sample allows `git-write` on one exact branch ref for that Namespace and sets a 24-hour
maximum. For this draft workflow, change `transport` to `git-and-draft-pr`,
set `pullRequestBase: main`, and authorize `refs/heads/agent-repository-check`.

Merge the [Installation fragment](../../../deploy/examples/repository-credentials/installation.fragment.yaml)
into the existing Installation YAML. Preserve the existing Backend list and
Driver settings, including Compute images and network rules: the fragment is not
a complete Installation. Its Backend ID, registry Backend ID, and service
`backend.backendId` must all be `repository-backend`. The repository policy ID must
match its Backend member. Adjust the release label `oce` if your release differs.

The [service config](../../../deploy/examples/repository-credentials/service-config.json)
is a Kubernetes projection input. The sidecar supplies protected
registry, and TLS paths; this file alone is not a standalone-service config.
Follow [installation](installation.md) to provision the immutable registry
ConfigMap, worker-only App-key and custody Secrets, and separate service-config, TLS, and public-CA Secrets, then
set the documented `repositoryCredentials` Helm values. Build from the intended
source and select immutable controller, credential-service, and full Agent runtime
images. Use one worker/service owner with `Recreate`.

Before applying the release, verify these network inputs:

- The certificate SAN covers the configured internal Service hostname; the
  separate public CA is trusted by the Agent. Clients use HTTPS 443; the Service
  forwards to worker-sidecar port 8443.
- Cluster DNS works from both the worker and Agent Pods. Match Helm's `dns`
  selectors and Compute's DNS settings to your actual resolver. Preserve UDP/TCP
  DNS access required by your cluster networking.
- The chart gives the API and worker unrestricted control-plane egress. Verify
  worker DNS, routing, and verified HTTPS access to `github.com` and
  `api.github.com`. Agent and supervisor access remains separately scoped.
- The private repository broker admits approved Agent workloads and rejects
  unrelated workloads and external clients. A Service name alone provides no
  isolation; worker and sidecar share a Pod's network namespace.

Render and apply through the existing [installation commands](installation.md#install-and-verify).
Check the mounts and tenant RoleBindings there before admitting an Agent.

## Run the team workflow

Follow [Agent creation and deployment](../repository-credentials.md#create-and-deploy-an-agent)
to prepare model access, native command tools, and the Agent-principal Secret
grant. Its create request includes:

```json
{
  "repositoryAccess": {
    "defaultProfile": "git-write",
    "repositories": [{ "repositoryRef": "application" }]
  }
}
```

This is a fragment of the Agent request, not a complete request or a model
credential. Wait for OCC to select the requested version, then send the
Agent a normal task through the [TUI procedure](../repository-credentials.md#ask-the-agent-to-work-in-the-repository).
Ask it to use a fresh approved branch and repository-local author identity:

```sh
git clone https://github.com/example/project.git
cd project
git fetch origin
git switch -c agent-repository-check
git config user.name "Repository Agent"
git config user.email "agent@example.invalid"
# Make the agreed change, then stage and commit it.
git add repository-access-check.md
git commit -m "Verify team repository access"
git push origin HEAD:refs/heads/agent-repository-check
oce-github pr-create --base main --head agent-repository-check \
  --draft --title "Repository access check" --body "Verify the team Agent workflow."
```

The head and base must match the approved registry policy. If the branch already
exists, stop and review the task before changing that approval. Native Git and
the draft helper select the admitted binding. The
Agent does not run `gh auth login`, receive a PAT, or open a session manually.

## Verify, troubleshoot, and finish

Have a human inspect the remote branch's commit and draft PR. Record the source
commit, immutable images, Agent IDs, Agent revision IDs, commit SHA, and PR URL without
credentials. A ready Pod or valid configuration does not prove this workflow;
repeat the installed check after changing controller/runtime images.

| Symptom                                            | First check and recovery                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Admission rejected                                 | Compare the actual OCC Namespace ID, repository reference, selected profile, Backend IDs, and immutable registry across API, worker, and service.                                                                                                                                                                              |
| TLS error or connection timeout                    | Check DNS, certificate SAN/public CA, Service 443 → 8443, and effective DNS/HTTPS NetworkPolicies. Keep certificate verification enabled.                                                                                                                                                                                      |
| Git `503` or draft `409`, logs `upstreamConnect`   | The worker could not connect to GitHub. Check the reported address, DNS, route, and TLS trust ([details](../../reference/repository-credentials/prepared-native-git.md#read-broker-refusals)).                                                                                                                                 |
| GitHub access denied                               | Check repository selection, approved App permissions, numeric repository identity, repository rules and the selected access level. For this PR workflow, use Contributor with issue management off (`git-write`); in the Console choose **Contributor**, open **Customize access**, and turn off **Create and manage issues**. |
| Push or PR response uncertain                      | Inspect GitHub's branch/PR state before retrying; do not blindly repeat a possible write.                                                                                                                                                                                                                                      |
| Git unavailable after restart, or deadline reached | After a normal restart the worker replaces sessions within about 30 seconds ([details](installation.md#install-and-verify)). Otherwise inspect retained cleanup obligations, then explicitly deploy a new authorized version; it does not settle earlier cleanup or replay operations.                                         |

When finished, stop the Agent through its normal lifecycle. Confirm runtime
retirement and [credential cleanup](../../reference/repository-credentials.md#sessions-and-closure);
`CLOSED` is not proof of completed revocation. Close the exercise PR and remove
only its temporary branch through your team's GitHub workflow. Keep the shared
App and platform Secrets while other Agents depend on them. For permanent
offboarding, retire affected Agents, resolve cleanup, and then remove the
repository from the App installation and publish a new immutable registry policy.

## Fix an App key the worker refuses

The worker reads and parses the mounted key at startup. A key that cannot sign stops it
with `PREPARED_GITHUB_APP_KEY_INVALID` and a `reason`: `app_key_unreadable` (missing,
empty, over 32 KiB, or open to group write or other users), `app_key_unparsable` (a
public key, certificate or passphrase-protected key) or `app_key_unsupported` (not
RSA of 2048 to 8192 bits). The log never includes key bytes. The worker restarts until
the Secret holds a usable key; put one there as in the next section. A key that goes
bad while the worker runs is read at the next preparation, which logs `worker.error`
with the same code and `reason`; the worker keeps running and retries every 5 seconds.

## Rotate the App key

The worker reads the mounted key again at each preparation pass. When the key
changes, the worker retires the current token of every running Agent version
and asks GitHub for a new token signed with the new key. This happens about a
minute after the Secret changes, before GitHub has accepted the new key. If
GitHub rejects it, every running Agent loses Git access, and restoring the old
key does not give it back: each Agent needs a new deployment, as in the next
section. A key the worker cannot read or parse is different: issued tokens stay
usable until they expire, at most one hour (see the previous section).

Rotate in this order:

1. In the GitHub App settings, generate a new private key. Keep the old key;
   GitHub accepts both until you delete one.
2. Check that the new file is that key. Compare the output of
   `openssl rsa -in new-key.pem -pubout -outform DER | openssl sha256 -binary | openssl base64`
   with the SHA-256 fingerprint that the App settings show for the new key.
3. Put the new key in `private-key.pem` of the Secret selected by
   `repositoryCredentials.appKeySecretName`, using the protected-input procedure in
   [installation](installation.md#prepare-the-registry-and-protected-inputs).
4. After about two minutes, check that the worker logged no
   `PREPARED_GITHUB_RECOVERY_REQUIRED` and that a running Agent can fetch.
5. Delete the old key in the GitHub App settings. If the worker still signs with
   a deleted key, GitHub refuses its next token renewal and each Agent needs a
   new deployment.

## Replace a rejected App key

Check the worker's `PREPARED_GITHUB_RECOVERY_REQUIRED` reason (`quarantined`, then
`blocked`) for the affected revision and repository. That version has no usable
Git token and the worker does not retry it. An active Agent or a working model
reply does not prove Git access. On the native broker route, a new deployment
fails with `REPOSITORY_GIT_TOKEN_QUARANTINED`. A new Agent then stops until a
deployment succeeds; an Agent that ran an earlier version keeps the failed
version running without Git. If the worker cannot read the key, the deployment
fails at its convergence deadline instead, with `REPOSITORY_GIT_TOKEN_PENDING`
for an Agent that ran an earlier version. On the OpenShell route, it can
wait at `REPOSITORY_GIT_MATERIAL_PENDING` and fail at its convergence deadline.

Put a key GitHub accepts in `private-key.pem` of the Secret selected by
`repositoryCredentials.appKeySecretName`, using the protected-input procedure in
[installation](installation.md#prepare-the-registry-and-protected-inputs).
Keep it worker-only. Wait about two minutes for the mounted Secret to update: a
version deployed before then can still be signed with the rejected key and fail
again. Then deploy a new revision of each affected Agent and verify a fresh fetch. The worker re-reads the
key; restoring it alone does not reopen a quarantined preparation. The new revision
gets material at once when GitHub refused the old attempt. If GitHub's answer was
lost, it waits until no token from that attempt can be valid, 72 minutes after the
attempt began. Preserve
unresolved retirement with its original owner; see
[Token Service lifecycle](../../reference/repository-credentials.md#token-service-lifecycle).
