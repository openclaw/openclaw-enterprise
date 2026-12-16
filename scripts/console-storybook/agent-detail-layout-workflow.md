# Review the Agent detail layout

Simulations cannot verify persistence or runtime behavior.

In **Agent detail**, select **Deploy new version** in **Stop required before
deploying a new version** and **Stop already requested**. Follow the error’s recovery steps.

In **Pages / Agent detail / Startup credential uses Installation destination**,
deploy with **Development mode** off. After refusal, select it and deploy again.
Verify **Development mode on**. Reopen the draft and check that the box is clear.
Repeat at 390 px. Check the same choice in **Create Agent / Initial deployment
opens its Agent**.

On desktop and phone, open **Chat without operations or version access**.
Check for the **Chat access** badge and the **Open chat** link. The recipient can
read **Workspace files** but cannot save changes or stop the Agent. Open
**Share an Agent** and compare **Chat** with **Native administration**. Only
Native administration requires the confirmation box.

Check **Current Configuration Reader** for **View access**, the snapshot and
workspace Reload. Check **Runtime Status Only** for Pod status. Compare draft,
save and log access.

In **First version**, focus the selected tab. Press End, then Left.
Resize from desktop to 920 and 390 px. The penultimate label, focus ring and
open panel stay visible.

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

At desktop and 390 px, open **Channels access could not be checked on tab
return** in its own tab. Use the keyboard to open and cancel **Edit Slack**.
Focus returns to **Edit Slack**. Switch browser tabs and return. One HTTP 503
keeps focus on **Channels**. The Slack card and **Deploy new version** explain
why actions are unavailable. **Refresh** restores editing. Reload to repeat.

After Cancel, scroll down with **Channels** visible. Refocus twice. The tab
keeps its position through the failed check and recovery if the page has enough
scroll room.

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

At desktop and 390 px, open **Revision history rejects with null**
(`pages-agent-detail--revision-rejected`). Only revision history rejects with
JavaScript `null`. **Version history unavailable.** appears without **No readable
versions** or **Load older versions**. Open and cancel **Edit Configuration**.
**Deploy new version** stays unavailable and explains that it requires history.
**Revision history unavailable** (`revisionError`) simulates HTTP 403.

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

Open **Pages / Agent detail / Deployment regains Credential Source operate on refocus**
in a new tab. Select **Deploy new version**. Its accessible description names
the missing Credential Source authority. Switch tabs and return. The simulated grant clears the refusal and
enables Deploy on that draft without a Deploy request.
In **Deployment needs Credential Source operate**, access stays denied.

In **Current version's Sandbox lost**, revisit the version. Check the warning.

Open **Completed deployment fails on return** in its own tab. Wait until v1’s
summary and deployment record show **Completed**, then switch tabs and return.
When the picker marks v1 **Failed**, neither may retain **Completed** during the
delayed record load; both then show **Failed**. v1 stays in view, no version is
selected for service, and neither refresh button is touched. Storybook simulates
the maintenance failure.

Open **Plugins while deployment status loads** separately. At desktop and phone
widths, hover over **Plugins** until **Queued** appears. Click without moving.
The tab should open.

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
   viewed version stays selected. If focus stays on **Load older versions**, the
   last page returns focus to **Viewing version**. Follow the story steps to
   check that you can also move focus while a page loads.
4. Open **Components / Native admin / Available**. **Open Agent UI** opens the
   selected version's interface directly in a new tab. Review the target and
   Gateway managed-mode warning. Check stopped, unsupported, denied, and failed
   status stories: no enabled launch link appears without available access.
   In **Browser chat off**, the panel says browser chat is off and offers
   **Open draft** and **Browser chat settings**. In **Browser chat off,
   read-only caller**, it asks you to ask someone who can edit the
   Configuration and offers no settings link. Both explain when an operator
   must stop the Agent and wait for shutdown before deploying the draft.
5. In **Components / Workspace / Workspace Navigation** (Keep unsaved files),
   clear User context. Switch files and check role descriptions, **Unsaved**
   badges and selection across Agent tabs. Select Instructions, visit Namespaces
   and go Back. The draft survives with an AGENTS.md change warning. Repeat with
   `Previous guidance`. The warning remains and Save stays enabled.
   `Updated guidance` matches the file, clears the warning and disables Save.
   Edit and save AGENTS.md, then reload USER.md. Each action affects only its file.
