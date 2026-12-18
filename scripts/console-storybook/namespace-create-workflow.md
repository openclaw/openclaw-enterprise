# Create a Namespace

These stories use production console components with simulated API responses.
They do not prove authorization, persistence, worker provisioning, or runtime
readiness. The browser integration suite uses the real controller and IAM with
in-memory storage for those API boundaries.

1. Open **Pages/Namespaces → Ready and provisioning**. Check that rows have no
   **Import plugin** action. Plugin imports start on **Plugins**; use
   **Pages/Plugins → Publish a Namespace plugin** to review that workflow.
   Select **Create Namespace**.
   Enter a unique name, create it, and inspect **Namespace created**. Select
   **Done**: its card reads **Provisioning**. Repeat with another name and select
   **Open Agents** to see the new Namespace in the selector. While the
   dialog checks access, watch **Done**. It keeps its position and keyboard
   focus when **Open Agents** appears. Tab to **Open Agents** to choose it.
   After **Done** or Escape, focus is on **Create Namespace**.
2. Open **Empty**. Creation is available even without a readable Namespace.
   In **Empty for a member**, **Create Namespace** is a secondary action and the
   empty state says to ask an administrator. In
   **Create Namespace Mobile**, inspect the bottom sheet at 390 × 844 and
   verify that the field and both actions fit. Cancel or press Escape: the form
   closes without creating anything and focus returns to its opener.
3. Open **Create Required**: the inline error describes the focused field.
   In **Create Invalid Name**, the pasted tab is refused at the field; replace
   it with a space and the error clears. More than 200 characters is refused too.
   In **Create Conflict**, the refusal for **Engineering** appears in place
   of the dialog introduction. The field keeps its help and focus. There is
   no request ID. Enter another name and pause before submitting. The
   introduction returns. Enter **Engineering** again. The refusal returns
   without another request. Editing the name does not check availability.
   In **Create Denied**, inspect the access guidance, its request ID for
   support, and the disabled submit. In
   **Create refused, then closed**, the closed form leaves **Create Namespace** disabled
   with its reason focused; the reason says to select **Refresh** after an administrator
   grants access, and Refresh offers **Create Namespace** again.
4. Open **Create Pending**. Escape cannot dismiss a pending write. After the
   timeout, or in **Create Unknown**, submission is disabled. Select
   **Check Namespaces** to inspect the list before starting another attempt.
5. Open **Create Unreadable**: a create-only caller sees that the Namespace
   was created and is unavailable to view. The confirmation suggests an
   administrator check and offers **Done**.
6. Open **Created with access unconfirmed** and submit the sample long name.
   Check that the full name fits at 1440 and 390 px. **Check access again**
   repeats the read and reveals **Open Agents** once the Namespace appears in
   the list. The confirmation keeps the creation message.

Capture desktop and phone screenshots and a short creation walkthrough outside
the checkout. Attach them to the task and the PR's Evidence section. Record
the tested revision and label this evidence as simulated UI proof. Namespace
renaming, deletion, and infrastructure placement are outside this workflow.
