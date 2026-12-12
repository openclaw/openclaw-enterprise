# Delete a Namespace

These previews use production Console components with simulated API responses.
They do not prove backend authorization, persistence, or infrastructure cleanup.

1. Open **Pages/Namespaces → Delete Namespace**. Select Engineering's trash
   icon. Check the name, ID, reserved-name warning, and default Preset disclosure.
   Cancel or press Escape; focus returns to the icon. Confirm another attempt:
   the row shows **Deleting…** until simulated status reads remove it.
2. Open **Delete confirmation mobile** at 390 × 844. The confirmation is a
   bottom sheet; both actions and the Namespace ID fit without horizontal scrolling.
3. In **Delete blocked by resources**, inspect resource counts and IDs. Two
   Configurations and the Credential Source are not listed: the simulated caller cannot
   read them, so the dialog counts them without IDs. Open Agents or Credentials in
   the same Namespace. Expand the Configuration commands. Closing the dialog
   does not delete resources.
4. In **Delete permission denied**, hover over the disabled trash icon to see
   the permission and who can check access. Move the pointer away, then press Tab
   to focus the icon and show the same help. Enter does not open a confirmation.
   Escape dismisses the help and keeps focus on the icon. At phone width, tap the
   icon to show the help and tap outside to dismiss it. In **Delete blocked by a
   Restriction**, the help tells an Installation administrator to check access
   and whether an IAM Restriction applies. **Delete permission changed**
   shows a refusal after an advisory permission answer. **Delete request pending**
   holds dismissal until the write settles.
5. **Delete outcome unknown** requires **Refresh status** before another
   deletion request. **Delete Retry** keeps status and deliberate
   retry controls on an already deleting Namespace.
6. Open **Delete Retry Status Failure**. Select Engineering's **Request
   deletion again** and leave the confirmation open. The next background status
   check returns a simulated 503 once. The confirmation closes, **Refresh status**
   receives focus, and retry disappears. The badge shows **Status unknown**.
   No deletion request is sent. Activate
   **Refresh status**: the check succeeds, the Namespace shows **Deleting…**,
   and **Request deletion again** returns. Open the new confirmation and wait
   through another status check; it stays usable. Cancel, or confirm a deliberate
   retry. Reset the story to repeat the failure. **Delete Retry**
   remains the healthy comparison.
7. Open **Delete Invalid Status**. The initial simulated write shows a warning
   **Status unknown** badge. Select **Refresh status**: the response replaces the scalar status
   with an array once. Check **Could not check deletion status** and that neither
   deletion action is available; the badge stays **Status unknown**. Refresh again: **Deleting…** and **Request
   deletion again** return. Open the confirmation and cancel. The request trace
   must still show only one DELETE. Repeat at 1440 and 390 pixels wide. This
   invalid response is simulated corruption, not supported Controller behavior.

Capture desktop and phone screenshots and a short walkthrough outside the
checkout. Record the source revision and label these as simulated UI evidence.
