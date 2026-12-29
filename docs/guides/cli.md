# Set up the OCC CLI

<a id="occ-cli"></a>

Use `occ` to manage OpenClaw Control Plane (OCC) resources from a terminal. Commands
that access the OCC API need your Installation's endpoint and a protected
service-key response file. To inspect an initialization Job without the OCC API,
see [Resume an installation in progress](deploy/production-handoff.md#resume-an-installation-in-progress).
For all commands and flags, see the [CLI command reference](../reference/cli.md).
To deploy through the browser, see [Create and deploy Agents in the console](../reference/console/create-and-deploy.md).

## Check a Gateway backup

Before you transfer a backup, use an Installation-scoped key with Installation
and Namespace read access. Select a ready Namespace. Install a trusted
`openclaw` CLI on the machine with the archive. Run:

```sh
occ agent import --check --archive "$ARCHIVE" --output json
```

The command checks Dedicated OpenClaw provisioning and runs
`openclaw backup verify` locally. It requires a verified SQLite inventory,
an explicit empty PostgreSQL snapshot inventory, no symbolic links and a
recognized release version. If the inventory is missing, create a fresh backup
from SQLite state. Backups with PostgreSQL captures are not supported. Run `openclaw backup create
--verify` without `--only-config`. Do not use a local-companion checkpoint.
Use a regular gzip file up to 1 GiB. Allow private temporary space for the copy
and verifier scratch. Before verification, the CLI rejects archives that
expand beyond 4 GiB or contain more than 16,384 tar entries. The count includes
directories and entries outside the manifest because the verifier indexes every
member. A writable relative `TMPDIR` resolves from the directory where you run
`occ`. If the Installation read rejects a Namespace key, use
an Installation-scoped key. Changing `--namespace` does not fix that error.
The manifest and verification report must each fit in 1 MiB. Increase
`--timeout-seconds` for large archives. If the selected Sandbox is unavailable,
restore it and check `occ installation get` before retrying. If a Sandbox
setting prevents Dedicated OpenClaw, review the reason and select a compatible Installation.

Success reports the backup version, `versionMatch: unchecked` and
`imported: false`. The check does not compare the image version, inspect all
settings, upload data or create an Agent. Keep the backup private. It can
contain credentials. See the [check flow](../flows/gateway-import.md).

### Review workspace files locally

Local workspace review needs no OCC connection, key or Namespace. Keep filenames private.
Use a Linux or macOS backup with one main Agent,
the default `.openclaw/workspace` and one JSON configuration without includes.
You do not need to add a `main` entry before capture: absent or empty `agents.entries`
is supported when the backup identifies the one default main Agent and ownership is not explicit.

```sh
occ agent import --review-workspace --archive "$ARCHIVE" --output json
```

Check the relative paths, SHA-256 digests and proposed destinations under
`imported/`. Bootstrap instructions remain inactive. Other excluded files count
toward `omittedFiles`. Inspect the files yourself for secrets. Review does not upload,
approve or restore files. See [file rules and limits](../flows/gateway-import.md#4-review-captured-workspace-files).

### Preview Agent settings

To check a proposed Dedicated OpenClaw draft, select a destination name and
an OpenAI model. This sends the proposed settings to OCC, not the backup:

```sh
occ agent import --preview-settings --archive "$ARCHIVE" \
  --name "$NAME" --model openai/gpt-5.1 --output json
```

Use a full Linux or macOS gzip backup with one default Agent. Preview accepts
up to 16,384 tar entries, 1 GiB compressed and 4 GiB expanded. The manifest and
each configuration file must fit in 1 MiB. Relative `$include` references must
stay inside the original configuration directory and identify archived JSON
configuration files. Later includes override earlier ones, then sibling settings
override the result. Arrays concatenate. Preview never reads missing fragments
from the host. For JSON5, ambiguous paths or [oversized include graphs](../flows/gateway-import.md#3-validate-an-unsaved-agent),
consolidate the source configuration as JSON and create another verified backup.
Use a protected local temporary directory with space for a private copy and
uncompressed database snapshots. Check it after an interruption.

Preview needs Namespace read and Agent create access, not Installation read.
Use an implicit main or one native `agents.entries` key normalized to `main`.
For legacy `agents.list`, normalize a copy, then create a new full verified backup.
For an `unresolved` model, check the original alias or profile on the source.
Preview uses your selected model. It cannot confirm that the two match.
A kept model ID does not preserve its Harness. The draft replaces source
routing with native OpenClaw. The report names each configured routing scope
(defaults, `main` or both). A bare `agentRuntime.id` means neither scope
specified a runtime ID.
The report identifies replaced default and main workspaces and the main Agent
directory by setting name. It does not print or send the source paths.
Add `--source-id "$SOURCE_ID"` to check Source
readiness and your permission to operate it in this Namespace. The JSON field
`sourceAccessChecked` records this check, not compatibility with the model.
OCC does not save the draft or reserve the name.

Review the report before you proceed. The preview uses the selected model and
the standard OpenAI Responses endpoint. For thinking and verbosity, it uses
each `main` override or the corresponding default. A fallback list alone does
not replace the default primary model. It replaces Gateway listener settings and
omits archived credentials, endpoints, plugins and other settings. The report
lists decisions without copying values. Review unlisted settings locally.
A valid draft does not prove deployment, version compatibility or state transfer.

### Prepare one OpenAI Credential Source

Both commands require Installation and Namespace read access, a ready Namespace,
Dedicated Proxy model delivery and the OpenAI preset. Use HTTPS or a development
loopback IP.

Enrollment requires Linux or macOS, Source create permission and a **fresh OpenAI
project key**, not an archived sign-in. Windows refuses enrollment before prompting
or creating a receipt. Choose a new receipt in a private directory:

```sh
occ --url "$OCC_URL" --namespace "$NAMESPACE_ID" agent import --archive "$ARCHIVE" \
  --enroll-openai "Gateway model" --enrollment-receipt ./gateway-model.jsonl
```

Check the destination. Enter the key and press Enter. **This does not send it.**
To authorize transfer, type the displayed `ENROLL` phrase with its one-time code
and press Enter. Both inputs stay hidden. A blank or incorrect confirmation or
Ctrl-C at either prompt cancels without a receipt or Source. The CLI rejects
tabs and other controls without editing or trimming the key.

Keep the metadata-only receipt. Follow any denial instructions. If custody is
unknown, **do not repeat enrollment**. List Sources in that Namespace. If none
matches, ask the TokenService operator to reconcile custody first.

To check a ready static OpenAI Source with read access, without changing it:

```sh
occ --url "$OCC_URL" --namespace "$NAMESPACE_ID" agent import --archive "$ARCHIVE" \
  --openai-source "$SOURCE_ID"
```

Neither mode tests the key against OpenAI. Use [settings preview](#preview-agent-settings)
with `--source-id` to check operate access.

### Request a protected Gateway preview

Preparation commands never send the archive. To request a reviewed transfer on
Linux or macOS, select the OCC origin and Namespace explicitly. Use a ready
static OpenAI Source and a private interactive terminal:

```sh
occ --url "$url" --namespace "$namespace" agent import --archive "$archive" \
  --name "$name" --model "$model" --source-id "$source_id"
```

The full backup may contain secrets. Check its digest and destination before
typing `UPLOAD`. Stock Compute cannot reserve protected staging: the command
must refuse without sending archive bytes. A successful preview on a supported
destination is not an import. Do not try to work around a custody refusal.

For an owned, unexpired preview, use `--apply PREVIEW_ID --receipt NEW_FILE`
with the same destination. Review the history omissions and workspace choices.
Enter omits a file; activating an instruction requires the matching local
`--archive` and explicit approval of its contents. A final `APPLY` saves a
private receipt before requesting provisioning. If the response is lost, use
`--resume FILE` with the original destination and service key. Do not create a
second Apply request. Keep receipts private.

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
