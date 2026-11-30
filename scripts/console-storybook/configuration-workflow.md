# Driver configuration walkthrough

Rebuild Storybook before inspecting these stories. They render production console
components with simulated API state; they do not prove persistence or enforcement.

- **Pages/Settings → Account** and **Pages/Settings → Nested Driver values:**
  Before expanding a Driver, check that its collapsed summary shows the Driver
  ID, contribution key and a separate **Implementation** label. Switch from
  **Fields** to **JSON** and back. Confirm the same labels stay visible and the
  group stays collapsed. Expand it to inspect the values and switch views again
  to confirm it stays open.
- **Pages/Agent detail → Policy denials and reviewed network additions:** use
  **Add Network rules**, fill the schema fields, add a port range, then select
  **Review changes**. Preview does not change the saved version. Compare **Save**
  with **Save and apply to current revision**, then wait for provider confirmation.
- **Configuration preview field errors:** review a suggestion. The preview shows
  a field error and retains the proposal without saving.
- **Configuration version conflict retains draft:** preview a proposal and check
  the reload/review guidance and retained fields.
- **Another Driver renders enum fields from its schema:** add a rule and select
  a destination from the schema's enum. The owner controls remain the same.
- **A superseded preview preserves the newer draft:** start a preview, edit the
  rule before it returns, and confirm the old response does not open Save.
- **Overlapping policy refreshes retain the newest read:** click **Refresh policy**
  twice within 300 ms. The first response is older; wait for saved policy v3.
  Apply the saved policy and confirm polling reaches the simulated provider
  confirmation. The fixture simulates another operator's saves between reads;
  the browser integration performs actual HTTP saves.
- **Complex fields retain invalid JSON for correction:** review a suggestion,
  enter incomplete JSON for its destination, and confirm preview stays unavailable
  until the JSON is corrected. Expand **Schema** to inspect the field's constraints.
- **Configuration discovery loading/denied:** inspect the loading message and
  retry control. **Policy hidden while independent logs remain visible** keeps
  denial logs available while policy and suggestion reads show permission refusals
  without retry controls. **Sandbox policy capability unavailable** shows one
  unsupported message without fetching logs or recommendations.
- **Reconcile concurrent repository grant changes:** after the simulated save
  conflict, refresh the policy. Check that the panel shows the newer grants and
  only offers discard. Discard, narrow the remaining grant, and save.
- Inspect the existing empty, unsupported, loading, missing-credential, denied,
  and apply-rejected policy stories. After a saved change whose apply fails, the
  alert must identify the saved version.

Capture screenshots and an interaction video outside the checkout. Include the
story names and proof limits with the media; refresh it after material UI edits.

## Change the shared model in a roster

Open **Pages → Create Agent → Change a roster's shared primary model**. Change
Model ID, then inspect Advanced settings → Configuration JSON. Defaults and
explicit roster selections share the new primary; inherited selections remain
omitted. Clear the field and select another model: local policies and ordered
fallbacks remain. This story simulates the API and does not deploy a runtime.

## Correct a model configuration draft

Open **Pages → Create Agent → Enter another model ID** (`createModelManual`).
Follow the [story steps](public/scenario-groups/create-agent.mts) at 1440 and
390 px without creating an Agent. With invalid `plugins.allow`, try switching
to the list, then edit Model ID and press Tab. Both drafts should survive.
Correct the JSON and retry.

Test Undo and Redo after changing the model, confirming **Reset template**,
restoring the plugin and applying channel settings. Check that discarded edits
stay gone and the Agent name survives. Canceling a reset or confirming one
that changes nothing should preserve Undo and Redo history.

## Return to an offscreen Configuration selection

Open **Pages → Agent detail → Edit Configuration** in its own preview tab.
Replace **Configuration JSON** with a long unsaved JSON draft whose last
setting, just above the closing brace, is `"review": "Review A"`. Press
Ctrl+End, Up, End, and Left, then Shift+Left to select just the final A.

Wheel to the top inside **Configuration JSON**. Press Shift+Tab, then wheel
the page up until the editor is below the window. Press Tab. The editor and
its focus outline should come into view, while the selected line may still
be below the editor's visible text. Type B and check that the draft now says
`"review": "Review B"` with the rest unchanged. Leave the draft unsaved.

## Correct an offscreen Configuration syntax error

In **Pages → Agent detail → Invalid Configuration JSON** (`invalidConfiguration`),
enter a long draft with an extra `x` between valid lines. Use a short desktop
window and repeat at 200% zoom. Move to the end, then press Tab and Enter to
activate **Save Configuration**. When the editor and error fit, check that both
are visible and the caret is before `x`. Enlarge the editor manually
and try saving again. If both no longer fit, check that the editor keeps its
size and the caret stays visible. Press Delete and save the corrected draft.

