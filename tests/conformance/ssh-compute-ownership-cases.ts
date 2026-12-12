import { waitFor } from "../helpers/wait-for.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { constants } from "node:fs";
import {
  access,
  mkdir,
  open,
  readFile,
  readlink,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { createSshComputeDriver } from "../../apps/controller/src/drivers/compute/ssh/index.ts";
import {
  agentBinding,
  bind,
  digest,
  expectedRuntimeConfiguration,
  fixture,
  fixtureGroupId,
  fixtureUserId,
  json,
  missing,
  options,
  prepare,
  readRecord,
  revision,
  runtimeAccountName,
  runtimeContext,
  seedHistoricalSnapshot,
  stage,
  tenant,
} from "./ssh-compute-fixture.ts";

test("SSH Namespace preparation creates exact ownership, rejects adoption, and classifies failures", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.driver.ensureNamespace({ ...tenant, name: "unmapped" }), {
    namespaceId: tenant.id,
    namespaceReady: false,
    failure: "permanent",
  });
  assert.deepEqual(await f.driver.ensureNamespace({ ...tenant, existingNamespace: "adopt" }), {
    namespaceId: tenant.id,
    namespaceReady: false,
    failure: "permanent",
  });
  assert.equal(f.calls.length, 0);
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  const marker = join(f.nsDir, "namespace.json");
  const original = await readRecord(marker);
  assert.deepEqual(original, {
    driverId: "compute-ssh",
    implementation: "occ/ssh",
    namespaceId: tenant.id,
    namespaceName: tenant.name,
  });
  assert.equal((await stat(marker)).mode & 0o777, 0o600);
  // Replace the directory entry; never follow an unexpected link to change its target.
  const replaceMarker = async (value: Record<string, unknown>) => {
    const replacement = marker + ".replacement";
    await writeFile(replacement, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(replacement, marker);
  };
  for (const key of Object.keys(original)) {
    await replaceMarker({ ...original, [key]: "foreign" });
    assert.equal((await f.driver.ensureNamespace(tenant)).failure, "permanent");
    assert.equal((await f.driver.deleteNamespace(tenant)).failure, "permanent");
    assert.equal((await readRecord(marker))[key], "foreign");
    await replaceMarker(original);
  }
  await rm(marker);
  assert.equal((await f.driver.ensureNamespace(tenant)).failure, "permanent");
  await assert.rejects(access(marker), { code: "ENOENT" });
  await replaceMarker(original);
  const unowned = revision(f.driver, 1, "agent-ssh-unowned");
  const account = runtimeAccountName(tenant, unowned.agentId, f.configured.runtime.user);
  await Promise.all([
    mkdir(join(f.state, "accounts", "users"), { recursive: true }),
    mkdir(join(f.state, "accounts", "groups"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      join(f.state, "accounts", "users", account),
      `${fixtureUserId()}\n${fixtureGroupId()}\n`,
    ),
    writeFile(join(f.state, "accounts", "groups", account), `${fixtureGroupId()}\n`),
  ]);
  bind(f.driver, unowned);
  await assert.rejects(f.driver.prepareRevision(unowned), /foreign ownership|snapshot/);
  const transport = createSshComputeDriver(options(), {
    executor: {
      execute: async () => {
        throw new Error("transport unavailable");
      },
    },
  });
  assert.equal((await transport.ensureNamespace(tenant)).failure, "retryable");
});

test("SSH embedded revisions stop without deleting snapshots or persistent Agent state", async (t) => {
  const f = await fixture(t);
  const rev = await stage(f);
  const dir = f.agentDir(rev);
  const port = f.configured.network.gatewayPortRange.start;
  const agent = await readRecord(join(dir, "agent.json"));
  assert.equal(agent.port, port);
  assert.equal(agent.servicePrincipalId, rev.servicePrincipalId);
  assert.ok(typeof agent.runtimeUser === "string");
  assert.match(agent.runtimeUser, /^.+-[a-f0-9]{12}$/);
  assert.equal(agent.runtimeGroup, agent.runtimeUser);
  for (const name of ["home", "state"]) {
    const info = await stat(join(dir, name));
    assert.equal(info.mode & 0o777, 0o700);
    assert.equal(info.uid, fixtureUserId());
  }
  for (const path of [
    join(dir, "agent.json"),
    join(dir, "gateway-password.env"),
    join(f.revisionDir(rev), "revision.json"),
  ]) {
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  }
  // The admitted document is controller-owned and only group-readable by the
  // Agent runtime account, so a live gateway cannot rewrite it and bypass admission.
  const snapshot = await stat(join(f.revisionDir(rev), "openclaw.json"));
  assert.equal(snapshot.mode & 0o777, 0o640);
  assert.equal(snapshot.uid, fixtureUserId());
  assert.deepEqual(
    await json(join(f.revisionDir(rev), "openclaw.json")),
    expectedRuntimeConfiguration(rev),
  );
  assert.equal(
    (await readRecord(join(f.revisionDir(rev), "revision.json"))).configurationHash,
    digest(JSON.stringify(expectedRuntimeConfiguration(rev))),
  );
  await missing(join(dir, "current"));
  await missing(join(dir, "served.json"));
  await missing(join(f.units, f.unit(rev)));
  await missing(join(f.state, "systemctl.log"));
  // Runtime auth is operator-owned. Even an invalid key must not gate process readiness.
  const operatorEnv = join(dir, "env");
  const operatorContents = "OPENAI_API_KEY=invalid-operator-key\n";
  await writeFile(operatorEnv, operatorContents, { flag: "wx", mode: 0o600 });
  // Read identity and contents from one descriptor; reopen the name at each observation.
  const inspectOperatorEnv = async () => {
    const file = await open(operatorEnv, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const { dev, ino, mode, mtimeNs } = await file.stat({ bigint: true });
      assert.equal(await file.readFile("utf8"), operatorContents);
      return { dev, ino, mode, mtimeNs };
    } finally {
      await file.close();
    }
  };
  const operatorBefore = await inspectOperatorEnv();
  await f.driver.activateRevision(rev, runtimeContext);
  assert.equal((await stat(join(dir, "served.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await json(join(dir, "served.json")), { revisionId: rev.id });
  assert.equal(await readlink(join(dir, "current")), `revisions/${digest(rev.id).slice(0, 12)}`);
  assert.match(
    await readFile(join(dir, "gateway-password.env"), "utf8"),
    /^OPENCLAW_GATEWAY_PASSWORD=[a-f0-9]{64}\n$/,
  );
  assert.deepEqual(await inspectOperatorEnv(), operatorBefore);
  assert.equal(
    await readFile(join(f.units, f.unit(rev)), "utf8"),
    `[Unit]
Description=OpenClaw Enterprise gateway ${rev.agentId}
# openclaw-enterprise namespace=${tenant.id} agent=${rev.agentId}
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${agent.runtimeUser}
WorkingDirectory=${dir}/state
Environment=HOME=${dir}/home
Environment=OPENCLAW_STATE_DIR=${dir}/state
Environment=OPENCLAW_CONFIG_PATH=${dir}/current/openclaw.json
Environment=OPENCLAW_GATEWAY_PORT=${port}
Environment=OPENCLAW_NO_AUTO_UPDATE=1
EnvironmentFile=${dir}/gateway-password.env
EnvironmentFile=-${dir}/env
ExecStart=${process.execPath} ${f.configured.runtime.openclawPath} gateway --port ${port}
Restart=always
RestartSec=2
KillSignal=SIGTERM
TimeoutStopSec=30
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
`,
  );
  assert.match(await readFile(join(f.state, "readyz.log"), "utf8"), /GET \/readyz/);
  await f.driver.activateRevision(rev);
  await f.driver.activateRevision(rev);
  await f.driver.deactivateRevision(rev);
  assert.equal((await f.driver.prepareRevision(rev)).ready, true);
  assert.equal(
    (await readFile(join(f.state, "systemctl.log"), "utf8"))
      .split("\n")
      .filter((line) => line.startsWith("restart ")).length,
    1,
  );
  await writeFile(join(dir, "state", "retained-after-stop"), "persistent");
  await f.driver.stopRevision(rev);
  await f.driver.stopRevision(rev);
  await missing(join(f.state, `${f.unit(rev)}.pid`));
  await missing(join(dir, "current"));
  await missing(join(dir, "served.json"));
  assert.equal((await stat(f.revisionDir(rev))).isDirectory(), true);
  assert.equal(await readFile(join(dir, "state", "retained-after-stop"), "utf8"), "persistent");
  await f.driver.activateRevision(rev);
  const replacement = revision(f.driver, 2);
  assert.equal((await f.driver.prepareRevision(replacement)).ready, true);
  await f.driver.activateRevision(replacement);
  await f.driver.retireRevision(rev);
  await f.driver.stopRevision(replacement);
  assert.deepEqual(await inspectOperatorEnv(), operatorBefore);
  assert.ok(
    (await readFile(join(f.state, "readyz.log"), "utf8"))
      .trim()
      .split("\n")
      .every((line) => line === "GET /readyz"),
  );
});

test("SSH can verify, stop and retire a previously admitted native TLS snapshot", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-old-tls", {
    gateway: { tls: { enabled: true } },
  });
  await f.driver.ensureNamespace(tenant);
  bind(f.driver, rev);
  await assert.rejects(f.driver.prepareRevision(rev), /gateway\.tls\.enabled/);
  // Seed the exact configuration/hash the old producer admitted through the
  // real host helper, not by editing its private ownership/snapshot records.
  // SSH/systemd remain fixtures; this protects persisted teardown semantics.
  const configuration = expectedRuntimeConfiguration(rev);
  await seedHistoricalSnapshot(f, rev, configuration);
  assert.deepEqual(await json(join(f.revisionDir(rev), "openclaw.json")), configuration);
  await f.driver.deactivateRevision(rev);
  const changed = {
    ...rev,
    configuration: { ...rev.configuration, gateway: { tls: { enabled: false } } },
  };
  await assert.rejects(f.driver.stopRevision(changed), /immutable snapshot mismatch/);
  await access(f.revisionDir(rev));
  await f.driver.stopRevision(rev);
  await access(f.revisionDir(rev));
  await f.driver.retireRevision(rev);
  await assert.rejects(access(f.revisionDir(rev)), { code: "ENOENT" });
  await f.driver.deleteAgentRuntimeCredentials(agentBinding(rev));
  await assert.rejects(access(f.agentDir(rev)), { code: "ENOENT" });
});

test("SSH trusted-proxy omits gateway.env, and allocation spans Agents and Namespaces on a host", async (t) => {
  const f = await fixture(t);
  const first = await prepare(f);
  const second = revision(f.driver, 1, "agent-ssh-2", {
    gateway: { auth: { mode: "trusted-proxy", trustedProxy: { userHeader: "x-user" } } },
  });
  bind(f.driver, second);
  assert.equal((await f.driver.prepareRevision(second)).ready, true);
  await f.driver.activateRevision(second);
  assert.equal(
    (await readRecord(join(f.agentDir(second), "agent.json"))).port,
    f.configured.network.gatewayPortRange.start + 1,
  );
  assert.notEqual(
    (await readRecord(join(f.agentDir(second), "agent.json"))).runtimeUser,
    (await readRecord(join(f.agentDir(first), "agent.json"))).runtimeUser,
  );
  const secondUnit = await readFile(join(f.units, f.unit(second)), "utf8");
  assert.doesNotMatch(
    secondUnit,
    /EnvironmentFile=.*gateway(?:-password)?\.env|OPENCLAW_GATEWAY_PASSWORD|OPENCLAW_LOG_LEVEL/,
  );
  await missing(join(f.agentDir(second), "gateway.env"));
  await missing(join(f.agentDir(second), "gateway-password.env"));
  assert.equal(
    (await readRecord(join(f.agentDir(first), "agent.json"))).port,
    f.configured.network.gatewayPortRange.start,
  );
  // A second Namespace shares the physical root and must share its port allocation.
  const other = { ...tenant, id: "ns-ssh-other" };
  const third = { ...revision(f.driver, 1, "agent-ssh-3"), namespaceId: other.id };
  assert.equal((await f.driver.ensureNamespace(other)).namespaceReady, true);
  bind(f.driver, third, other);
  assert.equal((await f.driver.prepareRevision(third)).ready, true);
  const otherDir = join(f.root, "namespaces", digest(other.id).slice(0, 12));
  assert.equal(
    (await readRecord(join(otherDir, "agents", digest(third.agentId).slice(0, 12), "agent.json")))
      .port,
    f.configured.network.gatewayPortRange.start + 2,
  );
  assert.notEqual(
    (await readRecord(join(otherDir, "agents", digest(third.agentId).slice(0, 12), "agent.json")))
      .runtimeGroup,
    (await readRecord(join(f.agentDir(second), "agent.json"))).runtimeGroup,
  );
  const exhausted = revision(f.driver, 1, "agent-ssh-4");
  bind(f.driver, exhausted);
  await assert.rejects(f.driver.prepareRevision(exhausted), /configuration/);
  assert.equal((await f.driver.deleteNamespace(tenant)).namespaceDeleted, true);
  assert.equal((await stat(otherDir)).isDirectory(), true);
  await f.driver.activateRevision(third);
  assert.equal((await f.driver.deleteNamespace(other)).namespaceDeleted, true);
});

test("SSH Agent deletion frees the Agent's host port, unit, account, and state", async (t) => {
  const f = await fixture(t);
  const { start } = f.configured.network.gatewayPortRange;
  const kept = await prepare(f);
  const deleted = await prepare(f, revision(f.driver, 1, "agent-ssh-2"));
  await prepare(f, revision(f.driver, 1, "agent-ssh-3"));
  const dir = f.agentDir(deleted);
  const { runtimeUser } = await readRecord(join(dir, "agent.json"));
  assert.ok(typeof runtimeUser === "string");
  await writeFile(join(dir, "env"), "OPERATOR_OWNED=deleted with the Agent\n", { mode: 0o600 });
  const binding = agentBinding(deleted);
  // The worker retires every revision, then deletes the Agent's durable runtime state.
  await f.driver.retireRevision(deleted);
  // An interrupted deletion leaves only the account; the retry finishes it.
  await writeFile(join(f.state, "groupdel.fail"), "once");
  await assert.rejects(f.driver.deleteAgentRuntimeCredentials(binding), /SSH host operation/);
  await missing(dir);
  await f.driver.deleteAgentRuntimeCredentials(binding);
  // The gateway process is stopped, not just its unit file removed, so its port is free.
  await missing(join(f.state, `${f.unit(deleted)}.pid`));
  await missing(join(f.units, f.unit(deleted)));
  await missing(join(f.root, "accounts", `${runtimeUser}.json`));
  await missing(join(f.state, "accounts", "users", runtimeUser));
  await missing(join(f.state, "accounts", "groups", runtimeUser));
  // Idempotent: a retried deletion with nothing left succeeds, as does an Agent never prepared.
  await f.driver.deleteAgentRuntimeCredentials(binding);
  await f.driver.deleteAgentRuntimeCredentials({
    ...binding,
    agent: { ...binding.agent, id: "agent-ssh-never", servicePrincipalId: "agent-ssh-never-p" },
  });
  assert.equal((await stat(join(f.units, f.unit(kept)))).isFile(), true);
  assert.equal((await readRecord(join(f.agentDir(kept), "agent.json"))).port, start);
  // The full range is reusable: a new Agent receives the freed port.
  const replacement = await prepare(f, revision(f.driver, 1, "agent-ssh-4"));
  assert.equal((await readRecord(join(f.agentDir(replacement), "agent.json"))).port, start + 1);
  assert.equal((await f.driver.deleteNamespace(tenant)).namespaceDeleted, true);
});

test("SSH preparation resumes an account whose helper was killed after useradd", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-interrupt");
  const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
  const hold = join(f.state, "useradd-hold");
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  bind(f.driver, rev);
  await writeFile(join(f.state, "useradd.hold"), hold);
  const interrupted = f.driver.prepareRevision(rev);
  const useraddPid = await waitFor("useradd to create the account and wait", () =>
    readFile(hold, "utf8")
      .then((contents) => {
        const pid = Number(contents.trim());
        return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
      })
      .catch(() => undefined),
  );
  t.after(() => {
    try {
      process.kill(useraddPid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        throw error;
      }
    }
  });
  f.children.at(-1)!.kill("SIGKILL");
  try {
    process.kill(useraddPid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
  await assert.rejects(interrupted, /failed or timed out/);
  assert.equal((await stat(join(f.state, "accounts", "users", account))).isFile(), true);
  await rm(hold, { force: true });
  assert.equal((await f.driver.prepareRevision(rev)).ready, true);
  const marker = await readRecord(join(f.root, "accounts", `${account}.json`));
  assert.equal(marker.pending, undefined);
  assert.equal(marker.uid, fixtureUserId());
  assert.equal(marker.gid, fixtureGroupId());
  assert.equal(marker.runtimeUser, account);
});

test("SSH Namespace deletion removes an account left by a killed helper", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-interrupt-delete");
  const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
  const hold = join(f.state, "useradd-hold");
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  bind(f.driver, rev);
  await writeFile(join(f.state, "useradd.hold"), hold);
  const interrupted = f.driver.prepareRevision(rev);
  const useraddPid = await waitFor("useradd to create the account and wait", () =>
    readFile(hold, "utf8")
      .then((contents) => {
        const pid = Number(contents.trim());
        return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
      })
      .catch(() => undefined),
  );
  t.after(() => {
    try {
      process.kill(useraddPid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        throw error;
      }
    }
  });
  f.children.at(-1)!.kill("SIGKILL");
  try {
    process.kill(useraddPid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
  await assert.rejects(interrupted, /failed or timed out/);
  await rm(hold, { force: true });
  assert.equal((await f.driver.deleteNamespace(tenant)).namespaceDeleted, true);
  await missing(join(f.root, "accounts", `${account}.json`));
  await missing(join(f.state, "accounts", "users", account));
  await missing(join(f.state, "accounts", "groups", account));
});

test("SSH account creation rolls back a failed useradd without adopting a later foreign account", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-useradd-fail");
  const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  bind(f.driver, rev);
  await writeFile(join(f.state, "useradd.fail"), "once");
  await assert.rejects(f.driver.prepareRevision(rev), /failed or timed out/);
  await missing(join(f.root, "accounts", `${account}.json`));
  await missing(join(f.state, "accounts", "groups", account));
  await Promise.all([
    mkdir(join(f.state, "accounts", "users"), { recursive: true }),
    mkdir(join(f.state, "accounts", "groups"), { recursive: true }),
  ]);
  await Promise.all([
    writeFile(
      join(f.state, "accounts", "users", account),
      `${fixtureUserId()}\n${fixtureGroupId()}\n`,
    ),
    writeFile(join(f.state, "accounts", "groups", account), `${fixtureGroupId()}\n`),
  ]);
  await assert.rejects(f.driver.prepareRevision(rev), /foreign ownership|snapshot/);
});

test("SSH preparation retries after rollback removes the private group", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-rollback-private-group");
  const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  bind(f.driver, rev);
  await writeFile(join(f.state, "useradd.lookup-fail"), "once");
  await writeFile(join(f.state, "userdel.remove-group"), "enabled");
  await assert.rejects(f.driver.prepareRevision(rev), /failed or timed out/);
  await missing(join(f.state, "accounts", "users", account));
  await missing(join(f.state, "accounts", "groups", account));
  await missing(join(f.root, "accounts", `${account}.json`));
  assert.equal((await f.driver.prepareRevision(rev)).ready, true);
  const marker = await readRecord(join(f.root, "accounts", `${account}.json`));
  assert.equal(marker.pending, undefined);
  assert.equal(marker.uid, fixtureUserId());
  assert.equal(marker.gid, fixtureGroupId());
});

for (const userRemains of [false, true]) {
  const name = userRemains
    ? "SSH preparation retains a kept claim when only the user remains"
    : "SSH preparation resumes a kept claim after rollback removed both entries";
  test(name, async (t) => {
    const f = await fixture(t);
    const rev = revision(f.driver, 1, "agent-ssh-rollback-stale-claim");
    const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
    assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
    bind(f.driver, rev);
    // Cleanup removes both entries, but its failed lookup must retain the claim.
    await writeFile(join(f.state, "useradd.lookup-fail"), "once");
    await writeFile(join(f.state, "userdel.remove-group"), "enabled");
    await writeFile(join(f.state, "userdel.lookup-fail"), "once");
    await assert.rejects(f.driver.prepareRevision(rev), /failed or timed out/);
    const userPath = join(f.state, "accounts", "users", account);
    const groupPath = join(f.state, "accounts", "groups", account);
    await missing(userPath);
    await missing(groupPath);
    const markerPath = join(f.root, "accounts", `${account}.json`);
    const keptBytes = await readFile(markerPath, "utf8");
    const kept = JSON.parse(keptBytes);
    assert.equal(kept.pending, true);
    assert.equal(kept.groupCreated, true);
    const logPath = join(f.state, "accounts.log");
    const beforeRetry = await readFile(logPath, "utf8");
    // A further lookup error must not reset the retained claim or create accounts.
    await writeFile(join(f.state, "getent.fail"), "once");
    await assert.rejects(f.driver.prepareRevision(rev), /failed or timed out/);
    assert.equal(await readFile(markerPath, "utf8"), keptBytes);
    assert.equal(await readFile(logPath, "utf8"), beforeRetry);
    if (userRemains) {
      // A local user can outlive its named group; that is not confirmed absence.
      const user = `${fixtureUserId()}\n${fixtureGroupId()}\n`;
      await writeFile(userPath, user);
      await assert.rejects(
        f.driver.prepareRevision(rev),
        /failed or timed out|foreign ownership|snapshot/,
      );
      assert.equal(await readFile(markerPath, "utf8"), keptBytes);
      assert.equal(await readFile(userPath, "utf8"), user);
      assert.equal(await readFile(logPath, "utf8"), beforeRetry);
      await missing(groupPath);
      return;
    }
    // Confirmed absence permits a fresh attempt instead of reusing the missing group.
    assert.equal((await f.driver.prepareRevision(rev)).ready, true);
    const log = await readFile(logPath, "utf8");
    assert.equal(log.split("\n").filter((line) => line === `groupadd ${account}`).length, 2);
    const marker = await readRecord(markerPath);
    assert.equal(marker.pending, undefined);
    assert.equal(marker.uid, fixtureUserId());
    assert.equal(marker.gid, fixtureGroupId());
  });
}

test("SSH resume keeps a pending claim when account lookups fail", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-lookup-fail");
  const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
  const hold = join(f.state, "useradd-hold");
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  bind(f.driver, rev);
  await writeFile(join(f.state, "useradd.hold"), hold);
  const interrupted = f.driver.prepareRevision(rev);
  const useraddPid = await waitFor("useradd to create the account and wait", () =>
    readFile(hold, "utf8")
      .then((contents) => {
        const pid = Number(contents.trim());
        return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
      })
      .catch(() => undefined),
  );
  t.after(() => {
    try {
      process.kill(useraddPid, "SIGKILL");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        throw error;
      }
    }
  });
  f.children.at(-1)!.kill("SIGKILL");
  try {
    process.kill(useraddPid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
      throw error;
    }
  }
  await assert.rejects(interrupted, /failed or timed out/);
  await rm(hold, { force: true });
  await Promise.all([
    writeFile(join(f.state, "id.fail"), "lookup"),
    writeFile(join(f.state, "getent.fail"), "lookup"),
  ]);
  await assert.rejects(f.driver.prepareRevision(rev), /failed or timed out/);
  const marker = await readRecord(join(f.root, "accounts", `${account}.json`));
  assert.equal(marker.pending, true);
  assert.equal((await stat(join(f.state, "accounts", "users", account))).isFile(), true);
  await rm(join(f.state, "id.fail"), { force: true });
  await rm(join(f.state, "getent.fail"), { force: true });
  assert.equal((await f.driver.prepareRevision(rev)).ready, true);
  const resumed = await readRecord(join(f.root, "accounts", `${account}.json`));
  assert.equal(resumed.pending, undefined);
  assert.equal(resumed.uid, fixtureUserId());
});

