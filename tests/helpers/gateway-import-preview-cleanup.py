"""CLI contract only: a loopback wire reply, not OCC admission or Compute staging."""

import hashlib
import json
import os
import pty
import re
import select
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import uuid
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


name_conflict = "An Agent with this name already exists in this Namespace. Choose a different name."
upload_limit = {"code": "PAYLOAD_TOO_LARGE", "message": "The request body exceeds the permitted size."}
apply_cases = ("include-activate", "include-decline", "include-decline-apply", "include-file-digest",
               "include-archive-digest", "include-file-size", "include-json5", "include-layout",
               "apply-name-conflict", "apply-upload-limit")


# A single captured archive can be reused with two CLI binaries. Keep fixture
# expectations independent of the CLI and of the peer's response.
member_cases = {"member-upload": "clean", "member-activate": "include-activate",
                "member-wrong-archive": "include-archive-digest", "member-wrong-file": "include-file-digest",
                "member-decline": "include-decline", "member-offline": "offline",
                "member-cancel-upload": "decline-upload", "member-unsafe-option": "ineligible-option"}
large_member_cases = {"member-large-upload": "clean", "member-large-activate": "include-activate",
                      "member-large-offline": "offline"}
long_member_cases = {"member-long-upload": "clean", "member-long-activate": "include-activate",
                     "member-long-decline": "include-decline", "member-long-wrong-archive": "include-archive-digest",
                     "member-long-wrong-file": "include-file-digest", "member-long-offline": "offline"}
member_instruction = b"Use the captured instructions for this review."
omitted_members = {"notes/café.txt": b"Private note omitted from review.",
                   "notes/équipe/plan.txt": b"Private plan omitted from review."}
# Five 220-byte directories. The relative name is exactly 1,024 code points.
long_member_dirs = ["a" * 220] * 4 + ["🦊" * 55]
long_member_path = "/".join([*long_member_dirs, "é" * 80 + ".txt"])
long_omitted_members = {**omitted_members, long_member_path: b"Private long-path note omitted from review."}
path_limit_refusal = (b"Error: OpenClaw could not verify the backup: local archive check failed: "
                      b"backup exceeds workspace review entry or path limits")
# Genuine 1.1 MiB file in the stock archive, not a forged size in the inventory.
large_omitted_members = {"notes/café.txt": b"Omitted large note.".ljust(1_153_434, b"~")}
budget_refusal = (b"Error: OpenClaw could not verify the backup: local archive check failed: "
                  b"workspace exceeds 1024 entries, 1 MiB per file or 16 MiB in total")
index_refusal = (b"Error: OpenClaw could not verify the backup: local archive check failed: "
                 b"workspace review refuses unsupported, duplicate or conflicting archive paths and entry types")


# Each component fits a POSIX filename. The complete NFC path is 1,024 code
# points, but exceeds 1,024 UTF-16 units as well as 1,024 UTF-8 bytes.
limit_path = "/".join(["é🦊" * 31 + "x"] * 16) + "z"
path_cases = {
    "preview-path-nfc-limit": limit_path,
    # NFC, unlike Stream-Safe Text Format, permits these marks without a joiner.
    "preview-path-long-nfc-segment": "excluded/q" + "\u0305" * 31,
    "preview-path-over-limit": limit_path + "x",
    "preview-path-not-nfc": "excluded/cafe\u0301",
    "preview-path-unordered-marks": "excluded/q" + "\u0305" * 31 + "\u0323",
    "preview-path-traversal": "excluded/../other",
    "preview-path-format-control": "excluded/one\u202etwo",
}


# Each named case can exercise the same shipping command on two CLI versions.
work_cases = {
    f"{action}-stdout-{sink}-{fmt}": (action, sink, fmt, "matched")
    for action in ("apply", "resume")
    for sink in ("ok", "ebadf", "pipe")
    for fmt in ("json", "table", "yaml")
}
work_cases.update({
    f"{action}-reply-{reply}": (action, "ok", "json", reply)
    for action in ("apply", "resume")
    for reply in ("malformed", "mismatched", "failed", "lost", "wrong-status")
})


def stdout_sink(stack, sink):
    if sink == "ebadf":
        # fd 1 exists, but writing to its read-only descriptor fails on Linux and macOS.
        return stack.enter_context(open(os.devnull, "rb", buffering=0))
    if sink == "pipe":
        reader, writer = os.pipe()
        os.close(reader)
        return stack.enter_context(os.fdopen(writer, "wb", buffering=0))
    assert sink == "ok"
    return subprocess.PIPE


