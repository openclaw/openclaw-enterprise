import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request } from "node:http";
import { constants, open, readFile, readdir, rm, writeFile } from "node:fs/promises";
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
child = subprocess.Popen(sys.argv[2:], stdin=slave, stderr=slave, stdout=subprocess.PIPE)
transcript = bytearray()
def receive(timeout):
    if not select.select([master], [], [], timeout)[0]:
        return False
    transcript.extend(os.read(master, 8192))
    if len(transcript) > 65536:
        raise RuntimeError("unexpected terminal output")
    return True

try:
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
    if mode == "enroll":
        if child.returncode != 0:
            raise RuntimeError("credential enrollment failed")
        print(json.dumps({"report": json.loads(stdout), "digest": hashlib.sha256(key).hexdigest()}))
    elif mode == "tab" and child.returncode == 0 and json.loads(stdout).get("created") is True:
        # Distinguish a real registration on an unfixed CLI from fixture failure.
        sys.exit(4)
    elif child.returncode == 0 or stdout or b"no credential sent" not in transcript:
        raise RuntimeError("cancellation did not refuse enrollment")
finally:
    if child.poll() is None:
        child.kill()
    child.wait()
    os.close(master)
    os.close(slave)
`;

// The preview observer accepts only the fixture's exact POST. It sends headers
// to stock OCC, never the backup, and relays OCC's own informational/final replies.
const stockPreviewRefusal = String.raw`
import http.client, os, pty, re, select, socket, subprocess, sys, termios, time
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from io import BytesIO

digest, occ, *args = sys.argv[1:]
def value(flag):
    return args[args.index(flag) + 1]

# Resolve both the upstream and the request target before binding a listener.
# No incoming URI or Host header supplies either destination.
origin = re.fullmatch(r"http://127[.]0[.]0[.]1:([0-9]+)", value("--url"))
port = int(origin.group(1))
namespace = value("--namespace")
if not re.fullmatch(r"ns_[0-9a-f-]+", namespace):
    sys.exit(23)
path = "/namespaces/" + namespace + "/agents/import-preview"
post = b"POST " + path.encode("ascii") + b" HTTP/1.1\r\n"
size = os.stat(value("--archive")).st_size

def listener():
    server = socket.socket()
    server.bind(("127.0.0.1", 0))
    server.listen()
    server.settimeout(30)
    return server

def preview_request_headers(headers):
    # Do not strip an encoding declaration and certify a different request.
    if "Content-Encoding" in headers or "Transfer-Encoding" in headers:
        raise ValueError()
    fields = {}
    for name in ("x-api-key", "x-occ-import-metadata", "Expect", "Content-Length", "Content-Type"):
        values = headers.get_all(name, [])
        if len(values) != 1:
            raise ValueError()
        fields[name] = values[0]
    if (fields["Expect"].lower() != "100-continue" or fields["Content-Length"] != str(size)
        or fields["Content-Type"] != "application/gzip"):
        raise ValueError()
    fields["Connection"] = "close"
    return fields

def relay(client, headers):
    fields = preview_request_headers(headers)
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=30)) as upstream:
        upstream.request("POST", path, headers=fields)
        with upstream.sock.makefile("rb") as peer:
            # Forward an actual automatic 100, not a locally generated one.
            # This refusal-only fixture must never transmit a staging grant.
            continued = False
            while True:
                line = peer.readline(8192)
                status = line.split(b" ", 2)[:2]
                if status not in ([b"HTTP/1.1", b"100"], [b"HTTP/1.1", b"409"]):
                    raise ValueError()
                head = bytearray(line)
                while line != b"\r\n":
                    line = peer.readline(8192)
                    if not line.endswith(b"\r\n") or len(head) + len(line) > 65536:
                        raise ValueError()
                    head.extend(line)
                if status[1] == b"100":
                    if continued:
                        sys.exit(25)
                    continued = True
                elif not continued:
                    sys.exit(25)
                client.sendall(head)
                if status[1] == b"409":
                    break
                # If OCC coalesced the 100 and 409, give an eager sender a
                # chance to act on the real 100. This poll is NOT a byte count.
                select.select([client], [], [], 1.5)
            while chunk := peer.read1(65536):
                client.sendall(chunk)

