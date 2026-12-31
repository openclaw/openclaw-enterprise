import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// PostgreSQL listens only inside this Pod. The runtime may connect only as
// the test role to the test database. The private admin socket is not shared.
const startPostgres = `
set -eu
umask 077
initdb -D /tmp/db --encoding=UTF8 --locale=C --auth-local=trust --auth-host=reject >/dev/null
printf '%s\\n' 'local all all trust' 'host gateway_import gateway_fixture 127.0.0.1/32 trust' >/tmp/db/pg_hba.conf
exec postgres -D /tmp/db -h 127.0.0.1 -k /tmp
`;

const provisionDatabase = `
set -eu
psql -X -h /tmp -U postgres -d postgres -v ON_ERROR_STOP=1 <<'SQL'
CREATE ROLE gateway_fixture LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
CREATE DATABASE gateway_import;
REVOKE ALL ON DATABASE gateway_import FROM PUBLIC;
GRANT CONNECT, CREATE, TEMPORARY ON DATABASE gateway_import TO gateway_fixture;
\\connect gateway_import
CREATE EXTENSION unaccent;
CREATE EXTENSION pg_trgm;
SQL
`;

// Start with the intended engines. Porting an existing SQLite store is a
// separate maintenance operation, not a prerequisite for a mixed backup.
const stockEnvironment = `
set -eu
umask 077
export HOME=/tmp/import-home OPENCLAW_HOME=/tmp/import-home
export OPENCLAW_DATABASE_DSN='postgresql://127.0.0.1/gateway_import?user=gateway_fixture&sslmode=disable'
stock() { node /app/node_modules/openclaw/openclaw.mjs "$@"; }
`;

const prepareProfile = `
# The worker and SQLite cache resolvers select the same private directory outside state.
test "$(stat -c %u:%a /tmp)" = "1000:700"
mkdir -m 700 "$TMPDIR" "$OPENCLAW_INTERNAL_WORKER_TMPDIR" "$HOME" "$HOME/.openclaw"
# The package in the Pod must be the very source pinned by this checkout.
node -e 'if (require("/opt/oce/runtime/provenance.json").commit !== process.argv[1]) process.exit(1)' "$1"
cat >"$HOME/.openclaw/openclaw.json" <<'CONFIG'
{
  "agents": { "entries": { "main": {} } },
  "database": {
    "families": { "state": { "engine": "postgres" }, "agent": { "engine": "sqlite" } },
    "postgres": {
      "connection": { "source": "env", "provider": "default", "id": "OPENCLAW_DATABASE_DSN" }
    }
  }
}
CONFIG
stock config validate
`;

