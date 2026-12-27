---
created: "2026-11-20"
updated: "2026-12-04"
last_updated_session: "authoring-run/3dafe873-111e-4e44-b3a0-73ee2e06473d"
---

# How OCC serves the Agent configuration schema

## Overview

OpenClaw Control Plane (OCC) serves the configuration JSON Schema and display
hints of the OpenClaw runtime that its source pins. A contributor generates them
from a runtime image into one committed file. The controller image carries that
file, and the API reads it for a caller who can read the Namespace. The Console
reads the route to show an Agent Configuration as a form on the Agent page and
on Create Agent. The flow stops when the form writes an edit into the
Configuration JSON editor. The [Agent editing flow](platform-console/agent-editing.md)
owns the save, and the [Agent creation flow](platform-console/agent-creation.md)
owns the create. OCC does not use the schema to check a saved Configuration.

## Entry Points

- A contributor regenerates the file after a change to the pinned OpenClaw
  commit or a carried patch. `scripts/generate-runtime-config-schema.ts:generate`
- A caller with `namespace:read` sends
  `GET /namespaces/{namespaceId}/agents/configuration-schema`.
  `apps/controller/src/http/agents.ts:getAgentConfigurationSchema`
- A Console user selects **Settings** on the Configuration tab of an Agent or of
  Create Agent.
  `apps/controller/src/console/agents/configuration-settings.mts:configurationSchemaReader`

## Flow

```mermaid
graph TD
  Image["Runtime image built from the checkout"] -->|Provenance differs| Refuse["Generator stops; no file written"]
  Image -->|Provenance matches the checkout| File["Generator writes openclaw-config-schema.json"]
  File --> Check["config-schema:check compares the recorded commit with the pin"]
  File --> Compare["CI image lane compares the file with its runtime image"]
  Compare -->|Differs| Artifact["Lane fails and keeps the regenerated file"]
  File --> Controller["Controller image copies the file"]
  Request["GET configuration-schema"] --> Authorize["OCC checks namespace:read"]
  Authorize -->|Denied| Forbidden["403 FORBIDDEN"]
  Authorize -->|Allowed| Load["API reads and keeps the parsed file"]
  Controller --> Load
  Load --> Response["200 with runtime.commit, schema, uiHints"]
  Tab["A reader first selects Settings on a Configuration tab"] --> Request
  Response --> Keep["Console keeps the parsed answer in memory"]
  Keep --> Form["Settings | JSON switch and the generated form"]
  Forbidden -->|As for any failed read| JsonOnly["Console says so and keeps the JSON view"]
  Form -->|Edit a setting| Editor["Form writes the Configuration JSON editor"]
```

## Execution Trace

### 1. Generate the file from a runtime image

`scripts/generate-runtime-config-schema.ts:generate`

The generator reads `/opt/oce/runtime/provenance.json` from the selected image.
It compares the recorded OpenClaw commit and the SHA-256 of each patch with
`deploy/runtime/openclaw-source.json` and the `deploy/runtime/*.patch` files in
the checkout. A difference stops the run before any write, because a carried
patch can change the schema as the commit can.

The generator then runs two commands in the image without network access.
`openclaw config schema` prints the JSON Schema, which includes the settings of
the plugins and channels in the image. A short module imports the image's
`buildConfigSchemaCore()` and prints its `uiHints`, because the schema command
omits them. The generator writes `deploy/runtime/openclaw-config-schema.json`
with three members: `openclaw` (the commit), `schema`, and `uiHints`. It writes
one line for each top-level setting and each hint path.

### 2. Detect a stale file

`scripts/generate-runtime-config-schema.ts:runtimeConfigSchemaStaleness`

`pnpm config-schema:check` compares the recorded commit with the pin and needs
no image. `tests/integration/runtime-assets.test.ts` runs the same comparison,
and `tests/integration/console-api.test.ts` compares the served commit with the
pin. A changed pin without a new file fails these checks.

A carried patch can change the schema without a new pin.
`tests/integration/runtime-image-config-schema.test.ts` finds that. It runs in
CI's Image Runtime Startup lane with the runtime image that CI builds from the
checkout, and compares the whole file with what that image prints. On a
difference it names the changed settings and writes the regenerated file, which
the lane keeps as its `config-schema` artifact. The author commits that file
and does not build an image.

