# Check the page header

The page header (UX spec 3.2) has two shapes. Collections (Agents, Backends) show
the title and its scope line at the left. At the right are the compact Namespace
control and Refresh: one 32 px box with "Namespace" as a muted prefix inside.
An Agent's page and Create Agent lead with **← Agents**. Next comes the title,
with the actions at its right above 1100 px. At 1100 px and below, the actions
share the back-link row and the title has its own row. Under the title is a meta
row: the Agent ID, **Copy Agent ID** and the compact Namespace control. Settings and Namespaces show no
Namespace control. Check each story at 1440, 1101, 1100, 1024 and 390 px.

1. Open **Pages / Agents / Populated**. The Namespace control is 32 px tall, with
   its label inside the box, and shares a line with Refresh.
2. Open **Pages / Agent detail / Page header with a long name**. At 1100 and 1024 px,
   Refresh and Open draft share the back-link row above the name. At 1101 px,
   they move beside the name. Nothing overlaps at either side of the breakpoint.
   At 390 px, select **Copy Agent ID**. Check that “Copied” is readable and
   Namespace stays in place. At 920 px, Tab to **Copy Agent ID**, move the pointer
   over **Namespace**, and press Enter to copy the same ID. When “Copied” appears,
   click without moving the pointer. The Namespace menu should open. Press Escape
   and check that the selected Namespace is unchanged. Repeat this pointer check
   in step 6 when “Copy selection” appears instead.
   In the Controller-backed Console, also hold the button on one Agent, go Back
   to a different Agent, and release over its copy button. No copy should occur
   until you press that Agent’s button yourself.
3. In the same story, select **Open draft**. The draft's header shows
   Refresh only. Select **Edit Configuration**, change a value, and select
   **← Agents**. The page stays and says why.

   In **Pages / Agent detail / Restore chat with page Refresh**, choose **Refresh
   access** to hide **Open chat**. Click **Refresh** in the header. When **Open
   chat** returns, click again without moving the pointer. The same version
   should refresh. Select **Open draft** to open its Configuration. Check at
   1440 and 390 px.

4. Open **Pages / Agent detail / First version** at desktop and phone widths. Tab to
   **Namespace**, then Tab once more. Scroll down with the mouse wheel and press
   Shift+Tab to return to Namespace. The whole focus outline, including its top
   edge, must be visible. Repeat on a signed-in draft Agent’s Configuration page
   to check the real Console.
5. Open **Pages / Agent detail / Page header at 390px**. The header is four
   rows: ← Agents with the actions, the name, the ID row, then the Namespace
   control at full width. It ends by 240 px. Switch to another window and back.
   While the access check runs, Open draft is held with the page, and
   focus returns to it.
6. Open **Pages / Agent detail / Copy Agent ID without clipboard access**. The
   story simulates an unavailable clipboard. The entire Agent ID should be
   selected and “Copy selection” should appear.

   With the Console browser test prerequisites installed, run the command
   below to check a delayed failure. The test selects a word in the Agent
   name while the copy is pending. When the write fails, the word should
   stay selected and “Copy the ID manually” should appear. If the selection
   predates the copy and stays unchanged, the test checks that the Console
   selects the ID for manual copying.

   ```sh
   node --test --test-name-pattern="Copy Agent ID gives manual copy instructions when clipboard writes are unavailable" tests/browser/console-page-header.test.ts
   ```

7. Open **Pages / Create Agent / New form** and **Pages / Settings / Account**.
   Create Agent has ← Agents and the Namespace control under its title, then
   the six tabs. Settings has no Namespace control.

Storybook fixtures are simulated UI proof. They do not verify a live
deployment or clipboard permissions in a real browser profile.

## Compare collection rows

1. Open **Pages / Agents / Latest deployment failed** at 1440 px. Read the Agent name, full ID, current version, and failed deployment. Tab to the deployment link and press Enter. Return to the list and check the focused link and its row.
2. Open **Latest deployment failed on mobile**. Execution mode and current version share a line. The failure and row actions have the full width. Open navigation and check the selected page and each link label.
3. Open **Pages / Credentials / OAuth connection templates**, **Pages / Credentials / Secrets / Populated**, and **Pages / Namespaces / Ready and provisioning**. Tab through the rows. Check the shared heading colors and the focus indicator for each action.

