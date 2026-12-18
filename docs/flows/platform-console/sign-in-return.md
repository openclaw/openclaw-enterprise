---
created: 2026-10-15
updated: 2026-12-18
last_updated_session: authoring-run/f85aaa46-bbb7-4910-b139-e75a5e283a8b
---

# Console sign-in and destination recovery

## Overview

The console authenticates a browser session and restores a requested supported
page when the user can still access it. Agent recovery resolves an opaque key
after session admission. If the user cannot read Agent detail, the Console checks native access separately.

## Entry Points

- `apps/controller/src/console/console.mts:loadPage` checks the browser session.
- `apps/controller/src/console/console.mts:showLogin` offers available sign-in methods.
- `apps/controller/src/console/navigation.mts:createNavigation` validates page intents.

## Flow

An ordinary visit starts at the session check. After password sign-in or a
provider return, the Console also checks that the session matches this tab’s
sign-in.

```mermaid
graph TD
  A["Confirm this tab’s<br/>provider return"] -->|Confirmed| B["Check the<br/>browser session"]
  A -->|Cannot confirm| C["Show sign-in"]
  B -->|Missing or changed| C
  B -->|Valid| D["Resolve the destination"]
  D --> E["Check access and<br/>show the page"]
  E -->|Authorized return without read access| F["Check native access<br/>and show the result"]
```

If the session check is unavailable or the reply is malformed, **Retry**
repeats that check before any private reads. For an Agent link, the Console
resolves the key after confirming the session. If it cannot open the Agent,
it falls back to the Agents list.

## Execution Trace

### 1. Discover sign-in and bind the session

`apps/controller/src/console/console.mts:loadPage`, `readSession`, `showLogin`

On a cold visit, the shell's static “Loading OpenClaw Enterprise…” status paints
before any script runs; CSS shows it only after 400 ms, so a fast load never
flashes it. The independent async observer in
`apps/controller/src/console/startup-recovery.mts` handles the native entry-module
load error from `#console-entry` in `apps/controller/src/console/index.html`.
If the observer arrives after the error, it checks at window `load` (or immediately
if the document is already complete). While the `.startup-recovery` marker remains,
it reports that the Console could not load and offers **Reload page**. Clicking
the button reloads the same URL. If the observer is unavailable, the static text
still directs the reader to browser Reload. Recovery never automatically reloads
the page or retries API requests.

The healthy `console.mts` entry removes the marker synchronously before session
reads, so a slow or unavailable session follows its own path below. `loadPage`
takes the status over in place while checking the session and announces
“Checking session…” only if still pending after 400 ms.

`readSession` reads `GET /api/auth/session`. Of successful replies, only
`null` confirms that the browser is signed out. A non-null reply must include
`authenticated: true`, a nonblank `sessionKey`, and nonblank account ID, email,
and name. If the reply is malformed, the console shows **Session unavailable**
and withholds private content and reads. **Retry** repeats the session check.

`showLogin` reads `GET /api/auth/providers`. It offers Google first when
`google` is true. If the controller supplies an `oidcProviders` array,
`discoverOidcProviders` keeps the first valid entry for each route in server
order. Each entry must have a valid key, label and HTTPS endpoint. Its route
must be `oidc` or `oidc/<key>` for that key. Without an array, the Console
still uses `oidc: true` and a valid `oidcSignIn` to show one OIDC button.
Named sign-in requires a controller that advertises and serves the named routes.

During discovery, **Recovery sign-in** opens the password form. Discovery
preserves that choice, the input and keyboard focus. An explicit
`password: false` reserves passwords for recovery, even if the Console
cannot use any provider. In that case it asks the reader to contact an
Installation administrator. If discovery permits passwords, omits the policy
or fails, the form opens. If **Recovery sign-in** had focus, focus moves to Email.

Each button posts to `/api/auth/providers/<route>/start`. The redirect must
match the selected HTTPS origin and path and omit user information. Google
uses a fixed endpoint. While a request is pending, the Console ignores repeat
activation and keeps focus on the initiating control unless the reader
moves it. A late response cannot redirect a different view.

Before leaving, the Console sets the tab's `occ.console.signedIn` state to
`provider`. It then saves the route, label, `attemptId`, time and validated
destination in `occ.console.providerAttempt`. If it cannot save and read both
values, it stays on the form and asks the reader to check site storage.

On entry, `takeSignInReturn` checks the tab before reading the shared
session. A recognized `authError` at the Console root shows sign-in even
without an attempt. A matching route uses the saved label. Without an attempt,
the Console can use a cached label for display. A conflicting route, ambiguous
error, obsolete record or malformed attempt requires a fresh sign-in.