def start_cli(stack, cmd, root, scratch, stdin, stderr, stdout):
    child = stack.enter_context(subprocess.Popen(
        cmd, stdin=stdin, stderr=stderr, stdout=stdout, cwd=root, start_new_session=True,
        env={"PATH": os.environ["PATH"], "HOME": str(root), "TMPDIR": str(scratch)},
    ))
    def stop_child():
        if child.poll() is None:
            os.killpg(child.pid, signal.SIGKILL)  # Include any verifier still preparing the copy.
            child.wait()
    stack.callback(stop_child)
    return child


def assert_work_output(stdout, fmt, request, work, state):
    if fmt == "json":
        assert json.loads(stdout) == {"requestId": request, "workId": work, "status": state}
    elif fmt == "yaml":
        assert set(stdout.splitlines()) == {("requestId: " + request).encode(),
                                          ("workId: " + work).encode(), ("status: " + state).encode()}
    else:
        header, row = stdout.splitlines()
        assert header.split() == [b"REQUEST", b"WORK", b"STATUS"]
        assert row.split() == [s.encode() for s in (request, work, state)]


def assert_work_result(rc, stdout, diagnostic, *, sink, fmt, reply, request, work, state, route):
    if reply == "matched" and sink == "ok":
        assert rc == 0 and b"Error:" not in diagnostic
        assert_work_output(stdout, fmt, request, work, state)
        return

    # Distinguish signal death from a normal exit that lost the validated route.
    assert rc != -signal.SIGPIPE, "WORK_STDOUT_SIGPIPE_TERMINATION"
    assert rc == 1 and not stdout, "WORK_EXPECTED_CLI_ERROR"
    if reply == "matched":
        if sink == "ebadf" and route not in diagnostic and b"bad file descriptor" in diagnostic.lower():
            raise AssertionError("WORK_STDOUT_EBADF_WITHOUT_ROUTE")
        assert route in diagnostic, "WORK_STDOUT_CONFIRMED_ROUTE_MISSING"
        assert work.encode() in diagnostic and b"stdout" in diagnostic, "WORK_STDOUT_CONFIRMED_ID_MISSING"
        assert b"keep the original receipt" in diagnostic and b"initiating actor" in diagnostic
        assert b"original OCC origin" in diagnostic and b"--resume" not in diagnostic
    elif reply == "failed":
        assert route in diagnostic and b"provisioning failed" in diagnostic
        assert b"replay does not restart failed work" in diagnostic and b"stdout" not in diagnostic
    else:
        assert work.encode() not in diagnostic and b"GET /" not in diagnostic
        if reply in ("lost", "wrong-status"):
            assert b"provisioning outcome not confirmed" in diagnostic and b"--resume" in diagnostic
        else:
            assert b"no matching provisioning handle" in diagnostic and b"resume the same receipt" in diagnostic
    assert not any(raw in diagnostic.lower() for raw in
                   (b"/dev/stdout", os.fsencode(os.devnull), b"bad file descriptor", b"broken pipe", b"http://", b"https://"))


def create_member_archive(root, *, large=False, long=False):
    """Create once in a caller-owned private directory; never rewrite the stock tar."""
    archive = root / ("large-members.tar.gz" if large else "members.tar.gz")
    omissions = large_omitted_members if large else omitted_members
    if long:
        assert not large
        archive = root / "long-members.tar.gz"
        omissions = long_omitted_members
    files = {"AGENTS.md": member_instruction, **omissions}
    assert root.is_dir() and not archive.exists()
    def stock(home, *args):
        return subprocess.run(["openclaw", *args], cwd=home,
                              env={"PATH": os.environ["PATH"], "HOME": str(home), "OPENCLAW_HOME": str(home)},
                              stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=True, timeout=90).stdout

    with tempfile.TemporaryDirectory(dir=root) as tmp:
        home = Path(tmp)
        if long:
            # Put the fourth ASCII directory above the old full-name byte cap
            # independently of the caller's temporary directory.
            home = home / ("p" * 160)
            home.mkdir(mode=0o700)
        stock(home, "setup", "--baseline")
        workspace = home / ".openclaw" / "workspace"
        if workspace.exists():
            shutil.rmtree(workspace)
        for name, content in files.items():
            dest = workspace / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(content)
        stock(home, "backup", "create", "--verify", "--output", archive)
    # The original state is gone. Check the archive independently, then confirm
    # that its regular workspace members really contain the two kinds of data.
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        report = json.loads(stock(Path(tmp), "backup", "verify", archive, "--json"))
        assert report["ok"] is True and report["sqliteInventoryVerified"] is True and report["symlinkCount"] == 0
    with tarfile.open(archive, "r:gz") as capture:
        manifest, = (m for m in capture if m.name.count("/") == 1 and m.name.endswith("/manifest.json"))
        spec = json.load(capture.extractfile(manifest))
        ws, = spec["paths"]["workspaceDirs"]
        prefix = spec["archiveRoot"] + "/payload/posix" + ws + "/"
        if long:
            ancestor = prefix + "/".join(long_member_dirs[:4])
            assert ancestor.isascii() and len(ancestor) > 1024 and capture.getmember(ancestor).isdir()
            assert len(long_member_path) == 1024 and len((prefix + long_member_path).encode()) > 1024
        for name, content in files.items():
            member = capture.getmember(prefix + name)
            assert member.isfile() and capture.extractfile(member).read() == content
            if large and name in large_omitted_members:
                assert member.size > 1 << 20
    return archive


