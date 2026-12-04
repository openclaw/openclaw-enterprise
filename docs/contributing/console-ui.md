# Console components and styles

Start with the closest page in [Console Storybook](console-storybook.md). The
controller serves [native HTML, CSS, and browser modules](../../apps/controller/src/console/index.html).
Use the [shared DOM helpers](../../apps/controller/src/console/dom.mts) for behavior
and [`console.css`](../../apps/controller/src/console/console.css) for appearance.
Keep resource names, permissions, requests, and recovery in the page that owns them.

Write new browser modules in [strict, erasable TypeScript](console-storybook.md#write-console-modules-in-typescript).
For example, edit `dom.mts` and import it as `./dom.mjs`. The controller serves
JavaScript at that URL. Run `pnpm typecheck` to check the browser code.

## Compose a page

- **Structure.** Let the [shell](../../apps/controller/src/console/shell.mts)
  supply the page title, Namespace, and navigation. Use a `.section` with an
  `h2` to group related content. Add a `.card` when the group needs its own surface.
  Desktop page content scrolls as one document. The sidebar stays in the viewport,
  with the account control at its bottom. Diagnostics scroll within the sidebar;
  short viewports can scroll the sidebar itself. The phone drawer retains its own viewport.
- **Collections.** Agents and Secrets put search and the primary action in a
  `.collection-toolbar`. Give the search input an accessible name. It comes
  first in markup and in tab order, even when the action wraps below it.
  Use `.resource-list` and `.resource-list-header` for grouped rows. Table
  headings share `--color-collection-header` and `--color-collection-label`
  with list headings. Emphasize the resource name, set identifiers in
  `.resource-id`, and use the body font for status messages. Keep the full ID
  selectable. Highlight the row around a focused control and retain the
  control's own focus indicator.
- **Actions.** Use `button(label, action, { tone: "primary" })` for the main
  action, a plain button for a secondary action, and a link for a destination.
- **Forms and dialogs.** `field({ label, control, help })` connects a label
  and help to the input. In a native modal `dialog`, use `.dialog` and put
  dismissal first in `.dialog-actions`. The `button()` helper defaults to
  `type="button"`. To submit, use a `type="submit"` button associated with the
  form and handle the form’s `submit` event so Enter and clicking take the same path.
  If loading can move the dismissal button, use `.dialog--anchored-footer`.
  Keep `.dialog-actions` outside the scrolling `.dialog-content`. In Secret
  Create and Replace value forms, keep Close and submit in view while the
  heading and fields scroll. Keep feedback accessible when it requires action.
  In a Secret inspector, keep the name and actions visible while the details
  scroll. Make Replace value prominent and keep Delete Secret separate, with
  less emphasis when it is unavailable. Put the Secret ID on its own line in
  the details, followed by explanations, consumer links with their IDs, and
  restricted references. Keep Close at the bottom left while details load.
  Start keyboard focus on the name, followed by the actions, readable links,
  and Close. Close and Escape restore focus to the opener. Preserve refusals
  and unavailable reasons, including when the reader must scroll to reach them.
  In extremely short windows, let the header, actions, and details scroll
  together above Close.
  On desktop, reserve a dialog height or set its bottom inset so dismissal stays
  in place, as in `.source-create-dialog` and `.secret-detail-dialog`.
- **Feedback.** `statusBlock(tone, label, body)` uses `info`, `success`, `warning`,
  or `danger`. Say what happened and what the person can do next. Before reporting
  success or granting access that depends on a write, verify that the response identifies
  the intended resource and confirms the expected saved state. If the write may have
  committed but you cannot confirm it, say the outcome is unknown and read that same
  resource again. Do not repeat the write to find out.
- **Background updates.** Preserve focus, text selection, and reading position when
  a poll updates the page. Use `setText` for plain text and `setHidden` for visibility
  to skip unchanged DOM writes. If an update hides or removes a control, move focus
  to a useful alternative only if the control still has focus when the response arrives.
  Clear any content the user can no longer read.
- **Disabled controls.** Show the reason next to a disabled control. For a button,
  checkbox, select or text field, call `setUnavailable(control, unavailable, reason)`
  wherever its state or reason changes. While the reason shows, the control stays in the
  Tab order (`aria-disabled`), is described by the reason, and ignores clicks, Enter,
  Space and edits. With no reason it is natively disabled. For other controls, link the
  reason with `describeDisabled(control, reason)`.

## Extend the shared styles

Use the named roles in `:root`: `--color-link` for links, `--color-accent` for
the primary action, and `--focus-ring` for keyboard focus. Inherit the body
font, pair type sizes with their line heights (for example, `--text-md` with
`--text-md--line-height`), and use the spacing and radius scales.
The [token checks](../../tests/conformance/console-design-tokens.test.ts)
cover these scales and the supported 520, 760 and 1100 px viewport breakpoints.
Run `node --test tests/conformance/console-design-tokens.test.ts` locally before
pushing CSS changes.

Navigation pairs the wordmark with a
[mascot for dark surfaces](../../apps/controller/src/console/oce-mascot-inverse.png).
The white contour is part of that artwork and dims with the header under a modal.
On a phone the wordmark scales from 14 to 18 px, leaving room for both 44 px controls.
Navigation logos fit within 48 × 48 px and keep their aspect ratio, including
operator-supplied logos and forced-colour artwork. Sign-in uses the original
artwork at 40 × 40 px.

Keep a one-page layout with that page. When another page needs the same
pattern, move the shared rule next to the component it extends and use it in
both places. Register new assets in the
[controller's allowlist](../../apps/controller/src/console-assets.ts).
[Storybook](../../scripts/console-storybook/prepare-assets.ts) prepares its preview
with the same list and asset reader, then simulates API responses for each story.

## Review the result

Rebuild the [affected stories](console-storybook.md#appearance-review), then try
the task at desktop, tablet, and phone widths. Follow the keyboard through the
action and back to its result. Include the state where the next action changes,
such as a refused save or a search with no matches. Use the
[Console browser tests](../../tests/browser/) to load the page through the controller.
Check that new assets load and the interaction works with the actual API. Follow the
[visual review instructions](../../AGENTS.md#console-storybook) for screenshots and video.
Record the interaction with [pr-walkthrough](../../.agents/skills/pr-walkthrough/SKILL.md)
so reviewers can read the starting state, follow the action, and see the result.

For a page that polls, delay a response and select text, move keyboard focus, or scroll
deliberately while it is pending. Return unchanged data, then data that shrinks the layout
or hides or removes the focused control. Check the selection, reading position, and visible
focus after each response. Check that revoking read access clears the affected content.

Use [`responseTo`](../../tests/browser/console-action-helpers.ts) to wait for a response
to the exact request method and URL. Start listening before triggering the action,
then assert the status separately. An unexpected 500 fails the assertion immediately
instead of making the test time out while waiting for a 403 or 503.
