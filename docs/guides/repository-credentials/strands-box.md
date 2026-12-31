# Enable GitHub for managed stock Box

Before [stock Box bootstrap](../deploy/strands-box-installation.md), set
`stockBox.github` to `true` in the site JSON. Keep
`stockBox.credentialDelivery: "managed"` and the existing phase, images and
tenant settings. The optional field accepts only a boolean; the old strings
`"git"` and `"git-and-api"` are invalid.

Omission or `false` leaves the GitHub Backend and Repository Driver unconfigured.
`true` registers the built-in Backend for Console-managed access. It creates no
App, Client, Source, grant or prepared repository sender. Model-only Agents can
run before GitHub enrollment.

## Approve access separately

1. [Register the GitHub App](../repository-credentials.md#register-the-app).
2. [Approve and assign repositories](../repository-credentials.md#assign-repositories).
3. Select the account and repositories on each Agent, then review its
   [Git and API permissions](../../reference/repository-credentials/access-levels.md).

OCC derives each revision's authenticated Git and API routes from these reviewed
grants. The profile adds no endpoint allowlist, static registry or repository
ceiling. Enabling the Backend does not authorize an operation.

## Choose public defaults independently

Top-level `sandboxNetworkPolicyDefaults` remains independent of `stockBox.github`:

- Omit it to use the Driver recommendation, including public Git reads.
- Set `[]` to disable optional defaults.
- Set `["github-public-git"]` to select the public Git default explicitly.

Review other grants and retire older revisions when restricting access.
[Repository metadata reads](../../reference/repository-credentials/access-levels.md#public-repository-metadata)
use authenticated GETs for reviewed GitHub App grants. Broader REST operations
require their own permissions.

## Keep the installation selection fixed

Keep both settings unchanged through bind and unbind. The transition tool
compares the rendered predecessor with the mounted configuration and refuses
unrelated changes before writing staged values. It cannot enable GitHub during
bind or convert unsupported deployments.

Offline profile and PostgreSQL checks do not establish live admission, hosted
Git operations or EKS qualification. Complete the installation's approved
verification before enabling real access.
