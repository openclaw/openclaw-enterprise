# Check status blocks

An error, warning or notice is one `.status` block: a 3 px stripe in its
tone's colour on that tone's light wash, the light edge, the medium radius and
12/16 px padding. The text stays in the body colour; only a block's label
(such as "Startup warnings") takes the tone. `data-tone` is danger (red),
warning (amber), info (blue) or success (green). Check each story at 1440 and
at 390.

1. Open **Pages / Create Agent / Plugin refusal after the Configuration is
   saved**. The refusal is a danger block with `role="alert"`. It has focus,
   sits above the "Secret saved" line and is fully on screen at 390. Its long
   setting path wraps inside the block.
2. Open **Pages / Agent detail / Plugin selections refused by the
   Configuration**. The Save plugin selections refusal is a danger block, not
   the grey hint, and has focus.
3. Open **Pages / Agent detail / Sharing outcome uncertain**. The refusal
   above the Share Agent form is a danger block.
4. Open **Pages / Create Agent / Experimental Dedicated OpenClaw**. The
   "Experimental: Dedicated OpenClaw…" line is a warning block.
5. Open **Pages / Agent detail / New version failed**. The failed version's
   "CONVERGENCE_DEADLINE_EXCEEDED: …" line is a danger block.
6. Open **Pages / Agent detail / Log access lost after output appears** and
   select Follow. The log access refusal is a danger block.
7. Open **Pages / Agent detail / Edit Configuration**. The line above the tab
   ("New version. Changes affect future deployments…") is an info block.
8. Open **Components / Credentials / Authentication save refused**. The
   refusal is a danger block with focus; "Saving authentication…" before it
   was a grey hint.
9. Open **Components / Credentials / Authentication saved, grant denied**.
   The partial-save message is a warning block.
10. Open **Pages / Agent detail / Repository access save refused**. The
    refusal under the editor is a danger block with focus.
11. Open **Pages / Agent detail / Edit Configuration refused**. The refusal
    under the editor is a danger block with `role="alert"`. It has focus and
    is fully on screen at 1440 and 390.
12. Open **Pages / Agent detail / Current observations for a reader without
    operate**. Run diagnostics for this version is disabled, and an info
    block says "Your access does not include running diagnostics for this
    Agent.", as Stop Agent does.
13. Open **Pages / Agent detail / Current observations refused**. Scroll
    until Run diagnostics sits at the bottom of the screen and click it. The
    refusal below it comes into view; focus stays on the button.
14. Open **Pages / Agent detail / New version failed**. The failed-deployment
    block above the facts is a danger block with 20/24 px padding (16 px at
    390). Its label reads "Deployment failed · v7", its title is one 16 px
    semibold line, and `CONVERGENCE_DEADLINE_EXCEEDED` ends its first sentence
    in mono. Open v7 Logs is its one filled button.
15. Open **Pages / Agent detail / New version failed, deploy again** at 390.
    Deploy again (filled) and Open v7 Logs (edged) stack, each the block's
    full width and at least 44 px tall. Any status block's actions stack this
    way under 520 px. In **New version failed, viewer cannot edit**, the
    viewer cannot read logs or runtime status. Check that recovery says whom
    to ask about logs and offers no Logs link. In **New version failed, viewer
    may deploy**, **Open draft** is the only recovery action. Press Tab to
    reach it, then Enter to open the draft.
    In **New version failed, viewer may inspect runtime status** at 1440 and
    390, check that recovery says who can deploy after the fix and whom to
    ask about logs. Use Tab and Enter to
    open **View v7 runtime status in Logs**, go Back and open it again. Check
    that v7’s simulated runtime status appears both times while log text
    remains unavailable.
16. Open **Pages / Agent detail / New version failed, protected admission
    changed** and **New version failed, stored records inconsistent**. Each
    message ends with its own step and no logs advice after it. The first
    offers Deploy again (filled); the second offers only Open v7 Logs.
17. Open **Pages / Create Agent / A newer deployment took over** and click
    **Create Agent**. The form explains why the first deployment ended. Check
    that its feedback uses the informational stripe and offers no retry or link.

