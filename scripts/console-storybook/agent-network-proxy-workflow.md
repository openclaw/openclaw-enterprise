# Agent Network proxy workflow

Open **Pages/Create Agent → Gateway channel proxy**. Enter an HTTP or HTTPS
endpoint without credentials in the URL. If the proxy requires Basic
authentication, focus **Proxy credential** to load the Source list. Select
**Channel proxy credential (simulated)** or choose **Add new credential…** to
open **Create Credential Source**. Check that **Static credential** is selected.
Enter a name and dummy value, then select **Create Source**. Check that the
proxy endpoint stays in place and the new Source is selected. Save the Agent and inspect the
saved endpoint and Source ID on the draft.

At a viewport width of 1440 px, scroll the URL field down behind the sticky
actions. The proxy card should line up with the action bar, with no clickable
end of the field sticking out to the right. Tab to **Network proxy URL**, Tab
to the next control, then press Shift+Tab. Check that the insertion point is
visible each time focus reaches the URL field.

Open **Pages/Agent detail → Gateway channel proxy empty** to update an existing
Agent. Select **Save Network proxy for next deployment**. The draft displays
the new endpoint and Source ID. Open the current version to check its
saved selection, then deploy from the draft to inspect the new version.

In the empty story, enter `https://proxy.example/path` in **Network proxy URL**. Use the keyboard
to activate **Save Network proxy for next deployment**. Focus should return to
URL, with the validation reason below it and the original help still available.
Remove `/path` and check that the error clears.

In both forms, set the viewport to 360 px and the browser's minimum font size
to 24 px. The Basic authentication example should fit inside the field without
horizontal scrolling. Selecting it should preserve `Basic <base64(username:password)>`.

Use **Gateway channel proxy saved** to clear the draft selection. The Sources
loading and Sources error stories show a pending or unavailable list. The
validation, save error, enforcement unavailable, and permission stories show
why the editor refuses an action. Deploy stays unavailable while proxy edits
are unsaved or the save outcome is unknown.

In **Gateway channel proxy empty**, edit valid Configuration JSON and enter a proxy
endpoint. **Save Configuration** waits. Choose **Cancel proxy edits** and confirm the
proxy draft clears while your Configuration edit remains. Save Configuration and confirm
the proxy controls wait until the save or recovery finishes.

These stories use simulated API responses. Verify persistence, Source
authorization, Kubernetes enforcement, and Gateway traffic separately.