def observe(server, exchange):
    client, _ = server.accept()
    with client, client.makefile("rb") as incoming:
        client.settimeout(5)
        if incoming.readline(8192) != post:
            raise ValueError()
        headers = http.client.parse_headers(incoming)
        if exchange is not None:
            exchange(client, headers)
        # Half-close the response only. Use the SAME buffered reader through
        # peer EOF: it can already hold body bytes, or more can arrive after
        # the final response. A reset or drain timeout cannot certify zero.
        client.shutdown(socket.SHUT_WR)
        count = 0
        deadline = time.monotonic() + 5
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError()
            client.settimeout(remaining)
            chunk = incoming.read1(65536)
            if not chunk:
                return count
            count += len(chunk)

def calibrate_preview_headers():
    # Parse inert samples in memory. Accept-Encoding concerns the response, not the upload.
    base = (b"x-api-key: fixture\r\nx-occ-import-metadata: fixture\r\n"
            b"Expect: 100-continue\r\nContent-Type: application/gzip\r\n"
            + f"Content-Length: {size}\r\n".encode("ascii"))
    def check(extra):
        headers = http.client.parse_headers(BytesIO(base + extra + b"\r\n"))
        preview_request_headers(headers)

    check(b"Accept-Encoding: gzip\r\n")
    for name in (b"Content-Encoding", b"Transfer-Encoding"):
        for extra in (name + b": identity\r\n", name.lower() + b":\r\n",
                      name.upper() + b":\r\n" + name + b": identity\r\n"):
            try:
                check(extra)
            except ValueError:
                continue
            raise ValueError()

def calibrate():
    # A separate loopback producer exercises both sides of the response race.
    # There is no upstream, HTTP decision, credential, or archive in this phase.
    with listener() as server, ThreadPoolExecutor(1) as pool:
        def send():
            with socket.create_connection(server.getsockname(), timeout=5) as client:
                client.sendall(post + b"Content-Length: 2\r\n\r\n\0")
                if client.recv(1) != b"":
                    raise ValueError()
                client.sendall(b"\0")
        producer = pool.submit(send)
        count = observe(server, None)
        producer.result()
        if count != 2:
            raise ValueError()

def no_connections(server):
    # Leave the listener open through process exit: unsolicited or duplicate
    # connections stay queued. No phase reuses the preceding phase's listener.
    if select.select([server], [], [], 0)[0]:
        raise ValueError()

def review(server, approve, previous=None):
    target = "http://127.0.0.1:" + str(server.getsockname()[1])
    command = args.copy()
    command[command.index("--url") + 1] = target
    notice = (
        f'Upload the complete verified backup ({size} bytes, SHA-256 {digest}), '
        f'including any archived secrets, to "{target}", Namespace {value("--namespace")}, '
        f'name "{value("--name")}", model {value("--model")}, Source {value("--source-id")}. '
        'No Agent will be created.\r\n'
    ).encode()
    prompt = re.compile(re.escape(notice) + rb"Type (UPLOAD [0-9a-f]{16}) to transfer this backup, or press Enter to cancel: $")
    master, slave = pty.openpty()
    original = termios.tcgetattr(slave)
    proc = subprocess.Popen([occ, *command], stdin=slave, stderr=slave, stdout=subprocess.PIPE)
    seen = bytearray()
    def read(wait):
        ready = select.select([master, server], [], [], wait)[0]
        if server in ready:
            sys.exit(26)
        if master not in ready:
            return False
        seen.extend(os.read(master, 8192))
        if len(seen) > 16384:
            raise ValueError()
        return True
    try:
        deadline = time.monotonic() + 120
        while not (shown := prompt.search(seen)):
            if proc.poll() is not None or time.monotonic() >= deadline:
                sys.exit(27)
            read(0.1)
        response = shown.group(1)
        if response == previous:
            raise ValueError()
        if approve:
            # The HTTP budget must not expire while the human considers the
            # displayed evidence. Elapsed time is never consent: send only
            # this challenge, observed on this PTY, after that bound.
            try:
                proc.wait(timeout=int(value("--timeout-seconds")) + 1)
            except subprocess.TimeoutExpired:
                pass
            else:
                raise ValueError()
            no_connections(server)
            os.write(master, response + b"\r")
            if observe(server, relay) != 0:
                sys.exit(24)
            expected = b"Error: OCC refused Gateway import: unavailable (HTTP 409); ask the Installation operator to verify protected staging and restore support in the selected Drivers, then create a new preview.\n"
        else:
            # Decline after review. The right verb with the wrong code must not authorize transfer.
            wrong = response[:-1] + (b"1" if response.endswith(b"0") else b"0")
            os.write(master, wrong + b"\r")
            expected = b"Error: Gateway import canceled\n"
            # Watch the socket while the declined CLI exits, not only afterwards.
            while proc.poll() is None:
                if time.monotonic() >= deadline or select.select([server], [], [], 0.05)[0]:
                    sys.exit(22)
        stdout, _ = proc.communicate(timeout=90)
        while read(0):
            pass
        if proc.returncode != 1 or stdout:
            sys.exit(28)
        if termios.tcgetattr(slave) != original:
            sys.exit(29)
        if not seen.replace(b"\r", b"").endswith(expected):
            sys.exit(30)
        no_connections(server)
        return response
    finally:
        if proc.poll() is None:
            proc.kill()
        proc.wait()
        os.close(master)
        os.close(slave)