// Only the dev profile's recorded context/images are inputs. In particular,
// no ambient database URL, PostgreSQL password, service key or host volume is
// available to the backup producer. Stock creates and verifies every capture.
export async function createGatewayMixedBackup({
  root,
  cluster,
  kubeconfig,
  runtimeImage,
  environment,
}) {
  assert.match(cluster, /^occ-dev-openshell-[a-z0-9-]+$/u);
  assert.ok(runtimeImage);
  const { commit } = JSON.parse(
    await readFile(new URL("../../deploy/runtime/openclaw-source.json", import.meta.url), "utf8"),
  );
  assert.match(commit, /^[a-f0-9]{40}$/u);
  const name = "mixed-backup-" + randomUUID();
  const kube = ["--kubeconfig", kubeconfig, "--context", "k3d-" + cluster, "-n", "oce-system"];
  const kubectl = async (step, args, options = {}) => {
    try {
      return await execute("kubectl", [...kube, ...args], {
        env: environment,
        timeout: 240_000,
        ...options,
      });
    } catch {
      // kubectl errors carry argv and output, including binary archive bytes.
      throw new Error("Gateway mixed-backup fixture failed: " + step);
    }
  };
  const pgImage = (
    await kubectl("read selected PostgreSQL image", [
      "get",
      "statefulset/postgres",
      "-o",
      'jsonpath={.spec.template.spec.containers[?(@.name=="postgres")].image}',
    ])
  ).stdout;
  assert.ok(pgImage);
  const container = (name, image, user, command) => ({
    name,
    image,
    command,
    imagePullPolicy: "Never",
    securityContext: {
      runAsUser: user,
      runAsGroup: user,
      readOnlyRootFilesystem: true,
      allowPrivilegeEscalation: false,
      capabilities: { drop: ["ALL"] },
    },
    volumeMounts: [{ name, mountPath: "/tmp" }],
    resources: {
      requests: { cpu: "100m", memory: "128Mi" },
      limits: { cpu: "2", memory: name === "stock" ? "2Gi" : "512Mi" },
    },
  });
  const stockContainer = container("stock", runtimeImage, 1000, ["sleep", "540"]);
  const pod = {
    apiVersion: "v1",
    kind: "Pod",
    metadata: { name },
    spec: {
      restartPolicy: "Never",
      automountServiceAccountToken: false,
      enableServiceLinks: false,
      activeDeadlineSeconds: 540,
      securityContext: {
        runAsNonRoot: true,
        fsGroup: 999,
        seccompProfile: { type: "RuntimeDefault" },
      },
      // A 0700 leaf under a writable non-sticky ancestor still fails stock's worker policy.
      // Mount the newly owned child directly; never change the shared emptyDir root.
      initContainers: [
        {
          ...stockContainer,
          name: "prepare-stock-volume",
          command: [
            "sh",
            "-ec",
            'umask 077; mkdir /volume/stock-private; chmod 00700 /volume/stock-private; test "$(stat -c %u:%a /volume/stock-private)" = 1000:700',
          ],
          volumeMounts: [{ name: "stock", mountPath: "/volume" }],
        },
      ],
      containers: [
        {
          ...container("postgres", pgImage, 999, ["sh", "-ec", startPostgres]),
          readinessProbe: {
            exec: { command: ["pg_isready", "-h", "/tmp", "-U", "postgres"] },
            periodSeconds: 2,
          },
        },
        {
          ...stockContainer,
          env: [
            { name: "TMPDIR", value: "/tmp/stock-tmp" },
            { name: "XDG_CACHE_HOME", value: "/tmp" },
            { name: "OPENCLAW_INTERNAL_WORKER_TMPDIR", value: "/tmp/openclaw" },
          ],
          volumeMounts: [{ name: "stock", mountPath: "/tmp", subPath: "stock-private" }],
        },
      ],
      volumes: ["postgres", "stock"].map((name) => ({ name, emptyDir: { sizeLimit: "1Gi" } })),
    },
  };
  const manifest = join(root, name + ".json");
  await writeFile(manifest, JSON.stringify(pod), { flag: "wx", mode: 0o600 });
  try {
    await kubectl("create disposable Pod", ["create", "-f", manifest]);
    try {
      await kubectl("wait for PostgreSQL", [
        "wait",
        "--for=condition=ready",
        "pod/" + name,
        "--timeout=90s",
      ]);
      const inPod = (step, c, args, options) =>
        kubectl(step, ["exec", name, "-c", c, "--", ...args], options);
      await inPod("prepare isolated database", "postgres", ["sh", "-ec", provisionDatabase]);
      const stock = (step, command) =>
        inPod(step, "stock", ["sh", "-ec", stockEnvironment + command, "stock-backup", commit]);
      await stock("validate mixed profile", prepareProfile);
      await stock("initialize mixed profile", "stock setup --baseline");
      // The config already exists: baseline setup alone does not open main's SQLite store.
      // On this fresh profile the stock writer prepares the Agent DB, but has no order to clear.
      await stock(
        "initialize main store",
        "stock models auth order clear --agent main --provider mistral",
      );
      await stock("create mixed backup", "stock backup create --verify --output /tmp/mixed.tar.gz");
      await stock(
        "verify mixed backup",
        "stock backup verify /tmp/mixed.tar.gz --json >/tmp/verified.json",
      );
      const verified = JSON.parse(
        (await inPod("read verification", "stock", ["cat", "/tmp/verified.json"])).stdout,
      );
      assert.ok(
        verified.ok &&
          verified.sqliteInventoryVerified &&
          verified.symlinkCount === 0 &&
          !verified.profile,
      );
      const header = JSON.parse(
        (
          await inPod("read verified inventory", "stock", [
            "tar",
            "-xzOf",
            "/tmp/mixed.tar.gz",
            "--",
            verified.archiveRoot + "/manifest.json",
          ])
        ).stdout,
      );
      const capsule = (row) =>
        verified.archiveRoot + "/payload/posix" + row.sourcePath + ".postgres";
      const captured = new Set(header.postgresSnapshots.map((row) => row.archivePath));
      assert.ok(
        header.options.onlyConfig === false &&
          header.sqliteSnapshots.some(
            (row) => row.role === "global" && captured.has(capsule(row)),
          ) &&
          header.sqliteSnapshots.some((row) => row.role === "agent" && !captured.has(capsule(row))),
        "Stock must capture PostgreSQL shared state and a separate SQLite Agent store",
      );
      const archive = join(root, "mixed.tar.gz");
      const bytes = (
        await inPod("copy stock archive", "stock", ["cat", "/tmp/mixed.tar.gz"], {
          encoding: "buffer",
          maxBuffer: 64 * 1024 * 1024,
        })
      ).stdout;
      await writeFile(archive, bytes, { flag: "wx", mode: 0o600 });
      return archive;
    } finally {
      await kubectl("remove disposable Pod", [
        "delete",
        "pod",
        name,
        "--wait=true",
        "--timeout=90s",
      ]);
    }
  } finally {
    await rm(manifest);
  }
}