## Return to Agents while the list refreshes

1. Open **Pages / Agents / Row navigation** in its own tab. Tab to an Agent name and press Enter. Use browser Back, Forward, and Back again. Each Back should focus the name and show its row. Press Enter to reopen the Agent. Also check **← Agents**.

   Search for `Research` and press Enter. Choose **Agents** in the sidebar. Replace
   the query with `Documentation` and press Enter. Use the browser's Back menu to
   return to **Research assistant**. Wait for the overview, then go Back once.
   Check the query and press Enter without clicking. **Research assistant** must
   reopen. Repeat with three Back steps, then two Forward steps. The second
   visit must restore `Documentation` and focus **Documentation assistant**.

   Alternate the two exact-name searches across 18 list/detail visits, using the
   sidebar between visits. From the last detail, use the Back menu to reach the
   first list. Its evicted query should be empty. Forward to the latest list
   should restore its search; a new sidebar visit should reuse it.

   **Row navigation** has two Agents. For scroll and delayed reads, run the
   automated cases from the repository root with the Console browser prerequisites:

   ```sh
   node --test --test-name-pattern='Back restores each scrolled Agents visit|Slow Back restores the Agent row|Back to a scrolled Agents list' tests/browser/console-agents-list-return.test.ts
   ```

   The cases create 12 Agents at 1280 × 480. They check separate scroll positions
   without row focus and hold list reads through the loading heading or Home.
   Without input, the saved row and position return. Moving focus or pressing
   Home takes precedence, including after the deployment cells finish loading.

   Run the same file with `--test-name-pattern='restores the Agents visit'`.
   The cases open **Team Agent 03**, then **Team Agent 09**, from separate
   searches. Jump back three entries, or go back two and choose **Agents**
   in the sidebar to replace Forward. If the list read fails, use **Retry**
   or **Refresh**. Both routes should show only **Team Agent 03**. After
   **Retry**, Enter should reopen the Agent. **Refresh** should keep focus.
   A failed Namespace check offers **Retry**. In each case, rows must stay
   hidden until the Console checks access and reads the list again.

   Run `--test-name-pattern='A fresh Agents visit keeps'` against the same file.
   The cases fail a foreground check, two further retries, or a toolbar **Refresh**.
   Each opens **Plugins**, then **Agents**, from the last error. The second
   search should return with fresh rows. Back and Forward should still restore
   each visit's own search.

   Run `--test-name-pattern='Back after Stop|Back after changing Debug mode|A new Agents visit replaces'`
   on the same file. Back should restore the search with a new list. Check
   **Stop requested** and the disabled Stop control, or the new diagnostics.
   After an offline jump to the first detail, choose **Agents** from the
   connection error after reconnecting. Only **Team Agent 03** should appear.

   For a workspace Save, run `node --test --test-name-pattern='live workspace drafts survive navigation' tests/browser/console-workspace-editor.test.ts`.
   After Save, **← Agents** should still show the `Workspace draft owner` search.

