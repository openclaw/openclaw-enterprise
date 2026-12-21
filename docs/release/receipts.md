# Release receipts and retained artifacts

Use the **Artifacts** list on a [Release OCE run](https://github.com/openclaw/openclaw-enterprise/actions/workflows/release-oce.yml) to inspect the bytes and records used for publication or recovery. Public release outputs are listed in [Publish and verify](README.md#publish-and-verify).

## Artifact inventory

For an original run, replace `<run>` with its Actions run ID. The original attempt is `1`.

| Artifact                             | Contents                                        | Days | Mode                          |
| ------------------------------------ | ----------------------------------------------- | ---: | ----------------------------- |
| `release-patch-<run>-1`              | `patch.json` with the verified version PR       |   30 | Patch releases and retries    |
| `built-runtime-<arch>-<run>-1`       | OCI layout and `build.json` before native smoke |    1 | Both                          |
| `platform-<image>-<arch>-<run>-1`    | Native-tested OCI layout and `platform.json`    |    1 | Both                          |
| `container-<image>-<run>-1`          | `image.tar` and `metadata.json`                 |    7 | Both                          |
| `release-chart-<run>-1`              | Helm `.tgz` and `chart-preparation.json`        |    7 | Full                          |
| `occ-cli-<run>-1`                    | Four binaries and `SHA256SUMS`; no JSON receipt |   30 | Full                          |
| `qualified-release-<run>-1`          | `release.json`                                  |   30 | Full                          |
| `release-registry-baseline-<run>-1`  | `baseline.json`                                 |    7 | Full rehearsal or publication |
| `release-image-baseline-<run>-1`     | `image-baseline.json`                           |    7 | Image-only publication        |
| `release-registry-images-<run>-1`    | Immutable image `publication.json`              |   30 | Full publication              |
| `release-registry-immutable-<run>-1` | `publication.json` and `chart-publication.json` |   30 | Full publication              |
| `container-publication-<run>-1`      | Final `publication.json`                        |   30 | Both publications             |

`<image>` is `controller` or `runtime`; `<arch>` is `amd64` or `arm64`. Full Integration also retains [test results](../testing/ci/full-integration.md). They are separate from publication receipts. A rehearsal creates preparation and qualification artifacts but no public outputs. Recovery after partial publication uses the original producer's artifacts; new publication receipts belong to the recovery run, while their image entries retain the original producer identity. Receipt artifact names use the publishing run's attempt.

## Patch record

For an [automatic patch bump](README.md#bump-the-patch-version), compare the
three commit SHAs in `patch.json`.

| Field    | Meaning                                                                                                                                                              |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `base`   | Protected commit selected at dispatch.                                                                                                                               |
| `source` | Release branch commit with only the version change. Match this SHA to the image tags, release artifacts and any Git release tag. Use it as `source_sha` for a retry. |
| `merge`  | Squash commit for the version PR on `main`. It can include unrelated changes that landed after dispatch.                                                             |

The patch record proves which change merged. Check the publication receipts
separately to confirm what shipped.

## JSON examples

The full-release examples below show complete JSON structures derived from the writers. Values in angle brackets are placeholders, not actual hashes or run IDs. A commit SHA has 40 lowercase hexadecimal characters; an OCI digest has `sha256:` and 64 hexadecimal characters; a file SHA-256 has 64 hexadecimal characters without the prefix. The image-only baseline and final receipt are unmodified records from [November 25, 2026, run 45666244232](https://github.com/openclaw/openclaw-enterprise/actions/runs/45666244232). That run did not qualify or publish a full release.

### Runtime build: `build.json`

Illustrative runtime amd64 export before smoke. The arm64 export uses `linux/arm64`.

```json
{
  "sourceSha": "<source-sha>",
  "workflowSha": "<workflow-sha>",
  "runId": "<run-id>",
  "attempt": "1",
  "nodeBaseImage": "<digest-pinned-node-image>",
  "image": "runtime",
  "platforms": ["linux/amd64", "linux/arm64"],
  "platform": "linux/amd64",
  "digest": "sha256:<64-hex-digits>",
  "native": false
}
```

### Native platform: `platform.json`

Illustrative controller amd64 record after native smoke. Each image and architecture has its own record.

```json
{
  "sourceSha": "<source-sha>",
  "workflowSha": "<workflow-sha>",
  "runId": "<run-id>",
  "attempt": "1",
  "nodeBaseImage": "<digest-pinned-node-image>",
  "image": "controller",
  "platforms": ["linux/amd64", "linux/arm64"],
  "platform": "linux/amd64",
  "digest": "sha256:<64-hex-digits>",
  "native": true
}
```

### Prepared image: `metadata.json`

Illustrative controller index and archive metadata. The runtime artifact has the same structure.

```json
{
  "platformDigests": [
    {
      "platform": "linux/amd64",
      "digest": "sha256:<64-hex-digits>",
      "configDigest": "sha256:<64-hex-digits>"
    },
    {
      "platform": "linux/arm64",
      "digest": "sha256:<64-hex-digits>",
      "configDigest": "sha256:<64-hex-digits>"
    }
  ],
  "sourceSha": "<source-sha>",
  "workflowSha": "<workflow-sha>",
  "runId": "<run-id>",
  "attempt": "1",
  "nodeBaseImage": "<digest-pinned-node-image>",
  "image": "controller",
  "platforms": ["linux/amd64", "linux/arm64"],
  "digest": "sha256:<64-hex-digits>",
  "archiveSha256": "<64-hex-digits>"
}
```

### Prepared chart: `chart-preparation.json`

Illustrative archive checksum and image references.

```json
{
  "sourceSha": "<source-sha>",
  "workflowSha": "<workflow-sha>",
  "runId": "<run-id>",
  "attempt": "1",
  "nodeBaseImage": "<digest-pinned-node-image>",
  "version": "1.2.3",
  "chartSha256": "<64-hex-digits>",
  "controller": "ghcr.io/openclaw/openclaw-enterprise-controller@sha256:<64-hex-digits>",
  "runtime": "ghcr.io/openclaw/openclaw-enterprise-runtime@sha256:<64-hex-digits>"
}
```

### Qualification: `release.json`

Illustrative full-release record. `suite` binds the successful Full Integration result to the source, producer run, and attempt. `chart` hashes the Helm archive; `cli` hashes `SHA256SUMS`. Artifact IDs are JSON numbers and their digests identify Actions ZIP archives.

```json
{
  "source": "<source-sha>",
  "version": "1.2.3",
  "producer": "<run-id>",
  "attempt": "1",
  "workflowSha": "<workflow-sha>",
  "alias": "latest",
  "publish": true,
  "suite": "all:<source-sha>:<run-id>:1",
  "approver": "<dispatcher-login>",
  "controller": "sha256:<64-hex-digits>",
  "runtime": "sha256:<64-hex-digits>",
  "chart": "<64-hex-digits>",
  "cli": "<64-hex-digits>",
  "artifacts": [
    {
      "name": "container-controller-<run-id>-1",
      "id": 1,
      "digest": "sha256:<64-hex-digits>"
    },
    {
      "name": "container-runtime-<run-id>-1",
      "id": 2,
      "digest": "sha256:<64-hex-digits>"
    },
    {
      "name": "release-chart-<run-id>-1",
      "id": 3,
      "digest": "sha256:<64-hex-digits>"
    },
    {
      "name": "occ-cli-<run-id>-1",
      "id": 4,
      "digest": "sha256:<64-hex-digits>"
    }
  ]
}
```

### Full-release alias baseline: `baseline.json`

Illustrative record saved before registry writes. A previous digest can be `null` if the alias did not exist.

```json
{
  "sourceSha": "<source-sha>",
  "workflowSha": "<workflow-sha>",
  "runId": "<run-id>",
  "attempt": "1",
  "nodeBaseImage": "<digest-pinned-node-image>",
  "version": "1.2.3",
  "alias": "latest",
  "targets": [
    {
      "image": "controller",
      "destination": "ghcr.io/openclaw/openclaw-enterprise-controller",
      "digest": "sha256:<64-hex-digits>"
    },
    {
      "image": "runtime",
      "destination": "ghcr.io/openclaw/openclaw-enterprise-runtime",
      "digest": "sha256:<64-hex-digits>"
    }
  ],
  "chartSha256": "<64-hex-digits>",
  "previous": {
    "controller": "sha256:<64-hex-digits>",
    "runtime": null
  }
}
```

### Immutable images: `publication.json`

Illustrative full-release receipt before alias updates. The publisher also verifies the numeric version tags. This file does not contain `aliasTag`.

```json
[
  {
    "platformDigests": [
      {
        "platform": "linux/amd64",
        "digest": "sha256:<64-hex-digits>",
        "configDigest": "sha256:<64-hex-digits>"
      },
      {
        "platform": "linux/arm64",
        "digest": "sha256:<64-hex-digits>",
        "configDigest": "sha256:<64-hex-digits>"
      }
    ],
    "sourceSha": "<source-sha>",
    "workflowSha": "<workflow-sha>",
    "runId": "<run-id>",
    "attempt": "1",
    "nodeBaseImage": "<digest-pinned-node-image>",
    "image": "controller",
    "platforms": ["linux/amd64", "linux/arm64"],
    "digest": "sha256:<64-hex-digits>",
    "archiveSha256": "<64-hex-digits>",
    "destination": "ghcr.io/openclaw/openclaw-enterprise-controller",
    "tag": "sha-<source-sha>"
  },
  {
    "platformDigests": [
      {
        "platform": "linux/amd64",
        "digest": "sha256:<64-hex-digits>",
        "configDigest": "sha256:<64-hex-digits>"
      },
      {
        "platform": "linux/arm64",
        "digest": "sha256:<64-hex-digits>",
        "configDigest": "sha256:<64-hex-digits>"
      }
    ],
    "sourceSha": "<source-sha>",
    "workflowSha": "<workflow-sha>",
    "runId": "<run-id>",
    "attempt": "1",
    "nodeBaseImage": "<digest-pinned-node-image>",
    "image": "runtime",
    "platforms": ["linux/amd64", "linux/arm64"],
    "digest": "sha256:<64-hex-digits>",
    "archiveSha256": "<64-hex-digits>",
    "destination": "ghcr.io/openclaw/openclaw-enterprise-runtime",
    "tag": "sha-<source-sha>"
  }
]
```

### Published chart: `chart-publication.json`

Illustrative receipt for the chart manifest and the two image references.

```json
{
  "version": "1.2.3",
  "sourceSha": "<source-sha>",
  "chart": {
    "reference": "ghcr.io/openclaw/charts/openclaw-enterprise@sha256:<64-hex-digits>",
    "version": "1.2.3",
    "digest": "sha256:<64-hex-digits>"
  },
  "controller": "ghcr.io/openclaw/openclaw-enterprise-controller@sha256:<64-hex-digits>",
  "runtime": "ghcr.io/openclaw/openclaw-enterprise-runtime@sha256:<64-hex-digits>"
}
```

### Image-only alias baseline: `image-baseline.json`

Actual raw JSON from run 45666244232.

```json
{
  "sourceSha": "7bc60e13875918903ad959a5752e4e8546b9180f",
  "workflowSha": "7bc60e13875918903ad959a5752e4e8546b9180f",
  "runId": "45666244232",
  "attempt": "1",
  "nodeBaseImage": "docker.io/library/node:24.22.1-bookworm@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a",
  "alias": "latest",
  "targets": [
    {
      "image": "controller",
      "destination": "ghcr.io/openclaw/openclaw-enterprise-controller",
      "digest": "sha256:81c008dfc422d4f3c1765e1edb42f21b8c73cb4e437a8986d78dae564fbc48fc"
    },
    {
      "image": "runtime",
      "destination": "ghcr.io/openclaw/openclaw-enterprise-runtime",
      "digest": "sha256:adc9ab88f533b93620178c57abcfb42c91fd9743c34f0b03376f64d589af6e52"
    }
  ],
  "previous": {
    "controller": "sha256:623ec01d505fa323ca2ff6d5a9d1812a16a38b906d8f65f7f5c0bb6c2e37650a",
    "runtime": "sha256:6626638094653d6b99d10c1b45c7bfc4f7e75364b747c345e14b11172fe2be96"
  }
}
```

### Final images: `publication.json`

Actual raw JSON from run 45666244232. A full release writes the same final image structure, including `aliasTag`, after chart and CLI verification.

<!-- prettier-ignore -->
```json
[
  {
    "platformDigests": [
      {
        "platform": "linux/amd64",
        "digest": "sha256:b3cff7441e307163bc68f1c304040429b41fd0179f4cc190d0817ac49a1c0c08",
        "configDigest": "sha256:239d034ce4a1a310f097f944b906b11b309096aa043948d53b5672ea69bcc175"
      },
      {
        "platform": "linux/arm64",
        "digest": "sha256:0b92f48bf0e727420dfd0c718b94a5c60ccc1d04bdbcef761a6ebbfdd1810c8d",
        "configDigest": "sha256:a3541f00cfd870cd1b69f597b04df161e1ebd28a01c40f1db5f855f112d5d038"
      }
    ],
    "sourceSha": "7bc60e13875918903ad959a5752e4e8546b9180f",
    "workflowSha": "7bc60e13875918903ad959a5752e4e8546b9180f",
    "runId": "45666244232",
    "attempt": "1",
    "nodeBaseImage": "docker.io/library/node:24.22.1-bookworm@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a",
    "image": "controller",
    "platforms": [
      "linux/amd64",
      "linux/arm64"
    ],
    "digest": "sha256:81c008dfc422d4f3c1765e1edb42f21b8c73cb4e437a8986d78dae564fbc48fc",
    "archiveSha256": "2e8a26ef67932b551a260a84dfb802703c25088f1e9737a066ae6924ca467b0d",
    "destination": "ghcr.io/openclaw/openclaw-enterprise-controller",
    "tag": "sha-7bc60e13875918903ad959a5752e4e8546b9180f",
    "aliasTag": "latest"
  },
  {
    "platformDigests": [
      {
        "platform": "linux/amd64",
        "digest": "sha256:c91555b7d044530c4633da9dd165d11048d65ccbcafd349caa043502e5820dc0",
        "configDigest": "sha256:aa80e8edd804b6b28edef1bf82b6e8f9fb0fdd24e82605cdde2edd153092146a"
      },
      {
        "platform": "linux/arm64",
        "digest": "sha256:7389e401855c51c1e78f3d43ed8c80dddfb7648ed87c169eebd5f466e46d7b2b",
        "configDigest": "sha256:3bcd166b504d97aef0f37544f9a22d89c31088ce08990295f5a08845bd1b44a9"
      }
    ],
    "sourceSha": "7bc60e13875918903ad959a5752e4e8546b9180f",
    "workflowSha": "7bc60e13875918903ad959a5752e4e8546b9180f",
    "runId": "45666244232",
    "attempt": "1",
    "nodeBaseImage": "docker.io/library/node:24.22.1-bookworm@sha256:6449e19d8184d84062525b6a7524def03146c2cb04a7f08b076680d0e8e4240a",
    "image": "runtime",
    "platforms": [
      "linux/amd64",
      "linux/arm64"
    ],
    "digest": "sha256:adc9ab88f533b93620178c57abcfb42c91fd9743c34f0b03376f64d589af6e52",
    "archiveSha256": "8711344d2a389e5565261b9fece69ffe802ff9d61140a92d532283b63884745e",
    "destination": "ghcr.io/openclaw/openclaw-enterprise-runtime",
    "tag": "sha-7bc60e13875918903ad959a5752e4e8546b9180f",
    "aliasTag": "latest"
  }
]
```

## Download a receipt

For example, download the final image receipt with GitHub CLI:

```sh
gh run download "$RUN_ID" --repo openclaw/openclaw-enterprise \
  --name "container-publication-$RUN_ID-1" --dir "$RECEIPT_DIRECTORY"
cat "$RECEIPT_DIRECTORY/publication.json"
```

Use the actual publishing attempt if it differs from `1`. Downloads require access to the run and an unexpired artifact. Preserve the original seven-day artifacts for [recovery](README.md#recover-a-partial-release).
