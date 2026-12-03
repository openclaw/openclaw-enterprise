# Documentation taxonomy

## Overview

Use `kind` in a page's YAML frontmatter to identify its document type and
select its template. A kind describes the content. The site menu and file
location follow the reader's task and the [repository layout](layout.md#documentation-placement).

| Kind                    | Applies to                                                                    | Template                                                                                     | Example                                                    |
| ----------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `reference/ci`          | One test workflow's triggers, scenarios, execution, and result limits         | [CI check](../.agents/skills/technical-writing/assets/reference-ci.md)                       | [Observability demo](testing/ci/observability-demo.md)     |
| `reference/driver`      | The shared interface and lifecycle for one Driver capability                  | [Driver contract](../.agents/skills/technical-writing/assets/reference-driver.md)            | [ChannelDriver contract](reference/drivers/channel.md)     |
| `reference/driver/impl` | One Driver implementation's provisioning, configuration, and operating limits | [Driver implementation](../.agents/skills/technical-writing/assets/reference-driver-impl.md) | [Slack Channel Driver](reference/drivers/slack-channel.md) |

Copy the selected template, including its frontmatter, when you write a new page.
Use `reference/driver` for the shared capability contract and
`reference/driver/impl` for a specific implementation. Add new kinds and template
links here and in the technical-writing skill's mapping table in the same change.

Use `reference/ci` for the test workflow detail pages linked from the
[CI overview](testing/ci.md). Shared setup guides and the overview do not use
this template. Keep the six sections in order: Overview, Trigger, Scenarios,
Execution, Results and limits, and Files.

## Check staged pages

The [pre-commit hook](testing/local.md#repository-and-tooling-configuration)
reads added, copied, renamed, and modified Markdown pages under `docs/` from
the Git index. Run `node .githooks/pre-commit` to repeat the check. Stage
corrections before you retry.

Run `pnpm docs:install` in the trusted checkout where you install the hooks.
The shared hook loads its parsers there. Run `pnpm hooks:install` again if
you move that checkout or update the hook. Direct invocation uses the parsers
in the current checkout.

Pages without YAML frontmatter need no changes. For pages with frontmatter,
the hook checks the types of the [page fields](../.agents/skills/technical-writing/references/frontmatter-and-tags.md)
and the human verification date. If you set `kind`, use one of the values
above. The hook checks the section order and table columns against the staged
template. Driver checks also cover contents links, requirement labels and
order, and the contract's member anchors and lifecycle diagram.

Review the text against the implementation. The hook cannot verify permission
claims, defaults, or recovery instructions. Run `pnpm docs:check` for site
links, navigation, and length.
