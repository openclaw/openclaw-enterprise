# Watch the Logs page respond to a change in access

Open these stories under **Pages / Agent detail**. The Console is real; the API responses
and log lines are simulated. **Reset story** starts over. For the recovery steps, sign in
or go Back inside the preview instead, so the Console keeps the state you are checking.

1. **Log access lost after output appears.** Wait for rows, then select **Follow**.
   The next read is refused: the rows and their caption disappear, Follow stops, and
   Download is disabled. The Pod stays. Sign out, sign in with invented values, and reopen
   the Research assistant’s Logs. The rows return. Reset to try **Download** instead.
2. **Download refused while an earlier log page is in flight.** Select **Follow**, wait
   three seconds, then **Download**. No file downloads. About seven seconds later the
   earlier page arrives; the rows stay empty. This cannot retract output already seen.
3. **Pod status access lost while logs remain readable.** Leave Follow off. After about
   ten seconds the Pod and its observation time disappear, but the log rows stay. Select
   **Follow**: it reads logs without restoring the old Pod selection.
4. **Pod status access restored on Back.** Start with readable logs and no Pod status.
   Open **Namespaces**, then use browser **Back**. The Pod appears.
5. **Selected Pod disappears from runtime status.** Select **gateway-retiring** in the Pod
   picker before the next status poll. When that Pod disappears, the picker, caption and
   log lines switch together. Output from the retired Pod is no longer shown.

6. **Runtime status and logs for v7.** Leave Follow off. In the local preview browser
   check, let the first log page load, then replace only its next response's `records`
   with `null`. Select **Refresh logs**: the read error appears and the loaded lines and
   their caption stay. Select **Refresh logs** again with a valid response: the error
   clears and the new lines replace the old ones. The malformed reply is injected for
   this check; the ordinary story returns valid pages.
   On desktop and phone, select **Follow** and wait until the output fills the pane.
   Scroll up in the log. Check that **Following** stays on and the pause hint appears
   without moving the line you are reading. Scroll to the bottom to resume automatic
   reads. Scroll up again, focus the log and press **End** to resume. At 320 px, check
   that the full hint is readable. Repeat with a signed-in Console to verify actual
   reads. Storybook responses are simulated.

## Agent turn traces

Open **Pages / Agent detail / Traces** (`agentTraces`) at desktop and 390 px.
Select **Traces** on the deployed version and wait for the search limit notice.
Open the completed turn and compare the Model bar with the Harness bar. Choose
**1 minute** in **Window length**. The limit notice and timeline clear and the
list shows an empty window. Reset, open **Configuration**, and return to
**Traces**. Open the completed turn, then select the failed turn. The simulated
denial clears the list and timeline. Select **Configuration** again. The Console
checks the Agent read and shows **Access denied**.

Open **Traces Unavailable** and select **Refresh traces**. The outage message
changes to the empty result. In **Traces Operate Only**, the direct link
opens Agent detail without the trace tab. These fixtures show Console behavior.
