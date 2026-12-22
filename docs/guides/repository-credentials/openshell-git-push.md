---
tags: [human_verified]
# Backfilled from the verification tag recorded in e22f558c0.
last_verified: "2026-11-02"
---

# Push a Git branch from an OpenShell Agent

Use the Source-backed Git path to push an empty commit from a dedicated Codex
Agent to an approved test repository. TokenService holds the GitHub App signing
key and installation token. OpenShell Credential Proxy injects the token for
requests allowed by the Agent revision's repository policy.

An [isolated run](https://github.com/openclaw/openclaw-enterprise/pull/7224)
at `a009380c` with OCC custody verified write access, denied a push from a
read-only Agent using the same Source, and removed the test branch. A live push
with OpenShell custody remains unverified.

## Before you start

- Use matching controller, runtime, CLI, and Helm artifacts. For OCC custody,
  [configure managed credential delivery](../integrations/drivers.md#configure-managed-credential-delivery).
  For OpenShell custody, follow the
  [Workspace setup](../../reference/credential-sources/openshell.md#configure-the-installation)
  and keep OpenShell selected as TokenService. OCC registers the Sandbox's
  paired Credential Proxy with either custody option.
- Use a dedicated Codex Agent draft in a ready Namespace. Set up the
  [managed model Source](../deploy/deploy-first-agent.md#1-select-or-register-the-model-credential)
  before deploying. Save the Client and repository selections in the Agent draft.
- Use an approved test repository with an initial commit. Install a GitHub App
  with **Contents write** and **Metadata read** on that repository. Keep its
  numeric App ID and PEM signing key for registration.
- Use an Installation administrator for setup. In the operator shell, check
  `gh auth status` with a GitHub account approved to read the test repository.

<a id="1-enroll-one-repository-in-the-installation"></a>

## 1. Configure Source-backed repository access

For Console setup, [configure the GitHub Backend](../../reference/backends.md#github-repository-credentials)
without a registry. [Register the App and assign repositories](../repository-credentials.md#register-the-app).
With OpenShell custody, review the [Gateway reveal setting](../../reference/credential-sources/openshell.md#github-app-custody)
first. After assigning access, continue with [the Agent](#2-grant-the-agent-access-and-deploy).

### Use a configured registry

If you keep repository policy in a file, select the GitHub Backend with `repository.id` and
`repository.configuration.sessionDurationSeconds`. Set `appId` and
`githubInstallationId` once in the registry. They apply to all its repositories.
In Helm, set `repositoryCredentials.registryConfigMapName` to the registry
ConfigMap. Set the Backend's `registryPath` to
`/etc/openclaw/repository-registry/registry.json`.

You can configure repositories now or register the key first. To start without
repository access, set `"repositories": []` and omit `installationAccess`.
Start the API and Worker with the same registry.

### Register the configured Client

As Installation administrator, open **Credentials → Credential clients → Register
client**. Select **GitHub App** and choose the Agent's Namespace. With OCC custody
you can also choose **Installation-wide**. Check the App ID and installation
token URL from the registry, then select the PEM signing key. TokenService
verifies the key and saves the approved URL on the Client.

Use **Rotate GitHub App key** to replace the key for the same App and installation.
Rotation preserves the allowed URLs. If the App or installation changes, or if
the Client lacks the configured token URL, register a new Client. Select it on
each affected Agent and redeploy before the current tokens expire. OCC never
adds a token URL to an existing Client. Saving or deploying an Agent with such a
Client returns `409 RESOURCE_CONFLICT` saying to register the Client again.

For API registration, read `meta.githubAppRegistration` from
`GET /credential-clients`. Send its `appId` and, optionally, its `tokenUrl`
as `expectedTokenUrl` on `POST /credential-clients`. The Console sends both.
OCC rejects a mismatch before verifying or storing the key.

### Configure the repository in the registry

With OpenShell custody, set `repository` to
`OWNER/REPO` and `repositoryId` to the numeric ID as a string in the approved
registry. Run `gh api repos/OWNER/REPO --jq .id` to find it. OCC custody also
supports short names. Grant the Namespace access. In the
Namespace entry, use `github-repository` with `nativeGit: "v1"`, `contents: write`,
and `metadata: read`. Set `access: write` in the
[Installation ceiling](../../reference/repository-credentials/access-levels.md#tokenservice-registry-example).

If you changed the registry or ceiling, restart the API and Worker to load the settings.
You can keep the same Client.

### Check network access for either setup

Keep the generated [public Git read rule](../../reference/repository-credentials/public-git-reads.md)
if enabled. Remove overlapping operator rules, such as an unrestricted grant
for `/usr/bin/git` on `github.com:443`. OCC rejects deployments where it cannot
enforce the Agent's repository policy.

<a id="2-bind-the-agent-and-deploy-once"></a>

## 2. Grant the Agent access and deploy

Before you select **Read/write Git**, check whether this grant also lets the
Agent [open pull requests](../../reference/repository-credentials/access-levels.md#pull-request-creation).

1. In the Agent draft's **Repositories** settings, choose the registered
   Client and approved test repository. Select **Read/write Git**. Selecting
   or changing the Client requires Installation administration.
2. Select the Agent's model Source and save. If the Agent is running, stop it and
   wait until it has no active revision. Deploy the saved draft. The deployer
   needs permission to use a matching Git Source or create one in the Namespace.
3. Wait for deployment to succeed and confirm that the Agent's `activeRevisionId`
   matches the deployed Agent revision. Send a model request through the running
   Agent and verify the reply before running Git.

<a id="3-push-the-first-empty-commit-through-openclaw"></a>

## 3. Push an empty commit

In the Agent's Control UI, ask it to run this block with the native shell in
its workspace. Open the Git tool output to see the result. Replace `example/project` with the approved GitHub owner and repository. Choose
a new branch name allowed by the repository's branch rules. The managed request
path supplies authentication. Check the [Git identity](../../reference/repository-credentials.md#git-commit-identity)
against the expected App bot before committing.

```sh
set -eu
export GIT_TERMINAL_PROMPT=0
repo=example/project
branch=oce-credential-check-UNIQUE-SUFFIX

git clone --no-tags "https://github.com/$repo.git" "$branch"
cd "$branch"
existing=$(git ls-remote --refs origin "refs/heads/$branch")
test -z "$existing"
git switch -c "$branch"
git var GIT_AUTHOR_IDENT
git var GIT_COMMITTER_IDENT
git commit --allow-empty -m 'Verify OpenShell Git access'
git push origin "HEAD:refs/heads/$branch"
git rev-parse HEAD
```

Record the commit SHA from successful native tool output. If the push outcome
is uncertain, inspect the remote ref before taking another action.

For a review branch with changes, you can also create a pull request from the
Agent. The GitHub App and Namespace registration need `pull_requests: write`.
The Agent needs Write on the target and at least Read on every repository
covered by the Source. Save the title, head, and base in `pull.json`, then use
the admitted target and confirm the returned pull request number.

```sh
/usr/local/bin/gh api --hostname github.com --method POST "repos/$repo/pulls" --input pull.json
```

The managed Codex environment supplies the binding placeholder.

## 4. Verify the remote ref

In the operator shell, use the same repository and branch and set `expected_sha`
to the commit reported by the Agent. These checks confirm that GitHub received
the expected empty commit.

```bash
repo=example/project
branch=oce-credential-check-UNIQUE-SUFFIX
expected_sha=REPLACE_WITH_COMMIT_SHA

remote_sha=$(gh api "repos/$repo/git/ref/heads/$branch" --jq '.object.sha')
changed_files=$(gh api "repos/$repo/commits/$expected_sha" --jq '.files | length')
test "$remote_sha" = "$expected_sha" &&
  test "$changed_files" -eq 0 &&
  printf 'Verified empty commit %s on %s\n' "$expected_sha" "$branch"
```

<a id="5-restore-read-only-access"></a>

## 5. Remove test write access

Remove the disposable test branch through GitHub after checking that it still
points to your test commit. Then stop the Agent and wait for it to have no
active revision. To retain read access,
change the repository setting to **Read-only Git**, save the draft, and deploy
again. To remove managed repository access, clear the selection and save the
draft. Before you deploy again, review [public Git reads](../../reference/repository-credentials/public-git-reads.md)
and other network rules if the Agent must also lose access to public repositories.

If an operator has prepared a development workspace, [use the Agent to check
code changes](../topics/repository-development.md).
