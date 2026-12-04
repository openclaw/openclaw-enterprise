# Review the Agent detail layout

Simulations cannot verify persistence or runtime behavior.

Start **Agent detail / First version** on desktop. Focus the selected tab. Press End, then Left.
Narrow the same window to 920, then 390 px. Neither fade obscures the penultimate label
or focus ring. The panel stays open.

Create `theme.json` from each [pale and dark fixture](../../tests/browser/console.test.ts).
Run `OCC_CONSOLE_THEME_DIR=path/to/theme npm run storybook:build`.
In the iframe URL, replace `frame.html` with `frame-themed.html`.

Test desktop clicks, then keyboard at 390 px.

- **Agent detail / Layout** — Configuration → Plugins (Right Arrow, Enter).
- **Credentials / Connection Templates** — Credentials → Connection templates (Tab, Enter).

Check focus before Enter and with Shift+Tab. Only the selection has a solid
2 px bottom border matching its text color.

Select **Plugins** in **Pages / Agent detail / Plugin selections, viewer cannot
update the Agent** and **Plugins in admitted version**. At 390 and 920 px,
the full plugin ID and indented JSON fit the card without horizontal scrolling.
Tab from **Plugins** to JSON. On desktop, the ID fits one line.

At 1280 × 1000 in **Pages / Agent detail / Edit Configuration**, make a valid edit.
Scroll **Save Configuration** near mid-screen, with **Danger zone** below the
viewport. Save. **Edit Configuration** receives focus onscreen. **Danger zone**
stays below the viewport. See the delayed signed-in save in
`tests/browser/console-agent-saves.test.ts`.

Reopen **Edit Configuration**. In **Configuration JSON**, select a few characters
with Shift+Left. Switch browser tabs and return. After the access check, press
Shift+Left again. The selection should extend one more character to the left.

At desktop and 390-pixel widths, open **Pages / Agent detail / Channels access
could not be checked on tab return** in its own preview tab. Open **Edit Slack**
with the keyboard, then choose **Cancel** and confirm focus returns to **Edit
Slack**. Switch to another browser tab and return. The fixture returns one
HTTP 503 for the Agent permission check. Confirm **Channels** stays selected
and receives focus. Read the access-check message on the Channels panel and
check that the Slack card and **Deploy new version** describe why their actions
are unavailable. Choose **Refresh** in the page header and check that **Edit
Slack** is available again and the access-check message clears. Reload the
preview to repeat.

After Cancel, scroll to the bottom with **Channels** in view. Switch browser
tabs and return twice to see the failed check and recovery. Each time, the
Channels tab should stay in the same place on screen unless the page is too
short to allow it.

For retained Harness settings, open **Pages / Agent detail / Retained Harness
history** (`retainedHarnessHistory`). Load older versions, select v1 and read the
saved-settings warning,
then return to v2 and confirm its Configuration remains readable. In **Retained
Harness without overrides** (`retainedHarnessWithoutOverrides`), choose **Open
draft**, then **Harness destination**. Only **Use Installation default** and
**Override model provider** are available: absent settings cannot be retained.
Switch to the override and back without deploying. Capture the warning, readable
current version, and chooser interaction as simulated UI evidence; the PostgreSQL
migration-history regression separately verifies the real read responses.

At desktop and 390-pixel widths, open **Pages / Agent detail / Gateway password
save in progress** (`gatewayPasswordSaving`). Confirm editing and deployment stay
unavailable while the save is pending. Storybook simulates the pending save and
does not stage malformed History state. For real Back during a held save, and
Back and Forward after it completes, use these tests in `tests/browser/console-drafts-kept.test.ts`:

- `Back during a Configuration save preserves the previous Agent tab`
- `Back during a Configuration save survives a synthetic marker that wraps to zero`
- `Back during a Configuration save survives a synthetic marker outside the history stack`
- `Back during a Configuration save leaves an overflowing synthetic marker untracked`

At both widths, open **Pages / Agent detail / Agent unavailable** (`agentMissing`).
Confirm the heading is **Agent details** and the panel says **Resource unavailable**,
without an Agent name. Choose **← Agents** (Back to Agents) and confirm the
collection heading is **Agents**.