Repeat at 320×480. On a line after line 10, add spaces before a string
value so its opening quote is past column 100. Replace that quote with
`“`. Move to the end so the typo scrolls out of view. Press Tab and Enter
to save. The caret and the instruction to use a straight quote should both
be visible. Without clicking, press Delete and type `"` to repair the draft.

Repeat the syntax error in a wide window. While the caret is at the typo,
shrink the window before typing. Check that the caret line and the full error
stay visible when both fit. The editor should keep focus and the rest of the
draft should stay unchanged. Scroll away deliberately and resize again. The
page should stay where you scrolled. Move focus elsewhere and resize once
more. Focus should stay where you put it.

Repeat this resize check in **Pages → Agent detail → Plugins Required Fields**.
Enter a typo in **Plugin selections JSON** and press **Save plugin selections**.

In **Pages → Agent detail → Plugins Tool Refusal**, start after the simulated
save fails. Edit **Plugin selections JSON**. After each edit, check the summary
and **Configure plugins → Configured**. Choose **Done** to return to JSON.

- Enter `{}`. Both report zero.
- Enter `[`. The summary identifies the field to fix. **Configured** explains
  the missing catalog credential without a count or invitation to add a plugin.
- Enter `{"sample":{"enabled":false}}`. Both count the disabled plugin once.

On a saved Agent with a working catalog, repeat the invalid edit at 390 px.
**Configured** should direct you to **Done** and the JSON editor. In **Available**,
open a plugin. Check that it has no **Not selected** label. Use the keyboard to
activate **Back to plugins**. Focus should return to **Search plugins**.

On the same signed-in Agent, restore readable JSON and open a plugin whose tools
are still loading. At 390 px, focus **Back to plugins** before the tool list
arrives. When the tools appear, focus should remain on **Back to plugins**.
Press Enter. The list should return with **Search plugins** focused. Open another
plugin and move focus to **Done** while its tools load. Check that focus stays
on **Done**.

At 1440 and 390 px, open a plugin with a saved tool override. Tab to
**Tool policy** while the tool shows its ID. When its name appears, Enter
should open that policy. Repeat, moving back to **Filter tools** with Shift+Tab.
Focus should stay there.

Open **Pages → Agent detail → Saved Tool Policy While Loading** at each width.
The preview is titled **Tool policy while saved tools load**. Click **Calendar**.
From **Filter tools**, Tab to the saved tool's summary, then Tab to its checkbox.
When the label changes to **Create event**, press Space. Check that only its
override changes. Close without saving.

For the mouse checks, reset the same story at each width. Click **Calendar**. As soon as
**Loading tools…** appears, press and hold the primary mouse button on the
`app_calendar/create_event` summary, away from its enablement switch. Keep the
pointer still until the tool names appear, then release. Only **Create event**
should open.

Choose **Reset story** or reload the standalone preview. Click **Calendar** and
press and hold the same tool ID while **Loading tools…** is visible. When the
names appear, keep holding the button, move onto the **Delete event** summary,
and release. Both policies should remain closed.

Reset the same preview. Click **Calendar** and press and hold the primary mouse
button on the checkbox for `app_calendar/create_event` before its name loads.
If the checkbox shifts when **Create event** appears, keep holding and follow
that same checkbox. Release on it. Only the **Create event** override should
change, and it should change once.

Reset the preview again. Click **Calendar** and hold the primary mouse button on
the same checkbox before its name loads. When the name appears, move outside
the checkbox and release. No override should change. Close without saving.

In **Pages → Create Agent → Load plugin tools**, choose **Add Calendar**.
Open **Tool policy** for **Create event**. Choose **Set reviewer for all tools**
and check that focus moves to Calendar's default reviewer. Select **Human**.
The tool's reviewer should now show **Human** and remain disabled. Switch the
default back to **Inherit Harness reviewer**. The tool should show
**Harness default**.
Under **Plugin policies**, check that selectors on each row line up even when
a label wraps. At 390 px, check that the fields stack in the same order.
Tab to **Filter tools** and type `create`. Check that the field stays in place when
**Create event** fits below it. Type `x` to hide the last match. Check that
you can see the field and the message. Press Backspace to see the result again.

On a signed-in saved Agent with a working catalog, start at 1280 × 900. Set an
unsaved enablement and approval override for an available tool. Check its
**Overrides** badge and values, and leave another tool inheriting defaults. In
the available plugin's details, enter a query in **Filter tools** that matches
no tools. Check that **Tools** still shows the unfiltered total and that the pane
says "No matching tools. Change or clear the filter." Choose **Done** and remove
the final `}` from **Plugin selections JSON**. Reopen **Configure plugins** and
return to the same plugin's details. The query and guidance should still be
present, and **Filter tools** should remain enabled. Focus the search field,
select its text with the keyboard and press Backspace. The guidance should disappear.
The tool rows should return. Expand the same tool. Its name, ID when different,
description and provider should remain available under **Details**. The policy
is unknown while the draft is unreadable. The override and inheritance badges,
enablement switch, approval and reviewer values, policy hints and controls must
disappear. A tool genuinely marked **Unavailable** by the catalog must retain
that status and its reason. Restore the final brace and check that the exact
unsaved draft, override values and untouched tool's inheritance return. Repeat
at 390 × 844 and leave the draft unsaved.

