---
tags: [human_verified]
# Backfilled from the verification tag recorded in 17ff921c5.
last_verified: "2026-11-04"
---

# PostgreSQL tests

## Overview

Run database tests against disposable PostgreSQL databases. Use the migrator
role for migrations and the less-privileged application role for tests. Missing
URLs skip cases, so check the test results for skips.

<a id="revision-worker-tests" class="anchor-alias"></a>

## Version-worker tests

Use a separate state file per run. The lane disables `fsync`, `synchronous_commit`
and `full_page_writes` on its disposable server. Keep no data there.
Preparation copies public bootstrap SQL for the container. Cleanup removes
the server and copy. It preserves unexpected or unconfirmed contents and
reports cleanup failures. Verify ownership before manual removal.

If a complete lifecycle result reports `workspace-node-check-failed` in
`lifecycle.phases.prepare.error.reason`, the workspace Node probe failed
before PostgreSQL startup. Run `corepack pnpm exec node --version` in the
same checkout and environment. If `OPENCLAW_CI_COREPACK_BIN` was set, use
that executable instead of `corepack`.

An empty Corepack cache can fail offline before pnpm starts. Populate the
cache with the project-pinned pnpm before retrying offline. If pnpm reports
an incompatible installation, run `pnpm install` with the same pnpm and
`CI` settings as the test run.

Use Docker Compose, or set `OCC_DOCKER_BIN` to the `podman` executable and
configure its Compose provider. If you use standalone `podman-compose`, use a
release that accepts `up --wait`, such as 1.6.0. Then run:

```sh
(
  set -eu
  umask 077
  PG_RUN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/oce-postgres.XXXXXX")"
  printf 'Run directory: %s\n' "$PG_RUN_DIR"
  trap 'status=$?; node scripts/ci/cleanup.ts --state "$PG_RUN_DIR/state.json" || status=1; exit "$status"' EXIT
  node scripts/ci/prepare.ts --lane postgres-application \
    --state "$PG_RUN_DIR/state.json" --github-env "$PG_RUN_DIR/owner.env"
  node scripts/ci/run-tests.ts run postgres-application \
    --state "$PG_RUN_DIR/state.json" --results "$PG_RUN_DIR/results.json"
)
```

For one Agent revision worker file, replace the `run-tests` command above with:

```sh
node scripts/ci/prepare.ts --lane postgres-application \
  --file tests/integration/postgres-worker-agent-revision.test.mjs \
  --state "$PG_RUN_DIR/state.json" --github-env "$PG_RUN_DIR/test.env"
env -u OCC_TEST_DATABASE_URL -u OPENCLAW_ENTERPRISE_CI_STATE \
  -u OPENCLAW_ENTERPRISE_CI_PREFIX node --env-file="$PG_RUN_DIR/test.env" --test \
  tests/integration/postgres-worker-agent-revision.test.mjs
```