### 3. Package and load the file

`apps/controller/src/admission/runtime-configuration-schema.ts:loadRuntimeConfigurationSchema`

The development and runtime stages of the controller `Dockerfile` copy the file
to `/app/deploy/runtime/openclaw-config-schema.json`. The controller image build
does not read the runtime image. The loader resolves the same path relative to
its source file, so a checkout and the image use one location. It reads and
parses the file on the first call and returns the same object afterwards.

### 4. Authorize and answer the read

`apps/controller/src/http/agents.ts:getAgentConfigurationSchema`

The handler calls `OpenClawController.getNamespace`, which requires
`namespace:read` on the Namespace in the path and returns `403 FORBIDDEN`
without it. The handler records the Namespace as the audit read target, then
sends `runtime.commit`, `schema`, and `uiHints` from the loader. The response
has the default API headers, which include `Cache-Control: no-store`. The answer
does not depend on the Namespace. The caller owns any use of the schema.

### 5. Read the schema in the Console

`apps/controller/src/console/agents/configuration-settings.mts:configurationSchemaReader`

The Agent page and Create Agent read the route when a reader first selects
**Settings**. A reader of the JSON sends no request for the file, which is
about 2 MB. The views of one page share one request.
`parseConfigurationSchema` accepts an answer that has `runtime.commit`, a
`schema` with `properties`, and `uiHints`. The module keeps that answer until
the browser reloads the Console, so a later view sends no request. The read
does not decide whether the Console can keep the page for Back. A refused,
failed, or unreadable answer is not kept. A line under the header row then says
that the Console cannot read the schema, the JSON view stays, and the next
press of **Settings** reads the route again.

### 6. Generate the Settings view

`apps/controller/src/console/agents/configuration-settings.mts:renderConfigurationSettings`

`configurationHead` adds the settings search and the **Settings | JSON** switch
to the Settings card. The switch starts on JSON. The first press of
**Settings** reads the schema, and the form is built when Settings first shows.
The Console remembers the view that the user selects until the browser reloads
it. The form makes one section
for each top-level schema property that is a group, and one **General** section
for the other top-level values. It leaves out `channels` and `plugins`, which
have their own Agent page tabs, and `$schema`. The **Section** select lists the
sections by the `order` of their hints, then the sections without an `order`
by label. `kindOf` selects the control from the schema shape
of a setting: a switch, a list of allowed values, a number, text, a list of
values, named entries, a list of objects, or a nested group. These are the
controls of OpenClaw's own Control UI. Some settings get an **Edit in JSON**
button, and the form does not write them: a shape without a control, a text
setting that holds a Secret reference or another object, and a number or a
switch that holds a value of another type. The button shows the JSON view and
does not change the remembered view. The hints supply
`label`, `help`, `order`, `advanced`, `sensitive`, `placeholder`, and
`docsUrl`; the form ignores other hint fields and shows a documentation link
only for an `https` URL.

