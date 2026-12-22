# Installation network policy ceiling

The Installation stores one versioned network policy ceiling in PostgreSQL.
Preview, save, application admission, and deployment admission use its current
rules. Pending worker applications recheck them before provider effects. The
ceiling grants no access by itself; an empty ceiling permits no additions.
[Model and direct API requests](../sandbox-policies.md#managed-requests) and
[public repository metadata](../repository-credentials/access-levels.md#public-repository-metadata)
use separate authority.
Changes do not revoke running access or replace Sandbox Driver defaults.

`GET` and `PUT /installation/sandbox-network-policy-ceiling` require `administer`
on the server-selected Installation. The read returns `installationId`, `version`,
`rules`, `updatedAt`, and `updatedBy` in the standard data envelope. PUT takes
`{ expectedVersion, rules }`. A stale version returns a conflict. Successful
changes queue attributable [audit evidence](../../flows/audit-ledger.md) after commit.
Audit delivery can lag the saved version or fail independently.

`POST /installation/sandbox-network-policy-ceiling/validate` takes the same fields
with a draft `rules` value. It requires the same authority and checks the
version and shared rule validation without saving. The data envelope contains
`{ success: true, data: { rules } }` or
`{ success: false, error: { details } }`. Preview success grants no authority to
PUT, which repeats its checks. Preview and PUT accept up to 32 MiB, subject to an
explicit `maxBodyBytes` override, and check Installation authority before reading
the body.

Ordinary Agent policy reads expose the rules through their existing Agent and
SandboxPolicy permissions, without update attribution.

Trusted startup configuration seeds version 1 once from
`sandboxNetworkPolicyCeiling`. An omitted seed initializes an empty list.
Subsequent starts preserve saved rules, including an explicitly empty list;
a different seed produces a diagnostic, without replacing them. Missing,
unreadable, or invalid state causes dependent operations to fail explicitly.
Workers refuse startup until the API has initialized the ceiling. They never
initialize it or fall back to their startup configuration.

The API can save version 1 before it starts listening. If the first start fails,
restore API access and read the saved rules before resuming deployments.
If the rules need to change, send a PUT with the intended `rules` and use the
version you just read for `expectedVersion`. Read back the saved rules to verify
the change.

Saved state is the only runtime authority. Startup never reconciles existing
rules or disables administrator edits. API replicas need no ceiling ownership
lease or coordinated restart to change the saved rules. The retired
`sandboxNetworkPolicyCeilingOverwriteOnStartup` setting is rejected.

Each rule requires `id`, `binary`, `host` and inclusive `ports` ranges.
Use `binary: "/**"` to delegate access to the whole Agent. This OpenShell
example delegates access for a specific executable.

```yaml
sandboxNetworkPolicyCeiling:
  - id: approved-service
    binary: /usr/bin/python3.11
    host: service.example.com
    ports:
      - from: 443
        to: 443
```

The `binary` text must match exactly, including any glob. A symlink or alternate
interpreter path is a different value. A ceiling for `/usr/bin/curl` cannot
authorize a whole-Agent addition. For conflict checks, `/**` includes curl.

Each host pattern must cover the whole requested name or pattern.
`*.example.com` covers one DNS label, excluding the apex and deeper names.
OCC permits up to 262,144 public-only port ranges per snapshot after splitting
exact and wildcard coverage. Preview, save and deployment refuse larger results.
Combine duplicate additions or reduce the number of disjoint ports.

A wildcard never authorizes an IP literal or a private DNS answer. For
example, a ceiling for `*.example.com` on port 443 can authorize an exact
addition for `docs.example.com` on 443. That addition remains limited to
public addresses. Private answers require explicit ceiling coverage for
`docs.example.com` on that port with the same `binary`. This also applies
after DNS changes. Protected addresses remain excluded.

If the ceiling names `docs.example.com` on 8443 but covers 443 only via
`*.example.com`, a single addition for both ports permits private addresses
only on 8443. The revision keeps that distinction even if an administrator
expands the ceiling. [OpenShell](../drivers/openshell-sandbox.md#configuration)
and [Box](../drivers/strands-box.md#network-rules) refuse combinations they
cannot enforce.

For a Plugin route subject to the ceiling, an exact host needs exact ceiling
coverage for the same executable and every requested port. A wildcard alone
cannot authorize that route, even if the host currently resolves to a public
address. The public-only restriction for Agent additions cannot apply to an
independent Plugin request.

Adjacent port ranges can combine. Gaps remain unauthorized. See [network rules](../sandbox-policies.md#network-rules)
and [capacity limits](../sandbox-policies.md#installation-ceiling).

For a policy change, [review and save the limits](../../guides/topics/agent-sandbox-policy.md#manage-installation-network-limits).