export async function verifyGatewayMixedBackup({
  occ,
  root,
  archive,
  namespaceId,
  url,
  keyPath,
  verifierPath,
}) {
  assert.equal(new URL(url).hostname, "127.0.0.1");
  assert.equal(new URL(url).origin, url);
  const tmp = await mkdtemp(join(root, "scratch-"));
  const run = (...args) =>
    execute(occ, ["--url", url, "--namespace", namespaceId, "-o", "json", ...args], {
      cwd: root,
      env: { PATH: verifierPath, OCC_SERVICE_KEY_FILE: keyPath, TMPDIR: tmp },
    });
  const inventory = () =>
    Promise.all(
      ["agent", "credential-source"].map(async (kind) =>
        JSON.parse((await run(kind, "list")).stdout)
          .map((row) => row.id)
          .sort(),
      ),
    );
  const before = await inventory();
  const name = "mixed-" + randomUUID();
  const receipt = join(root, name);
  try {
    for (const mode of [
      ["--check"],
      ["--enroll-openai", name, "--enrollment-receipt", receipt],
      ["--preview-settings", "--name", name, "--model", "openai/gpt-5.1"],
      ["--openai-source", "cs_" + randomUUID()],
    ]) {
      // No PTY and no existing Source are needed: shared validation stops
      // before prompting, checking an ID, validating a draft or reporting success.
      let response;
      try {
        response = await run("agent", "import", "--archive", archive, ...mode);
      } catch (error) {
        assert.ok(
          error.stdout === "" &&
            error.stderr.includes("SQLite-only backup") &&
            !error.stderr.includes(root) &&
            !error.stderr.includes("Enter the key"),
          "Expected a redacted SQLite-only backup refusal for " + mode[0],
        );
        assert.deepEqual(await readdir(tmp), []);
        continue;
      }
      if (mode[0] === "--check" && JSON.parse(response.stdout).archiveVerified === true) {
        assert.fail("Verified mixed backup unexpectedly passed --check");
      }
      assert.fail("Expected a mixed-backup refusal for " + mode[0]);
    }
    assert.ok(!(await readdir(root)).includes(name));
    assert.deepEqual(await inventory(), before);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}