At both widths, open **Pages / Agent detail / Retry a direct Agent link**
(`agentReadInterrupted`) directly in its own preview tab, without navigating from
the Agents list. Confirm **Agent details** and **Request unavailable** appear
without an Agent name. Use Tab to reach **Retry** and press Enter. The next read
uses the normal fixture response: confirm the H1 becomes **Research assistant**
and receives keyboard focus. This story simulates one failed GET with status 503.

At desktop and 390-pixel widths, open **Pages / Agent detail / Revision history
rejects with null** (`revisionRejected`, Storybook ID
`pages-agent-detail--revision-rejected`). The fixture rejects only the Agent's
revision-history GET with raw JavaScript `null`, with no HTTP status. The draft
Configuration GET uses its normal fixture response. Confirm **Version history
unavailable.** is visible, with no **No readable versions** message or **Load
older versions** control. Read the draft, open **Edit Configuration**, then
**Cancel**. Confirm **Deploy new version** stays unavailable and says version
history is required before deploying. The separate **Revision history
unavailable** (`revisionError`) preview still simulates HTTP 403. This null
rejection is simulated UI proof, not a normal browser network failure or proof of
backend persistence or deployment.

Open **Pages / Agent detail / Runtime Logs Source Switch After Rate Limit**
(`pages-agent-detail--runtime-logs-source-switch-after-rate-limit`). Wait for
Gateway output, select **Agent (Harness)** under **Source**, then choose **Refresh
logs** once the Agent output appears. Switch back to **Gateway** while the
five-second retry message is visible. **Reading output…** should replace the old
output and retry message. Wait past five seconds, while the Gateway read is still
pending, and confirm the message stays gone. After about ten seconds from the
switch, **gateway listening** appears. Reload to repeat.

**Runtime Logs Refresh Rate Limited** (`RuntimeLogsRefreshRateLimited`) tests
one source. Both stories simulate responses.
`tests/browser/console-agent-logs.test.ts` checks switching sources through
the Controller’s Console API.

Open **Pages / Agent detail / Deployment regains Secret operate on refocus**
in a new tab. Select **Deploy new version**. Its accessible description names
the Secret. Switch tabs and return. The simulated grant clears the refusal and
enables Deploy on that draft without a Deploy request.
In **Deployment needs Secret operate**, access stays denied.

In **Current version's Sandbox lost**, revisit the version. Check the warning.

In **Bootstrap failure with cleanup pending**, hover over **Deployment** (scroll
sideways on phones). When v7 fails, the tab stays put. Click without moving.
Check v7’s failed record, pending cleanup and v6 selection. One check changes
**Sandbox running** to **Sandbox lost**, offering **Deploy a new version**.
Cleanup triggers no more checks. Refocus **View deployment**. After cleanup,
Enter opens v7.

Both “A parked click” tests in `tests/browser/console-agent-overview.test.ts`
scroll v1’s **Configuration**. When the fixture activates v2, click near
**Deployment**’s top edge without moving. v1’s tab opens. Repeat over
**Draft credentials**.

On a disposable Controller, copy v1’s **Draft credentials** link. Open signed out,
sign in, reselect v1 and press Enter. Slow reads keep v1 and “Still checking…”
visible until **Credentials** opens. Repeat signed in.

1. Open **Pages / Agent detail / New version activated**
   (`deploymentSucceeded`, `pages-agent-detail--deployment-succeeded`).
   Check the H1’s Agent name is legible at both widths. The summary
   distinguishes Selected for service, Latest visible deployment and
   Live serving. Changing **Viewing version** leaves the service target unchanged.
   At both widths, choose **Open draft**. The new-version notice has an even,
   neutral border without a blue stripe. It stays visible after **Edit Configuration**.
   Choose **Open preview in its own tab**. At 390 px wide, zoom to 200%
   (195 CSS px). Tab to **Viewing version**. Its label should wrap above the
   picker. Use Home to view **Draft**, then Tab back and
   select a numbered version. Check both remain readable without horizontal
   scrolling and leave the service target unchanged.