def stock_instructions(root, cases):
    """Capture only disposable stock state; the CLI cannot consult the source after capture."""
    home = root / "stock-home"
    home.mkdir(mode=0o700)
    def stock(*args):
        subprocess.run(["openclaw", *args], cwd=home,
                       env={"PATH": os.environ["PATH"], "HOME": str(home), "OPENCLAW_HOME": str(home)},
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True, timeout=90)

    stock("setup", "--baseline")
    state = home / ".openclaw"
    config = state / "openclaw.json"
    leaf = state / "captured-settings.json"
    leaf.write_bytes(config.read_bytes())
    config.write_text(json.dumps({"$include": leaf.name}))
    instruction = ("Archive-only instruction " + uuid.uuid4().hex).encode()
    (state / "workspace").mkdir(mode=0o700, exist_ok=True)
    (state / "workspace" / "AGENTS.md").write_bytes(instruction)
    stock("config", "validate")
    archive = root / "instructions.tar.gz"
    stock("backup", "create", "--verify", "--output", archive)
    captures = {}
    if "include-layout" in cases:
        # Stock accepts a shell-env timeout alone, but import requires explicitly
        # disabled shell loading. This rule must also hold inside a fragment.
        settings = json.loads(leaf.read_bytes())
        settings.setdefault("env", {})["shellEnv"] = {"timeoutMs": 251}
        leaf.write_text(json.dumps(settings))
        stock("config", "validate")
        captures["include-layout"] = root / "layout.tar.gz"
        stock("backup", "create", "--verify", "--output", captures["include-layout"])
    if "include-json5" in cases:
        captures["include-json5"] = root / "unsupported.tar.gz"
        leaf.write_bytes(b"// Valid for stock; not strict archived JSON.\n" + leaf.read_bytes())
        stock("backup", "create", "--verify", "--output", captures["include-json5"])
    config.unlink()
    leaf.unlink()
    (state / "workspace" / "AGENTS.md").unlink()
    return archive, captures, instruction


