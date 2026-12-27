import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants, open, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// The PTY hosts only occ. Generate the disposable value after the no-echo
// prompt appears. Never return its bytes or a raw transcript to the test runner.
const terminalProof = String.raw`
import errno, os, pty, secrets, select, subprocess, sys, time

mode = sys.argv[1]
master, slave = pty.openpty()
child = subprocess.Popen(sys.argv[2:], stdin=slave, stderr=slave, stdout=subprocess.PIPE)
os.close(slave)
try:
    deadline = time.monotonic() + 150
    transcript = bytearray()
    key = b"sk-proj-" + secrets.token_hex(24).encode()
    sent = False
    while True:
        wait = deadline - time.monotonic()
        if wait <= 0 or not select.select([master], [], [], wait)[0]:
            raise RuntimeError("credential prompt timeout")
        try:
            chunk = os.read(master, 8192)
        except OSError as error:
            if error.errno != errno.EIO:
                raise
            break
        if not chunk:
            break
        transcript.extend(chunk)
        if len(transcript) > 65536:
            raise RuntimeError("unexpected terminal output")
        if not sent and b"to cancel: " in transcript:
            if b"TokenService" not in transcript or b"No archive credential is sent" not in transcript:
                raise RuntimeError("missing consent notice")
            os.write(master, (key if mode == "enroll" else b"") + b"\r")
            sent = True
    stdout, _ = child.communicate(timeout=10)
    if key in transcript or key in stdout or not sent:
        raise RuntimeError("unsafe or missing credential prompt")
    if mode == "enroll":
        if child.returncode != 0:
            raise RuntimeError("credential enrollment failed")
        sys.stdout.buffer.write(stdout)
    elif child.returncode == 0 or stdout or b"no credential sent" not in transcript:
        raise RuntimeError("cancellation did not refuse enrollment")
finally:
    os.close(master)
    if child.poll() is None:
        child.kill()
    child.wait()
`;

async function readEnrollmentReceipt(path) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    assert.ok(info.isFile());
    assert.equal(info.uid, process.geteuid());
    assert.equal(info.mode & 0o077, 0);
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

