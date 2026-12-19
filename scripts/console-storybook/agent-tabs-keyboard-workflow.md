# Walk the Agent tabs with the keyboard

The Agent version tabs are a tab list: one Tab stop, arrow keys between tabs,
Enter to open. Use the keyboard, not the mouse.

1. Open **Pages / Agent detail / First version** at desktop width. Tab to the
   tab strip. Focus lands on the selected tab (**Configuration**), and the next
   Tab leaves the strip for the tab's content.
2. Shift+Tab back to **Configuration**. Press Right, Right, Left, End and Home.
   Focus moves between tabs and wraps at either end, but no tab opens and the
   address keeps its `tab=`.
3. Press End, then Enter. **Access** opens, the address shows
   `tab=access`, and the strip marks it selected. To open **Workspace files**
   from Access, press Left past **Audit log** until **Workspace files** has
   focus, then Enter. The address shows `tab=workspace`.
4. Go Back once for each tab you opened. **Configuration** is selected again
   and focus moves to it.
5. Press End, then Tab and Shift+Tab. Focus returns to the selected tab, not
   the one the arrows last reached.
6. Narrow the frame to phone width. The strip scrolls sideways. Its right edge
   fades while more tabs are past it, and after scrolling to the end only the
   left edge fades. Press End: the focused tab scrolls into view clear of the
   fade, and stays in view if you resize again.

## Investigate an audit decision

1. Open **Pages → Agent detail → Audit Log** and **Audit log on phone**.
   Check the time, action, Principal, Agent and outcome for each event. Tab through
   search, **Action**, **Outcome** and **Clear filters**.
   Filter **Outcome** to **Denied**. Press Enter on **Policy decision**.
2. In **Related events**, open **Turn started** and choose **View** to
   see the request for LT-918. Open the first **Tool call requested**.
   The message disappears. View the arguments for 84 Finance laptops,
   then the related **Tool call result observed** for LT-918.
3. Choose **Back to events**. The denied row regains focus and the filter
   stays set. Clear it and choose **Load older events**. Check that the
   window stays fixed and search includes the newly loaded rows.
4. Compare **Audit Empty**, **Audit Incomplete**, **Audit Denied**, and
   **Audit Unavailable**. **Audit Incomplete** shows the refusal when
   prior restrictions are unknown. In **Audit Content Denied**, confirm
   the event explains the separate content grant. Choose **View** and confirm
   the Console clears the evidence and offers to reload the timeline.

## Keep Refresh in view when deployment fails

Open **Pages / Agent detail / Refresh stays in view when deployment fails**
in its own tab. Follow the story at desktop and phone widths. With the pointer
over **Plugins**, keyboard focus on **Refresh** must stay visible when the
failure appears. Repeat with only the pointer. Click without moving to open
**Plugins**.

## Keep keyboard focus during a Configuration save

Open **Pages → Agent detail → Edit Configuration** in its own tab. Change
a setting. Press Enter on **Save Configuration**. Focus returns to
**Edit Configuration**.

Repeat, but Shift+Tab to the model key link while saving. Focus stays
there after the save. Press Enter. In Storybook, verify the new tab
requests that key’s Credentials page. In the signed-in Console, verify
the page opens the key’s dialog and lists the Agent.

## Return to a scrolled draft in the signed-in Console

Use a disposable Agent with a failed deployment that offers **Open Configuration
draft**. Follow the link from a version. The **Configuration** tab receives
focus. Choose **Edit Configuration** and move the caret to the end of a long
draft. Go Back, then Forward. If the same draft returns unchanged, check that
the editor has focus and the caret is still in view.

As a separate manual check, move focus to the account menu during a slow
return. Check that the draft does not take focus back.

## Keep tab focus through a first deployment

Use the signed-in Console with a disposable Agent at desktop width. While its
first version is queued and no version is selected for service, open **Workspace
files**. Focus that tab and use the arrow keys to reach **Deployment** without
opening it. Let the deployment complete and the files panel rebuild. **Workspace
files** stays selected. **Deployment** keeps visible focus and remains the tab
strip’s only Tab stop. Press Enter. The completed deployment record opens for
the same version, and no second deployment starts. Repeat at phone width.

The **First version** steps above check navigation before deployment. This
check exercises the same keys while the files panel changes.
