# Build the stock Strands Box companion image

The [stock launcher](../../reference/drivers/strands-box.md#stock-launcher-preview) needs three binaries from one Box release and the bridge modules from the same OCE checkout as the controller. The [companion Dockerfile](../../../deploy/runtime/strands-box/Dockerfile) installs them on top of the Gateway runtime.

Use a clean checkout of the OCE commit you plan to deploy. Follow the [Driver reference](../../reference/drivers/strands-box.md) to verify the Gateway runtime's provenance. Set `OCE_RUNTIME_IMAGE` to that same image by digest for your target architecture.

Run the commands from the checkout root in one Bash shell on a native Linux builder with Git, curl, tar, awk, sha256sum and Docker Buildx.

## Verify the Box distribution

The [release](https://github.com/strands-agents/box/releases/tag/v0.3.3) includes both the distribution and a CLI archive. Use the **distribution**. Check the archive before extraction and all three executables against the [reviewed digests](../../flows/strands-box-companion.md#stock-launcher).

```bash
set -euo pipefail
test -z "$(git status --porcelain)"
test "$(uname -s)" = Linux
case "$(uname -m)" in
  aarch64|arm64) arch=arm64; distribution=arm64 ;;
  x86_64|amd64) arch=amd64; distribution=x86_64 ;;
  *) echo 'Unsupported architecture' >&2; exit 1 ;;
esac
case "$(docker info --format '{{.Architecture}}')" in
  aarch64|arm64) daemon_arch=arm64 ;;
  x86_64|amd64) daemon_arch=amd64 ;;
  *) exit 1 ;;
esac
test "$daemon_arch" = "$arch"
[[ "${OCE_RUNTIME_IMAGE:?Set the verified Gateway image}" =~ @sha256:[0-9a-f]{64}$ ]]

work=$(mktemp -d)
printf 'Work directory: %s\n' "$work"
archive="box-v0.3.3-linux-$distribution.tar.gz"
flow=docs/flows/strands-box-companion.md
check_artifact() {
  local digest
  digest=$(awk -F '`' -v arch="$arch" -v name="$1" \
    '$2 == arch && $4 == name {print $(NF-1)}' "$flow")
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]]
  printf '%s  %s\n' "$digest" "$2" | sha256sum --check
}

curl --fail --location --proto '=https' \
  "https://github.com/strands-agents/box/releases/download/v0.3.3/$archive" \
  --output "$work/$archive"
check_artifact "$archive" "$work/$archive"
mkdir "$work/dist"
tar -xzf "$work/$archive" -C "$work/dist"
for file in box strands-box-contain-trampoline strands-box-sock-alias; do
  check_artifact "$file" "$work/dist/$file"
done
```

## Build the image

The build context is a small directory outside the checkout. Supply the release's `box` as `strands-box`. Only the top-level `.mjs` files belong in `bridge/`. Use the [Box release commit](https://github.com/strands-agents/box/commit/b4e3d3999d0df8d3b916dfc081868c451b7bbfe9) for the source label.

```bash
src=deploy/runtime/strands-box
ctx="$work/context"
mkdir -p "$ctx/bridge"
cp "$work/dist/box" "$ctx/strands-box"
cp "$work/dist/strands-box-contain-trampoline" "$work/dist/strands-box-sock-alias" "$ctx/"
git ls-files -- ":(glob)$src/*.mjs" |
  while IFS= read -r module; do cp "$module" "$ctx/bridge/"; done

box_revision=b4e3d3999d0df8d3b916dfc081868c451b7bbfe9
image="oce-strands-box:$(git rev-parse --short=12 HEAD)-$arch"
docker buildx build --builder default --platform "linux/$arch" --network=none --load \
  --file "$src/Dockerfile" \
  --build-arg "OCE_RUNTIME_IMAGE=$OCE_RUNTIME_IMAGE" \
  --build-arg "STRANDS_BOX_SOURCE_REVISION=$box_revision" \
  --tag "$image" "$ctx"
```

## Check the installed files

Inspect a stopped container so you can check the files without starting Box.

```bash
test "$(docker image inspect "$image" --format \
  '{{.Os}}/{{.Architecture}} {{.Config.User}} {{index .Config.Labels "org.strands-box.source-revision"}}')" \
  = "linux/$arch node $box_revision"
container=$(docker create --pull=never --network=none --entrypoint /bin/true "$image")
docker cp "$container:/opt/strands-box" - > "$work/bin.tar"
docker cp "$container:/opt/oce/strands-box" - > "$work/bridge.tar"
docker rm "$container"

tar --numeric-owner -tvf "$work/bin.tar"
tar --numeric-owner -tvf "$work/bridge.tar"
mkdir "$work/bin" "$work/installed-bridge"
tar -xf "$work/bin.tar" -C "$work/bin" --strip-components=1
tar -xf "$work/bridge.tar" -C "$work/installed-bridge" --strip-components=1
check_artifact box "$work/bin/strands-box"
for file in strands-box-contain-trampoline strands-box-sock-alias; do
  check_artifact "$file" "$work/bin/$file"
done
diff -qr "$ctx/bridge" "$work/installed-bridge"
```

Check the two archive listings before publishing. The three executables must be root-owned (`0/0`) with mode `0555` (`-r-xr-xr-x`). The bridge directory must be root-owned with mode `0555` and its modules root-owned with mode `0444` (`-r--r--r--`).

Publish `$image` to your registry. Pin the registry digest in the Installation and admission policy. You can now remove the temporary directory printed at the start.

Before deploying an Agent, follow the [stock launcher setup](../../reference/drivers/strands-box.md#stock-launcher-preview) and [node profile checks](../../../deploy/runtime/strands-box/profiles/README.md). They cover admission, procfs masks and the checks inside a running Agent.
