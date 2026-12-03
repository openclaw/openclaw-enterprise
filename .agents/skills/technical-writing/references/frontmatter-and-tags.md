# Frontmatter and tags

Use a YAML mapping between `---` delimiters at the start of a Markdown file.
Fields describe the page; they do not replace its article heading or navigation
entry. Preserve metadata you are not changing.

```yaml
---
title: HTTP API reference
tags: [nolimit]
---
```

## Page fields

| Field        | Values and behavior                                                                                                                                                                                                          |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `title`      | String. Overrides the site page and browser title; otherwise the renderer uses the first H1. Keep the H1 consistent. Sidebar labels belong in `docs/docs.json`.                                                              |
| `published`  | Boolean; omitted means published. `false` excludes the page from site pages and navigation. Use it for Markdown snippets and repository-only history. It does not exempt the file from length checks.                        |
| `searchable` | Boolean; omitted means searchable. `false` retains the page route but excludes its content from the site search index and emits `noindex`. It does not control access.                                                       |
| `tags`       | List of nonempty strings, such as `[nolimit]`. Exact, case-sensitive tag names. Omit the field or use `[]` for no tags; a scalar such as `tags: nolimit` is invalid.                                                         |
| `kind`       | Document taxonomy value. Current templates are `reference/ci`, `reference/driver`, and `reference/driver/impl`; see the [taxonomy](../../../../docs/taxonomy.md). This selects authoring guidance, not a different renderer. |

`last_verified` is a `YYYY-MM-DD` date string, required on pages tagged
`human_verified`. The site build rejects missing or invalid dates on tagged
pages and invalid dates wherever the field is present. A date alone does not
enable the badge. Update it only after a human review.

`verified_by` optionally names the person who reviewed the page on that date.
Use their GitHub username without `@`. Update or remove it at the next human review.

The site consumes `title`, `published`, `searchable`, `tags`, `last_verified`, and
`verified_by`. The length checker validates `tags`. A sidebar's `hidden` list
retains routes and search entries and is separate from frontmatter.

## Supported tags

| Tag              | Effect                                                                                                                                             |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `nolimit`        | Exempts the containing file from the 1,500-word review threshold and 2,500-word hard limit. The checker still reports its count and the exemption. |
| `human_verified` | Shows a Human verified badge below the page title. Add only after human verification; it does not change length checks.                            |

Add `human_verified` only after human verification. Store it in the `tags` list,
for example `tags: [human_verified]`, and preserve existing tags. If an approved
length exception also applies, use `tags: [human_verified, nolimit]`.

The badge uses only the containing page's tag, not tags on embedded snippets.
It opens a short explanation by keyboard or pointer and is excluded from search
text. The site shows the review date and links to the reviewer's GitHub profile
when supplied. Untagged pages have no badge. The badge does not identify a Git
revision. Later edits may be unreviewed. See
[human verification](../../../../docs/contributing/documentation.md#record-human-verification)
for author guidance.

No other tag currently changes site behavior. Other nonempty string tags may be
retained as metadata; they do not create routes, filters, or search categories.

Follow the approval rule in `AGENTS.md` before adding `nolimit`. The existing
approved pages are the generated API reference and CI guide.
Add the tag to the source page, or to its generator when
it is generated. Do not maintain a parallel filename allowlist in the checker.
An ordinary file linked through a symlink named `AGENTS.md` is not automatically
exempt. Files actually named `AGENTS.md` retain their existing exemption.

Frontmatter belongs to its own file. In particular, `nolimit` on a snippet does
not transfer to pages that embed it. Embedded content counts toward the host
page's length. Tags do not waive link, formatting, or correctness checks.

## Specification fields

Use the [specification process](../../../../docs/contributing/specifications.md)
for document ownership and status changes. These fields do not imply release
or runtime verification.

| Field                   | Values and purpose                                                                        |
| ----------------------- | ----------------------------------------------------------------------------------------- |
| `status`                | RFC decision status: `Proposed`, `Accepted`, `Rejected`, `Superseded`, or `Unspecified`.  |
| `implementation_status` | RFC implementation status: `Not implemented`, `Partially implemented`, or `Implemented`.  |
| `author`                | RFC entry point's original PR author GitHub login, without `@`.                           |
| `status_note`           | Nonempty explanation required when RFC status is `Unspecified`.                           |
| `rfc`                   | Relative link to the owning RFC for companion documents and related implementation plans. |

## Flow and historical metadata

The [flow template](../../local-dev/references/flow-doc/template.md) uses `created`
and `updated` dates and `last_updated_session` for the authoring session. Its
optional `pr` field identifies a PR-scoped flow. Follow that workflow when
changing these values.

Existing records also contain `doc-schema-version`, `last_refreshed`,
`last_refreshed_by`, `authors`, `last_updated`, `issue`, and `rfc_pr`. Preserve
these historical or document-specific fields. They are not general site controls;
do not copy them into new pages without an owning workflow.

## Check changes

Run `pnpm docs:check` to check page lengths, links, navigation, and specifications.
The length report identifies `nolimit` exemptions and rejects malformed tag lists.
For generated API frontmatter, regenerate through the API reference generator
and run its `--check` command. Do not edit the generated Markdown by hand.