try:
    calibrate_preview_headers()
except Exception:
    sys.exit(31)
try:
    calibrate()
except Exception:
    sys.exit(21)
try:
    with listener() as server:
        declined = review(server, False)
except Exception:
    sys.exit(22)
try:
    with listener() as server:
        review(server, True, declined)
except Exception:
    sys.exit(23)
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

export async function verifyGatewayImportSource({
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
  const terminal = async (mode, origin = url) => {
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
          ...enroll,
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

  // Same nonexistent owner preview: the initiator's grants are checked before
  // the protected lookup. Neither refusal may prompt for, post or save an Apply.
  const absentPreview = randomUUID();
  const applyReceiptName = `apply-${randomUUID()}.json`;
  const applyReceipt = join(root, applyReceiptName);
  const absentApply = ["agent", "import", "--apply", absentPreview, "--receipt", applyReceipt];
  await assert.rejects(run(...absentApply), (error) => {
    assert.equal(error.code, 1);
    assert.equal(error.stdout, "");
    assert.match(
      error.stderr,
      /^Error: OCC refused Gateway import: expired \(HTTP 409\); .+fresh preview.+\n$/u,
    );
    return true;
  });
  assert.ok(!(await readdir(root)).includes(applyReceiptName));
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
      await assert.rejects(
        execute(occ, [...target, ...absentApply], {
          cwd,
          env: { ...env, OCC_SERVICE_KEY_FILE: deniedFile },
        }),
        (error) => {
          assert.equal(error.code, 1);
          assert.equal(error.stdout, "");
          assert.equal(
            error.stderr,
            "Error: OCC denied Gateway import preview review (HTTP 403); review Agent create access in the intended Namespace with the IAM administrator\n",
          );
          return true;
        },
      );
      assert.ok(!(await readdir(root)).includes(applyReceiptName));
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

    // Observe only the exact preview POST, with the registered Source and stock OCC.
    const filesBefore = (await readdir(root)).sort();
    const backupDigest = createHash("sha256")
      .update(await readFile(archive))
      .digest("hex");
    let terminalFailure;
    try {
      await execute(
        "python3",
        [
          "-I",
          "-c",
          stockPreviewRefusal,
          backupDigest,
          occ,
          "--timeout-seconds",
          "30",
          ...target,
          ...prepare,
          "--name",
          "stock-preview",
          "--model",
          "openai/gpt-5.1",
          "--source-id",
          id,
        ],
        { cwd, env },
      );
    } catch (error) {
      // execFile failures contain the command and private streams; keep only the phase.
      terminalFailure =
        {
          21: "transport calibration",
          22: "wrong-code preview",
          23: "consented stock refusal",
          24: "preview body observed",
          25: "stock informational response",
          26: "unexpected preview connection",
          27: "upload consent prompt",
          28: "terminal exit or stdout",
          29: "terminal restoration",
          30: "terminal refusal text",
          31: "raw upload header calibration",
        }[error.code] ?? "preview fixture";
    }
    if (terminalFailure) {
      throw new Error("Gateway preview check failed: " + terminalFailure);
    }
    assert.deepEqual((await readdir(root)).sort(), filesBefore);
    assert.equal(
      createHash("sha256")
        .update(await readFile(archive))
        .digest("hex"),
      backupDigest,
    );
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
  console.info("Wire: inert calibration counted two octets across half-close");
  console.info("Wire: canceled 0 POST; fresh 1 POST, genuine 100 and 409, 0 octets through EOF");
}