18. Open **Pages / Agent detail / New version failed, incompatible Codex policy**
    (`pages-agent-detail--deployment-failed-codex-policy`). At 1440 and 390,
    confirm the failure code wraps and the remedy asks the policy owner to verify
    compatibility before redeploying. The recovery block offers **Open v7 Logs**,
    without **Deploy again** or generic logs advice. Open the logs and confirm
    v7 stays selected; no deployment is submitted. This is simulated presentation
    and navigation evidence, not native policy or deployment proof. Repeat with
    **New version failed, oversized Codex requirements**
    (`pages-agent-detail--deployment-failed-codex-requirements-size`): the remedy
    names the 1 MiB limit and asks the policy owner to reduce the document.

19. Open **Pages / Agent detail / New version failed, Gateway credential delivery refused**
    (`pages-agent-detail--deployment-failed-gateway-credential-delivery`). Confirm
    the failure asks a platform operator to check the worker diagnostic. Open
    **v7 Logs** and confirm v7 remains selected. This is simulated UI evidence.

20. Open **Pages / Agent detail / New version failed, immutable configuration changed**
    (`pages-agent-detail--deployment-failed-snapshot-conflict`). At 1440 and 390,
    confirm the message ends with "Deploy a new version." and no logs advice
    follows it. Select **Deploy again** (filled): the draft opens with
    **Deploy new version** focused, and no deployment is submitted. This is
    simulated UI evidence.

21. Open **Pages / Agent detail / New version failed, invalid Gateway configuration**
    (`pages-agent-detail--deployment-failed-gateway-configuration`). At 1440 and 390,
    confirm the message shows `INVALID_GATEWAY_CONFIGURATION` and the
    saved-Configuration remedy without appended generic logs advice, and that the
    recovery block offers **Open v7 Logs** without **Deploy again**. Select
    **Open v7 Logs** and confirm v7 stays selected with no deployment submitted.
    This is simulated UI evidence.

## Check Namespace provisioning on the Agents page

1. Open **Pages / Agents / Empty, Namespace still provisioning** at 1440 and
   390. Check that the progress icon spins and **Create Agent** is available
   for drafts. With reduced motion enabled, the progress icon stays still.
2. Open **About Namespace provisioning** by click, tap, or Enter. Check that
   setup and draft limits fit in the help panel. Press Escape to close it and
   return focus to the help button.
3. Open **Pages / Agents / Namespace becomes ready**. Keep focus in
   **Search Agents**. After about 20 seconds, the amber progress icon changes
   to a green checkmark and the help button disappears. Search keeps its text
   and focus. The story simulates API status updates.
4. Open **Pages / Agents / Namespace becomes ready on return**. With focus
   on the help button, switch away and return before the first poll. The
   foreground recheck rebuilds the list and focuses **Search Agents**.

## Check progress indicators

1. Open **Pages / Namespaces / Namespace creation progress** at 1440 and 390.
   Start a new Namespace named Support. Check the spinner on **Creating…**.
   When creation is confirmed, select **Done** and check the new row's
   **Provisioning** badge. Compare it with a **Ready** row.
2. Open **Pages / Namespaces / Delete request pending** and check
   **Deleting…** in the confirmation. Open **Delete outcome unknown** and
   check that **Status unknown** has no spinner and the row offers
   **Refresh status**.
3. Open **Pages / Create Agent / Create pending** and **Pages / Agent detail /
   Deployment in progress**. Check the spinner beside the request status.
   In **New version in progress, then current**, check that the latest
   deployment badge loses its spinner when it reads **Completed**.
4. Open **Components / Stop Agent / Stop pending**. Check the spinner beside
   **Stopping…**. Repeat a pending story with reduced motion enabled. The
   indicator stays still and the text stays visible.

These stories simulate requests and status changes.

## Check Console startup recovery

At 1440 and 390, open `/console/index.html` on the built Storybook server
directly. Block `/console/view-lifetime.mjs` for that navigation. Check that
the startup status stops spinning, explains the failure and shows **Reload
page**.
Unblock the request and activate **Reload page**. The entry module should
load on the same URL and the recovery action should disappear. This static
server does not exercise Controller sessions.

Open **Pages / Sign in / Signed out** at both widths. It should still show
the sign-in form. This story imports the Console entry inside the fixture
frame, so it exercises sign-in rather than the startup recovery shell.
