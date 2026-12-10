# Public Git reads

By default, any process in an OpenShell or eligible Strands Box Sandbox can
clone and fetch public GitHub dependencies over HTTPS without an App. Use a `.git` URL for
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

- Omit the setting to follow Driver recommendations. OpenShell adds the
  `oce-public-git-reads` rule to new revisions. It skips the rule when an
  operator rule has that name or may overlap `github.com:443`, including
  numeric destinations, and keeps the operator rule.
- Set `[]` to disable optional defaults, for example to allow only selected
  repositories. Check other grants and retire older revisions.
- Set `[github-public-git]` to pin the rule. OpenShell and eligible Strands
  Box Installations support it. Startup rejects operator rules that conflict
  with it.

Remove a local `source-control` passthrough to combine public and managed Git.
Driver defaults use neither the
[delegation ceiling](../sandbox-policies.md#authority-and-admission) nor the
Agent addition allowance. Each deployment, including automatic deployment,
freezes the defaults on its new revision. Running revisions keep their defaults.

## Conflicts with Agent access

While the rule is in force, only managed Git can use `github.com:443`. The next
deployment of the Agent refuses:

- an Agent network addition that may reach `github.com:443`, such as
  `github.com`, `*.com` or a port range that contains 443. Policy saves refuse
  it too.
- a [direct Source](../credential-sources.md#bind-a-source-to-an-agent)
  Template destination on `github.com:443`, even on a disjoint path.
  `api.github.com` does not conflict.

The refusal names the conflict. Remove or narrow the addition or Template
destination, or set `sandboxNetworkPolicyDefaults: []` and deploy a new
revision. [Repository network policy](../sandbox-policies.md#repository-network-policy)
governs managed access only.

## Strands Box

Strands Box gets the default only with the managed stock launcher, the Strands
Box Credential Proxy and `github.com:443` in `policy.network.endpoints`.
Otherwise omission skips it and `[github-public-git]` fails startup. A direct
Source Template destination on `github.com:443` is refused as on OpenShell.
Box admits the same clone and fetch paths, with
[some differences](../../flows/agent-sandbox-policy.md#strands-box-public-reads).

Upgrade the Box runtime image together with the controller. An older image
sends the Git placeholder header on every github.com request, and GitHub
answers 401 to a public clone that carries it.