2. Open **Deployment**. Expand **Deployment details**, read the viewed version's
   record, and run diagnostics. Switch to Configuration and back: the record and
   results remain. **Logs** still opens the viewed version's output.
   Check **Pages / Agent detail / Deployment snapshot unavailable**. The viewed
   version's error and **Retry** appear inside Deployment. Retry restores its
   record and diagnostics without changing the viewed version or tab.
   In **Repository Access Redeploy Required**, choose **Refresh
   record**: both Completed outcomes remain and the repository guidance appears.
   View v6 and open Deployment: its record has no notice, while activity still
   identifies v7. Return to v7 and use **Refresh deployment**. No browsing or
   refresh action sends a deployment request. Repeat at phone width. This is
   simulated presentation proof; no notice does not establish healthy Git access.
3. Open **Pages / Agent detail / Long version history**. Load older pages. The
   viewed version stays selected; the last page returns focus to its picker.
4. Open **Components / Native admin / Available**. **Open Agent UI** opens the
   selected version's interface directly in a new tab. Review the target and
   Gateway managed-mode warning. Check stopped, unsupported, denied, and failed
   status stories: no enabled launch link appears without available access.
   In **Browser chat off**, the panel says browser chat is off and offers
   **Open draft** and **Browser chat settings**. In **Browser chat off,
   read-only caller**, it asks you to ask someone who can edit the
   Configuration and offers no settings link.
5. Open **Components / Workspace / Workspace Navigation** (Keep unsaved files).
   Clear User context.
   Switch files and check their role descriptions and Unsaved indicators.
   Check that selection survives switching Agent tabs. Select Instructions,
   open Namespaces and go Back. The draft survives and warns that AGENTS.md
   changed. Enter `Previous guidance` and repeat that round trip. The warning
   stays visible and Save stays enabled. Enter `Updated guidance` to match
   the simulated file. The warning clears and Save is disabled. Edit and save
   AGENTS.md, then reload USER.md. Each action affects only its file.
6. Repeat file selection on a phone using **Workspace file**. Check the editor
   fits the screen. Check Missing file, Save needs Agent operate, Write outcome
   unknown, and Reread keeps a focused editor's caret. A deployment poll must
   preserve the selected file, caret, and unsaved content.
   Check **Components / Workspace / Reread after a version change**: a confirmed
   missing file shows **Missing** in the tabs and phone picker. The browser
   regression also checks that a later missing-file response clears a previous
   **Needs attention** indicator.
   In **Components / Workspace / File reads fail**, one notice names the four
   files. Each editor shows the message and request ID. No file shows
   **Needs attention**. Choose **Retry** and check that the notice disappears
   and the four files load.
   At desktop and phone widths, open **Components / Workspace / Retry a failed
   read**. Start Retry, then scroll to the bottom while the reply is pending.
   Check that the full request ID changes without moving the editor or actions
   and that Retry keeps focus.
7. Open **Pages / Agent detail / New version in progress, then current**. Follow
   the reset steps to test a stationary pointer on **Refresh deployment** through
   completion and the delayed overview reread. Clicking during that reread gives immediate
   busy feedback and schedules one refresh. Reset, Tab to
   **v7** under **Latest visible deployment**, and wait for **Completed**. Focus
   stays visible and Enter opens v7’s **Deployment**.