test("SSH refuses an existing user even when its primary gid matches a newly created group", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-user-before-group");
  const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  bind(f.driver, rev);
  const users = join(f.state, "accounts", "users");
  await mkdir(users, { recursive: true });
  const foreign = `${fixtureUserId()}\n${fixtureGroupId()}\n`;
  await writeFile(join(users, account), foreign);
  // A group name can be absent while an existing user's numeric primary gid
  // matches the gid subsequently assigned to the new group.
  await assert.rejects(f.driver.prepareRevision(rev), /foreign ownership|snapshot/);
  assert.equal(await readFile(join(users, account), "utf8"), foreign);
  await missing(join(f.root, "accounts", `${account}.json`));
  await assert.rejects(f.driver.prepareRevision(rev), /foreign ownership|snapshot/);
  await missing(join(f.root, "accounts", `${account}.json`));
  await f.driver.deleteAgentRuntimeCredentials({
    namespace: tenant,
    agent: { id: rev.agentId, namespaceId: tenant.id, servicePrincipalId: rev.servicePrincipalId },
  });
  assert.equal(await readFile(join(users, account), "utf8"), foreign);
  assert.equal((await f.driver.deleteNamespace(tenant)).namespaceDeleted, true);
  assert.equal(await readFile(join(users, account), "utf8"), foreign);
  await missing(join(f.state, "accounts", "groups", account));
});

