# Check form fields

A form field is a label, its control, the control's error, then its help
(UX plan C3). Inputs and selects are 40 px tall with the strong edge; help is
13 px muted text 4 px under the control. The console checks required fields
itself: the browser's "Please fill out this field." bubble never shows. Check
each story at 1440 and at 390.

1. Open **Pages / Create Agent / Preset required fields**. Use the Preset with
   empty variables. Each required field shows its own error and focus moves to
   the first one. Enter a name and use the Preset again to check the next field.
2. Open **Pages / Agent detail / Share Agent required fields**. Native
   administration shows an error for the missing Principal ID and confirmation.
   Choose **Chat**. The confirmation and its error disappear. Switch back to
   **Native administration**. The box must be empty.
3. Open **Pages / Agent detail / Plugin selections JSON error**. Check that
   invalid JSON opens the editor, places focus at the problem, and preserves the
   draft. Use **Configure plugins** to inspect the same refusal without saving.
4. Open **Pages / Agent detail / Authentication source required fields**. The
   empty **Model credential** field shows its required error and takes focus.
   Select a compatible Source to clear the error.
5. Open **Components / Credentials / Model Credential Source creation refused**.
   The simulated Source create response is refused. Check that the feedback is
   beside the enrollment controls and that no Agent binding is saved.
6. Open **Workspace file too large**. Check that the error names AGENTS.md and
   its 16 KiB limit. Reload the file to clear the draft.
7. Open **Agent name the API would refuse** and **Initial workspace file the
   API would refuse**. Check that the error identifies the field and moves focus
   to it without sending the invalid save.
8. With a screen reader, focus each invalid field. The control should announce
   its label, error and help text.
9. Open **Pages / Create Agent / Edit existing plugin policies**. Enter a name,
   choose a readable compatible **Model credential**, and choose a model. Enter
   invalid JSON in **Plugin selections JSON** and submit. Check that the editor
   opens at the error and preserves the rest of the draft.
10. Open **Pages / Create Agent / Member with Agent create**. Choose a saved
    compatible **Model credential** and a model. Compose text in **Agent name**
    with an input method. Enter should confirm the composition before it submits
    the form. The request log distinguishes those two actions.

## Focus while the default Preset loads

In **Pages / Create Agent / Focus while the default Preset loads**, select
**Start with default Preset**, then **Agent name**. Once **From Preset ·
default-codex** appears, type `Reports` without clicking again. The name
should read `Reports`. Repeat without moving focus while the Preset loads.
Focus should move to the **Create Agent** heading.

Reset the story and start the default Preset again. While it loads, select
**Basics** and press **End**. When the Preset name appears, **Workspace files**
should still be selected and its focus ring should be visible, even at 390 px.
Press **Left** without clicking. **Repositories** should open. Press **Left**
again and check that **Channels** shows the same Preset name.

At 1440 and 390 px, reset the story and start the default Preset again.
While it loads, select **Configuration** and press **Tab**. In the
**Configuration JSON** editor, select the spaces before the first `"enabled"`.
Wait without typing. This Preset leaves the text unchanged. When its name
appears, check that the editor keeps focus and the same selection. Its
accessible description should include the field help and the Preset name.
Press **Enter** without clicking. A blank line should appear and `"enabled"`
should move to the left edge. Undo the edit.

## Create a Codex PAT Source

Open **Pages / Create Agent / Service Accounts** at 1440 and 390 px.
Check that the dialog shows **Codex PAT**. Press Escape and confirm that focus
returns to **Model credential**. Choose **Add new credential…** again.
Enter a dummy token and use Tab and Enter to activate **Create Source**.
Check for one simulated Source save and the new Source in the picker.

## Stored Preset refusal

Open **Pages / Create Agent / Preset with a non-text primary** at 1440 and 390 px.
The refusal explains that the primary model must be text and offers another
Preset or a template fix. The chooser stays open with **Marker** set to
`Retained chooser draft`. Follow the story steps to check navigation preserves
Marker, **Research assistant** opens a normal Agent form, and explicit selection
of **default-codex** gives the same refusal as the shortcut.

This preview uses the production form with a simulated GET for one older stored
Preset; the current Controller refuses to save that numeric primary. Keep
**Preset with an invalid field** as the separate execution-mode check.

## Browser chat at creation

Open **Pages / Create Agent / Browser chat opt-in**. The checkbox starts off.
Use Space to select it, clear it, then select it again. Create the Agent and
inspect the simulated provisioning request for `nativeAdmin: true`.
Open **Pages / Create Agent / Member browser chat setup** and repeat the choice.
The ordinary create request includes `nativeAdmin: true` and the saved
Configuration generation, without Installation administration.
**Browser chat selected** shows the checked state; **Browser chat unavailable**
shows the disabled control and installation setup guidance. In **Member with
Agent create**, the successful Namespace capability response gives the same
setup guidance, without a capability-retry instruction. Also inspect the
existing capability-loading, permission-denied, missing-credential, and create
failure stories. Capture the checkbox and its explanation at desktop and phone
widths. These fixtures prove UI behavior, not deployment or native authentication.

## Operator chat access

Open **Components / Native admin / Operator chat**. Confirm **Open chat** appears
and opens the simulated Agent page in another tab. Return and select **Refresh
access**. The card describes shared conversations. Compare **Available**, which
shows **Open Agent UI** and the administrative scope. Check the read-only,
unsupported, loading and failure stories: no usable launch link appears before
access succeeds. These previews use simulated responses; runtime authorization
and session revocation require the integration tests.
