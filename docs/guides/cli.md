# Set up the OCC CLI

<a id="occ-cli"></a>

Use `occ` to manage OpenClaw Control Plane (OCC) resources from a terminal. Commands
that access the OCC API need your Installation's endpoint and a protected
service-key response file. To inspect an initialization Job without the OCC API,
see [Resume an installation in progress](deploy/production-handoff.md#resume-an-installation-in-progress).
For all commands and flags, see the [CLI command reference](../reference/cli.md).
To deploy through the browser, see [Create and deploy Agents in the console](../reference/console/create-and-deploy.md).

## Check a Gateway backup

On the archive host, use a trusted `openclaw` CLI and keep the backup private:
it may contain credentials. Create a full SQLite-only backup with
`openclaw backup create --verify`, without `--only-config`. Import requires a
recognized release, no symlinks, a verified SQLite inventory and explicit
`postgresSnapshots: []`. It refuses local-companion checkpoints, mixed backups and legacy
manifests missing `postgresSnapshots`, even if `openclaw backup verify` succeeds.

Select a ready Namespace. Use an Installation-scoped key with Installation and
Namespace read access:

```sh
occ agent import --check --archive "$ARCHIVE" --output json
```

Use a regular gzip file: at most 1 GiB compressed, 4 GiB expanded and 16,384
tar entries, including directories and unlisted entries. The manifest and verifier
report must each fit in 1 MiB. Allow private temporary space for the copy and expanded
snapshots; a relative `TMPDIR` starts in the current directory. Check for leftovers
after interruption. Increase `--timeout-seconds` for large backups.

Success confirms local verification and Dedicated OpenClaw provisioning support,
not image compatibility: `versionMatch: unchecked`, `imported: false`. The check
does not upload data or inspect all settings.
If the Sandbox is unavailable, restore it and check `occ installation get`.
For other refusals, see [destination checks](../flows/gateway-import.md#1-check-the-destination).

### Review workspace files locally

No OCC connection, key or Namespace is needed. Use a Linux or macOS backup with one main Agent, the default `.openclaw/workspace` and JSON configuration without includes. For the default main Agent, `agents.entries` can be absent or empty.

```sh
occ agent import --review-workspace --archive "$ARCHIVE" --output json
```

Review filenames, SHA-256 digests and proposed `imported/` destinations privately. Inspect contents locally for secrets. Nothing is selected, activated or restored; `omittedFiles` counts other exclusions. The [workspace review limits](../flows/gateway-import.md#4-review-captured-workspace-files) do not limit upload or local instruction activation.

### Preview Agent settings

With Namespace read and Agent create access (not Installation read), send OCC
the proposed draft, not the archive:

```sh
occ agent import --preview-settings --archive "$ARCHIVE" \
  --name "$NAME" --model openai/gpt-5.1 --output json
```

Use a full Linux or macOS backup with an implicit main or one native
`agents.entries` key normalized to `main`. For legacy `agents.list`, normalize a
copy and recapture. Each JSON configuration file must fit in 1 MiB. Relative
`$include` files must be archived inside the source configuration directory;
missing files never come from the host. Later includes override earlier ones,
then sibling settings override the result. Arrays concatenate. For JSON5, ambiguous references or
[include limits](../flows/gateway-import.md#3-validate-an-unsaved-agent), consolidate to JSON and recapture.

The draft uses your model, the native OpenClaw Harness and the standard OpenAI
Responses endpoint. Check `unresolved` aliases or profiles locally. Each `main`
setting for thinking or verbosity overrides its own default. Fallbacks alone do
not override the primary model. The report names replaced routing scopes,
directories and listener settings without exposing source paths or values.
Archived credentials, endpoints and plugins do not transfer. Check unlisted
settings locally.

Add `--source-id "$SOURCE_ID"` to check Source readiness and operate access in
this Namespace. `sourceAccessChecked` records this check, not model compatibility.
Preview does not save the draft, reserve the name or prove deployment.

### Prepare one OpenAI Credential Source

Both commands require Installation and Namespace read access, a ready Namespace,
Dedicated Proxy model delivery and the OpenAI preset. Specify `--url` and
`--namespace`; use HTTPS or a development loopback IP.

To enroll on Linux or macOS, use Source create access, a **fresh OpenAI project
key** and a new receipt in a private directory. Windows refuses enrollment before
key entry or receipt creation.

```sh
occ --url "$OCC_URL" --namespace "$NAMESPACE_ID" agent import --archive "$ARCHIVE" \
  --enroll-openai "Gateway model" --enrollment-receipt ./gateway-model.jsonl
```

Check the destination. Entering the key **does not send it**. Type the displayed
`ENROLL` phrase with its one-time code to authorize transfer. Both inputs stay
hidden. Blank or incorrect confirmation or Ctrl-C cancels without a receipt or
Source. The CLI rejects control characters without editing or trimming the key.

Keep the metadata-only receipt. If stdout fails after creation, use the Source ID
from stderr; **do not repeat enrollment**. Follow denial instructions. If custody
is unknown, list Sources without retrying. If none matches in the Namespace,
ask the TokenService operator to reconcile custody.

With Source read access, check an existing ready static OpenAI Source without
changing it. Windows permits this read-only mode:

```sh
occ --url "$OCC_URL" --namespace "$NAMESPACE_ID" agent import --archive "$ARCHIVE" \
  --openai-source "$SOURCE_ID"
```

Neither command tests the key against OpenAI. Use [settings preview](#preview-agent-settings)
to check operate access.

### Request a protected Gateway preview

Preparation never uploads. Transfer, Apply and resume require Linux or macOS and explicit OCC origin and Namespace. Use a private terminal and ready static OpenAI Source:

```sh
occ --url "$OCC_URL" --namespace "$NAMESPACE_ID" agent import --archive "$ARCHIVE" \
  --name "$NAME" --model "$MODEL" --source-id "$SOURCE_ID"
```

Check the destination, Source and SHA-256. Type `UPLOAD` and its code to send the **entire backup, including secrets**. Preview creates no Agent. Do not bypass a missing route or stock Compute refusal.

- Upload limit (HTTP 413): check the configured limit with the destination operator. Keep the full verified backup intact.
- Cleanup failed after confirmation: inspect the private temporary directory and displayed GET route. Do not reupload.

Use `--apply PREVIEW_ID --receipt NEW_FILE` at that destination. Review ends at preview expiry, not HTTP timeout. Use `--development` only for development provisioning. Review history omissions and files; Enter omits. To activate, supply the matching `--archive`, read the quoted instructions and type each file’s fresh `ACTIVATE` phrase. Confirm with `APPLY` and its code.

Keep the private provisioning receipt. Uncertain reply: use `--resume FILE` with
the original destination and key, not a new Apply. If work or stdout fails after
confirmation, inspect stderr’s GET route as the initiating actor on the original
origin. Replay does not restart failed work.
See [receipt handling](../flows/gateway-import.md#6-consent-to-preview-apply-or-resume).

## Install the CLI and start a local stack

`install.sh` installs a SHA-256-verified `occ` release binary along with pinned
`kubectl`, `k3d`, and `helm`, then launches `occ dev up`. You can run it
standalone from any directory without cloning the repository, or from inside a
trusted OCE source checkout. For standalone startup with embedded defaults, pick
a coordinated **Release OCE** tag (published with matching controller/runtime
image digests and OCI Helm chart), not a CLI-only **Release OCC CLI** tag. Run
`occ version -o json` to inspect an installed binary's embedded controller/runtime
image and chart metadata. To run standalone with a CLI-only release or source
build, set explicit image and chart overrides (`OCC_DEVELOPMENT_CONTROLLER_IMAGE`,
`OCC_KUBERNETES_RUNTIME_IMAGE`, and `OCC_DEVELOPMENT_CHART_REF`) as described in
[Standalone mode](../reference/cli/local-development.md#standalone-mode-no-checkout).

Standalone startup needs only Docker (or rootful Podman) and the `kubectl`,
`k3d`, and `helm` binaries that `install.sh` installs; see
[container engine setup](deploy/local-kubernetes-development.md#start-the-profile)
for Docker or rootful Podman configuration (including native Linux Podman
rootful startup and cleanup commands, keeping the system `PATH` in `sudo env`).
The source-tool prerequisites (`Git`, `Go`, and `Node.js`) in
[local requirements](quickstart.md#requirements) apply only to checkout-based
startup and source builds.

For Docker or a rootful Podman machine, start the engine as usual. If both are
installed and you want Podman, run `export OCC_DEVELOPMENT_CONTAINER_ENGINE=podman`.
Replace `vX.Y.Z` with a coordinated Release OCE tag (or any release tag inside a
checkout or with `--no-start`) and run the installer (or `./install.sh` from a
source checkout):

```bash
bash /path/to/install.sh --version vX.Y.Z --bin-dir "$HOME/.local/bin"
```

This installer verifies all downloads before it replaces any binaries. It
prepares `kubectl`, `k3d`, and `helm`, replaces `occ` last, then runs
`occ dev up` (passing `--open` when supported unless `--no-open` is set).

The installer replaces one file at a time. An interruption can leave a mix of
versions. Older installers can also replace files before a download fails.
In either case, check the installed versions, fix the error, and rerun the same
script with the same version, directory, and tool options.

For normal shutdown or recovery, run the printed cleanup command from the same
context (outside a checkout for a standalone stack, or from the same checkout
for a checkout stack) and account. Keep its state directory and environment
settings. If it names `<checkout>/bin/occ`, substitute the installed CLI. In the
example above, use `"$HOME/.local/bin/occ"` with `$HOME/.local/bin` on your `PATH`.

If startup fails, the binaries stay installed. Complete any requested cleanup,
fix the reported problem, and retry with `PATH="$HOME/.local/bin:$PATH" occ dev up`.

To install only the CLI without starting a local stack or downloading Kubernetes
tools, use `bash /path/to/install.sh --version vX.Y.Z --no-start --skip-tools`.
Without `--bin-dir`, the script uses `OCC_INSTALL_DIR`, then `XDG_BIN_HOME`, then
`$HOME/.local/bin`. Without `--version`, it uses `OCC_VERSION` or the latest
GitHub Release (pass `--version` with a coordinated Release OCE tag for
standalone defaults if the latest release is CLI-only).

The release must include the Linux or macOS binary for your CPU (amd64 or arm64)
and `SHA256SUMS`. Otherwise, build from source as described below. The script
checks the binary against that release's checksum. Trust the download source,
including any [mirror you configure](../reference/cheatsheets/environment-variables.md#cli).
The script reuses matching local tool versions. Use `--force-tools` to download
the tools again and check them against the hashes in the script.

## Connect to your Installation

Choose the release tag `v<version>` that matches your controller, then download
the binary for your machine from the public
[GitHub Releases page](https://github.com/openclaw/openclaw-enterprise/releases).
You can download the binary and checksum file in a browser without signing in.
The assets are named `occ-v<version>-<os>-<arch>` for macOS (`darwin`) and Linux,
on `amd64` or `arm64`. Download `SHA256SUMS` from the same release and compare
the selected binary's SHA-256 before making it executable. For example, with
the GitHub CLI:

```bash
(
  set -eu
  OCE_VERSION='v<release-version>'
  OCC_ASSET="occ-${OCE_VERSION}-darwin-arm64" # Choose your OS and CPU.
  umask 077
  tmp_dir="$(mktemp -d "${TMPDIR:-/tmp}/occ-install.XXXXXXXX")"
  trap 'rm -rf "$tmp_dir"' EXIT

  gh release download "$OCE_VERSION" \
    --repo openclaw/openclaw-enterprise --dir "$tmp_dir" \
    --pattern "$OCC_ASSET" --pattern SHA256SUMS
  cd "$tmp_dir"

  # Compare the full checksum line (digest and filename) for this asset.
  expected="$(awk -v name="$OCC_ASSET" '$2 == name' SHA256SUMS)"
  if command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$OCC_ASSET")"
  else
    actual="$(sha256sum "$OCC_ASSET")"
  fi
  if [ "$actual" != "$expected" ]; then
    printf 'OCC CLI checksum verification failed; binary not installed.\n' >&2
    exit 1
  fi
  mkdir -p "$HOME/.local/bin"
  install -m 755 "$OCC_ASSET" "$HOME/.local/bin/occ"
  "$HOME/.local/bin/occ" --version
)
```

Ensure `$HOME/.local/bin` is on `PATH`. The example uses `shasum` if available
and otherwise uses `sha256sum`. The printed CLI version should match the
selected release. Upgrade `occ` with the controller: an older `occ` can misread newer API responses, such as paged Agent
revision lists.

To build from a trusted source checkout instead, run this from its root to
install `occ` on your Go binary path:

```bash
go install ./cmd/occ
```

Ensure that directory is on `PATH`. To use the binary inside the checkout
instead, use the Go version in `go.mod`, run
`go build -trimpath -o bin/occ ./cmd/occ` from the repository root, and substitute
`./bin/occ` for `occ` below. Building the CLI does not require Node.js, pnpm, or
installed JavaScript dependencies.
For Kubernetes-only local development, `occ dev up`, `occ dev check`, and
`occ dev down` work standalone without a source checkout using embedded defaults
from a coordinated **Release OCE** binary (inspect with `occ version -o json`);
CLI-only **Release OCC CLI** binaries (which omit embedded image digests) and
source-built binaries outside a checkout require explicit image and chart
overrides (`OCC_DEVELOPMENT_CONTROLLER_IMAGE`, `OCC_KUBERNETES_RUNTIME_IMAGE`,
and `OCC_DEVELOPMENT_CHART_REF`; see
[Standalone mode](../reference/cli/local-development.md#standalone-mode-no-checkout)).

Set the endpoint and the service-key file supplied by your administrator or
created during [bootstrap](../reference/authentication/service-api-keys.md#retrieve-the-bootstrap-service-key):

```bash
export OCC_URL='https://occ.example.com'
export OCC_SERVICE_KEY_FILE='/private/path/occ-service-key.json'
occ installation get
occ namespace list
```

`occ` has no human sign-in: a service key authenticates a non-Agent
ServicePrincipal, not a person. For OCC API access without a key, use the
[console](../reference/console.md).

Replace both example values with your own. These commands require an
Installation-scoped key; reading the Installation also requires Installation
`read`. If your key is Namespace-scoped, use
`occ namespace get '<namespace-id>'` with the ID supplied by your administrator
instead.

`installation get` prints the Installation ID and name. `namespace list` prints
the authorized Namespaces and their `STATUS`; a Namespace must be `ready` to
deploy an Agent. Add `--output json` or `--output yaml` to print the resource or
list without the HTTP response envelope. Set a Namespace once for subsequent
commands:

```bash
export OCC_NAMESPACE='<namespace-id>'
```

## Give a member or automation CLI access

People sign in to the console; the CLI authenticates to the OCC API with a service key.
An Installation administrator gives someone CLI access to one Namespace by
issuing a key for a Namespace service principal that holds only the grants
you bind. Create the principal and its AccessBindings with the commands below.
Then issue the key from [Console Settings](../reference/authentication/service-api-keys.md#manage-keys-in-the-console)
or run the `occ service-key create` command. Set `OCC_NAMESPACE` and use an
administrator key file:

```bash
occ iam service-principal create -o json    # note its id: <service-principal-id>
occ iam access-binding create --file binding.json
occ service-key create --service-principal '<service-principal-id>' \
  --name nora-laptop --expires-in-days 30 --out nora-key.json
```

`binding.json` names the service principal as `subjectId` and an existing
Namespace Role; see [Namespace IAM](../reference/authorization.md#manage-namespace-policy).
Each binding grants one target, so bind the same targets a person would need, as in
[Let a person run an existing Agent](topics/iam.md#let-a-person-run-an-existing-agent).
Issuing the key requires that you already hold every grant of the service
principal. The key never reaches another Namespace, IAM policy, or key issuance. Hand over the `0600` key file privately; the member
sets `OCC_SERVICE_KEY_FILE` to it and `OCC_NAMESPACE` to the Namespace. When the
key is no longer needed, run `occ service-key revoke <key-id>` (the ID printed
at creation) or delete its AccessBindings. Disabling the member's console
account does not end the key, so revoke it when they leave. OCE does not record
whom a key was issued for, so start each key's `--name` with the person's name, as
`nora-laptop` does: [Remove a person](topics/iam.md#remove-a-person) finds their keys by it.

## Choose your next task

<a id="create-an-agent-draft"></a>
<a id="deploy-and-check-an-agent"></a>
<a id="provision-integration-secrets"></a>
<a id="manage-namespace-iam"></a>
<a id="manage-local-development"></a>

| Task                                    | Guide                                                                                                                    |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Create and deploy an Agent              | [Production Agent deployment](deploy/production-agents.md), including Configuration, model credentials, and verification |
| Update a Configuration and deploy again | [Agent revisions](topics/agent-revisions.md); its CLI examples also require `jq`                                         |
| Stop or delete an Agent                 | [Agent lifecycle](topics/agent.md#how-an-agent-runs) and [deletion and cleanup](../reference/agents.md#deletion)         |
| Create or replace a Credential Source   | [Credential Sources](../reference/credential-sources.md), including TokenService, Credential Proxy and cutover status    |
| Grant access to a Namespace resource    | [Namespace IAM](../reference/authorization.md#manage-namespace-policy)                                                   |
| Let an Agent use a Source               | [Grant the Agent's own identity Source `operate`](topics/iam.md#let-an-agent-use-a-source)                               |
| Inspect or upgrade the running fleet    | [Production image upgrades](deploy/production-upgrade.md) and the [CLI reference](../reference/cli.md)                   |
| Run a local development installation    | [Local Setup](quickstart.md)                                                                                             |

## Connection and credential boundaries

The key file is JSON containing `data.key`, either prepared locally for
[bootstrap](../reference/authentication/service-api-keys.md#retrieve-the-bootstrap-service-key)
or saved from key issuance, not a
file containing only the raw key. Keep it owner-readable; never put the key in
command arguments, logs, or source control. For HTTPS signed by a private
certificate authority, set `OCC_CA_BUNDLE` to its PEM bundle. See
[global options](../reference/cli.md#global-options) for timeout, origin, and
TLS behavior.

## Troubleshoot

- `service-key file … has no data.key` (or `is not JSON`): use the complete JSON
  file from `occ service-key create`, with a nonempty `data.key` on one line.
- `OCC rejected the service key`: the key is invalid, expired or revoked. Ask an
  Installation administrator for a new key.
- HTTP `403`: the message names the missing grant. Ask an Installation
  administrator to grant it.
- `certificate is not trusted`: set `OCC_CA_BUNDLE` to your Installation's PEM
  bundle. The CLI has no insecure TLS mode.