The Console removes the attempt before exchange and keeps the tab state
through confirmation. Only a return to the bare Console root can exchange
the attempt. The tab posts its ID once to the selected route's `/result`
endpoint. It sends the returned key as `x-occ-session-key` on the session
check. **Retry** in this page keeps that key. A missing or different session
requires a fresh sign-in. Exchange can fail because of a rate limit, outage,
origin refusal, removed provider or expired attempt.

A refusal discards the old destination and leaves the cookie alone. The tab
now requires a fresh sign-in (`restart`). Even if that write fails, the earlier
`provider` state without its attempt protects Back to the original login.
If storage permits removal but refuses writes, the Console removes the current
proof and keeps older records as evidence that this tab must restart.
The fixed fragment `/console/login#restart-sign-in` protects reload of the
refused entry when storage cannot record the refusal. With no earlier tab
state it cannot protect other history entries. A bare root return after
complete loss of tab state looks like an ordinary visit and can use the
browser session.

Password sign-in pins a supplied key. On a password-only Installation the
reply can omit it. The Console then compares the session email with the
normalized email it submitted before opening a page. This check cannot
distinguish two sessions for the same account. After an interrupted password
reply, an ordinary login can check the cookie on reload. A tab that must
restart instead asks the user to sign in again.

For a password rate limit (`429`), the Console shows the `Retry-After` wait.
Provider limits omit that header, so the Console suggests waiting a minute.
It explains an origin refusal separately. Other password refusals keep the
same message to avoid disclosing account state.

When login interrupts a recognized Console route, `navigation.mts` keeps
the page, validated Namespace ID, recognized Agent version and tab.
It drops unrelated query parameters.
Password sign-in carries this destination in the current view. A new link
can supply its own destination even if an older attempt remains or the tab
cannot read storage. Unreadable storage requires a fresh sign-in. A refusal
never uses a native fragment attached to the callback. A saved provider
destination must still pass validation and have a numeric timestamp no
more than ten minutes old and no later than the current time. The Console
opens it only after session confirmation.

Outside sign-in confirmation, a null session or an API `401` can retain a
validated route across login. A tab that previously had a session reports
expiry on a protected page. Logout clears the tab's signed-in mark and
destination. Sign-in checks access again. It never restores drafts or
replays a mutation. A `403` on a private read remains an access denial.
The login page accepts no return URL.

A native Agent recovery link can supply a 32-character lowercase hexadecimal key
in the console root fragment. `loadPage` removes the fragment before sign-in and
retains it across a failed session check, and resolves it only after session
confirmation with `GET /native-admin/return/:key`.
A valid authorized response routes to ordinary Agent detail when the account can read it. An
account with exact-Agent `administer` but no Agent read instead sees only the native administration
availability and launch control; the console does not reveal Agent detail, whether or not the
Namespace itself is readable. Failed or malformed responses open Agents, and a failed lookup
says so once. The [native Agent host](../agent-native-admin.md) redirects
a qualifying root or chat navigation here. Opening native chat still requires a separate user action.
If that recovery view's session expires, sign-in retains the opaque key and resolves it again
rather than trusting the prior result. A successful return also clears a same-session cached
native-status denial before the independently authorized availability read. If that status read
is denied, the recovery view explains that administration access changed and lets the operator
retry after access is restored. The recovery state is tab-local: reload and Back clear it, so the
operator must open the original native link again.