6. Select files with the phone's **Workspace file** picker. Check editor fit,
   **Missing file**, **Save needs Agent operate** and **Write outcome unknown**.
   In **Reread keeps a focused editor's caret**, deployment polling preserves
   selection, caret and edits.

   **Reread after a version change** shows confirmed absence as **Missing** in
   tabs and the picker. The browser test checks that this clears **Needs attention**.

   In **File reads fail**, one notice names all four files. Each shows its error
   and request ID without **Needs attention**. Retry clears the notice and loads all four.

   In **Retry a failed read** on desktop and phone, start Retry and scroll to the
   bottom before the reply. The full ID changes. The editor, actions and Retry
   focus stay put.

7. Open **Pages / Agent detail / New version in progress, then current**. Follow
   the reset steps; park the pointer on **Refresh deployment** through completion
   and the delayed overview reread. Clicking during the reread immediately shows
   busy feedback and schedules one refresh. Reset, Tab to **v7** under **Latest
   visible deployment**, and wait for **Completed**. Focus stays visible; Enter
   opens v7’s **Deployment**.

8. In **New version queued**, check the picker’s keyboard round trip. Fold
   **Deployment details**, Tab to **Run diagnostics for this version**, and confirm
   polls preserve the fold, focus and button position. Repeat expanded at both widths.
   After the reply, **Deployment activity loading** shows **Deploying version** on
   Configuration; **Deployment activity unavailable** stays neutral.
   In **New version in progress, one status read fails**, open Deployment before
   the failed poll: the fold stays as chosen, and the selected record shows one
   error alert outside it. Terminal completion can expand details. In **Deployment
   activity unavailable**, fold the error and choose **Refresh deployment**: the
   error repeats and details reopen.
   Open **Diagnostics focus when deployment completes** in its own tab. Fold
   **Deployment details**, Tab to **Run diagnostics for this version**, and scroll
   the focused button fully inside the viewport’s lower edge. At **Completed**,
   details open; the button stays visible and focused. Check desktop and phone.
   On phone, reload, repeat, then scroll to the top after tabbing; opening details
   preserves that position.
   Open **Refresh deployment focus when a newer version appears** in its own tab.
   Fold **Deployment details**, Tab to **Refresh deployment**, and wait about five
   seconds after queued v7 appears for the quiet poll. The button stays enabled.
   Press Enter within six seconds: it immediately becomes busy and retains focus
   while v8 loads. The simulated 503 opens details with a retry notice;
   **Refresh deployment** is enabled and focused. Reset and repeat; press Shift+Tab
   while pending. Focus stays on **Deployment details** at the notice. Enter folds;
   Space reopens. Real Controller regression:
   `tests/browser/console-agent-detail-2.test.ts`.
   Reset with v7’s details open, refresh during the quiet poll, and park the pointer
   over **Refresh record**. Click without moving at v8’s retry notice: v7’s record
   refreshes. Repeat, clicking while v8 loads.
   In **Fold deployment details while a newer version loads**, open v7’s details,
   choose **Refresh deployment**, and confirm details stay open as v8 loads. Fold
   before the eight-second reply: **Latest visible deployment** shows v8 queued,
   details stay folded, and v7 stays selected. Repeat without folding; details
   stay open.
   These stories simulate responses. Run
   `tests/browser/console-deployment-activity.test.ts` for real Controller
   cases covering queued → 503 → queued, queued → running,
   terminal completion with diagnostics focused, final 403/404, and delayed
   success after refusal.

9. Open **Authentication failed, binding editor cannot deploy**
   (`credentialRejectedBindingEditor`). Follow **Open Credentials**, check focus,
   and save a Source selection. Agent update and exact Source operate permit the
   edit, but deployment remains unavailable without Agent deploy.
10. Open **Authentication failed, editor cannot operate the bound Source**
    (`credentialRejectedSourceOperateDenied`). Check that recovery names the
    missing Source authority without exposing metadata the caller cannot read.
    Inspect Credentials through its tab and repeat at phone width. These previews
    simulate permission and discovery responses; they do not establish real IAM.

These two previews require an owner build and walkthrough. Fixture permission
answers are not IAM enforcement; saved feedback is not backend persistence proof.

On desktop and phone, open **Pages / Agent detail / Danger zone on Configuration**.
Switch Workspace files → Configuration: stop status and deletion controls appear.
Switch back: the entire card disappears.

On desktop and at 390 px, open **Components / Deletion / Status unavailable after
deletion request**. Wait for the status check to return to **Agents** in the same
Namespace. The information notice above the list says deletion was requested but
cleanup is unconfirmed; the row remains **Deleting**. Open **Namespaces**, return
to **Agents**, and confirm the notice cleared. **Reset story** repeats the
simulated status response.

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
