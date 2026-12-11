# Regenerate the Google operation map

The controller loads the catalog shipped in the Google plugin release. A command can require several Google methods. For example, Gmail message search lists message IDs, looks up label names, and fetches metadata or a full message depending on the flags. OCC can admit only the requests that the selected Sandbox and Credential Proxy support. See [Google Workspace requests](../../docs/reference/drivers/openclaw-plugin.md#google-workspace-requests).

## Regeneration

Run on Linux amd64 with Go, Python 3 and the pinned gog executable and source tree. The command verifies the executable against the OCE release and checks the source digest before inspecting the upstream Go module. Go must have network access on the first run or a populated module cache and the appropriate toolchain.

```sh
python3 scripts/google-operation-map/generate.py /path/to/gogcli-0.48.3 /path/to/gog
python3 scripts/google-operation-map/generate.py --check /path/to/gogcli-0.48.3 /path/to/gog
```

The first command writes the catalog and its SHA-256 into the release. The second regenerates it and compares the output with both checked-in files. A gog upgrade requires reviewing the source and binary pins, changes to the hand-coded request cases, and the resulting catalog diff. [Upstream source](https://github.com/openclaw/gogcli/tree/20776018fcc217daa419ea515125b4bb2ace81c8) · [Google SDK Discovery definitions](https://github.com/googleapis/google-api-go-client/tree/02c388d20cd4c8f3b07f7430d13ba1850a24daa9)

## Catalog coverage

- The generator starts at each command in the binary’s schema, including hidden paths. It follows typed Go function references, runtime service callbacks and local interface implementations to the Google SDK methods reachable across flags and branches. The map records the union of dependencies for a command. It also records the direct HTTP implementations for raw reads, Chat search, batch submission, Photos Library and Photos Picker. Google Sites uses the Drive API.
- Each mapped REST method has its exact origin, HTTP method, path template, query signature, accepted OAuth scopes and applicable JSON request schema. The map also records unused SDK routes for release review. The deployed network policy determines which paths a grant covers.
- `rest` identifies a mapped REST command. `partial` records commands that also have a known path requiring another transport, such as Docs tab exports and optional image downloads. `unsupported` records commands whose normal operation depends on a different credential, transfer format or service. Binary media uploads use a separate upload URL and body. A media download through an SDK method’s own `alt=media` route is distinct from a download from a URL returned by the provider.
- `local` commands require no Google bearer. `dynamic` commands such as `gog api call` select an operation at runtime and receive only the authority granted for the resulting request. The catalog records parameters for review. OpenShell does not validate the query or body against this inventory. A command’s presence in the inventory is independent of the attached source’s destination, OAuth scopes and runtime policy.

The map captures the pinned source’s command dependencies. Per-command status describes known wire requirements. Only a test of a real request through an attached source establishes which variants work in a particular installation.
