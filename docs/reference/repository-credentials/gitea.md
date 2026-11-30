---
kind: reference/driver/impl
---

# Gitea Repository Driver

**Contents**

- [Overview](#overview)
- [Lifecycle](#lifecycle)
- [Configuration](#configuration)
- [Limits](#limits)
- [Troubleshooting](#troubleshooting)

## Overview

The Gitea Repository Driver supplies repository choices and selection checks
for private Gitea repositories. Installation configuration identifies one HTTPS
forge and assigns each permitted Namespace a repository profile and a registered
Credential Source. See the shared [Repository Driver contract](../repository-credentials.md#repo-driver-contract).

Stock protected Agent Git delivery currently refuses Gitea. The
[implementation plan](../../../specs/plans/20261130-gitea-repository-driver.md)
records the transport qualification still required.

## Lifecycle

Controller startup reads and validates the registry. The Agent API lists the
repository references permitted for its Namespace and accepts at most one Gitea
selection. The Driver checks the requested profile against the registered access.
Agent configuration contains the repository reference and profile. The
Installation registry chooses the Credential Source.

A grant binds the exact Installation Backend, forge origin, repository ID,
repository path, Namespace, Source ID and access. An old grant fails the
Driver's current registry check if any of these inputs change. The Driver does
not contact the forge. Before activation and each reconfiguration, a future
sender must verify three facts at the registered HTTPS origin. The repository
is still private, its numeric ID matches the grant, and its canonical path
matches the grant. The sender may use authorized material for this check over
verified TLS, without following redirects. If any check fails or cannot be
completed, keep the Git route closed and withhold the Git credential from the
recipient.

## Configuration

With the stock Helm chart, set `repositoryCredentials.registryConfigMapName`
to the ConfigMap containing the registry. The default key is `registry.json`.
The chart mounts it at the path shown below for the controller and Installation
check Job. Use matching Repository Driver and Backend IDs in the Installation settings.

```yaml
repository:
  id: private-repo
  implementation: gitea
  configuration:
    sessionDurationSeconds: 600
backend:
  - id: private-forge
    type: gitea
    drivers:
      repo: private-repo
    configuration:
      registryPath: /etc/openclaw/repository-registry/registry.json
```

| Setting                                           | Type    | Requirement | Value and constraints                                                                                                           |
| ------------------------------------------------- | ------- | ----------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `repository.configuration.sessionDurationSeconds` | Integer | Required    | Positive policy duration in seconds.                                                                                            |
| `backend.configuration.registryPath`              | String  | Required    | Absolute, normalized path to a UTF-8 JSON registry file. Maximum 256 KiB.                                                       |
| `version`                                         | Integer | Required    | Registry format version `1`.                                                                                                    |
| `backendId`                                       | String  | Required    | Must equal the Installation Backend ID.                                                                                         |
| `providerInstanceId`                              | String  | Required    | Stable identifier for this forge instance.                                                                                      |
| `origin`                                          | String  | Required    | HTTPS DNS origin, with an optional nonzero port. No URL credentials, path, query, or fragment.                                  |
| `repositories`                                    | Array   | Required    | At least one unique reference, numeric ID, and lowercase owner/repository path. Each Namespace can list at most 1,001 entries.  |
| `namespaces`                                      | Array   | Required    | Each repository has one or more Namespace entries with `namespaceId`, `sourceId`, and `maximumAccess` set to `read` or `write`. |

Example registry entry:

```json
{
  "version": 1,
  "backendId": "private-forge",
  "providerInstanceId": "engineering-forge",
  "origin": "https://git.example.test",
  "repositories": [
    {
      "repositoryRef": "private-app",
      "repositoryId": "42",
      "repository": "example/app",
      "namespaces": [
        {
          "namespaceId": "team",
          "sourceId": "gitea-app-source",
          "maximumAccess": "read"
        }
      ]
    }
  ]
}
```

Use the Gitea numeric repository ID as a string and the OCC Namespace ID.
The `git-read` and `git-write` profiles record the requested access. Neither
profile enables Git traffic on the stock runtime. The
registry stores the [managed Credential Source](../credential-sources.md) ID.
Keep its token in TokenService custody.

## Limits

Discovery and selection checks are available. Agent clone, fetch, push,
and credential withdrawal have no qualified Gitea runtime in the stock
Installation. The GitHub prepared sender and GitHub credential profiles do not
qualify a Gitea selection.

## Troubleshooting

- **No repository choices.** Check that the selected Installation uses the
  Gitea Backend and the registry includes the Agent's OCC Namespace ID.
- **Registry rejected at startup.** Check the registry file path, ownership,
  maximum size, HTTPS origin, and unique repository identities.
- **Deployment reports a missing verified protected Git recipient.** The
  selection passed policy checks. Stock protected delivery remains unavailable.
