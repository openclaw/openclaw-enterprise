import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { constants, open, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

// The PTY hosts only occ. Generate the disposable value after the no-echo
// prompt appears. Never return its bytes or a raw transcript to the test runner.
const terminalProof = String.raw`
import hashlib, json, os, pty, re, secrets, select, signal, subprocess, sys, termios, time

mode = sys.argv[1]
master, slave = pty.openpty()
original = termios.tcgetattr(slave)
pipe = mode in ("enroll-pipe", "reuse-pipe")
if pipe:
    reader, writer = os.pipe()
    os.close(reader)  # No reader exists even before the CLI starts.
child = subprocess.Popen(sys.argv[2:], stdin=slave, stderr=slave, stdout=writer if pipe else subprocess.PIPE)
if pipe:
    os.close(writer)
transcript = bytearray()
def receive(timeout):
    if not select.select([master], [], [], timeout)[0]:
        return False
    transcript.extend(os.read(master, 8192))
    if len(transcript) > 65536:
        raise RuntimeError("unexpected terminal output")
    return True

try:
    if mode == "reuse-pipe":
        child.wait(timeout=150)
        while receive(0):
            pass
        if child.returncode not in (1, -signal.SIGPIPE) or any(marker in transcript.lower() for marker in
                (b"created source", b"do not repeat enrollment", b"keep the enrollment receipt")):
            raise RuntimeError("read-only Source check reported creation")
        sys.exit(0)
    if mode == "enroll-pipe":
        mode = "enroll"
    deadline = time.monotonic() + 150
    while b"to cancel: " not in transcript:
        if child.poll() is not None or time.monotonic() >= deadline:
            raise RuntimeError("credential prompt did not appear")
        receive(0.1)
    if b"TokenService" not in transcript or b"No archive credential is sent" not in transcript:
        raise RuntimeError("missing consent notice")
    if termios.tcgetattr(slave)[3] & (termios.ECHO | termios.ECHONL | termios.ICANON):
        raise RuntimeError("credential prompt is not hidden")
    confirmation = b""
    if mode in ("enroll", "decline-confirmation", "interrupt-confirmation"):
        if b"The key is not sent until you type the one-time confirmation." not in transcript:
            raise RuntimeError("two-step enrollment is required")
    key = b""
    refusal = b""
    if mode == "sigterm":
        child.send_signal(signal.SIGTERM)
    else:
        if mode in ("enroll", "tab", "decline-confirmation", "interrupt-confirmation"):
            key = b" sk-proj-" + secrets.token_hex(24).encode() + " +/=é ".encode()
            if mode == "tab":
                key = key[:16] + b"\t" + key[16:]
        elif mode == "interrupt":
            key = b"\x03"
        os.write(master, key if mode == "interrupt" else key + b"\r")
        if mode in ("enroll", "decline-confirmation", "interrupt-confirmation"):
            challenge = re.compile(rb"Type (ENROLL [0-9a-f]{16}) to confirm: ")
            while not (shown := challenge.search(transcript)):
                if child.poll() is not None or time.monotonic() >= deadline:
                    raise RuntimeError("separate confirmation was not offered")
                receive(0.1)
            if termios.tcgetattr(slave)[3] & (termios.ECHO | termios.ECHONL | termios.ICANON):
                raise RuntimeError("confirmation is not hidden")
            if os.path.lexists(sys.argv[sys.argv.index("--enrollment-receipt") + 1]):
                raise RuntimeError("enrollment receipt exists before confirmation")
            confirmation = shown.group(1)
            if mode == "enroll":
                os.write(master, confirmation + b"\r")
            elif mode == "interrupt-confirmation":
                os.write(master, b"\x03")
            else:
                # Keep the length valid so the comparison, not the byte limit, must refuse.
                refusal = confirmation[:-1] + (b"1" if confirmation.endswith(b"0") else b"0")
                os.write(master, refusal + b"\r")
    try:
        stdout, _ = child.communicate(timeout=3 if mode == "sigterm" else 60)
    except subprocess.TimeoutExpired:
        if mode == "sigterm":
            sys.exit(3)
        raise
    stdout = stdout or b""
    # The same slave stays open: closing stdin must not be what unblocks the CLI.
    if termios.tcgetattr(slave) != original:
        raise RuntimeError("credential prompt did not restore terminal settings")
    while receive(0):
        pass
    if (b"sk-proj-" in transcript or b"sk-proj-" in stdout or
        (len(key) > 1 and (key in transcript or key in stdout)) or
        (refusal and (refusal in transcript or refusal in stdout))):
        raise RuntimeError("unsafe credential output")
    if confirmation and (transcript.count(confirmation) != 1 or confirmation in stdout):
        raise RuntimeError("unexpected confirmation output")
    if pipe:
        if child.returncode == -signal.SIGPIPE:
            sys.exit(5)
        diagnostic = transcript.split(b"to confirm: ", 1)[-1]
        match = re.search(rb"OCC created Source (cs_[0-9a-f-]+)\b", diagnostic)
        if child.returncode != 1 or not match or any(marker not in diagnostic.lower() for marker in
                (b"stdout", b"keep the enrollment receipt", b"do not repeat enrollment")):
            raise RuntimeError("missing confirmed Source recovery")
        private_args = [sys.argv[sys.argv.index(flag) + 1] for flag in ("--archive", "--url", "--enrollment-receipt")]
        if any(os.fsencode(value) in diagnostic for value in [*private_args, os.environ["OCC_SERVICE_KEY_FILE"]]) or any(
                marker in diagnostic.lower() for marker in (b"/dev/stdout", b"broken pipe", b"bad file descriptor")):
            raise RuntimeError("unsafe Source recovery output")
        print(json.dumps({"id": match[1].decode("ascii")}))
    elif mode == "enroll":
        if child.returncode != 0:
            raise RuntimeError("credential enrollment failed")
        print(json.dumps({"report": json.loads(stdout), "digest": hashlib.sha256(key).hexdigest()}))
    elif mode == "tab" and child.returncode == 0 and json.loads(stdout).get("created") is True:
        # Distinguish a real registration on an unfixed CLI from fixture failure.
        sys.exit(4)
    elif (child.returncode == 0 or stdout or b"no credential sent" not in transcript or
          b"OCC created Source" in transcript or b"keep the enrollment receipt" in transcript.lower()):
        raise RuntimeError("cancellation did not refuse enrollment")
finally:
    if child.poll() is None:
        child.kill()
    child.wait()
    os.close(master)
    os.close(slave)
`;

// Forward the one enrollment to the real OCC. Hash only the synthetic field
// on its way in; never read a stored secret or log a body, header, or digest.
async function observeEnrollment(origin, namespaceId, name, enroll) {
  const collection = "/namespaces/" + namespaceId;
  const sources = collection + "/credential-sources";
  // The fixture selects every upstream URL before the server accepts requests.
  // A client can select a route, never supply an upstream host or path.
  const routes = ["/installation", collection, sources, collection + "/connection-templates"].map(
    (path) => new URL(path, origin),
  );
  let submitted = false;
  let observed;
  const server = createServer(async (req, res) => {
    const endpoint = routes.find((route) => route.pathname === req.url);
    const post = req.method === "POST" && req.url === sources && !submitted;
    if (!endpoint || (!post && req.method !== "GET")) {
      res.writeHead(403).end();
      return;
    }
    try {
      let body;
      if (post) {
        submitted = true;
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) {
            throw new Error();
          }
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
        const input = JSON.parse(body.toString("utf8"));
        if (input.type !== "static" || input.name !== name || typeof input.secret !== "string") {
          throw new Error();
        }
        observed = createHash("sha256").update(input.secret).digest("hex");
      }
      const target = request(
        endpoint,
        {
          method: post ? "POST" : "GET",
          headers: { ...req.headers, host: endpoint.host },
        },
        (upstream) => {
          res.writeHead(upstream.statusCode, upstream.headers);
          upstream.pipe(res);
        },
      );
      target.on("error", () => res.destroy());
      if (post) {
        target.end(body);
      } else {
        req.pipe(target);
      }
    } catch {
      res.destroy();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "http://127.0.0.1:" + server.address().port;
    const { stdout } = await enroll(url);
    const { report, digest } = JSON.parse(stdout);
    return { report, url, unchanged: typeof observed === "string" && observed === digest };
  } finally {
    const closed = once(server, "close");
    server.close();
    server.closeAllConnections();
    await closed;
  }
}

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

function sourceFixture({
  occ,
  root,
  archive,
  namespaceId,
  url,
  keyPath,
  verifierPath = process.env.PATH,
  relativeTmpdir,
}) {
  // This proof creates disposable IAM and Source records only on the k3d port-forward.
  assert.equal(new URL(url).hostname, "127.0.0.1");
  assert.equal(new URL(url).origin, url);
  const cwd = relativeTmpdir ? root : undefined;
  const env = {
    PATH: verifierPath,
    OCC_SERVICE_KEY_FILE: keyPath,
    ...(relativeTmpdir && { TMPDIR: relativeTmpdir }),
  };
  const target = ["--namespace", namespaceId, "--url", url, "--output", "json"];
  const run = (...args) => execute(occ, [...target, ...args], { cwd, env });
  const json = async (...args) => JSON.parse((await run(...args)).stdout);
  const prepare = ["agent", "import", "--archive", archive];
  const name = `gateway-model-${randomUUID()}`;
  const receiptName = name + ".jsonl";
  const receipt = join(root, receiptName);
  const enroll = [...prepare, "--enroll-openai", name, "--enrollment-receipt", receipt];
  const terminal = async (mode, origin = url, args = enroll) => {
    let exitCode;
    try {
      return await execute(
        "python3",
        [
          "-c",
          terminalProof,
          mode,
          occ,
          "--namespace",
          namespaceId,
          "--url",
          origin,
          "--output",
          "json",
          ...args,
        ],
        {
          cwd,
          env,
        },
      );
    } catch (error) {
      // Preserve only the fixed outcome. execFile errors also hold private streams and argv.
      exitCode = error.code;
    }
    if (mode === "enroll-pipe" && exitCode === 5) {
      throw new Error("SOURCE_STDOUT_SIGPIPE_TERMINATION");
    }
    if (mode === "tab" && exitCode === 4) {
      // Clean up only this invocation's confirmed synthetic Source.
      const events = (await readEnrollmentReceipt(receipt))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      const id = events[1]?.credentialSourceId;
      assert.ok(
        events[0]?.name === name &&
          events[1]?.event === "confirmed" &&
          typeof id === "string" &&
          /^cs_[a-f0-9-]+$/u.test(id),
      );
      const record = await json("credential-source", "get", id);
      assert.ok(
        record.namespaceId === namespaceId && record.name === name && record.state === "ready",
      );
      await json("credential-source", "delete", id);
      throw new Error("Embedded tab unexpectedly produced a confirmed Credential Source");
    }
    throw new Error(
      mode === "sigterm" && exitCode === 3
        ? "Idle SIGTERM did not release the hidden prompt within three seconds"
        : "Gateway Source terminal check failed: " + mode,
    );
  };
  return { cwd, env, target, run, json, prepare, name, receiptName, receipt, enroll, terminal };
}

// Run independently with the same private stock backup and loopback OCC as the
// registered enrollment case. A failed report does not undo the real creation.
export async function verifyGatewayImportSourceOutput(options) {
  const { namespaceId, url } = options;
  const { json, prepare, name, receipt, terminal } = sourceFixture(options);
  const result = await terminal("enroll-pipe").then(
    ({ stdout }) => ({ stdout }),
    (error) => ({ error }),
  );

  // Recover our Source from the confirmed private receipt even on a CLI killed
  // by SIGPIPE. Never delete by name alone or trust an ID printed on stderr.
  let ledger;
  let events;
  try {
    ledger = await readEnrollmentReceipt(receipt);
    events = ledger
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
  } catch {
    throw new Error("No readable private enrollment receipt for Source reconciliation");
  }
  const [attempt, confirmed] = events;
  const id = confirmed?.credentialSourceId;
  assert.ok(
    attempt?.event === "attempt" &&
      attempt.origin === url &&
      attempt.namespaceId === namespaceId &&
      attempt.name === name &&
      confirmed?.event === "confirmed" &&
      typeof id === "string" &&
      /^cs_[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(id),
    "No confirmed run-owned Source in the enrollment receipt",
  );
  const checked = async (...args) => {
    try {
      return await json(...args);
    } catch {
      throw new Error("Could not reconcile the run-owned Source");
    }
  };
  const record = await checked("credential-source", "get", id);
  assert.ok(record.id === id && record.name === name && record.namespaceId === namespaceId);
  try {
    if (result.error) {
      throw result.error;
    }
    assert.ok(JSON.parse(result.stdout).id === id, "Source recovery ID differs from receipt");
    assert.ok(!ledger.includes("sk-proj-") && events.length === 2);
    assert.ok(
      record.state === "ready" &&
        record.type === "static" &&
        record.config?.provider_preset === "openai",
    );
    const reuse = [...prepare, "--openai-source", id];
    const report = await checked(...reuse);
    assert.ok(report.credentialSourceId === id && report.created === false);
    await terminal("reuse-pipe", url, reuse);
  } finally {
    await checked("credential-source", "delete", id);
    assert.ok(!(await checked("credential-source", "list")).some((source) => source.id === id));
  }
}

export async function verifyGatewayImportSource(options) {
  const { occ, root, namespaceId, url } = options;
  const { cwd, env, target, run, json, prepare, name, receiptName, receipt, enroll, terminal } =
    sourceFixture(options);
  const inventory = () =>
    Promise.all(
      ["agent", "credential-source"].map(async (resource) =>
        (await json(resource, "list")).map(({ id }) => id).sort(),
      ),
    );
  const before = await inventory();

  // Reject invalid names before reaching even the terminal prerequisite.
  // ECMAScript also treats a boundary byte order mark as whitespace.
  for (const invalid of ["one\u2028two", "one\u2029two", "\uFEFFname", "name\uFEFF"]) {
    await assert.rejects(
      run(...prepare, "--enroll-openai", invalid, "--enrollment-receipt", receipt),
      (error) => {
        assert.equal(error.stdout, "");
        assert.match(error.stderr, /--enroll-openai needs a Source name/u);
        assert.ok(!error.stderr.includes(invalid));
        return true;
      },
    );
  }
  assert.equal((await readdir(root)).includes(receiptName), false);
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
  await terminal("tab");
  assert.equal((await readdir(root)).includes(receiptName), false);
  assert.deepEqual(await inventory(), before);
  await terminal("interrupt");
  await terminal("cancel");
  await terminal("sigterm");
  assert.equal((await readdir(root)).includes(receiptName), false);
  assert.deepEqual(await inventory(), before);
  for (const mode of ["decline-confirmation", "interrupt-confirmation"]) {
    await terminal(mode);
    assert.equal((await readdir(root)).includes(receiptName), false);
    assert.deepEqual(await inventory(), before);
  }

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
        execute(occ, [...target, ...enroll], {
          cwd,
          env: { ...env, OCC_SERVICE_KEY_FILE: deniedFile },
        }),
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

  const observed = await observeEnrollment(url, namespaceId, name, (origin) =>
    terminal("enroll", origin),
  );
  const { report } = observed;
  const id = report.credentialSourceId;
  assert.match(id, /^cs_[a-f0-9-]+$/u);
  try {
    assert.ok(
      observed.unchanged,
      "The successful registration must receive the complete entered value",
    );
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
        { event: "attempt", origin: observed.url, namespaceId, name, provider: "openai" },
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
    // A new receipt cannot turn a readable same-name Source into another registration.
    const duplicateName = name + "-duplicate.jsonl";
    await assert.rejects(
      run(...prepare, "--enroll-openai", name, "--enrollment-receipt", join(root, duplicateName)),
      (error) => {
        assert.equal(error.stdout, "");
        assert.match(error.stderr, /a readable Source already has this name/u);
        return true;
      },
    );
    assert.equal((await readdir(root)).includes(duplicateName), false);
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
  await verifyGatewayImportSourceOutput(options);
}
