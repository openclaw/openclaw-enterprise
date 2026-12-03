# Konflux build patches

Fork-only patches to upstream-owned files, such as `pnpm-lock.yaml` and
`pnpm-workspace.yaml`. The Konflux controller build applies every `*.patch`
in this folder to its build context with `git apply`, before it installs
dependencies. The upstream files in the repository stay unchanged, so upstream
syncs never conflict with these fixes.

| Patch                                     | Image          | Drop when                                      |
| ----------------------------------------- | -------------- | ---------------------------------------------- |
| `cross-spawn-7.1.2-cve-2026-137199.patch` | oce-controller | Upstream main locks cross-spawn 7.1.x (#7801). |
| `ws-8.23.0-cve-2026-140009.patch`         | oce-controller | Upstream main locks ws 8.23.x or newer.        |

The runtime image does not apply these patches. It installs the OCE workspace
dependencies only to compile the repository-credentials client, and it ships
the compiled client without them.

## When a patch no longer applies

The build fails with the name of the patch. Check upstream main:

- Upstream ships the fix: delete the patch and its table row.
- Upstream changed nearby lines: regenerate the patch. Make the change on a
  clean checkout of main, then save the diff with its header:

  ```sh
  git diff -- pnpm-lock.yaml pnpm-workspace.yaml   # append below the header
  git checkout -- pnpm-lock.yaml pnpm-workspace.yaml
  git apply --check deploy/konflux/patches/<name>.patch
  ```

A change to `deploy/docker/Dockerfile.konflux.oce-controller` also needs
`python3 deploy/konflux/oce_pins.py --ported controller`; adding or
regenerating a patch does not.
