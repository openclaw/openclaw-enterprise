# Develop in a prepared Agent workspace

Use an Agent to change and check OpenClaw Enterprise (OCE) code when an operator
has already prepared a complete development environment for that checkout. Git
access alone does not provide the tools or dependencies needed to run checks.

## Before you start

Use the configured writable Agent workspace. Ask the operator to prepare and verify:

- The source commit, the Agent's architecture, and enough writable space for
  check output.
- Trusted Node, pnpm, and Bun executables on `PATH` that match the checkout's local
  `CONTRIBUTING.md`, `package.json`, and `.bun-version`. The operator must verify
  the executable or image digests against the trusted preparation record.
- The complete development dependency graph already installed for that commit,
  including development dependencies, approved native builds, and workspace links
  that resolve to this checkout. The packaged application's dependencies are not
  a development graph. Prepare the dependencies at the path the Agent will
  use. After reviewing the checkout, run `pnpm check:workspace` there offline as
  the Agent user. pnpm records the project paths when it installs dependencies.
- For code changes, the selected suite's [testing prerequisites](../../testing/README.md#requirements-and-credentials),
  including required services and disposable resources authorized for that suite.
- An execution environment that denies external network access to the check
  processes. The operator must confirm that enforcement; a package-manager flag
  cannot restrict other processes.

If any input is missing or cannot be verified, or a check needs external access,
stop and hand the check to the operator. Do not install packages, download
tools, weaken Sandbox permissions, or bypass dependency policies. Keep
long-lived credentials in the configured credential services. If Codex refuses
its required permission profile, see [Agent troubleshooting](agent-troubleshoot.md#codex-refuses-the-required-permission-profile).

## Check the change

In the trusted checkout, compare `git rev-parse HEAD` with the approved commit.
Run `git status --short` and review the changes, including scripts, configuration,
manifests, and new files, before executing repository code. Check tool versions
against the local contribution instructions. Comparing `pnpm --version` with the
numeric version in `package.json` does not verify the pin's hash suffix; the
operator's separate digest verification provides that integrity check.

For documentation-only changes, use the separately prepared [documentation checks](../../contributing/documentation.md)
and do not run the code checks or test example below. If a code change also
updates documentation, run those documentation checks as well.

For code changes, run the following in the operator's network-restricted
environment, from the checkout root. Replace the example test path with an
existing local integration test affected by the change. Keep every affected test
or other required check inside this subshell before it exits, so it uses the same
private `TMPDIR`.

```bash
(
  set -euo pipefail
  umask 077
  private_tmp=$(mktemp -d /tmp/oce-dev.XXXXXXXX)
  export TMPDIR="$private_tmp"
  trap 'rm -rf -- "$TMPDIR"' EXIT
  export COREPACK_ENABLE_NETWORK=0 NODE_ENV=development

  test -d node_modules
  pnpm check:workspace
  pnpm format:check
  pnpm lint
  pnpm typecheck

  # Example: select a real, affected local test before running this block.
  affected_test=tests/integration/REPLACE_WITH_AFFECTED_TEST.test.ts
  test -f "$affected_test"
  node --test "$affected_test"
  # Add other affected checks here, before the subshell exits.
)
```

Success means each selected command exits zero. The `node_modules` check detects
an absent directory; it does not prove that the graph is complete. If a check
fails because an input is missing, stop and return the failure to the operator.
Do not try an online fallback. Record commands, results, failures, and skipped
checks in nonsecret evidence outside `TMPDIR`. A skipped test is not a pass.

## Hand off for publication

Give the authorized publisher the reviewed patch or local commit, source commit,
new-file list, and check evidence. Leave repository access read-only unless a
separate operation is authorized.

Before granting temporary write access, check whether it would also
[let the Agent open pull requests](../../reference/repository-credentials/access-levels.md#pull-request-creation).
Check separately that you are authorized to open a pull request. Follow the
repository review policy.

For an authorized push, the publisher must prepare a new private `TMPDIR` and
the verified tools in its own authorized process. Keep them available until the
normal managed pre-push hook finishes. Verify managed hook preparation against
the checkout's `CONTRIBUTING.md`; follow its custom-hook instructions instead
of overwriting an existing hook. Before pushing, verify the PR author, destination
ref, and remote head; stop on unexpected changes. Use the active repository grant,
read back the remote commit, and reconcile an uncertain outcome before retrying.

If you granted temporary write access, follow
[Remove test write access](../repository-credentials/openshell-git-push.md#5-remove-test-write-access)
to update the saved draft. The branch deletion step applies only to the
walkthrough's disposable test branch. Redeploy with **Read-only Git** if the
Agent still needs read access.