2. Sign in to a development Controller with enough Agents to scroll. Filter the Agents list, use the arrow keys to reach a row below the fold, and press Enter. Enable a browser network throttling profile with 1,500 ms latency for the return.
3. From the top of the Agent page, press browser Back. Leave the keyboard and pointer alone until the list returns. The inert detail must stay in place. When **Still checking…** appears, it must be visible without shifting the heading or reading position. The list must restore the filter and show the focused Agent row. Repeat after scrolling the detail to Configuration, at desktop and phone widths.
4. Repeat the slow return and press Tab until **Namespace** has focus while the list read is pending. Let the unchanged list load. Namespace must remain focused and visible, and the next Tab must continue from it. Repeat with browser Back and **← Agents** at desktop and phone widths.
5. In **Pages / Agent detail / Page header with a long name**, use the keyboard to switch from Engineering to Research. Check that the Research Agents list opens.
6. On a signed-in Controller, open an Agent from the West list. Switch to East and open an Agent there. Slow the West list read and switch back to West. The Agents heading takes focus immediately. East’s name, ID and copy button disappear. If the read takes long enough, **Loading…** appears. When the list returns, the West row should be focused and visible. Repeat and Tab to **Namespace** while waiting. On a phone, try Shift+Tab to **Open navigation** instead. Focus should stay where you moved it.
7. On the signed-in Controller, repeat the West-to-East route. Slow the session check. In the browser’s Back history menu, choose the West Agent, skipping the East list. While the check is pending, switch to another browser tab and return. When the West Agent appears, its heading should have focus, and the first Tab should reach **Refresh**. Repeat and move focus to the **Agents** link in the sidebar while waiting. Focus should stay on that link. At 390 × 844, repeat and press Shift+Tab to focus the closed **Open navigation** button after returning to the browser tab, while the West Agent is still loading. When loading finishes, focus should stay on **Open navigation**, and the next Tab should reach the account button.
8. On the signed-in Controller, open a saved Agent version and select **Edit current Configuration**. In the draft’s **Configuration** tab, edit a long JSON value, scroll within the editor, and select a word backwards. Use browser Back to return to the saved version, then Forward to the draft. While the session check is pending, switch to another browser tab and return. The editor should regain focus with its selection and scroll position intact. The first character you type should replace the selected word. Try both returning before the check finishes and waiting in the other tab until it finishes. At desktop and phone widths, move focus to the account button during the check. It should stay focused and in view.

   Tab back to the unchanged editor and check that the selected word is visible before typing.

Open **Pages / Agents / Refocus Same Deployment** in a fresh tab. Tab to
**Latest deployment** on Research assistant. Open v1 and go Back. Focus should
return to Latest deployment even though Current version opens the same URL.
Repeat in **Refocus Replacement**. While the deployment read is pending, Enter
should leave you on the list. When v2 arrives, check that the full focus ring is
visible on the Agent name. Enter should open the Agent without selecting v2.

Open **Pages / Agents / Latest deployment failed** on desktop or **Latest deployment failed on mobile** on a phone. Tab to v6 under **Current version**. Switch windows and return. Check that v6 still has focus before pressing Enter, then check that v6 opens. Repeat with v7 under **Latest deployment**. The story simulates an unchanged list.

Open **Pages / Agents / Refocus after a replacement deployment** in its own tab.
Try 1440 × 1000 and 390 × 844. Tab to **Latest deployment** for **Research assistant**.
On a phone, scroll until the link is near the top and the name is above the screen.
Switch tabs and return. **Apricot assistant** disappears. Press Enter while
**Reading deployment…** has focus. You should stay on the list. Wait without
scrolling. When v2 appears, the full focus ring should be visible on **Research assistant**.
Repeat in **Refocus on the same deployment**. This time, focus should return to the v1
deployment link. Press Enter to check that the focused link opens in each story.

On a signed-in disposable Controller, focus either version link and switch tabs. Have another user add an Agent above that row. Return and check that focus comes back to the same link, even when both columns point to the same version. Enter should do nothing while the version is loading. If a different version replaces it, focus should move to the Agent name. If you move to **Search Agents** while waiting, focus should stay there.

In a disposable Controller, filter the list. Press Down Arrow until a test Agent scrolls into view. Switch tabs while another test user deletes that Agent. Once deletion finishes, return. The **Agents** heading should have a visible focus ring. Enter should leave you on the list.

Repeat after scrolling the focused name out of view before switching tabs. In a separate run, scroll to a different position while the list reloads and stay there. Neither run should jump to the heading. If you tab to **Namespace** while waiting, check that focus stays there.

The stock Row navigation story has two rows and no built-in return delay. To check the slow return in the standalone story, supply extra rows and a delayed successful reply.

The signed-in browser tests hold successful responses automatically. Install the Console browser test prerequisites before running them.

```sh
node --test --test-name-pattern="Back keeps the keyboard-focused Agent in view when the filtered list changes|refocusing after a refused row|Agents list refocus" tests/browser/console-refocus-focus.test.ts
node --test --test-name-pattern="Switching Namespace|Back across Namespaces" tests/browser/console-retained-revalidation.test.ts
```
