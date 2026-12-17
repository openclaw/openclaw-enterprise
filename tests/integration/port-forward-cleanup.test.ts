import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import test from "node:test";
import { waitForKubectlForwardPort } from "../helpers/kubectl-forward-port.ts";
import { ownPortForward } from "../helpers/port-forward-cleanup.ts";

// These are inert local processes, not kubectl or a Kubernetes installation.
async function assertForwarderShutdown(
  script: string,
  {
    signal,
    repeatClose = false,
    ...ownerOptions
  }: { signal: NodeJS.Signals; repeatClose?: boolean; graceMs?: number },
) {
  const child = spawn(process.execPath, ["-e", script], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const owner = ownPortForward(child, ownerOptions);
  const closed = once(child, "close");
  let observedClose = false;
  child.once("close", () => {
    observedClose = true;
  });
  try {
    await once(child.stdout, "data");
    await owner.close();
    assert.equal(observedClose, true);
    assert.equal(child.signalCode, signal);
    if (repeatClose) {
      await owner.close();
    }
  } finally {
    child.kill("SIGKILL");
    await closed;
  }
}

test(
  "operator forwarder shutdown waits for normal closure and can repeat",
  { timeout: 5_000 },
  async () => {
    await assertForwarderShutdown("console.log('ready'); setInterval(() => {}, 1000)", {
      signal: "SIGTERM",
      repeatClose: true,
    });
  },
);

test(
  "operator forwarder shutdown escalates a stubborn child before returning",
  { timeout: 5_000 },
  async () => {
    await assertForwarderShutdown(
      "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)",
      { graceMs: 100, signal: "SIGKILL" },
    );
  },
);

test(
  "operator forwarder shutdown refuses an exited child with an open inherited pipe",
  { timeout: 5_000 },
  async () => {
    // The holder is separately owned by this test. Killing the exited leader cannot close its pipe.
    const child = spawn(
      process.execPath,
      [
        "-e",
        `
    const { spawn } = require('node:child_process');
    const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    console.log(holder.pid);
    holder.unref();
  `,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const owner = ownPortForward(child, { graceMs: 50 });
    const closed = once(child, "close");
    const exited = once(child, "exit");
    let holderPid: number | undefined;
    let observedClose = false;
    child.once("close", () => {
      observedClose = true;
    });
    try {
      const [pid] = await once(child.stdout, "data");
      holderPid = Number(String(pid).trim());
      assert.ok(Number.isSafeInteger(holderPid) && holderPid > 0);
      await exited;
      assert.equal(observedClose, false);
      await assert.rejects(owner.close(), /Port-forward did not close after bounded shutdown/);
      assert.equal(observedClose, false);
      process.kill(holderPid, "SIGKILL");
      holderPid = undefined;
      await closed;
      await owner.close();
    } finally {
      if (holderPid !== undefined) {
        process.kill(holderPid, "SIGKILL");
      }
      child.kill("SIGKILL");
      await closed;
    }
  },
);

test(
  "forwarder launch failure remains available after confirmed cleanup",
  { timeout: 5_000 },
  async () => {
    const child = spawn("/nonexistent/operator-forwarder", [], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const owner = ownPortForward(child);
    let observedClose = false;
    child.once("close", () => {
      observedClose = true;
    });
    await Promise.all([
      assert.rejects(waitForKubectlForwardPort(child), /Cannot launch.*ENOENT/),
      owner.close(),
    ]);
    assert.equal((owner.error as NodeJS.ErrnoException)?.code, "ENOENT");
    assert.equal(observedClose, true);
    await owner.close();
  },
);

test(
  "forwarder readiness uses only a complete loopback announcement on stdout",
  { timeout: 5_000 },
  async (t) => {
    const child = spawn(process.execPath, ["-e", "process.stdin.pipe(process.stdout)"]);
    t.after(ownPortForward(child).close);
    const ready = waitForKubectlForwardPort(child);
    child.stdin.write("Forwarding from 0.0.0.0:4000 -> 8080\nForwarding from 127.0.0.1:43");
    await once(child.stdout, "data");
    child.stdin.write("21 -> 8080\n");
    assert.equal(await ready, 4321);
  },
);

test(
  "OpenShell port-forward rejects incomplete output even when another listener accepts",
  { timeout: 5_000 },
  async (t) => {
    const server = createServer((socket) => socket.end());
    t.after(() => server.close());
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address !== "string");

    // Neither stderr nor an unfinished stdout line establishes ownership of this port.
    const child = spawn(process.execPath, [
      "-e",
      `process.stdin.resume();
       console.error("Forwarding from 127.0.0.1:${address.port} -> 8080");
       process.stdout.end("Forwarding from 127.0.0.1:${address.port} -> 8080");`,
    ]);
    t.after(ownPortForward(child).close);
    await assert.rejects(waitForKubectlForwardPort(child), /output ended before readiness/);
    assert.equal(child.exitCode, null);
  },
);
