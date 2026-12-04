---
status: Proposed
implementation_status: Not implemented
author: mrunalp
---

# Proposal: Exact-operation credential routes for parameterized API paths

- **ID:** RFC-20261203-exact-operation-credential-routes
- **Created:** 2026-12-03
- **Last updated:** 2026-12-03
- **RFC PR:** [#8144](https://github.com/openclaw/openclaw-enterprise/pull/8144)
- **Implementation plan:** None yet; the next step is a `plan` for this RFC
- **Related:** [#8123](https://github.com/openclaw/openclaw-enterprise/issues/8123) gap 4, [#8127](https://github.com/openclaw/openclaw-enterprise/pull/8127), [#8131](https://github.com/openclaw/openclaw-enterprise/pull/8131), [deployment request matches](../../packages/contracts/src/deployment-request-match.ts), [request paths](../../packages/contracts/src/request-path.ts)

<a id="problem-and-decision"></a>

## Summary

A credential request path can name an exact path or a terminal `/**` subtree,
so a Plugin Driver cannot admit an API operation whose path contains an ID,
such as Gmail `GET /gmail/v1/users/me/messages/{id}`. We propose a third path
form: a **single-segment wildcard** `*` that matches exactly one non-empty path
segment, for example `GET /gmail/v1/users/me/messages/*`. The Google Workspace
Plugin Driver emits these routes for parameterized operations. The OpenShell
Credential Proxy compiles them into L7 rules, so OpenShell injects the
credential only for the admitted method and path shape. A Credential Proxy that
cannot enforce the form refuses the deployment. No request guard is required.

## Motivation

With OpenShell TokenService custody, a dedicated OpenClaw Agent with the Google
Workspace plugin can list Gmail messages but cannot read one. `gog` sends
`GET /gmail/v1/users/me/messages/<id>`, and OpenShell denies it with
`policy_denied`. The cause is in
[`googleActions`](../../apps/controller/src/drivers/plugin/google-workspace/credential-policy.ts):
it emits no route for a path with a template, at
`TODO(operation-specific HTTP matching)`. Staged delivery has no request guard
(see #8127), so the Credential Proxy routes are the only per-request
enforcement. A route is either exact or a `/**` subtree.

A subtree such as `GET /gmail/v1/users/me/messages/**` would fix the symptom,
but it gives the credential to every `GET` below that prefix, including paths
that the reviewed operation map does not contain. #8123 records this concern,
and its automated triage requested security review before any route widening.

OpenShell can already enforce the needed shape. L7 rule paths use
`glob.match(pattern, ["/"], path)` in the 0.1.11 supervisor policy, so `*`
matches one segment. OCE contracts cannot express it yet.

<a id="scope"></a>

## Goals

- G1. A Plugin Driver can admit a parameterized HTTP operation as one exact
  method plus a path in which each parameter is one `*` segment.
- G2. OpenShell injects the credential only for requests that match an admitted
  method and segment shape. Other methods, extra segments and other paths stay
  denied.
- G3. Coverage, overlap and disjointness checks in TypeScript and PostgreSQL
  give the same answers for the new form, and every check fails closed when a
  component does not understand it.
- G4. The Google Workspace plugin can run `messages.get`, `threads.get` and
  `labels.get` under a `gmail.readonly` Template, with OpenShell custody or OCC
  custody.

## Non-goals

- Multi-segment templates such as `{+name}`. These keep no route.
- Wildcards in Template destinations, Agent network additions or the
  Installation ceiling. People keep entering exact paths or `/**` subtrees.
- Wildcards in a credential endpoint `path`. OpenShell matches endpoint paths
  with the Rust `glob` crate, where `*` can also match `/`.
- Validating parameter values. A `*` admits any single segment. The issuer
  still validates IDs and enforces the token's granted scopes.
- Restoring the request guard on staged revisions.

<a id="design"></a>

## Proposal

**Path syntax.** A request path keeps today's rules, plus one change: a path
segment can be exactly `*`. A `*` segment matches one non-empty segment that
contains no `/`. A segment cannot mix `*` with other characters. A terminal
`/**` keeps its current meaning. A path can use both forms, for example
`/v1/*/items/**`. `validRequestPath` accepts the new form only where the caller
opts in. The opt-in is for Plugin Driver credential requests, not Template
destinations.

**Relations.** One owner, `packages/contracts`, defines three relations. The
OpenShell Proxy, admission and the PostgreSQL validator use them instead of
copying logic.

- **Covers** (`pathCovered`): a pattern covers a path when every path it
  admits is admitted by the other pattern. A subtree covers a wildcard path
  below its base. A wildcard covers an exact path of the same length when each
  segment matches. A wildcard path does not cover a subtree.
- **May overlap**: two patterns may overlap when some concrete path matches
  both. The OpenShell overlap checks use this relation; today they use
  coverage in both directions.
- **Disjoint**: unchanged in meaning. Requests are disjoint when their paths
  cannot overlap, or when they are HTTP requests with different methods.

**Producers.** The Google Workspace Plugin Driver replaces each single-segment
`{param}` with `*`, after `{userId}` becomes `me` for Gmail. It emits the route
only when a sample value still selects the same supported operation. It skips
`{+param}`. No other bundled Plugin Driver changes.

**OpenShell Credential Proxy.** The Proxy compiles each wildcard route into a
credential-bound endpoint whose `path` is the route's fixed prefix as a `/**`
subtree. Its L7 rule then allows the exact method and the wildcard path.
OpenShell injects the credential only when both match. Existing checks
(`openShellPushedPolicyMatches`, route overlap and metadata routes) use the
"may overlap" relation, so a wildcard route still makes the Proxy refuse
another rule that can reach the same paths.

**Other Credential Proxies.** The Strands Box Credential Proxy admits no
Plugin credential bindings today, and
[`supportsStockPolicy`](../../apps/controller/src/drivers/sandbox/strands-box/model.ts)
rejects any direct request path that fails `validRequestPath`. Because the
wildcard form is opt-in, Strands Box keeps refusing it, and the deployment
fails before any Sandbox or credential write.

**Failure behavior.** Every consumer fails closed. An unknown or malformed
pattern is invalid, and existing overlap helpers already treat invalid paths as
overlapping. A revision saved before this change keeps its exact routes and
behaves the same.

## Interface changes

### APIs

No changes. Request paths appear only in Driver-produced deployment policy, not
in public API input. Template destination validation is unchanged.

### IAM

No changes.

### Database entities

| Entity                                                | Change                                                                                                                                                                                                                                                            | Persistence semantics                                                                                               |
| ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `occ.agent_revisions` credential deployment validator | A migration replaces the validator from [`0108_credential_request_headers.sql`](../../migrations/0108_credential_request_headers.sql) so that network-allowance coverage of injection requests accepts `*` segments with the same "covers" relation as TypeScript | Existing rows keep validating. A row with a wildcard request that no network allowance covers fails the constraint. |

### Driver contracts

- **`DeploymentRequestMatch` path syntax** (`packages/contracts`): adds the
  `*` segment for HTTP request policies, plus the "covers" and "may overlap"
  relations. This changes required behavior for every Credential Proxy, so it
  is a Driver contract change.
- **Credential Proxy required behavior:** a Proxy must enforce each admitted
  wildcard route exactly, or refuse the deployment. The OpenShell Proxy
  enforces it; the Strands Box Proxy refuses it.
- **PluginDriver:** no interface change. The Google Workspace Driver emits the
  new form.

## Simplifications

The smallest alternative is fixed-prefix subtree routes. That needs no contract
change, but it hands the credential to unmapped paths and depends on the
issuer's scope checks alone. Another alternative, a mandatory request guard on
staged revisions, would bring back a second enforcement point and the guard
deployment that staged delivery avoids. This proposal reuses the L7 rule
matching that OpenShell already performs.

It removes the `TODO(operation-specific HTTP matching)` gap in
`google-workspace/credential-policy.ts`. No infrastructure simplifications.

## Acceptance Criteria

- **AC1 (G1, G3).** Contract unit coverage for `validRequestPath`, the "covers"
  and "may overlap" relations and `disjointRequests`, including mixed `*` and
  `/**`. The PostgreSQL validator accepts and rejects the same cases, proved in
  the PostgreSQL integration lane.
- **AC2 (G2).** An OpenShell integration case stages a Google binding with a
  wildcard route against the controlled Gateway. The loaded policy contains a
  credential endpoint at the fixed-prefix subtree and an L7 rule with the exact
  method and wildcard path. The Proxy refuses an overlapping non-credential
  rule.
- **AC3 (G2, G4).** A live dedicated OpenClaw Agent with OpenShell custody and
  a `gmail.readonly` account runs `messages.list` and `messages.get` and
  succeeds. In the same turn, `GET /gmail/v1/users/me/messages/<id>/extra`
  and a `POST` to a wildcard path are denied by the supervisor (`engine:l7`).
  OCSF logs are the evidence.
- **AC4 (G3).** Strands Box refuses a direct credential request with a
  wildcard path before any Sandbox or credential write.
- **AC5 (G4).** The live check in AC3 also passes with OCC custody.

## Open questions

- Should the opt-in be a Driver-declared capability in the Credential Proxy
  registration, or a validation result from `supportsCredentialDeployment`
  alone? Credential Proxy maintainers can decide this.
- Should Template destinations eventually accept `*`? This RFC excludes it.
