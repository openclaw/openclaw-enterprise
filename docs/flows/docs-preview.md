---
created: "2026-12-28"
updated: "2026-12-29"
last_updated_session: "authoring-run/408a9f74-3efd-43b4-9cc8-23ee7a1e81df"
---

# How local documentation tabs refresh

## Overview

The local preview publishes pages and search together. Each tab checks the
latest build independently. Closing one tab does not stop updates in the others.

## Entry Points

- With the [preview dependencies](../local-preview.md#start-the-preview) installed,
  `docs:dev` runs `serve.ts --watch` from the repository root (`package.json:51`).
- `scripts/docs-site/serve.ts:17` starts the watcher. Without `--watch`, the
  loopback server serves static files without the refresh client.

## Flow

```mermaid
graph TD
  Build["<b>Initial build or edit</b><br/>Render, then index"] -->|Both succeed| Publish["Publish new revision<br/>and clear error"]
  Build -->|Either fails| Retain["Keep revision<br/>and record error"]
  Publish --> State[("Latest preview state")]
  Retain --> State
  Tab["Open a tab"] --> Read["Read current state"]
  State -->|On request| Read
  Read -->|New nonempty revision| Reload["Request reload once"]
  Read -->|Same or empty revision| Notice["Show or clear error"]
  Read -->|Request fails| Offline["Show disconnect notice"]
  Notice --> Wait["Wait one second"]
  Reload -->|Document still active| Wait
  Offline --> Wait
  Wait --> Read
  classDef state fill:#EDF2F7,stroke:#879AB0,color:#25364A
  classDef failure fill:#F7F1E5,stroke:#B3A078,color:#514532
  class State,Read state
  class Retain,Offline failure
```

## Execution Trace

### 1. Publish a complete build

`scripts/docs-site/preview-build.ts:createPreviewBuild` combines edits and runs
one build at a time. After the renderer and Pagefind succeed, `build` switches
the output directory and sets the revision to the session ID and build number.
Readers keep the previous directory until their responses close. A failure
changes the error, not the published revision.

### 2. Read the latest state

`scripts/docs-site/serve.ts:118` adds the page revision and client script to
watch pages. The waiting page has an empty revision. A missing page gets the
current revision so it can recover after an edit. Each GET to
`/__docs_preview/state` returns the watcher's current revision and error as
uncached JSON (`scripts/docs-site/serve.ts:62`). A tab opened after a failure
shows the error on its first check.

### 3. Reload or retry

`scripts/docs-site/preview-client.mts:poll` checks immediately. The tab records
each new nonempty revision before it requests a reload of the current URL.
The original document keeps checking until the browser replaces it. It does
not repeat the request for the same revision, so a slow reload can finish.
If the reload is canceled, the next successful build triggers another request.

Each check updates the error notice. A failed or invalid response shows a
disconnect notice. The request times out after five seconds.

The tab schedules its next check one second after the read finishes. No tab
reserves an HTTP/1.1 connection between checks. After a restart, the empty
revision leaves existing pages in place until the new session publishes.

### 4. Stop the preview

On SIGINT or SIGTERM, `scripts/docs-site/serve.ts:170` stops accepting requests
and closes existing connections. The watcher stops its build processes and
removes temporary output. Open tabs keep retrying.

## Debugging and Verification

Run `npm run docs:dev`. After `Docs preview: updated`, open seven tabs in one
browser profile. Check that navigation and search work without closing a tab.
Save a change and check that each tab reloads at its original URL. If a tab
reports a disconnect, check the server address and the terminal for errors.

## Related docs

- [Preview documentation locally](../local-preview.md)
- [Renderer and watch server](../../scripts/docs-site/README.md#ownership-and-verification)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-29 00:01: Remove the event stream from the preview lifecycle. (authoring-run/408a9f74-3efd-43b4-9cc8-23ee7a1e81df - bcbc7a8fa1b8f5ba7c344185c4e970d69ff8e702)
- 2026-12-28 02:17: Trace how a tab follows later builds after a canceled reload. (authoring-run/cd0769ed-7430-4efe-b31c-25bb7c1b6b04 - cf2b233a746aefdea7cdd4b7c956d5a9442d5ee1)
- 2026-12-28 01:44: Trace watch builds, short state reads, and recovery across tabs. (authoring-run/e9706cd9-e7ed-4383-a6e4-60b40f79c8c1 - 826c58775ee6ce27229cd377b94cef0a8155577f)