test("SSH refuses a user the local files database did not show", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-user-hidden-from-files");
  const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  bind(f.driver, rev);
  const users = join(f.state, "accounts", "users");
  await mkdir(users, { recursive: true });
  const foreign = `${fixtureUserId()}\n${fixtureGroupId()}\n`;
  await writeFile(join(users, account), foreign);
  await writeFile(join(f.state, "getent.absent"), "once");
  await assert.rejects(f.driver.prepareRevision(rev), /foreign ownership|snapshot/);
  assert.equal(await readFile(join(users, account), "utf8"), foreign);
  await missing(join(f.root, "accounts", `${account}.json`));
});

test("SSH resume refuses a pending account with a different primary gid", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-resume-gid");
  const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  bind(f.driver, rev);
  await writeFile(join(f.state, "useradd.fail-after"), "once");
  await assert.rejects(f.driver.prepareRevision(rev), /failed or timed out/);
  const markerPath = join(f.root, "accounts", `${account}.json`);
  const marker = await readFile(markerPath, "utf8");
  const userPath = join(f.state, "accounts", "users", account);
  const changedUser = `${fixtureUserId()}\n${fixtureGroupId() + 1}\n`;
  await writeFile(userPath, changedUser);
  await assert.rejects(f.driver.prepareRevision(rev), /foreign ownership|snapshot/);
  assert.equal(await readFile(markerPath, "utf8"), marker);
  assert.equal(await readFile(userPath, "utf8"), changedUser);
});