The callback message directs a disabled account to an administrator.
For a provider or service outage, it suggests trying later. The
[authentication flow](../local-password-authentication.md#3-construct-session-authentication)
owns the server side.

The browser stores the session token in an `HttpOnly` cookie. Console
JavaScript cannot read the token. The tab sends the separate session key.

In `apps/controller/src/auth/index.ts`, password sign-in calls
`requireTrustedBrowserOrigin` before the Better Auth server call. A supplied
`Origin` must match the configured Console origin. Without it, OCC rejects
`Sec-Fetch-Site: cross-site` but accepts CLI requests without browser headers.
Sign-out calls `requireSessionMutationOrigin`. It requires the configured
`Origin` and, if present, `Sec-Fetch-Site: same-origin`.

### 2. Authorize the destination

`apps/controller/src/console/console.mts:loadPage` confirms the account and
session binding before loading readable Namespaces or opening the requested
page. Agent and Namespace reads then follow their usual authorization rules; an
inaccessible resource remains unavailable. The admitted native recovery destination
is the exception to page rendering, not to authorization: it calls the existing
exact-Agent native-admin status endpoint and shows no Namespace or Agent fields. A
foreground recheck of an open Agent also confirms the session before refreshing
private reads.
When the Namespace read fails after the session resolved, the page offers **Sign
out** beside **Retry**, so an account refused with `403` is not stranded.
A session or Namespace read that does not reach the API (the browser is offline,
or the read times out) tells nothing about the session. A signed-in tab keeps its
shell, says that it could not reach OpenClaw Enterprise, and moves focus to
**Retry**. The page and Namespace data are cleared, as for other failures.
See the [parent flow](../platform-console.md#3-authorize-the-selected-page-resource).

## Debugging and Verification

The focused cases in `tests/browser/console.test.ts` exercise the console
against controller sessions and resource reads, including a late startup observer
after a native entry failure and during a pending session read. The two-tab
cases use real password sessions. With writes blocked on the refused return,
go Back through the provider to the original login before reloading. Only
discovery should run in that login. The second tab must still read its Agent.
With storage reads blocked, check that a new Agent or native link survives
password sign-in. After a temporary session failure, **Retry** must keep
the destination and any expected key without another exchange. The provider cases
simulate provider responses. The readable-Agent case intercepts the return lookup.
The restricted-account cases use the local Controller for return resolution and
native status. They cannot verify a deployed provider or native gateway.

The registered case “a session reply missing its binding blocks private reads
until Retry” in `tests/browser/console-refocus-focus.test.ts` checks that a
successful reply without a binding hides private content and sends no private
reads. After **Retry**, Namespace and Agent reads carry the confirmed binding.

## Related docs

- [Parent console flow](../platform-console.md)
- [External sign-in reference](../../reference/authentication/external-sign-in.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-18 14:20: Preserve native recovery through the confirmed sign-in flow. (authoring-run/f85aaa46-bbb7-4910-b139-e75a5e283a8b - dbc8c11de7523aab4a63bc025652b754348f5c05)

- 2026-12-07 13:00: Show the sign-in and session checks before destination recovery. (authoring-run/56f72f53-2fe7-44d3-a532-68faac5bd104 - 0db22fdc29a8c44d3ced669fc738caf3f8830b3c)

- 2026-12-07 10:53: Explain how the Console confirms sign-in across Back, reload and storage failures. (authoring-run/5ad6db94-60b5-44dd-82a6-279a905820cb - 0db22fdc29a8c44d3ced669fc738caf3f8830b3c)

- 2026-12-04 23:33: Remove the retired Secret detail link from sign-in return. (authoring-run/bb321b99-dc14-445a-b6d1-6f09838da4ba - aaf482fc9c7fca05a96a50d53f22b18891680724)

- 2026-11-24 10:03: Distinguish the session cookie and origin checks for sign-in and sign-out. (authoring-run/9f7e7f75-a9d9-41c1-9261-57b348b67fa5 - 265dfda012f6c161342bcc7a2f6c98d6fe0b919f)

- 2026-11-10 08:33: Keep password entry behind explicit recovery until sign-in discovery settles. (authoring-run/e3f98b7b-fd3a-415b-83f5-7b839709b761 - eef0b3f10d0e0f4ed09fd32086c84628c41f1b93)

- 2026-11-09 15:08: Remove direct GitHub discovery and membership errors in the accompanying changes. (authoring-run/e00c2688-0a25-4443-a852-69dea27e73d0 - daecab29c452af39945f5526257288771a77bdfc)

- 2026-11-04 22:07: Document Console startup failure and reload recovery. (authoring-run/b22db461-d5cf-40f5-b1c1-43443569364c - f18e8948b89cdeaabec5ae0f5824b23b7c82b906)

- 2026-11-04 12:53: Explain keyboard focus while sign-in is pending. (authoring-run/1ca69282-ea7b-4b53-8db4-3fdb81fc30e1 - 15f0c1d443090f1346dc3d94444dad2397cb4fdc)

- 2026-11-04 12:29: Document recovery from a malformed Console session reply. (authoring-run/e5be3034-9c43-4cba-9ba7-e7e2f487f042 - 9f1dcbeb2361006e7bea52d0cee595d9616ed16a)

- 2026-10-26 18:00: A Secrets page link's Secret ID survives sign-in. (2645)
- 2026-10-25: Preserve an exact-Agent native administration recovery path when Namespace read is unavailable.

- 2026-10-19 22:11: Document return to the requested page after session expiry. (authoring-run/e63eaa44-e02d-49aa-b1c6-4711bd49d919 - 332455338271720ef29c63e5e7fb209fa3da6ec2)

- 2026-10-15 20:27: Defer console or sign-in until the initial session is known. (authoring-run/98164c0a-da1e-45c5-9d9a-8f6649a3a9c3 - b899534fae0070fab31489d54a8763bb81e4842e)
- 2026-10-15 00:00: Move provider discovery and trace scoped sign-in destination recovery. (authoring-run/05ac6c84-8444-4dc1-8311-13c4e84369a3 - 91ac04d6919860b7d7386444468a3dc0ddc90481)
