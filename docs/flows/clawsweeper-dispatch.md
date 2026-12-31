---
created: 2026-09-30
updated: "2026-12-24 17:36"
last_updated_session: "authoring-run/263bb01d-0a77-4805-9d7e-16b9755fd113"
---

# ClawSweeper dispatch flow

## Overview

Repository issue, pull request, and comment events can request a ClawSweeper review or command. GitHub Actions sends eligible events to the ClawSweeper Worker with a short-lived OpenID Connect (OIDC) identity. The GitHub App webhook delivers events independently. This flow ends when the Worker returns its intake disposition. Inspect the queue and review comment to verify later execution.

## Entry Points

- `.github/workflows/clawsweeper-dispatch.yml:3` receives issue, issue-comment, and pull-request-target events.
- `.github/workflows/clawsweeper-dispatch.yml:19` runs with `contents: read` and `id-token: write` for this public repository. Pull requests can target any branch.
- The installed ClawSweeper App subscribes to Issues, Pull requests, and Issue comments. Its signed webhook provides an independent delivery path for the same events.

## Flow

```mermaid
graph TD
  Event["<b>Repository event</b>"] -->|signed App webhook| Worker["<b>ClawSweeper Worker</b><br/>Check target and event"]
  Event -->|Actions trigger| Gate{"<b>Eligible event?</b>"}
  Gate -->|ignored event| Skip["<b>Skip Actions dispatch</b>"]
  Gate -->|eligible| Payload["<b>Prepare request</b><br/>Item or comment identity"]
  Payload -->|GitHub OIDC| Worker
  Worker -->|eligible and authorized| Intake["<b>Queue or route</b><br/>Return disposition"]
  Worker -->|decline or error| Result["<b>Report disposition</b>"]
```

## Execution Trace

### 1. Select and prepare the event

`.github/workflows/clawsweeper-dispatch.yml:26`, `.github/workflows/clawsweeper-dispatch.yml:34`

The job checks the repository name and public visibility. It skips automated label updates and filters proof nudges and ordinary comments before requesting OIDC. GitHub runs pull-request-target workflows from the repository default branch, including when a pull request targets another branch. ClawSweeper checks that the token ref matches the repository default branch carried in the payload. [GitHub execution-ref change](https://github.blog/changelog/2025-11-07-actions-pull_request_target-and-environment-branch-protections-changes/)

### 2. Send the item or comment identity

`.github/workflows/clawsweeper-dispatch.yml:52`, `.github/workflows/clawsweeper-dispatch.yml:177`

For issues and pull requests, the workflow includes the item number, event and available source identity, including the pull request head and base commits. For a command comment it sends the repository, item number, comment ID and event action. The Worker reads the live comment, item and requester permissions before routing the command. It owns acknowledgements and deduplicates eligible requests across both delivery routes.

Use `@clawsweeper review` or `@clawsweeper re-review` to request review, `@clawsweeper explain` for the current result, and `@clawsweeper stop` to place the item on hold for human review. `@clawsweeper help` lists the supported commands. The router reports that `@clawsweeper status` is retired. The Enterprise profile also blocks repair, implementation, and merge automation. [Maintainer commands](https://github.com/openclaw/clawsweeper/blob/30033b49ab148703eb2a0d58e4850906fc68d114/README.md#maintainer-commands) [Enterprise command policy](https://github.com/openclaw/clawsweeper/pull/1726)

### 3. Read the intake disposition

`.github/workflows/clawsweeper-dispatch.yml:199`

The workflow posts to `/github/target-dispatch` with an OIDC token whose audience is that endpoint. The Worker checks the signed workflow identity, hosted registry eligibility and current visibility. The Actions log reports the returned disposition, including a decline, deduplication, or capacity shedding when indicated. The job fails on malformed success responses, authentication or routing errors, and transient failures. The App webhook can still deliver independently during an Actions or OIDC failure. Both routes depend on the Worker.

## Setup and first-run verification

Keep one [checked-in dispatcher](../../.github/workflows/clawsweeper-dispatch.yml) and install the ClawSweeper App on this repository. Verify signed deliveries for Issues, Pull requests, and Issue comments in the App settings. The target job uses GitHub's OIDC identity and needs no App private key. [ClawSweeper integration](https://github.com/openclaw/clawsweeper/blob/main/docs/target-dispatcher.md#target-repository-dispatcher)

For an eligible issue, pull request, or command, inspect **ClawSweeper Dispatch** for the Worker response. Verify the matching queue or command result and the final review comment. A receipt or acknowledgement alone shows only its own stage.

## Debugging and Verification

- For a declined command, inspect the returned reason, command syntax, and the requester's current permissions. The workflow forwards `/status`. The Worker declines it as an unrecognized command.
- For HTTP 401 or 403, check the workflow filename, OIDC permissions, ref and audience. For HTTP 422, verify hosted registry eligibility, App installation and current visibility. For network errors, rate limiting or HTTP 5xx, check Worker availability before rerunning the failed job.
- For a missing review or command result, inspect the Actions intake disposition, the App's signed webhook delivery and the queue.

## Related docs

- [GitHub Actions testing](../testing/ci.md)
- [Runtime flows](../contributing/runtime-flows.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-24 17:36: Correct command syntax and supported operations after live verification. (authoring-run/263bb01d-0a77-4805-9d7e-16b9755fd113 - 2ac72e18baeb50fc15d91084c2f08f737eb14ab9)

- 2026-12-24 17:06: Trace OIDC intake for all PR bases, independent App deliveries, and recovery after the dispatcher cutover. (authoring-run/149d9f15-adbf-410e-bade-bdfab882c38e - 7b5997454f059e6049bd001798d2730ed594ae74)

- 2026-11-24 23:19: Link to the admission workflow pin in the dispatcher. (authoring-run/1f0b6c73-ecfe-4be5-9871-4efc67a2ff76 - 59e36d118540fd64ed43d8feddbcd9599604afd7)

- 2026-09-30 09:40: Move setup, first-run verification, and recovery details from the CI guide. (authoring-run/690d00a9-936c-427d-8467-7ad6552327de - 4e2fa1b7cc600752c415cf8537e3adcc35451253)
- 2026-09-30 00:24: Document admission and best-effort acknowledgement in the accompanying workflow change. (authoring-run/87dad345-a295-4885-a18f-5d6813b458ea - 97f7c1ca923328adc530160fb9d73eadb74bc36f)
