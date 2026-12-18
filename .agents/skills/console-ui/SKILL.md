---
name: console-ui
description: Build or change Enterprise Console pages, shared styles, and interactions using the existing browser components and Storybook.
---

# Change the Console UI

Start with the [Console components and styles](../../../docs/contributing/console-ui.md).
Find the closest production page and its Storybook story before adding a component.
Change a shared pattern at its source and inspect it on the pages that use it.
Keep permissions, request outcomes, and recovery in the feature that owns them.

Follow the [local development workflow](../local-dev/SKILL.md).

## Verify and share Console changes

For changes to pages, shared components or Agent lifecycle controls:

1. Update the [stories, scenarios and workflow instructions](../../../docs/contributing/console-storybook.md)
   in `scripts/console-storybook/` in the same change. Cover the affected states,
   including empty, loading, missing credentials, errors and permissions where
   relevant. Rebuild from the changed source and try the controls in a browser.
2. Capture screenshots and a [short video](../pr-walkthrough/SKILL.md) of the
   action and result. Lead with desktop. For responsive changes, also show the
   phone state. Record a second video only if the interaction differs. Prefer
   before and after views. Check playback and refresh evidence after UI changes.
3. Give the user the media and story names or links in the task conversation.
   Identify the tested commit and environment, what the evidence shows and what
   remains unverified. Label Storybook as simulated. When asked for end-to-end
   proof, exercise the real workflow and report its result separately.
4. When authorized to update the PR, upload screenshots and video as native
   GitHub attachments, never gists. Include them and the story names or links in
   **Evidence**. Embed the media or link directly with captions. Keep captures
   and reports outside the checkout. Exclude credentials, tokens and private
   data. If verification or upload is blocked, say what is missing and why in
   the task and, when authorized, the PR. Missing or stale attachments block
   merging.