Preparation must run first. Do not connect other clients to the prepared
file database: the suite copies it. The suite rejects a standalone
`OCC_TEST_DATABASE_URL` without prepared ownership. If interrupted, run
`node scripts/ci/cleanup.ts --state /printed/run/directory/state.json` and
retain the state if cleanup fails. The `postgres`, `postgres-platform`, and
`postgres-auth` lanes use the same prepare, run, and cleanup pattern; see
[CI lanes](ci/full-integration.md#scenarios).

For the draft pull audit failure case, use `postgres-platform` and select
`tests/integration/postgres-prepared-repository-git-broker.test.ts` in both
commands. The file fixture sets `OCC_TEST_REPOSITORY_AUDIT_MIGRATION_DATABASE_URL`
so the test can reject an audit insert in its disposable database. The broker
uses the application role throughout the failure and retry.

The container engine assigns each prepared server a loopback host port.
Preparation records the
verified mapping before connecting; it does not use the shared development port
`55432`. The caller must be able to reach the container host's loopback interface.
A sandbox with a separate network namespace can still receive `ECONNREFUSED`
after successful container startup. Run preparation and its test client in a
supported host environment; changing port allocation does not bridge namespaces.

To verify allocation, migration, application-role access and cleanup with two
owned real Docker projects, run:

```sh
OCC_TEST_CI_POSTGRES_REAL=1 node --test tests/integration/ci-prepare-postgres-real.test.ts
```

The `postgres` CI lane selects this check and requires it to pass with no skips.
Default local suites leave it unselected. It needs Docker Compose,
PostgreSQL image access and installed workspace dependencies. It removes only its own projects and volumes;
cleanup failures print the retained parent journal in CI or private directory locally.
CI registers exactly two child journals before startup. File and lane cleanup can
recover their projects after worker death. Keep the parent journal until cleanup passes.
Cleanup verifies each regular journal's fresh owner identity, path and lane;
preexisting, replaced or symlinked journals are refused. Direct local runs use
fresh private paths and an after-hook with the same Docker prerequisites.

The `postgres-audit-otlp.test.ts` fixture uses OpenSSL and a disposable loopback
receiver in the `postgres-platform` lane.

## Connection refused during setup

If `lifecycle.phases.prepare.error.reason` is `postgres-connection-refused`,
the runner could not open the initial PostgreSQL session. Confirm that cleanup
passed. Check that the runner can reach the container’s published loopback
port from its network namespace. Keep the port bound to `127.0.0.1`.
After you correct the connection, start a new attempt.

## Subnet pool exhaustion

Complete lifecycle results record `docker-subnet-exhausted` in `lifecycle.phases.prepare.error.reason`.

If Compose reports `all predefined address pools have been fully subnetted`,
Docker could not allocate a subnet for the project network. Stop the run if it
is still active. If its cleanup did not finish, run the printed command from the
original checkout:

```sh
node scripts/ci/cleanup.ts --state /printed/run/directory/state.json
```

Cleanup uses the recorded Compose project, port, and bootstrap file. It tears
down the project's containers, network, and disposable volume, even after partial
startup. Keep the state and bootstrap directory if cleanup fails. Retry cleanup
after resolving the error. `pnpm db:down` stops the development project and
retains its volume.

On a shared Docker host, ask the administrator to coordinate teardown with
each project's owner. An empty bridge can still belong to a project with stopped
containers and a named volume. Avoid global pruning and changes to shared
daemon address pools. If capacity remains exhausted, ask for an isolated Docker
host and start with a fresh run directory.

<a id="postgresql"></a>

## Other PostgreSQL suites

Run `pnpm db:up` and the Compose setup commands from one checkout. Use its service
on port 55432 to create fresh disposable databases for standalone tests.
Version-worker tests and full CI lanes require [isolated preparation](#version-worker-tests).

The bootstrap test creates an Installation. Give it a fresh migrated database
with no Installation. The [Kubernetes HTTP fixture](kubernetes.md#kubernetes-http-fixture)
uses `openclaw_k8s_local`. If a test database name is already in use, choose a
new name in both setup and the test URL. Keep the `openclaw_k8s_` prefix for the
Kubernetes fixture.

```sh
pnpm db:up
(
set -eu
for test_database in openclaw_test_local openclaw_bootstrap_local openclaw_singleton_local openclaw_k8s_local; do
  docker compose -f compose.postgres.yaml exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d postgres \
    -c "CREATE DATABASE $test_database"
  docker compose -f compose.postgres.yaml exec -T postgres psql -v ON_ERROR_STOP=1 -U postgres -d "$test_database" \
    -c "GRANT CREATE ON DATABASE $test_database TO occ_migrator; CREATE SCHEMA occ AUTHORIZATION occ_migrator; CREATE SCHEMA drizzle AUTHORIZATION occ_migrator; REVOKE CREATE ON SCHEMA public FROM PUBLIC;"
  OCC_MIGRATION_DATABASE_URL="postgresql://occ_migrator:occ-migrator-local@127.0.0.1:55432/$test_database" pnpm db:migrate
done
)
```

```sh
OCC_TEST_DATABASE_URL=postgresql://occ_app:occ-app-local@127.0.0.1:55432/openclaw_test_local \
  node --test --test-concurrency=1 tests/integration/postgres-platform-state.test.ts
OCC_PRODUCTION_WIREUP_DATABASE_URL=postgresql://occ_app:occ-app-local@127.0.0.1:55432/openclaw_bootstrap_local \
  node --test --test-concurrency=1 tests/integration/postgres-production-wireup.test.ts
OCC_TEST_DATABASE_URL=postgresql://occ_app:occ-app-local@127.0.0.1:55432/openclaw_singleton_local \
  node --test --test-concurrency=1 tests/integration/compute-singleton-worker-postgres.test.ts
```

The bootstrap test uses passive Compute and test Drivers: it does not prove a
live gateway. Four optional Configuration cases also require
`OCC_TEST_KUBERNETES_CONFIGURATION=1` and a configured live Kubernetes Driver.
Broad `pnpm test`, `pnpm test:integration`, and `pnpm test:postgres` include
version-worker tests and therefore require prepared ownership.

The standalone platform-state command skips the guarded receipt case. Use
[prepared ownership](ci/run-lanes.md#run-a-complete-local-attempt):

```sh
corepack pnpm exec node scripts/ci/run-tests.ts run postgres-platform --lifecycle complete \
  --attempt "$HOME/oce-postgres-guarded-attempt-1" \
  --file tests/integration/postgres-platform-state.test.ts \
  --test-name 'PostgreSQL guarded first deployment persists one private receipt and one reconcile work'
```

## OIDC human sign-in

Set `OCC_TEST_DATABASE_URL` to a fresh migrated database and run:

```sh
node --test tests/integration/postgres-oidc-sign-in.test.ts
```

The test skips without the database URL. It sends requests directly to Fastify
and uses fixture identity provider responses. Use the
[Playwright browser](local.md#console-browser-checks) for the browser tests in
the `postgres-auth` lane.

## PostgreSQL test environment

Use `OCC_TEST_DATABASE_URL` for the application role and
`OCC_MIGRATION_DATABASE_URL` for setup. Production bootstrap needs its own
`OCC_PRODUCTION_WIREUP_DATABASE_URL`. Authentication maintenance also needs
`OCC_AUTH_MAINTAIN_MIGRATION_DATABASE_URL` for the same database, with all other
clients disconnected. Bootstrap failure tests require a separate disposable
loopback database named `openclaw_failures_*` via
`OCC_BOOTSTRAP_FAILURE_DATABASE_URL`; their reset changes its tables. See
[the test](../../tests/integration/postgres-bootstrap-failures.test.ts) for
its optional migration URL. Do not share that database with another process.

The [internal static TokenService lifecycle test](../../tests/integration/postgres-static-token-service-lifecycle.test.ts) also needs
`OCC_TEST_STATIC_TOKEN_SERVICE_MIGRATION_DATABASE_URL` for the migrator role on
the same disposable database as `OCC_TEST_DATABASE_URL`. It uses that role to
install temporary audit-rejection constraints; application operations use the
limited application role.

## Canonical migration compatibility

Fresh installation, populated canonical upgrades, and logical restore checks
pass on PostgreSQL 18.6 and 17.11. This evidence covers these workflows on those
releases, not every server version or a complete production deployment.

The `postgres` lane also runs a disposable PostgreSQL 16.15 container to verify
early refusal for fresh and populated databases, unchanged dumps after refusal,
and redaction of real connection errors. Run that regression alone with Docker:

```sh
OCC_TEST_MIGRATION_SERVER=1 node --test tests/integration/postgres-migration-version.test.ts
```

It pulls its pinned PostgreSQL image and removes only its own container and volume.
Without the selector the case skips. It does not use an existing database.

The `postgres` lane runs migration compatibility against its owned fixture. To
run the canonical cases against an existing disposable loopback PostgreSQL 18
container with the local test roles, select its container, port, and a new
database prefix:

```sh
OCC_MIGRATION_HISTORY_DATABASE_URL="postgresql://occ_migrator:occ-migrator-local@127.0.0.1:$TEST_POSTGRES_PORT/postgres" \
OCC_MIGRATION_HISTORY_CONTAINER="$TEST_POSTGRES_CONTAINER" \
OCC_MIGRATION_HISTORY_DATABASE_PREFIX=openclaw_migration_test_local \
  node --test --test-name-pattern=Canonical tests/integration/postgres-migration-compatibility.test.mjs
```

All three selectors are required. The prefix must start with `openclaw_`, use
only lowercase letters, digits, and underscores, and contain at most 50
characters. The test reads the container's administrator password with `docker inspect`,
connects through the selected port, and drops only databases it created.
See [migration recovery](../reference/settings/operations.md#migration-history).

### Released controller compatibility

Load the installed (released) and candidate images locally. Pin
each original digest (including index digests) and use the full commit matching
`org.opencontainers.image.revision`. Partial inputs fail. Without inputs, CI
omits both cases and leaves the pair unqualified. Neither case pulls images.

For an upgrade receipt, use Linux, Docker Compose and installed workspace
dependencies. Choose an unused absolute `ATTEMPT` path under an existing
private directory you own. From the checkout root, run the whole file
with runner-managed PostgreSQL. Only this file receives these image inputs.

```sh
env -u OCC_MIGRATION_HISTORY_DATABASE_URL -u OCC_MIGRATION_HISTORY_CONTAINER \
  -u OCC_MIGRATION_HISTORY_DATABASE_PREFIX \
  OCC_TEST_RELEASED_CONTROLLER_IMAGE="${RELEASED_IMAGE:?}" \
  OCC_TEST_RELEASED_CONTROLLER_REVISION="${RELEASED_COMMIT:?}" \
  OCC_TEST_CANDIDATE_CONTROLLER_IMAGE="${CANDIDATE_IMAGE:?}" \
  OCC_TEST_CANDIDATE_CONTROLLER_REVISION="${CANDIDATE_COMMIT:?}" \
  node scripts/ci/run-tests.ts run postgres --lifecycle complete \
  --attempt "${ATTEMPT:?}" \
  --file tests/integration/postgres-migration-compatibility.test.mjs
```

Require exit 0 and successful preparation and cleanup. All tests, including
both compatibility cases, must pass without skips or TODOs. If cleanup fails,
termination is uncertain or `reconciliation-required` appears, retain the
attempt and follow
[runner recovery](ci/run-lanes.md#run-a-complete-local-attempt).
Missing results cannot confirm cleanup.

Keep `$ATTEMPT/result.json` private and unchanged. Verify `releasedController`
and `candidateController` in `files[0].imageDigests`. For the optional
[upgrade check](../guides/deploy/production-upgrade.md#upgrade-the-control-plane),
`scripts/upgrade-production-images` takes
`--controller-compatibility-results "$ATTEMPT/result.json"` with
`--controller-image "$CANDIDATE_IMAGE"`. It checks both digests before stopping writers.

For diagnostics without receipts, use the disposable server above.
Both cases must pass.

```sh
OCC_MIGRATION_HISTORY_DATABASE_URL="postgresql://occ_migrator:occ-migrator-local@127.0.0.1:$TEST_POSTGRES_PORT/postgres" \
OCC_MIGRATION_HISTORY_CONTAINER="$TEST_POSTGRES_CONTAINER" \
OCC_MIGRATION_HISTORY_DATABASE_PREFIX=openclaw_migration_test_local \
OCC_TEST_RELEASED_CONTROLLER_IMAGE="$RELEASED_IMAGE" \
OCC_TEST_RELEASED_CONTROLLER_REVISION="$RELEASED_COMMIT" \
OCC_TEST_CANDIDATE_CONTROLLER_IMAGE="$CANDIDATE_IMAGE" \
OCC_TEST_CANDIDATE_CONTROLLER_REVISION="$CANDIDATE_COMMIT" \
  node --test --test-name-pattern='Released controller remains usable' \
  tests/integration/postgres-migration-compatibility.test.mjs
```

The released controller initializes separate disposable databases.
Its Fastify API, password session, Native IAM and worker exercise Namespace
reads and writes across migration and restart. The candidate registers a
client and completes OAuth consent with a simulated issuer. Both controllers
must list the same saved source ID. The released worker must settle work
after restart. The candidate checks history without changes. Use the candidate
in both roles as a positive control.

This proves the source metadata remains readable. The test stores credentials
in memory and cannot establish credential recovery, renewal or provider access.

The independent IAM case checks the same administrator session and Namespace across
migration. Before serving requests the candidate activates
the [Default users policy](../reference/authorization.md) at startup,
writing its configured Installation Group binding. Both versions must
authorize the administrator. A new member must read that Namespace
and receive a denial in another. Compatibility fails if the released controller
cannot restart or refuses the same read.
`qualified: true` confirms IAM assertions and controller cleanup.
Select this case with
`--test-name-pattern='Released controller remains usable after configured IAM activation'`.

Candidates must support saved connections and configured IAM startup.
These API tests use passive Compute and Secret Drivers. They omit production
startup, Helm rollout, Agent workloads, external OAuth exchange and model turns.
Each case removes its containers and database even on assertion failure.

### Check a recovery controller before maintenance

The API tests can pass even if the released controller's migrator refuses the
upgraded history. To screen a recovery image, keep the candidate fixed and
select the recovery image and revision as the released controller above.
Run the whole file with `--lifecycle complete`. If you use
`--controller-compatibility-results` for the upgrade, supply the report for the
**installed** controller and candidate.

Set `REPORT` to the trusted recovery run's final `result.json`. Obtain both
image digests and the full test checkout commit (`RUNNER_SHA`) independently
of the report. Supply distinct digests in the form `sha256:<64 lowercase hex digits>`.

```sh
python3 scripts/upgrade-evidence.py recovery-history \
  "$REPORT" "$RECOVERY_DIGEST" "$CANDIDATE_DIGEST" "$RUNNER_SHA"
```

Exit 0 requires passing API cases for that pair, successful preparation, run
and cleanup, and one `released-controller-history` measurement of `current`.
If the measurement is missing, repeat qualification with a runner that records
it. If the migrator rejects the history, qualify a different recovery image.

This check reads a local report. Before rollout, check the recovery image against
the Installation's upgraded history and [verify that an acknowledged write
survives controller return](populated-controller-return.md).

### Rehearse an in-place controller switch

Use the [populated controller return setup](populated-controller-return.md#prepare-the-cluster-and-images)
with a fresh, exclusive k3d cluster. Stage all fixture and controller images,
including the recovery image, in Docker and k3d. The recovery image must meet the
same digest and source checks as the other controllers. Its digest and source
commit must differ from the upgraded candidate's. Keep the release checkouts
clean and use absolute paths.

Keep the ordinary rehearsal environment file free of recovery variables. Supply
them only for this opt-in trial.

```sh
OCC_TEST_PRODUCTION_TUI_REHEARSAL=in-place \
OCC_TEST_REHEARSAL_RECOVERY_IMAGE="$RECOVERY_IMAGE" \
OCC_TEST_REHEARSAL_RECOVERY_SOURCE="$RECOVERY_SOURCE" \
  node --env-file="$TEST_ENV_FILE" --test tests/integration/production-tui-k3d-real.test.mjs
```

To check Console sessions, set `OCC_TEST_PRODUCTION_TUI_BROWSER=1` for this
in-place run. On Linux, provide `certutil` and sandboxed Chromium. Set
`OCC_TEST_BROWSER_EXECUTABLE` to use an installed browser. Each image must
serve its source revision in the Console HTML's `occ-build-revision` meta element.

With one login, verify saved Agents in four tabs at each switch. Keep one open,
load one fresh, delay the third tab's entry and delay the fourth tab's imports.
Compare the delayed entry and Agent detail module with the fresh tab.
Local HTTPS tests compatibility across a switch. It cannot establish continuous availability.

Require a pass without skips. After the controller-only upgrade and an
acknowledged Agent draft save, the test checks the recovery migrator. It uses
the candidate tooling and chart to switch controllers on the upgraded database,
checks the saved draft, then writes and reads another Agent. It neither restores
an archive nor runs Helm rollback.

If the candidate's contract supports destination methods, it saves a manual
template for a synthetic `.test` host. Before and after the switch, both the
list and individual reads must preserve its ID, Namespace and `GET`-only
destination. A failed write stops the trial. Older contracts without methods
record `not-exercised` for this check. The Agent checks still run.

This rehearsal does not test OAuth consent, credential use, model execution
or production rollout. Both archive modes are unchanged.

For recovery-history screening, use recovery as released and the upgraded
image as candidate. For the optional return `--controller-compatibility-results`
report, reverse the pair. The upgraded image is installed and recovery is the
candidate.

## Azure workload-identity connections

The `postgres-azure-workload-identity` lane reads an existing authorized Azure
PostgreSQL database. It creates no database or identity. In a private file
outside the repository, set `OCC_TEST_AZURE_DATABASE_URL` to a password-free
application URL with verified TLS, plus `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`,
and `AZURE_FEDERATED_TOKEN_FILE`. See the
[connection requirements](../reference/settings/operations.md#postgresql-connection-authentication).

```sh
umask 077
TEST_ENV_FILE=/absolute/path/to/private/postgres-azure-test.env
chmod 600 "$TEST_ENV_FILE"
PG_AZURE_DIR="$(mktemp -d)"
node --env-file="$TEST_ENV_FILE" scripts/ci/run-tests.ts run postgres-azure-workload-identity \
  --state "$PG_AZURE_DIR/state.json" --results "$PG_AZURE_DIR/results.json"
```

The selected lane fails on missing inputs or skipped cases; direct test runs
skip when the URL is absent. It verifies fresh TLS connections, not token
rotation or an Azure deployment. Remove only the temporary result directory
when its evidence is no longer needed.

## Service-key persistence

With `OCC_TEST_DATABASE_URL` set as above, run
`node --test tests/integration/postgres-service-api-keys.test.ts`. This verifies
persistence, not a deployed installation.

## Authentication binding

With a migrated disposable `OCC_TEST_DATABASE_URL`, run:

```sh
node --test --test-concurrency=1 tests/integration/postgres-auth-binding.test.ts \
  tests/integration/postgres-auth-accounts.test.ts tests/integration/postgres-service-api-keys.test.ts
```

Missing database configuration skips these cases. See the
[binding reference](../reference/postgres-auth-binding.md) for ownership and
transaction boundaries.