8. In **New version queued**, check the picker’s keyboard round trip. Fold
   **Deployment details** and Tab to **Run diagnostics for this version**. Polls
   preserve the fold, focus and button position. Repeat expanded at both widths.
   **Deployment activity loading** shows **Deploying version** on Configuration
   after the reply. **Deployment activity unavailable** stays neutral.
   In **New version in progress, one status read fails**, open Deployment before
   the failed poll. The fold stays as chosen. The selected record shows the error
   outside it, with one alert. Terminal completion can expand the details. In
   **Deployment activity unavailable**, fold the error and choose **Refresh
   deployment** to show the repeated error and reopen the details.
   In **Diagnostics focus when deployment completes**, open the preview in its
   own tab. Fold **Deployment details**, Tab to **Run diagnostics for this
   version**, then scroll until the focused button is fully inside the viewport’s
   lower edge. When **Completed** arrives, details open and the button remains
   visible and focused. Check desktop and phone. On phone, reload, repeat and
   scroll to the top after tabbing. Opening the details should preserve this position.
   In **Refresh deployment focus when a newer version appears**, open the preview
   in its own tab. Fold **Deployment details** and Tab to **Refresh deployment**.
   About five seconds after queued v7 appears, the quiet poll starts. The button
   remains enabled. Press Enter during the next six seconds. It becomes busy
   immediately and keeps focus as v8 loads. The simulated 503 opens the details
   with a retry notice. **Refresh deployment** is enabled and focused. Reset and
   repeat, pressing Shift+Tab while pending. Focus stays on **Deployment
   details** when the retry notice appears. Enter folds and Space reopens. The real
   Controller regression is in
   `tests/browser/console-agent-detail-2.test.ts`.
   Reset with v7’s details open. Refresh during the quiet poll and hold the
   pointer over **Refresh record**. Click without moving when v8 shows its retry
   notice to refresh v7’s record. Repeat, clicking while v8 loads.
   In **Fold deployment details while a newer version loads**, open v7’s details
   and choose **Refresh deployment**. As v8 loads, details remain open. Fold
   before the eight-second reply. **Latest visible deployment** then shows v8
   queued. Details stay folded and v7 stays selected. Repeat without folding
   to confirm the details stay open.
   These stories simulate responses. Run
   `tests/browser/console-deployment-activity.test.ts` for real Controller
   cases covering queued → 503 → queued, queued → running,
   terminal completion with diagnostics focused, final 403/404, and delayed
   success after refusal.

9. Open **Authentication failed, binding editor cannot deploy**
   (`credentialRejectedBindingEditor`). Expect a startup authentication error
   without a provider status. Follow **Open Credentials**, check focus and save.
   Agent update, Configuration read and source operate permit this edit.
   Secret update is separate. Expect a request for Agent deploy. Deployment
   remains unavailable. Repeat at phone width.
10. Open **Authentication failed, hidden Secret updater cannot rebind**
    (`credentialRejectedHiddenSecretUpdater`). Recovery and draft guidance must
    explain Secret update for replacement and source operate for rebinding and
    deployment. Configuration editing and Agent deploy do not supply that grant.
    Recovery must not link to the disabled authentication editor or expose the
    hidden Secret ID or name. Inspect Credentials through its tab and repeat at
    phone width. This is simulated guidance and non-disclosure proof only: the
    fixture's hidden-Secret flag also blocks its PATCH path. It cannot establish
    that an actor with update but no read can replace a known Secret in place.

These two previews require an owner build and walkthrough. Fixture permission
answers are not IAM enforcement; saved feedback is not backend persistence proof.

Open **Pages / Agent detail / Danger zone on Configuration** on desktop and phone.
Switch from Workspace files to Configuration to see stop status and deletion controls.
Switch back to verify the entire card disappears.

Open **Components / Deletion / Status unavailable after deletion request** on
desktop and at 390 px. Wait for the status check to return you to **Agents** in
the same Namespace. Check that an information notice above the list says deletion
was requested and cleanup could not be confirmed. The row still shows **Deleting**.
Open **Namespaces**, then return to **Agents** and check that the notice has cleared.
Use **Reset story** to repeat the simulated status response.

11. In **Components / Stop Agent / First Deployment Failed**, no version is
    selected. Newer queued work may be hidden, so **Stop Agent** stays enabled.
    Cancel the confirmation, then reopen and confirm. The result replaces the
    action description without repeating it. **Denied** has no Stop control.
    In **First deployment queued**, Stop reports **Deployment cancellation
    requested** without claiming cleanup finished. Controller and Native IAM tests
    cover mixed-history filtering, Stop authorization and clearing the result
    after another actor deploys and stops.

In **New version completes, Agent reread fails**, **Configuration** shows
v7 as **Deployed version** and v6 as **Last known selection**. In **Deployment**,
**Refresh deployment** confirms v7. View v6, return to **Deployment** and refresh.
Confirm v6 stays open with v7 selected.
