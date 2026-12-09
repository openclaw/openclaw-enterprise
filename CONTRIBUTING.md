# Contributing to OpenClaw Enterprise

Do not post unpatched vulnerabilities, exploits, credentials, or tenant data in
issues, pull requests, or paste sites. Report suspected vulnerabilities privately to
[security@openclaw.ai](mailto:security@openclaw.ai), identifying OpenClaw Enterprise.

For a practical introduction, use [Contribute](docs/contributing/README.md)
and [Make your first platform change](docs/contributing/first-change.md). For
documentation changes, start with the [writing guide](docs/contributing/documentation.md).
This page owns the contribution and review policy.

## Before changing code

Read [AGENTS.md](AGENTS.md) for repository boundaries and verification rules.
Use the [platform design](docs/design.md) to find the owner and the
[documentation map](docs/README.md) for current references and procedures.
The [design guidance](docs/contributing/design-philosophy.md) explains how to
trace a fix through a caller, choose where to enforce a rule and review the result.
Check open issues and pull requests before starting overlapping work. For an
architectural change that the team needs to understand, open an
[RFC](docs/contributing/rfcs.md) early and request human feedback. Implementation
can proceed while the RFC is reviewed and revised. Changes outside approved
milestones still need a decision from the responsible maintainers.

Use [RFCs and implementation plans](docs/contributing/specifications.md) to
choose the document, name it, and track delivery. Larger features with an RFC
need an implementation plan; standalone plans can build on existing architecture.

Use a focused branch or worktree. Preserve other contributors' changes, local
configuration, dependency trees, and running services. Never use a shared or
production database, cluster, or credential for tests without explicit approval.

## Set up a development checkout

Use Node.js 24.22.1 or newer (26.x requires 26.12.1 or newer), the exact pnpm version in [`package.json`](package.json),
and the Go version selected by [`go.mod`](go.mod).
For `pnpm format:fix` and `pnpm format:check`, use the Bun version in
[`.bun-version`](.bun-version). Both commands scan the selected files without a
formatter cache.
In a trusted checkout, explicitly prepare dependencies with:

```sh
pnpm install --frozen-lockfile
```