for (const fault of ["user gid", "group gid", "lookup failure"]) {
  test(`SSH pending deletion preserves its claim on ${fault}`, async (t) => {
    const f = await fixture(t);
    const rev = revision(f.driver, 1, `agent-ssh-delete-${fault.replaceAll(" ", "-")}`);
    const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
    assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
    bind(f.driver, rev);
    await writeFile(join(f.state, "useradd.fail-after"), "once");
    await assert.rejects(f.driver.prepareRevision(rev), /failed or timed out/);
    const markerPath = join(f.root, "accounts", `${account}.json`);
    const userPath = join(f.state, "accounts", "users", account);
    const groupPath = join(f.state, "accounts", "groups", account);
    if (fault === "user gid") {
      await writeFile(userPath, `${fixtureUserId()}\n${fixtureGroupId() + 1}\n`);
    } else if (fault === "group gid") {
      // Isolate the group guard after the user has already been removed.
      await rm(userPath);
      await writeFile(groupPath, `${fixtureGroupId() + 1}\n`);
    } else {
      // A lookup error must not be accepted as an absent user on a cleanup retry.
      await rm(userPath);
      await writeFile(join(f.state, "getent.fail"), "once");
    }
    const marker = await readFile(markerPath, "utf8");
    const group = await readFile(groupPath, "utf8");
    const user = fault === "user gid" ? await readFile(userPath, "utf8") : undefined;
    assert.deepEqual(await f.driver.deleteNamespace(tenant), {
      namespaceId: tenant.id,
      namespaceDeleted: false,
      failure: fault === "lookup failure" ? "retryable" : "permanent",
    });
    assert.equal(await readFile(markerPath, "utf8"), marker);
    assert.equal(await readFile(groupPath, "utf8"), group);
    if (user !== undefined) {
      assert.equal(await readFile(userPath, "utf8"), user);
    }
  });
}