## Correct an out-of-range Configuration number

Open **Pages → Agent detail → Invalid Configuration JSON**
(`invalidConfiguration`) and **Pages → Create Agent → Invalid Configuration JSON**
(`createInvalidConfiguration`). Check their initial syntax errors first. Follow
each story's review steps to restore the complete document, then set
`plugins.entries.knowledge` to
`{"enabled":true,"config":{"thresholds":[1,1e400,3]}}`, preserving the other settings.

The nested array has valid JSON syntax, but `1e400` is outside the supported
number range. Select **Save Configuration** or **Create Agent**. The error under
the editor must read: “A number is too large or too small to save. Use a number
closer to zero.” Check editor focus, exact draft retention, and no write. In
Create Agent, select **Enter model ID manually** if a model list is shown.
Change **Model ID** and leave the field: the rejected JSON must remain unchanged.
Restore the original Model ID before retrying.

Replace only `1e400` with `2`. Save or create, then inspect the Configuration for
`[1,2,3]`. Capture the rejection and successful correction. These stories use
simulated saves; they do not prove Controller persistence or runtime behavior.

To check the error in a short window, open **Pages → Create Agent → GitHub
repository access with a registered App** at 1024 × 360 and 390 × 360. Under
**Authentication method**, choose **Service Accounts**. Leave the credential
field empty. Open **Advanced settings**, use the same nested array as above and
select `1e400` in **Configuration JSON**. Change **Model ID** and press Tab.
Before scrolling, check that the selection and the whole error are visible above
the buttons. Type `2` to replace just the selected number. Repeat with the
application repository unchecked. The deployment warning should stay visible too.

Repeat the rejection in a tall window. Keep **Configuration JSON** focused as
you shrink the window. When both fit, the selection and full error should stay
visible. Leave the editor focused, scroll away from the error, then resize again.
Check that the page stays where you scrolled and the editor keeps focus.

## Keep Runtime details visible while tabbing

Open **Pages → Create Agent → GitHub repository access with a registered App**
at 1024 × 360. Choose **Service Accounts**, leave the credential field empty,
and uncheck the application repository to show the deployment warning. Focus
**Model ID**, scroll down one wheel step beside the form, then press Tab. Check
that **Runtime details · Dedicated** and its full focus outline are visible above
the sticky actions. Repeat with the repository selected and no warning.

## Correct a Create Agent Configuration syntax error

Open **Pages → Create Agent → Invalid Configuration JSON**
(`createInvalidConfiguration`). Tab to **Reset template**, press Enter, and
confirm the discard prompt to restore the valid draft. Reopen **Advanced
settings** if needed and focus **Configuration JSON**. Press Ctrl+Home, then
Right Arrow. Type a comma after the opening brace. Press Ctrl+End, tab to
**Create Agent**, and press Enter.

At 1024 × 360 and at phone width, check that you can see both the caret before
the comma and the full error for line 1, column 2 without scrolling. Press
Delete once. The editor must match the restored draft exactly, the error must
clear, and the other form fields must stay unchanged.

In a tall window, repeat with an extra `x` before the opening brace. Check
that you can still resize the editor. If you make it too tall to fit alongside
the error, the caret must stay visible. Leave the corrected draft unsaved.

## Inspect, save, and withdraw repository grants

Open **Inspect Namespace repository limits** in **Pages / Agent detail**. Open
**View network limits** and check both repository entries. Open **Manage rules**
to verify that the Agent has no saved repository policy. Its earlier deployment
requires creating a new Agent for scoped access.

Open **Save Agent repository access and narrow a grant**. In **Manage rules**,
set `example/application` to **Read** and `example/tooling` to **Write**. Save
the repository policy. Reopen **Manage rules**, change tooling to **Read**,
and select **Refresh policy**. Verify that tooling still shows **Read**, then
save. The notice gives deployment requirements and explains when a new Agent is
required. Reopen **Manage rules** and set application to **No access**. The
story rejects this partial list. Check that the selection remains, then select
**Discard repository changes** to restore the saved choices.
Reload the story to reset it. Choose **Deny all repositories** and confirm the
save. Verify that a saved deny-all list replaces the legacy access summary.

In the protected execution story, remove and save the ordinary network rules
first. Reopen **Manage rules** and select **Withdraw saved repository grants**.
Use **Back to editing** to return to the saved grants, then open the review
again. Select **Save deny-all policy** and verify the saved deny-all state. This
story simulates the Console and API exchange.

Open **Withdraw grants with an unreadable active revision**. Verify that the
Console reports the active policy as unavailable. In **Manage rules**, review
withdrawal and check the compatible controller and Worker instructions before
saving.