The saved draft and a deployed version show a read-only form. In the open
editor, each edit calls `onChange` with a copy of the document. A text or
number control also calls it as the reader types, without a redraw, so the
unsaved-work guard of the page has the text before the control loses focus.
An emptied box that removes its setting does so at once. If the reader then
types a value, the key keeps its place in the JSON. An emptied text box
writes empty text when the schema accepts it. It removes the setting when the
schema has a minimum length, a format, or a pattern that empty text does not
match, and when the setting is a credential.
[Step 7](#7-show-the-views-over-a-json-editor) writes the copy to the JSON
editor. The checks, the unsaved-edit guard, and the save are thus those of a
JSON edit. `unknownKeys` lists the document keys that the schema does not
have, in groups, named entries, and the items of a list of objects. The form shows no row for them, names them above the picker, and does not
remove them. The form does not compare a value with the schema.

### 7. Show the views over a JSON editor

`apps/controller/src/console/agents/configuration-settings.mts:editableConfigurationViews`

The draft editor of the Agent page and the **Configuration** tab of Create Agent
call this function with their JSON editor. It returns the header row and the
element that holds the form. An edit in the form writes the editor and sends its
`input` event. The host calls `sync` after it writes the editor itself, for
example for a safety toggle, a model selection, or **Reset template**. The form
then shows the new text. JSON that the form cannot read stays in the JSON view.
Before entering Settings, `jsonNumberProblem` also checks the original number
tokens for rounding or loss to zero. The JSON view keeps the draft and shows
the same correction as Save when the reader selects Settings.

Create Agent passes no heading, because its tab names the document. Its form
element contains the view, so `outsideForms` gives each setting control an empty
`form` attribute. The control then has no form owner: Enter changes the setting
and does not submit Create Agent, and the form does not validate the control.
Create Agent locks the view with the Configuration JSON. An error that Create
Agent shows under the Configuration JSON reveals that field, which selects the
JSON view.

## Debugging and Verification

- `pnpm config-schema:check` exits with a message that names the differing
  commit. Rebuild the runtime image from the checkout, then run
  `pnpm config-schema:generate --image <reference>`.
- `OCC_TEST_RUNTIME_IMAGE=<reference> node --test tests/integration/runtime-image-config-schema.test.ts`
  compares the committed file with an image. Without the variable the test is
  skipped. In CI, a failure has the regenerated file in the `config-schema`
  artifact of the lane.
- `node --test --test-name-pattern="Agent configuration schema" tests/integration/console-api.test.ts`
  reads the route through the controller with Native IAM. It proves the
  permission and the response contract. It does not prove that a deployed
  runtime image has the same source.
- The read fails with a server error when the controller image does not contain
  the file. Check the `COPY` lines in the `Dockerfile`.
- `node --test tests/browser/console-configuration-settings.test.ts` drives the
  Settings view in Chromium through the controller with in-memory state. It
  proves the switch, the search, a save of an edited setting, the kept unknown
  keys, and the JSON view after a refused schema read. On Create Agent it
  proves that Enter in a setting creates no Agent, that a created Agent has the
  edited setting, and that a JSON error selects the JSON view. It does not
  prove that a runtime accepts the saved document.
- No **Settings | JSON** switch on either page means that the schema read
  failed. Check the `configuration-schema` request in the browser's network
  panel.

## Related docs

- [Agent configuration schema reference](../reference/configuration/runtime-schema.md)
- [Agent editing flow](platform-console/agent-editing.md)
- [Agent creation flow](platform-console/agent-creation.md)
- [Configuration tab guide](../guides/console/configuration-plugins-and-files.md#configuration-tab)
- [Configuration Driver flow](configuration-driver.md)
- [Runtime image recipe](../../deploy/runtime/README.md)
- [Pin-update recipe](../../.agents/skills/oce-cookbook/references/update-openclaw-pin.md)

## Manual Notes

[keep this for the user to add notes. do not change between edits]

## Changelog

- 2026-12-04 07:27: Text typed in a setting reaches the JSON editor as it is typed (authoring-run/3dafe873-111e-4e44-b3a0-73ee2e06473d - f308892a2a45edab3651557a24e3b201a7f687c5)
- 2026-12-03 19:53: Record the commit only; compare the file with the runtime image in CI (authoring-run/1ca058da-246c-4c25-90cc-158877e41e0f - bb1c79d5bc50f74be5ce80e73f980b47d6479d8a)
- 2026-12-03 16:22: Move the schema read to the Settings module and add the views on Create Agent (authoring-run/6c2894f0-967f-4b21-b69f-86f8c2886e18 - b6f05aa71a5d16fd12c3f14fb99c95dd40e474c8)
- 2026-11-20 16:23: Add the Console's schema read and the generated Settings view (authoring-run/64076689-4466-41c5-ace1-d4fca27ac058 - 3e88211d689e866a808ce92c43ae3636a4ff9d57)
- 2026-11-20 14:18: Document schema generation, the staleness check, and the read route added with this change (authoring-run/5e465a02-4a1b-46a6-bc69-dca7d7862318 - 5bf2ae7fd703197701f311098d734a10ed4ab593)
