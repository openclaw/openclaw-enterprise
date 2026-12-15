# Public Git reads

The default rule lets any process in an eligible Sandbox clone and fetch
public GitHub dependencies over HTTPS without an App. OpenShell can use
the rule without Credential Proxy. The [Box deployment block](../drivers/credential-proxy.md#limits)
also affects this default. Use a `.git` URL for
[managed private access](access-levels.md#native-git-delivery): a selected
private repository addressed without `.git` is sent without the credential, so
Git asks for a username or reports 401. The public rule
does not grant push, API, LFS object, release archive or gist access. GitHub
decides what anonymous callers can read. Callers can supply their own
credentials. On this route, a process can send GitHub any `owner/repo` path and
a request body that the Sandbox does not inspect. Withdrawing managed access
leaves public reads intact.

## Select the default

The Installation root setting `sandboxNetworkPolicyDefaults` selects optional
Driver rules. Startup rejects unknown, duplicate or unsupported names.

- Omit the setting to follow Driver recommendations. OpenShell and
  [managed stock Box](#strands-box) add `oce-public-git-reads` to new revisions
  unless an operator rule uses that name or may overlap `github.com:443`.
  The operator rule stays in effect.
- Set `[]` to disable optional defaults, for example to allow only selected
  repositories. Check other grants and retire older revisions.
- Set `[github-public-git]` to pin the rule. OpenShell and eligible Strands
  Box Installations support it. Startup rejects operator rules that conflict
  with it.

Remove a local `source-control` passthrough to combine public and managed Git.
Driver defaults use neither the
[delegation ceiling](../sandbox-policies.md#installation-ceiling) nor the
Agent addition allowance. Each deployment, including automatic deployment,
freezes the defaults on its new revision. Running revisions keep their defaults.

## Conflicts with Agent access

While the rule is in force, only managed Git can share `github.com:443`. OCC
refuses the next deployment in these cases.

- An Agent addition may reach `github.com:443`, for example `*.com` with a port
  range that includes 443. Policy saves refuse it too.
- A [direct Source](../credential-sources.md#bind-a-source-to-an-agent)
  Template targets `github.com:443`, even on a disjoint path.
  `api.github.com` does not conflict.

Remove or narrow the addition or Template
destination, or set `sandboxNetworkPolicyDefaults: []` and deploy a new
revision. [Repository network policy](../sandbox-policies.md#repository-network-policy)
governs managed access only.

## Strands Box

**Unavailable on Box 0.3.3.** The default needs the managed stock launcher
and its [Credential Proxy](../drivers/credential-proxy.md#limits).
Other Box configurations skip the default and reject `[github-public-git]`
at startup. To use the default, omit overlapping rules in `policy.networkPolicies`.
Box admits the same clone and fetch paths, with
[some differences](../../flows/agent-sandbox-policy.md#strands-box-public-reads).

Upgrade the Box runtime image together with the controller. An older image
sends the Git placeholder header on every github.com request, and GitHub
answers 401 to a public clone that carries it.