test("SSH keeps a pending claim when useradd leaves the account and then fails", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-useradd-fail-after");
  const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  bind(f.driver, rev);
  await writeFile(join(f.state, "useradd.fail-after"), "once");
  await assert.rejects(f.driver.prepareRevision(rev), /failed or timed out/);
  const marker = await readRecord(join(f.root, "accounts", `${account}.json`));
  assert.equal(marker.pending, true);
  assert.equal(marker.groupCreated, true);
  assert.equal((await stat(join(f.state, "accounts", "users", account))).isFile(), true);
  assert.equal((await f.driver.prepareRevision(rev)).ready, true);
  const resumed = await readRecord(join(f.root, "accounts", `${account}.json`));
  assert.equal(resumed.pending, undefined);
  assert.equal(resumed.uid, fixtureUserId());
});

test("SSH Namespace deletion finishes when the pending group is already gone", async (t) => {
  const f = await fixture(t);
  const rev = revision(f.driver, 1, "agent-ssh-group-already-gone");
  const account = runtimeAccountName(tenant, rev.agentId, f.configured.runtime.user);
  assert.equal((await f.driver.ensureNamespace(tenant)).namespaceReady, true);
  bind(f.driver, rev);
  await writeFile(join(f.state, "useradd.fail-after"), "once");
  await assert.rejects(f.driver.prepareRevision(rev), /failed or timed out/);
  await rm(join(f.state, "accounts", "users", account));
  await rm(join(f.state, "accounts", "groups", account));
  assert.equal((await f.driver.deleteNamespace(tenant)).namespaceDeleted, true);
  await missing(join(f.root, "accounts", `${account}.json`));
});
