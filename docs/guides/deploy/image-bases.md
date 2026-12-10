# Build images on another base

The controller recipe (the root `Dockerfile`) and the runtime recipe
(`deploy/runtime/Dockerfile`) build on pinned Debian Node.js images by default.
To build on another base, select your bases with build arguments. This
repository builds, tests, and publishes only the Debian bases. You must verify
an image that uses another base.

## Select the bases

The recipes run Debian package tools only in their `debian-*` stages and in
the runtime recipe's `curl-packages` stage. Build arguments select the base of
every other stage:

| Argument          | Recipe              | Default stage         | Stages that use it                                |
| ----------------- | ------------------- | --------------------- | ------------------------------------------------- |
| `BUILD_BASE`      | Runtime, controller | `debian-build-base`   | Source, dependency, build, and native tool stages |
| `SLIM_BUILD_BASE` | Runtime             | `debian-slim-base`    | Repository credential builds                      |
| `RUNTIME_BASE`    | Runtime, controller | `debian-runtime-base` | Final image; the controller console stamp         |

Set each argument to an image reference. Pass the other build arguments as for a
[production image build](production-installation-preparation.md#build-and-publish-production-images).
`NODE_BASE_IMAGE` and `NODE_RUNTIME_BASE_IMAGE` select only the images below the
Debian stages. Keep `NODE_BASE_IMAGE` set: BuildKit rejects an empty base, also
for a stage that the build does not use. It does not pull the image of an unused
stage.

A build file that puts its own base stages before the unchanged recipe can set
an argument to a stage name. A `FROM` line reads only the arguments declared
before the first `FROM`. Thus, that file must start with the leading `ARG` lines
of the recipe.

A base that you select replaces the Debian stage that applies package updates.
Keep the security updates of your bases current.

## Provide the base requirements

These requirements cover the default image targets. Every base needs glibc, the
same Node.js 24.22.1+ release in the 24 series, and `root` as the build user.
The Debian base stages in each recipe show one way to meet the requirements.

For the controller recipe:

- **Build base:** `corepack`, Git, `tar`, and `gzip`. The `development` target
  also needs the user `node`.
- **Runtime base:** the user `node`.

For the runtime recipe:

- **Build base:** `corepack`, Git, a C and C++ toolchain with `make` and
  Python 3, Bash, `curl`, `tar`, `gzip`, `xz`, `ps`, and the GNU core and find
  utilities. The `repository-credentials-service` target also needs the user
  `node`.
- **Slim build base:** `corepack` and the GNU core and find utilities.
- **Runtime base:** Node.js with full ICU as a regular file at
  `/usr/local/bin/node`; the user `node` with UID and GID 1000 and the home
  directory `/home/node`; `/bin/bash`, `/usr/bin/tini`, `/usr/bin/git`, `/usr/bin/curl`, and
  `/usr/bin/flock`; `tar`, `gzip`, `grep`, `prlimit`, `ps`, and the GNU core and
  find utilities; an SSH client; Python 3; CA certificates; `libstdc++` and
  `libgomp`. When you [select Cargo](../../../deploy/runtime/README.md#select-optional-native-tools),
  add a C compiler and the libc headers.

The Debian runtime base installs a curl build with the fix for CVE-2026-86414;
see the [publication flow](../../flows/container-publication.md#runtime-source-verification).
Make sure that `curl` and the libcurl that Git uses in your runtime base have
this fix.

## Check the download-client inventory

The runtime image inventory records apt's HTTP methods as download clients when
the base has apt. An image without apt records `curl`, Node.js, and the selected
additional clients. Two checks require the apt methods, so they accept only an
image built on the Debian bases:

- The [release download-client check](published-images.md#read-runtime-download-client-identities).
- The download-client case of the [local image verification](../../../deploy/runtime/README.md#verify-the-local-image).