def verify(occ, archive, case, instruction=None):
    large = case in large_member_cases
    omissions = large_omitted_members if large else omitted_members
    long = case in long_member_cases
    if long:
        omissions = long_omitted_members
    member_case = large or long or case in member_cases
    if member_case:
        case = (member_cases | large_member_cases | long_member_cases)[case]
        instruction = member_instruction
    assert os.geteuid() != 0, "cleanup permission proof requires an unprivileged user"
    assert 0 < archive.stat().st_size <= 16 << 20, "use the small disposable stock backup"
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    namespace = "ns_" + str(uuid.uuid4())
    preview = str(uuid.uuid4())
    target = {"name": "cleanup-check", "model": "openai/test", "sourceId": "cs_" + str(uuid.uuid4())}
    route = "/namespaces/" + namespace + "/agents/import-preview"
    requests = []
    action, sink, fmt, work_reply = work_cases.get(case, (None, "ok", "json", "matched"))
    applying = case in apply_cases or action is not None or case == "ineligible-option"
    work = "agent-provisioning:" + uuid.uuid4().hex
    provision = "/namespaces/" + namespace + "/agents/provision"
    posts = []

    def private_receipt():
        info = receipt.lstat()
        assert stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o400
        return info.st_dev, info.st_ino, receipt.read_bytes()

    inventory = []
    activation = case.startswith("include-")
    if activation or member_case:
        file_digest = hashlib.sha256(instruction).hexdigest()
        inventory = [{"path": "AGENTS.md", "size": len(instruction) + (case == "include-file-size"),
                      "sha256": "0" * 64 if case == "include-file-digest" else file_digest,
                      "options": [{"action": "omit", "optionId": "skip"},
                                  {"action": "activate", "destination": "AGENTS.md", "optionId": "enable"}]}]
    option_ids = ["enable"] if activation else []
    if member_case:
        for i, (name, data) in enumerate(omissions.items()):
            omit_id = f"omit-{i}"
            inventory.append({"path": name, "size": len(data), "sha256": hashlib.sha256(data).hexdigest(),
                              "options": [{"action": "omit", "optionId": omit_id}]})
            option_ids.append(omit_id)
        if case == "ineligible-option":
            inventory[1]["options"].append({"action": "activate", "destination": inventory[1]["path"], "optionId": "invalid"})
    if case in path_cases:
        inventory = [{"path": path_cases[case], "size": 0, "sha256": hashlib.sha256(b"").hexdigest(),
                      "options": [{"action": "omit", "optionId": "skip"}]}]
    # OCC hashes canonical JSON with original UTF-8 strings, not ASCII escape sequences.
    inventory_digest = hashlib.sha256(json.dumps(inventory, ensure_ascii=False, sort_keys=True,
                                                  separators=(",", ":")).encode()).hexdigest()

    class Reply(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass  # The transcript and upload are private, including on failure.

        def reply(self, status, body):
            body["meta"] = {"requestId": "invalid" if case == "envelope" else "req_" + str(uuid.uuid4())}
            payload = json.dumps(body).encode()
            self.send_response_only(status)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Connection", "close")
            if action and self.command == "POST":
                self.send_header("Location", "https://example.test/private-status-marker")
            self.end_headers()
            self.wfile.write(payload)
            requests.append(self.path)

        def do_GET(self):
            assert applying and self.path == route + "/" + preview
            self.reply_preview(200)

        def do_POST(self):
            if case == "preview-upload-limit":
                assert self.path == route and self.headers["Content-Type"] == "application/gzip"
                self.reply(413, {"error": upload_limit})
                return
            if case in ("preview-name-conflict", "preview-name-near-match"):
                assert self.path == route
                message = name_conflict if case == "preview-name-conflict" else name_conflict + " private-diagnostic-marker"
                self.reply(409, {"error": {"code": "RESOURCE_CONFLICT", "message": message}})
                return
            if applying:
                assert self.path == provision
                self.connection.settimeout(10)
                posted = self.rfile.read(int(self.headers["Content-Length"]))
                body = json.loads(posted)
                assert body == {"kind": "gatewayImport", "requestId": body["requestId"], "previewId": preview,
                                "inventoryDigest": inventory_digest, "optionIds": option_ids, "development": False}
                assert json.loads(receipt.read_bytes())["request"] == body
                if case == "apply-upload-limit":
                    self.reply(413, {"error": upload_limit})
                elif case == "apply-name-conflict":
                    self.reply(409, {"error": {"code": "RESOURCE_CONFLICT", "message": name_conflict}})
                else:
                    posts.append((posted, private_receipt()))
                    # Resume starts with a real confirmed Apply, not a manufactured receipt.
                    replay = action == "resume" and len(posts) == 2
                    reply = "matched" if action == "resume" and not replay else work_reply
                    if reply == "lost":
                        requests.append(self.path)
                        self.close_connection = True
                        return
                    handle = {"requestId": body["requestId"], "workId": work, "status": "running" if replay else "queued"}
                    if reply == "malformed":
                        handle["workId"] = work + "/private-status-marker"
                    elif reply == "mismatched":
                        handle["requestId"] = "req_" + str(uuid.uuid4())
                    elif reply == "failed":
                        handle.update(status="failed", error={"code": "PROVISIONING_FAILED", "message": "private-status-marker"})
                    self.reply(200 if reply == "wrong-status" else 202, {"data": {"provisioning": handle}})
                return
            self.connection.settimeout(10)
            assert self.path == route and self.headers["Content-Type"] == "application/gzip"
            assert int(self.headers["Content-Length"]) == archive.stat().st_size
            self.send_response_only(103)
            self.send_header("x-occ-import-ready", "reserved")
            self.end_headers()
            assert hashlib.sha256(self.rfile.read(archive.stat().st_size)).hexdigest() == digest
            self.reply_preview(201)

        def reply_preview(self, status):
            data = {
                **target, "previewId": preview, "installationId": "ins_" + str(uuid.uuid4()),
                "namespaceId": namespace, "actorId": "fixture-actor",
                "expiresAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 600)),
                "imageDigest": "sha256:" + "b" * 64, "archiveDigest": digest,
                "inventory": inventory, "inventoryDigest": inventory_digest,
                "report": [], "sourceReview": {
                    "version": 1, "sha256": "d" * 64, "excludedMetadata": 0,
                    "excludedRows": {"agent": 0, "shared": 0},
                },
            }
            if case == "target":
                data["name"] = "different"
            elif case in ("archive", "include-archive-digest"):
                data["archiveDigest"] = "0" * 64
            elif case == "namespace":
                data["namespaceId"] = "ns_" + str(uuid.uuid4())
            self.reply(status, {"data": data})

    with ExitStack() as stack:
        root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        scratch = root / "private-scratch"
        scratch.mkdir(mode=0o700)
        key = root / "fixture-key"
        key_material = uuid.uuid4().hex
        key.write_text(json.dumps({"data": {"key": key_material}}))
        key.chmod(0o600)
        server = stack.enter_context(HTTPServer(("127.0.0.1", 0), Reply))
        server.timeout = 10
        master, slave = pty.openpty()
        stack.callback(os.close, master)
        stack.callback(os.close, slave)
        if case in ("table", "json", "yaml"):
            fmt = case
        cmd = [occ, "--url", "http://127.0.0.1:" + str(server.server_port),
               "--namespace", namespace, "--service-key-file", key, "-o", fmt,
               "agent", "import", "--archive", archive, "--name", target["name"],
               "--model", target["model"], "--source-id", target["sourceId"]]
        receipt = root / "receipt.json"
        if case == "offline":
            cmd = cmd[:cmd.index("--archive")] + ["--review-workspace", "--archive", archive]
        if applying:
            cmd = cmd[:cmd.index("--archive")] + ["--apply", preview, "--receipt", receipt]
            if activation:
                cmd += ["--archive", archive]
        if case in ("stdout-full", "stdout-full-cleanup"):
            sink = "ebadf"
        elif case == "stdout-pipe":
            sink = "pipe"
        child = start_cli(stack, cmd, root, scratch, slave, slave, stdout_sink(stack, "ok" if action == "resume" else sink))
        terminal = bytearray()
        def drain_terminal():
            while select.select([master], [], [], 0)[0]:
                terminal.extend(os.read(master, 8192))
                assert len(terminal) <= 65536

        def assert_member_privacy(data):
            for name, content in omissions.items():
                for part in name.split("/"):
                    if not part.isascii() or (long and part in long_member_dirs):
                        assert all(spelling not in data for spelling in
                                   (part.encode(), part.encode("unicode_escape"), json.dumps(part)[1:-1].encode()))
                assert content not in data
            if large:
                assert b"Omitted large note." not in data and b"~" * 32 not in data

        def prompt(pattern, message):
            deadline = time.monotonic() + 60
            while not (match := re.search(pattern, terminal)):
                exited = child.poll() is not None
                if member_case and case in ("clean", "include-activate") and exited:
                    # Emit a discriminating red marker only for the signed parent's
                    # exact failure, after checking the request and disclosure boundary.
                    drain_terminal()
                    out, _ = child.communicate()
                    refusal = path_limit_refusal if long else budget_refusal if large else index_refusal
                    assert child.returncode == 1 and not out and terminal.splitlines()[-1:] == [refusal], message
                    assert all(raw not in terminal for raw in (os.fsencode(root), os.fsencode(archive), key_material.encode()))
                    assert b"Type UPLOAD " not in terminal and b"Type ACTIVATE " not in terminal and b"Type APPLY " not in terminal
                    assert requests == ([route + "/" + preview] if applying else [])
                    assert not posts and not receipt.exists() and not select.select([server], [], [], 0)[0]
                    assert not list(scratch.iterdir()) and member_instruction not in terminal
                    assert_member_privacy(terminal)
                    label = "ACTIVATION_GET_ONLY" if applying else "UPLOAD_NO_REQUEST"
                    boundary = "MEMBER_PATH_LIMIT_" if long else "MEMBER_BUDGET_" if large else "MEMBER_INDEX_"
                    raise AssertionError(boundary + label + ": exit=1; " + refusal.decode())
                assert time.monotonic() < deadline and not exited, message
                if select.select([master], [], [], 0.1)[0]:
                    terminal.extend(os.read(master, 8192))
                    assert len(terminal) <= 65536
            return match

        def consent(action, accept=True):
            match = prompt(rb"Type (" + action + rb" [0-9a-f]{16}) to [^\r\n]+: ",
                           "missing private " + action.decode() + " confirmation")
            os.write(master, (match[1] if accept else b"") + b"\r")

        deny_cleanup = case in ("json", "table", "yaml", "target", "archive", "namespace",
                                "envelope", "cancel", "stdout-full-cleanup")
        expected_requests = []
        if applying:
            server.handle_request()
            expected_requests.append(route + "/" + preview)
            if activation:
                prompt(rb"Choose option number \(Enter omits\): ", "no private option selection")
                os.write(master, b"2\r")
                if member_case:
                    for i in range(len(omissions)):
                        prompt(rb"(?s)File " + str(i + 2).encode() + rb": excluded file .*?Choose option number \(Enter omits\): ",
                               "missing omit-only file choice")
                        os.write(master, b"\r")
                if case in ("include-activate", "include-decline", "include-decline-apply"):
                    prompt(rb"Type ACTIVATE ", "stock include did not reach instruction confirmation")
                    assert b'  | "' + instruction + b'"' in terminal, "archived instruction not displayed"
                    assert file_digest.encode() in terminal and not receipt.exists()
                    consent(b"ACTIVATE", case != "include-decline")
            if action or case in ("include-activate", "include-decline-apply", "apply-name-conflict", "apply-upload-limit"):
                consent(b"APPLY", case != "include-decline-apply")
                end_review = len(terminal)
                if case != "include-decline-apply":
                    server.handle_request()
                    expected_requests.append(provision)
        elif case != "offline":
            prompt(rb"Type UPLOAD ", "no stock-verified upload prompt")
            (staged,) = scratch.glob("occ-import-*")
            if deny_cleanup:
                # Leave the copy readable for upload but deny unlink during real RemoveAll.
                staged.chmod(0o500)
                stack.callback(staged.chmod, 0o700)
            if member_case:
                assert not select.select([server], [], [], 0)[0], "request before upload consent"
                if large or long:
                    assert digest.encode() in terminal and not receipt.exists() and member_instruction not in terminal
            upload = case not in ("cancel", "decline-upload")
            consent(b"UPLOAD", upload)
            if upload:
                server.handle_request()
                expected_requests.append(route)
        stdout, _ = child.communicate(timeout=60)
        stdout = stdout or b""
        drain_terminal()
        assert requests == expected_requests
        assert not select.select([server], [], [], 0)[0], "unexpected additional request"
        assert all(os.fsencode(p) not in terminal + stdout for p in (root, archive)), "private path disclosed"
        assert key_material.encode() not in terminal + stdout, "fixture key disclosed"
        if member_case:
            assert_member_privacy(stdout + terminal + (receipt.read_bytes() if receipt.exists() else b""))
            if case in ("decline-upload", "ineligible-option"):
                assert child.returncode == 1 and not stdout and not receipt.exists() and not list(scratch.iterdir())
                assert b"Type ACTIVATE " not in terminal and b"Type APPLY " not in terminal
                if case == "decline-upload":
                    assert b"Gateway import canceled" in terminal
                else:
                    assert b"expired, mismatched or unsafe Gateway import preview" in terminal
                    assert b"Choose option number" not in terminal
                return
            if case == "offline":
                # Offline indexing stops at the first unsupported member in stock tar order.
                refusals = ([index_refusal], [path_limit_refusal]) if long else ([index_refusal],)
                assert child.returncode == 1 and not stdout and terminal.splitlines() in refusals
                assert not receipt.exists() and not list(scratch.iterdir())
                return
            if case == "clean":
                report = json.loads(stdout)
                assert report["archiveDigest"] == digest and report["inventoryDigest"] == inventory_digest
                assert report["workspaceFiles"] == len(inventory) and report["imported"] is False
            if case == "include-activate":
                (posted, original), = posts
                assert private_receipt() == original
                assert_work_output(stdout, fmt, json.loads(posted)["requestId"], work, "queued")
        if action:
            (posted, original), = posts
            request = json.loads(posted)["requestId"]
            diagnostic = terminal[end_review:]
            status_route = ("GET " + provision + "/" + work.replace(":", "%3A")).encode()
            if action == "resume":
                assert_work_result(child.returncode, stdout, diagnostic, sink="ok", fmt=fmt, reply="matched",
                                   request=request, work=work, state="queued", route=status_route)
                # Reuse this origin, key and file. Replay needs no interactive input or new preview.
                cmd = cmd[:cmd.index("--apply")] + ["--resume", receipt]
                child = start_cli(stack, cmd, root, scratch, subprocess.DEVNULL, subprocess.PIPE, stdout_sink(stack, sink))
                server.handle_request()
                stdout, diagnostic = child.communicate(timeout=60)
                stdout = stdout or b""
                assert requests == [*expected_requests, provision] and not select.select([server], [], [], 0)[0]
                assert posts == [(posted, original), (posted, original)], "replay changed the submitted request or receipt"
            assert private_receipt() == original, "original private receipt changed after submission"
            assert not list(scratch.iterdir())
            assert all(v not in stdout + diagnostic for v in
                       (b"private-status-marker", key_material.encode(), os.fsencode(root), os.fsencode(archive)))
            assert_work_result(child.returncode, stdout, diagnostic, sink=sink, fmt=fmt, reply=work_reply,
                               request=request, work=work, state="running" if action == "resume" else "queued", route=status_route)
            return
        if applying:
            assert not list(scratch.iterdir()) and (not activation or instruction not in stdout)
            if case == "apply-upload-limit":
                assert child.returncode == 1 and not stdout and receipt.exists()
                assert b"provisioning outcome not confirmed (HTTP 413)" in terminal and b"use --resume with the original receipt" in terminal
                assert b"configured upload limit" not in terminal
                return
            if case in ("include-activate", "apply-name-conflict"):
                assert receipt.exists() and (not activation or instruction not in receipt.read_bytes())
                if case == "include-activate":
                    assert child.returncode == 0 and json.loads(stdout)["status"] == "queued"
                else:
                    assert_name_conflict(child, terminal, stdout)
                return
            assert child.returncode == 1 and not stdout and not receipt.exists()
            if case.startswith("include-decline"):
                assert b"Gateway import canceled" in terminal
                if case == "include-decline":
                    assert b"Type APPLY " not in terminal
            else:
                reason = {"include-file-digest": b"instruction bytes do not match",
                          "include-file-size": b"instruction metadata does not match",
                          "include-layout": b"default main Agent",
                          "include-archive-digest": b"does not match the OCC archive digest",
                          "include-json5": b"strict JSON in every archived configuration file"}
                assert reason[case] in terminal and instruction not in terminal
                assert b"Type ACTIVATE " not in terminal and b"captured-settings.json" not in terminal
            return
        if case in path_cases:
            assert not list(scratch.iterdir()) and not receipt.exists()
            assert path_cases[case].encode() not in stdout + terminal, "excluded path disclosed"
            if case in ("preview-path-nfc-limit", "preview-path-long-nfc-segment"):
                assert child.returncode == 0, "PREVIEW_NFC_PATH_REFUSED: " + case
                report = json.loads(stdout)
                assert report["previewId"] == preview and report["inventoryDigest"] == inventory_digest
                assert report["workspaceFiles"] == 1 and report["imported"] is False
            else:
                assert child.returncode == 1 and not stdout and preview.encode() not in terminal
                assert b"expired, mismatched or unsafe Gateway import preview" in terminal
            return
        if case == "preview-upload-limit":
            assert child.returncode == 1 and not stdout and not receipt.exists() and not list(scratch.iterdir())
            assert terminal.splitlines()[-1:] == [
                b"Error: OCC refused Gateway import preview (HTTP 413); check the destination's configured upload limit "
                b"with the Installation operator; keep the full verified backup intact"
            ]
            return
        if case.startswith("preview-name-"):
            assert not list(scratch.iterdir()) and preview.encode() not in terminal
            if case == "preview-name-conflict":
                assert_name_conflict(child, terminal, stdout)
            else:
                assert child.returncode == 1 and not stdout and b"preview not confirmed" in terminal
                assert b"unused Agent name" not in terminal and b"private-diagnostic-marker" not in terminal
            return
        if case.startswith("stdout-"):
            assert child.returncode == 1, "stdout failure did not return a CLI error"
            assert ("GET " + route + "/" + preview).encode() in terminal, "validated preview recovery route missing after stdout failure"
            assert b"initiating identity" in terminal and b"original OCC origin" in terminal
            assert b"do not upload again" in terminal.lower()
            assert b"could not write the confirmed preview to stdout" in terminal, "missing safe stdout failure diagnostic"
            assert (b"private backup cleanup failed" in terminal) == deny_cleanup
            assert (b"local temporary directory" in terminal) == deny_cleanup
            assert ((staged / "backup.tar.gz").is_file() if deny_cleanup else not list(scratch.iterdir()))
            assert os.fsencode(os.devnull) not in terminal and b"/dev/stdout" not in terminal
            assert b"bad file descriptor" not in terminal and b"broken pipe" not in terminal
            return
        if case == "clean":
            assert child.returncode == 0 and not list(scratch.iterdir())
            assert json.loads(stdout)["previewId"] == preview
            assert b"cleanup failed" not in terminal
            return
        assert (staged / "backup.tar.gz").is_file(), "cleanup did not encounter the protected copy"
        assert child.returncode == 1 and b"private backup cleanup failed" in terminal
        if case not in ("table", "json", "yaml"):
            assert not stdout and preview.encode() not in terminal, "unconfirmed preview disclosed"
            return
        # On the old binary, all preceding checks pass, but the confirmed result is absent.
        assert preview.encode() in stdout, "validated preview ID missing after real cleanup failure"
        if fmt == "json":
            report = json.loads(stdout)
            assert report["previewId"] == preview and report["imported"] is False
        elif fmt == "yaml":
            assert re.search(rb"^previewId: " + preview.encode() + rb"$", stdout, re.M)
            assert b"imported: false" in stdout
        else:
            header, row = stdout.splitlines()
            assert header.split() == [b"PREVIEW", b"EXPIRES", b"FILES", b"IMPORTED"]
            assert row.split()[0] == preview.encode() and row.split()[-1] == b"false"
        assert ("GET " + route + "/" + preview).encode() in terminal
        assert b"do not upload again" in terminal.lower() and b"local temporary directory" in terminal


def assert_name_conflict(child, terminal, stdout):
    assert child.returncode == 1 and not stdout
    assert b"HTTP 409" in terminal and b"unused Agent name" in terminal and b"fresh preview" in terminal, "missing duplicate Agent name recovery"
    assert b"use --resume" not in terminal and b"outcome not confirmed" not in terminal


if __name__ == "__main__":
    if not __debug__:
        sys.exit("run the cleanup contract with Python assertions enabled")
    cases = ("clean", "json", "table", "yaml", "target", "archive", "namespace", "envelope", "cancel")
    cases += ("stdout-full", "stdout-full-cleanup", "stdout-pipe", "preview-name-conflict",
              "preview-name-near-match", "preview-upload-limit") + tuple(path_cases) + apply_cases + tuple(work_cases)
    if sys.argv[1:2] in (["--create-member-archive"], ["--create-large-member-archive"], ["--create-long-member-archive"]):
        assert len(sys.argv) == 3
        create_member_archive(Path(sys.argv[2]).resolve(), large=sys.argv[1] == "--create-large-member-archive",
                              long=sys.argv[1] == "--create-long-member-archive")
        sys.exit(0)
    portable_cases = cases + tuple(member_cases) + tuple(large_member_cases)
    cases = portable_cases + tuple(long_member_cases)
    # The long fixture's on-disk source path exceeds macOS PATH_MAX.
    selected = sys.argv[3:] or (portable_cases if sys.platform == "darwin" else cases)
    assert all(case in cases for case in selected)
    with tempfile.TemporaryDirectory() as tmp:
        if any(case.startswith("include-") for case in selected):
            stock_archive, captures, instruction = stock_instructions(Path(tmp).resolve(), selected)
        # Normal integration invocation creates each additional stock capture once.
        # Focused invocations supply it explicitly, so qualification can reuse the same bytes.
        if not sys.argv[3:]:
            member_archive = create_member_archive(Path(tmp).resolve())
            large_archive = create_member_archive(Path(tmp).resolve(), large=True)
            if any(case in long_member_cases for case in selected):
                long_archive = create_member_archive(Path(tmp).resolve(), long=True)
        else:
            member_archive = large_archive = long_archive = Path(sys.argv[2]).resolve()
        for case in selected:
            archive = member_archive if case in member_cases else Path(sys.argv[2]).resolve()
            if case in large_member_cases:
                archive = large_archive
            if case in long_member_cases:
                archive = long_archive
            if case.startswith("include-"):
                archive = captures.get(case, stock_archive)
            verify(os.path.abspath(sys.argv[1]), archive, case, instruction if case.startswith("include-") else None)
            print(case + ": PASS (CLI wire contract)")
