# Agent Network proxy workflow

Use **Pages/Create Agent → Gateway channel proxy** to inspect the optional URL
and Secret fields. The label limits the setting to Gateway channel traffic.

At a viewport width of 1440 px, scroll the URL field down behind the sticky
actions. The proxy card should line up with the action bar, with no clickable
end of the field sticking out to the right. Tab to **Network proxy URL**, Tab
to the next control, then press Shift+Tab. Check that the insertion point is
visible each time focus reaches the URL field.

Use **Pages/Agent detail → Gateway channel proxy empty** to enter an endpoint,
save it, and inspect the current version. The current version must keep its
saved selection. Deploy the draft to inspect the new revision summary.

In the empty story, enter `https://proxy.example/path` in **Network proxy URL**. Use the keyboard
to activate **Save Network proxy for next deployment**. Focus should return to
URL, with the validation reason below it and the original help still available.
Remove `/path` and check that the error clears.

In both forms, set the viewport to 360 px and the browser's minimum font size
to 24 px. The Basic authentication example should fit inside the field without
horizontal scrolling. Selecting it should preserve `Basic <base64(username:password)>`.

Use **Gateway channel proxy saved** to clear the draft selection. Use the
validation, save error, enforcement unavailable, permission, Secrets loading, and Secrets error stories
to inspect each refusal or pending state. Focus the proxy credential field to
load available Secrets. Deploy must remain unavailable while
proxy edits are unsaved or the save outcome is unknown.

In **Gateway channel proxy empty**, edit valid Configuration JSON and enter a proxy
endpoint. **Save Configuration** waits. Choose **Cancel proxy edits** and confirm the
proxy draft clears while your Configuration edit remains. Save Configuration and confirm
the proxy controls wait until the save or recovery finishes.

These stories use simulated API responses. They do not prove persistence,
Secret authorization, Kubernetes enforcement, or a real Gateway connection.