Installation runs `prepare` to install two [managed Git hooks](docs/testing/local.md#repository-and-tooling-configuration).
The pre-commit hook checks staged documentation against the
[page templates](docs/taxonomy.md). Run `pnpm docs:install` in the checkout
where you installed the hooks before you commit pages with frontmatter.
The pre-push hook checks formatting. The installer preserves unmanaged hooks
and `core.hooksPath`. If a custom hook path bypasses these hooks, run the checks
directly.

Do not reconcile dependencies in a shared checkout or worktree while another
job uses them.

For a running local platform, follow [Local Setup](docs/guides/quickstart.md).
It uses Kubernetes; see the [contributor profile](docs/guides/deploy/local-kubernetes-development.md)
for development commands and teardown. The separate Docker/Podman control-plane
preview cannot deploy Agents. Source-only checks do not need a running platform.

### Dependency release waiting period

The root and independent docs package require registry releases to be at least
seven days old (`minimumReleaseAge: 10080` minutes). The pinned pnpm checks direct,
transitive, and frozen-lockfile dependencies and rejects missing publication dates.
If installation rejects a release, wait until it matures or select a compatible
older version. This policy applies to pnpm registry installs; Git/local dependencies
and separate npm-based image builds are outside its scope.

## Validate the change

With matching dependencies installed and infrastructure selectors unset:

```sh
pnpm check:workspace
pnpm lint
pnpm format:check
pnpm typecheck
pnpm cli:check
pnpm cli:test
pnpm openapi:check
pnpm test:conformance
pnpm test:integration
```

Use `pnpm format:fix` to format active workspace changes, then inspect the diff
for unrelated formatting. `pnpm build` compiles the workspace projects listed
in `tsconfig.json`. `pnpm typecheck` also checks the projects defined in
`tests/tsconfig.json` and `scripts/tsconfig.json`. Do not run `npm run precommit`.

For documentation changes, including docs-site presentation, use formatting,
the [docs build and link checks](docs/contributing/documentation.md#preview-and-check),
and visual inspection; do not add or run tests for those changes.

Choose focused tests and infrastructure setup from [Testing](docs/testing/README.md).
`pnpm test:console-browser` runs the separate browser suite with an explicitly
prepared browser. PostgreSQL, Docker, Kubernetes, and model-backed suites need
their documented disposable resources and, where applicable, authorized
credentials. Scope infrastructure variables to the selected test process.

A green test command with skipped cases does not prove those integrations ran.
Record exact commands, failures, skips, and unavailable prerequisites. Fixture
and in-memory tests do not establish production deployment or real model behavior.
Regression tests must exercise supported behavior and fail for the original
defect, not merely restate mocks.

## Prepare a pull request

Use the [developer skills](docs/testing/developer-skills.md) for test quality,
proof selection, diff cleanup, and requested independent review.

Write the title and opening problem statement for OpenClaw Enterprise operators.
In 1–3 plain sentences, say who is affected, what happens, and why it matters;
explain the problem independently of the proposed fix. For internal-only work,
name the actual developer or operator workflow without inventing an end-user
benefit. Describe the behavior change and scope. If the change adds a restriction,
explain who enforces it, why it is needed, and when it applies.

Maintainers retain their review, merge, and approved bypass permissions. When
updating an assigned existing PR, keep its head repository and branch.

Before publishing with a personal credential, verify the authenticated GitHub
account with `gh api user --jq .login` and confirm it matches the requesting
contributor. For an explicitly delegated GitHub App installation task, verify the
operator's approved App, installation and repository scope instead. Use the
approved App bot identity for repository-local Git author settings. The
[App bot verification procedure](https://github.com/openclaw/openclaw-enterprise/blob/a0d583bb7bdb4c2dd5ae43897926c037acfbf0be/docs/guides/repository-credentials/openshell-git-push.md#3-push-the-first-empty-commit-through-openclaw)
records how to resolve the bot login and numeric ID for Git attribution. The
[`/user` endpoint](https://docs.github.com/en/rest/users/users#get-the-authenticated-user)
does not support installation tokens; its refusal does not establish that the
repository credential is invalid. App delegation permits only the explicitly
assigned repositories, branches and PRs.

Inspect the actual fetch and push URLs with `git remote -v`; preserve existing
remotes. Remote names do not establish ownership or the intended destination.
Fetch the intended base before comparing or refreshing a branch.

Before each push, verify the destination repository's push URL, destination ref,
remote head, and author of any existing PR. Stop on unexpected changes. After replacing
`PUSH_REMOTE`, `BASE_REPOSITORY`, `BASE_BRANCH`, `HEAD_REF`, and `BRANCH` with the verified values and
writing the PR description to `/tmp/enterprise-pr.md`, publish with explicit
head and base repositories:

```sh
git push PUSH_REMOTE HEAD:refs/heads/BRANCH
gh pr create --repo BASE_REPOSITORY --base BASE_BRANCH \
  --head HEAD_REF --title "Describe the change" \
  --body-file /tmp/enterprise-pr.md
```

Keep `HEAD` literal in the `git push` command. `HEAD_REF` identifies the PR's source
branch. An explicit `--head` keeps `gh pr create` from choosing where to push the branch.

- Keep one coherent change per PR. Stack only when a dependency is real, and
  link the prerequisite PR and intended base.
- Explain the problem, behavior change, evidence, and remaining risks. Link
  related issues; use a closing reference only when the change resolves one.
- Update affected feature references, guides, and flows with behavior changes.
  Preserve historical implementation specifications and their Manual Notes.
- Request relevant maintainers' feedback. Resolve substantive findings and
  required checks before merging.
- Before merging Console UI changes, upload screenshots and a short video of
  the final UI as native GitHub attachments, not gists, and show them in the
  PR's Evidence section.
  Missing or stale media blocks merging even when CI passes. Follow the
  [Console evidence requirements](AGENTS.md#console-storybook) for capture,
  review, and reporting.
- Inspect the entire diff and attachments for credentials, tenant data, private
  hostnames, and personal paths. Use synthetic fixtures and redacted evidence.

Open a draft with `--draft` while implementation or proof is incomplete, then mark it ready for
review. New contributors wait for maintainer feedback before merging. Core team
members are expected to carry their own changes through merge. When the PR author
and authenticated account match, an authorized maintainer may use their merge
bypass if the review rule otherwise prevents self-merging. They must still check
the final head, independent review, required CI, review conversations, and any
specific holds; record the reason for the bypass. Do not bypass an unresolved
finding or claim a missing review succeeded.

An RFC is needed for architectural changes that the team needs to understand,
not for ordinary bug fixes, small features, or polish. Request human review early.
For a Driver contract change, submit the proposed contract for human review
before writing the implementation. Once submitted, implementation and RFC review
can proceed in parallel unless a specific decision or hold requires waiting.
Keep the RFC consistent with the final code and land them together when ready,
either in one PR or as linked PRs merged in dependency order. Core team members
do not wait for an RFC response unless a specific decision or hold requires it.

Use `node scripts/pr-status.ts PR_NUMBER` to inspect a PR before the final
checks. If repository inference fails, such as with a local-clone Git remote,
set `BASE_REPOSITORY` to the owner and repository from the intended PR URL
and pass it as the second argument. For an upstream PR:

```sh
BASE_REPOSITORY=openclaw/openclaw-enterprise
node scripts/pr-status.ts PR_NUMBER "$BASE_REPOSITORY"
```

The command is read-only; it does not establish merge readiness. If the
authenticated-user lookup is unavailable, it still reports the PR and checks,
but marks the actor and account match unknown. Verify publishing authority
separately. Confirm that the reported `Repository` and `URL` match the intended
PR. After the applicable checks and review, set `BASE_REPOSITORY`, `PR_NUMBER`,
and `HEAD_SHA` to that base repository, PR number, and final head commit. Then merge:

```sh
gh pr merge "$PR_NUMBER" --repo "$BASE_REPOSITORY" --squash --match-head-commit "$HEAD_SHA"
```

If the review rule prevents an authorized core team author from merging their
own PR, use the same command with `--admin` after checking the conditions above.
If the result is uncertain, inspect the PR before trying anything else; do not
repeat an uncertain merge. Verify the merged commit and `main` after success.

Repository access and a green check do not authorize a release, deployment, or
settings change. Keep the existing [MIT license](LICENSE) and third-party
attribution intact.

## Recognize contributors

Preserve original commit authors when preparing someone else's change. When
transplanting or jointly authoring work, add a verified human `Co-authored-by`
trailer where needed. Credit material review, documentation, and other non-code
help in the PR description. Credit follows the work; running the merge does not
make someone its author. Recognition does not grant repository permissions.

The [contributor workflow](.github/workflows/contributors.yml) is scheduled for
Wednesday at 14:17 UTC. To run it before a release or to correct an omission,
select the default branch on the Actions page. The workflow uses read-only
repository permissions and stops if the default branch advances during or before
collection. If the contributor wall is current, the run summary reports no
changes. If the wall changes, the run uploads a README patch for review.

Download the patch from the run summary within three days. Check the run and
attempt. In a clean checkout, compare both the upstream default-branch SHA and
local HEAD with the base SHA in the summary. Start a fresh run if the upstream
branch has advanced. Compare the patch SHA-256 with the summary.

```sh
git ls-remote --symref https://github.com/openclaw/openclaw-enterprise.git HEAD
git status --porcelain
git rev-parse HEAD
shasum -a 256 /path/to/contributors.patch
```

Confirm that status is empty and that the patch changes only the README
contributor block. Check that the patch applies, then apply it.

```sh
git apply --check --index /path/to/contributors.patch
git apply --index /path/to/contributors.patch
```

Submit the change through a normal README-only PR with the usual checks and
human review. Keep the historical `automation/contributors` branch reserved for
generated updates.

You can also refresh the wall locally. Run this command from the repository root
with Node.js 24.22.1 or newer (26.x requires 26.12.1 or newer) and an authenticated
GitHub CLI:

```sh
pnpm contributors:update
```

You can also run `node scripts/update-contributors.ts` directly. The generator
uses only Node built-ins and does not require installing npm packages.

The command needs only read access to repository metadata, contributors, pull
requests, and public user profiles. Existing `gh` authentication is sufficient;
no administrator access or GitHub App is needed. It prints the observed default
branch SHA and writes only the README contributor block. Review the diff and
submit it through the normal PR process.

The wall combines GitHub contributors and authors of PRs merged into the default
branch, deduplicates by account ID and explicit account aliases, and sorts by
current login. Documentation contributors and default avatars are included.
GitHub bot accounts are omitted.
The contributor API can lag, and co-authors or people helping outside merged PRs
may need explicit inclusion. Merged PRs whose author is unavailable are skipped;
previously published credit still requires an explicit correction before removal.

Use [scripts/contributors.json](scripts/contributors.json) for corrections. Keys
are numeric GitHub account IDs, which survive login changes. Each entry requires
an HTTPS `url` pointing to public evidence and a nonempty `reason`, plus one of:

- `include: true` to credit a missing contributor.
- `displayName` to change an included person's avatar alt text. Combine it with
  `include: true` when that person is absent from automatic discovery.
- `exclude: true` for a service account or requested opt-out.
- `aliasOf: "ACCOUNT_ID"` to show a person's canonical account once when they
  contribute from multiple accounts. Supply public identity evidence; do not
  infer identity from matching pictures alone. The target must resolve to a human
  account, and cannot itself be an alias or excluded. Do not combine `aliasOf`
  with `include`, `exclude`, or `displayName` on the same entry.

Find the ID with `gh api users/LOGIN --jq .id`. Do not copy upstream's contributor
list or store private email addresses. Never set both `include` and `exclude`.
For an opt-out without a public request, link the correction PR and keep private
correspondence out of the repository.

Collection and validation finish before the README is written. If authentication,
rate limits, or connectivity fail, fix access or wait and rerun. If an account is
missing or deleted, inspect its previous credit and add an evidence-backed
inclusion or exclusion; the generator refuses to silently remove it. Correct
malformed JSON and duplicate or missing README markers before retrying. If the
default branch or README changes during collection, rerun against the new state.
