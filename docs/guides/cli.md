# Set up the OCC CLI

<a id="occ-cli"></a>

Use `occ` to manage OpenClaw Control Plane (OCC) resources from a terminal. Commands
that access the OCC API need your Installation's endpoint and a protected
service-key response file. To inspect an initialization Job without the OCC API,
see [Resume an installation in progress](deploy/production-handoff.md#resume-an-installation-in-progress).
For all commands and flags, see the [CLI command reference](../reference/cli.md).
To deploy through the browser, see [Create and deploy Agents in the console](../reference/console/create-and-deploy.md).

## Check a Gateway backup

Use an Installation-scoped key with Installation and Namespace read access,
a ready Namespace and a trusted local `openclaw` CLI:

```sh
occ agent import --check --archive "$ARCHIVE" --output json
```

Run `openclaw backup create --verify` for a full backup, not `--only-config`
or a local-companion checkpoint. Local verification requires a SQLite inventory,
no symlinks and a recognized release. Limits: 1 GiB gzip, 4 GiB expanded, 16,384
total entries including directories, 1 MiB each for manifest and report. Protect
temporary space; relative `TMPDIR` resolves from OCC's working directory.
Increase `--timeout-seconds` for large archives.

An Installation read refusal needs an Installation-scoped key, not a different
Namespace. Restore an unavailable Sandbox and check `occ installation get`
before retrying. For unsupported Dedicated settings, follow the reported remedy.

Success reports the backup version, `versionMatch: unchecked` and
`imported: false`. It does not compare runtime versions, inspect all settings,
upload data or create an Agent. Keep credential-bearing backups private.
See the [check flow](../flows/gateway-import.md).

### Compare the target package before uploading

Select a ready Namespace with Agent and Configuration create access.

```sh
occ agent import --check-target-version --archive "$ARCHIVE" \
  --url "$OCC_URL" --namespace "$NAMESPACE_ID" --timeout-seconds 240 --output json
```

Stock k3d and other unverified Installations return `commissioning`: no Job,
comparison or upload. This release cannot verify independent admission
commissioning. Grants, [image pins](../reference/drivers/kubernetes-compute/configuration.md#images-and-resources)
and flags cannot enable inspection. Recover within 15 minutes using the same
destination, archive and `--version-request-id`. Supply the ID yourself if stderr
is unwritable; a generated ID must be printed before submission.
See [limits and cleanup](../flows/gateway-import.md#6-measure-the-target-without-uploading).

### Review workspace files locally

Local workspace review needs no OCC connection, key or Namespace. Keep filenames private.
Use a Linux or macOS backup with one main Agent,
the default `.openclaw/workspace` and one JSON configuration without includes.

```sh
occ agent import --review-workspace --archive "$ARCHIVE" --output json
```

Check the relative paths, SHA-256 digests and proposed destinations under
`imported/`. Bootstrap instructions remain inactive. Other excluded files count
toward `omittedFiles`. Inspect the files yourself for secrets. Review does not upload,
approve or restore files. See [file rules and limits](../flows/gateway-import.md#5-review-captured-workspace-files).

### Preview Agent settings

Validate a Dedicated OpenClaw draft without uploading the backup:

```sh
occ agent import --preview-settings --archive "$ARCHIVE" \
  --name "$NAME" --model openai/gpt-5.1 --output json
```

Use a full Linux or macOS gzip backup with implicit main or one native `agents.entries` key normalized to `main`.
For legacy `agents.list`, normalize a copy and create a new full verified backup.
Relative JSON `$include` resolves only in [archived configuration](../flows/gateway-import.md#3-validate-an-unsaved-agent).
Later includes and then siblings override; arrays concatenate. Limits: 1 GiB compressed,
4 GiB expanded, 1 MiB per manifest or configuration file. Protect temporary
space for the copy and database snapshots; inspect it after interruptions.

Preview requires Namespace read and Agent create, not Installation read.
With `--source-id "$SOURCE_ID"`, `sourceAccessChecked: true` confirms Source
readiness and your operate permission in this Namespace, not model compatibility
or deployed Agent access. OCC neither saves the draft nor reserves the name.
The draft replaces Harness routing even for a kept model. Reports name the
configured scopes (defaults, main or both), otherwise only `agentRuntime.id`.

Preview uses your model and the standard OpenAI Responses endpoint. For an
`unresolved` model, check the alias or profile on the source. Main thinking and
verbosity override their defaults. Fallbacks alone do not override the primary.
The report names replaced Gateway listener settings, workspaces and Agent
directory without printing or sending source paths. It omits archived credentials,
endpoints and plugins. Review unlisted settings locally. Validation does not
prove deployment, version compatibility or state transfer.

### Prepare one OpenAI Credential Source

For Dedicated OpenClaw on Kubernetes with OpenShell, verify a fresh OpenAI project
key through your OpenAI account, then enroll it in OCC. The backup verifier
checks archive structure and database snapshots. It does not authenticate the
provider or owner of a value in an archived config file. Do not paste an old
sign-in or a value copied from the archive.

Use a regular file, not a link. The same archive and scratch limits apply as
for settings preview. Choose the OCC origin, Namespace and Source name. Use 1 to 200 characters
without controls, line breaks or surrounding whitespace. Use a key with
Installation and Namespace read access and Credential Source create permission:

```sh
occ --url "$OCC_URL" --namespace "$NAMESPACE_ID" agent import \
  --archive "$ARCHIVE" --enroll-openai "Gateway model" \
  --enrollment-receipt ./gateway-model-receipt.jsonl
```

Choose a new receipt file in a private directory. Keep it for recovery. It contains
metadata, not the key. The command will not overwrite it.

Check the destination in the terminal prompt. Enter the new key to authorize
transfer to TokenService, or press Enter to cancel. Use one line with fewer than
4,096 characters and at most 8,192 UTF-8 bytes. OCC returns the Source ID,
not the key. No Agent or binding is created. Use HTTPS except for a local
development endpoint on a loopback IP.

To check an existing Source instead, use its ID with Source read access:

```sh
occ --url "$OCC_URL" --namespace "$NAMESPACE_ID" agent import \
  --archive "$ARCHIVE" --openai-source "$SOURCE_ID"
```

This checks readable metadata without changing the Source or testing the key
against OpenAI. To check your operate access, [preview the settings](#preview-agent-settings)
with `--source-id`.
If the receipt says `unauthenticated`, keep it and ask an Installation
administrator for a new service key. OCC refused the request before custody.
If OCC denies Source create permission before TokenService receives the key,
keep the receipt and ask your IAM administrator to review that permission in
the selected Namespace. If custody is unknown, **do not repeat enrollment**.
List Sources in the same Namespace. Check
the ID and provider of any matching Source; if none is visible, ask the
TokenService operator to reconcile custody first.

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