export async function verifyGatewayImportSource({
  occ,
  root,
  archive,
  namespaceId,
  url,
  keyPath,
  verifierPath = process.env.PATH,
}) {
  // This proof creates disposable IAM and Source records only on the k3d port-forward.
  assert.equal(new URL(url).hostname, "127.0.0.1");
  assert.equal(new URL(url).origin, url);
  const env = { PATH: verifierPath, OCC_SERVICE_KEY_FILE: keyPath };
  const target = ["--namespace", namespaceId, "--url", url, "--output", "json"];
  const run = (...args) => execute(occ, [...target, ...args], { env });
  const json = async (...args) => JSON.parse((await run(...args)).stdout);
  const prepare = ["agent", "import", "--archive", archive];
  const name = `gateway-model-${randomUUID()}`;
  const receiptName = name + ".jsonl";
  const receipt = join(root, receiptName);
  const enroll = [...prepare, "--enroll-openai", name, "--enrollment-receipt", receipt];
  const terminal = (mode) =>
    execute("python3", ["-c", terminalProof, mode, occ, ...target, ...enroll], { env });
  const inventory = () =>
    Promise.all(
      ["agent", "credential-source"].map(async (resource) =>
        (await json(resource, "list")).map(({ id }) => id).sort(),
      ),
    );
  const before = await inventory();

  // No credential input is accepted for a check, or from a background pipe.
  await assert.rejects(run(...enroll, "--check"), (error) => {
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /none of the others can be; .* were all set/u);
    return true;
  });
  await assert.rejects(run(...enroll), (error) => {
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /interactive terminal/u);
    return true;
  });
  await terminal("cancel");

  // A real principal with no grants must be denied before the credential prompt.
  const principal = await json("iam", "service-principal", "create");
  const deniedFile = join(root, `denied-${randomUUID()}.json`);
  try {
    const issued = await json(
      "service-key",
      "create",
      "--service-principal",
      principal.id,
      "--name",
      "import-denied",
      "--out",
      deniedFile,
    );
    try {
      await assert.rejects(
        execute(occ, [...target, ...enroll], { env: { ...env, OCC_SERVICE_KEY_FILE: deniedFile } }),
        (error) => {
          assert.equal(error.stdout, "");
          assert.match(error.stderr, /HTTP 403/u);
          assert.match(error.stderr, /CredentialSource create/u);
          assert.doesNotMatch(error.stderr, /Enter the key/u);
          return true;
        },
      );
    } finally {
      await json("service-key", "revoke", issued.id);
    }
  } finally {
    await rm(deniedFile, { force: true });
    // Namespace cleanup owns this grant-free principal. OCC has no separate delete operation.
  }
  // A denied enrollment must leave no receipt entry, not even a dangling symlink.
  assert.equal((await readdir(root)).includes(receiptName), false);
  assert.deepEqual(await inventory(), before);

  const { stdout } = await terminal("enroll");
  const report = JSON.parse(stdout);
  const id = report.credentialSourceId;
  assert.match(id, /^cs_[a-f0-9-]+$/u);
  try {
    assert.equal(report.namespaceId, namespaceId);
    assert.equal(report.created, true);
    assert.equal(report.imported, false);
    const metadata = await json("credential-source", "get", id);
    const ledger = await readEnrollmentReceipt(receipt);
    assert.equal(ledger.includes("sk-proj-"), false);
    assert.deepEqual(
      ledger
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line)),
      [
        { event: "attempt", origin: url, namespaceId, name, provider: "openai" },
        { event: "confirmed", credentialSourceId: id },
      ],
    );
    assert.equal(metadata.name, name);
    assert.equal(metadata.namespaceId, namespaceId);
    assert.equal(metadata.type, "static");
    assert.equal(metadata.state, "ready");
    assert.deepEqual(metadata.config, { provider_preset: "openai" });
    assert.equal(JSON.stringify(metadata).includes("sk-proj-"), false);
    assert.equal(Object.hasOwn(metadata, "secret"), false);

    // Reconcile by ID, not by submitting the key a second time.
    await assert.rejects(run(...enroll), (error) => {
      assert.equal(error.stdout, "");
      assert.match(error.stderr, /receipt already exists/u);
      return true;
    });
    const reuse = await json(...prepare, "--openai-source", id);
    assert.deepEqual(reuse, { ...report, created: false });
    // Reading a Source does not establish the right to use it. Have OCC check
    // this exact Source on a native unsaved draft before testing withdrawal.
    const draft = await json(
      ...prepare,
      "--preview-settings",
      "--name",
      "gateway-preview",
      "--model",
      "openai/gpt-5.1",
      "--source-id",
      id,
    );
    assert.equal(draft.sourceAccessChecked, true);
    assert.equal(draft.draftValidated, true);
    assert.equal(draft.imported, false);
    assert.equal(JSON.stringify(draft).includes("sk-proj-"), false);
    assert.deepEqual(await inventory(), [before[0], [...before[1], id].sort()]);

    // Read access alone is insufficient: a Source whose preset was removed
    // must no longer be offered as an OpenAI model Source.
    const patch = join(root, name + "-remove-preset.json");
    await writeFile(patch, JSON.stringify({ config: {} }), { mode: 0o600, flag: "wx" });
    try {
      await json("credential-source", "update", id, "--file", patch);
      await assert.rejects(run(...prepare, "--openai-source", id), (error) => {
        assert.equal(error.stdout, "");
        assert.match(error.stderr, /ready static Source with the built-in OpenAI preset/u);
        return true;
      });
    } finally {
      await rm(patch, { force: true });
    }
  } finally {
    await json("credential-source", "delete", id);
  }
  // Even with no visible Source, the same attempted operation cannot be replayed.
  await assert.rejects(run(...enroll), (error) => {
    assert.equal(error.stdout, "");
    assert.match(error.stderr, /receipt already exists/u);
    return true;
  });
  assert.deepEqual(await inventory(), before);
}
