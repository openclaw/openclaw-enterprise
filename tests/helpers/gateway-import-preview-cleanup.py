"""CLI contract only: a loopback wire reply, not OCC admission or Compute staging."""

import hashlib
import json
import os
import pty
import re
import select
import signal
import subprocess
import sys
import tempfile
import time
import uuid
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path


name_conflict = "An Agent with this name already exists in this Namespace. Choose a different name."
apply_cases = ("include-activate", "include-decline", "include-decline-apply", "include-file-digest",
               "include-archive-digest", "include-file-size", "include-json5", "include-layout",
               "apply-name-conflict")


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
    assert os.geteuid() != 0, "cleanup permission proof requires an unprivileged user"
    assert 0 < archive.stat().st_size <= 16 << 20, "use the small disposable stock backup"
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    namespace = "ns_" + str(uuid.uuid4())
    preview = str(uuid.uuid4())
    target = {"name": "cleanup-check", "model": "openai/test", "sourceId": "cs_" + str(uuid.uuid4())}
    route = "/namespaces/" + namespace + "/agents/import-preview"
    requests = []
    applying = case in apply_cases
    inventory = []
    activation = case.startswith("include-")
    if activation:
        file_digest = hashlib.sha256(instruction).hexdigest()
        inventory = [{"path": "AGENTS.md", "size": len(instruction) + (case == "include-file-size"),
                      "sha256": "0" * 64 if case == "include-file-digest" else file_digest,
                      "options": [{"action": "omit", "optionId": "skip"},
                                  {"action": "activate", "destination": "AGENTS.md", "optionId": "enable"}]}]
    inventory_digest = hashlib.sha256(json.dumps(inventory, sort_keys=True, separators=(",", ":")).encode()).hexdigest()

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
            self.end_headers()
            self.wfile.write(payload)
            requests.append(self.path)

        def do_GET(self):
            assert applying and self.path == route + "/" + preview
            self.reply_preview(200)

        def do_POST(self):
            if case in ("preview-name-conflict", "preview-name-near-match"):
                assert self.path == route
                message = name_conflict if case == "preview-name-conflict" else name_conflict + " private-diagnostic-marker"
                self.reply(409, {"error": {"code": "RESOURCE_CONFLICT", "message": message}})
                return
            if applying:
                assert self.path == "/namespaces/" + namespace + "/agents/provision"
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                assert body == {"kind": "gatewayImport", "requestId": body["requestId"], "previewId": preview,
                                "inventoryDigest": inventory_digest, "optionIds": ["enable"] if activation else [], "development": False}
                assert json.loads(receipt.read_bytes())["request"] == body
                if case == "apply-name-conflict":
                    self.reply(409, {"error": {"code": "RESOURCE_CONFLICT", "message": name_conflict}})
                else:
                    self.reply(202, {"data": {"provisioning": {"requestId": body["requestId"],
                               "workId": "agent-provisioning:" + "a" * 32, "status": "queued"}}})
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
        fmt = case if case in ("table", "json", "yaml") else "json"
        cmd = [occ, "--url", "http://127.0.0.1:" + str(server.server_port),
               "--namespace", namespace, "--service-key-file", key, "-o", fmt,
               "agent", "import", "--archive", archive, "--name", target["name"],
               "--model", target["model"], "--source-id", target["sourceId"]]
        receipt = root / "receipt.json"
        if applying:
            cmd = cmd[:cmd.index("--archive")] + ["--apply", preview, "--receipt", receipt]
            if activation:
                cmd += ["--archive", archive]
        output = subprocess.PIPE
        if case in ("stdout-full", "stdout-full-cleanup"):
            output = stack.enter_context(open("/dev/full", "wb", buffering=0))
        elif case == "stdout-pipe":
            reader, writer = os.pipe()
            os.close(reader)
            output = stack.enter_context(os.fdopen(writer, "wb", buffering=0))
        child = stack.enter_context(subprocess.Popen(
            cmd, stdin=slave, stderr=slave, stdout=output, cwd=root, start_new_session=True,
            env={"PATH": os.environ["PATH"], "HOME": str(root), "TMPDIR": str(scratch)},
        ))
        def stop_child():
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGKILL)  # Include any verifier still preparing the copy.
                child.wait()
        stack.callback(stop_child)
        terminal = bytearray()
        def prompt(pattern, message):
            deadline = time.monotonic() + 60
            while not (match := re.search(pattern, terminal)):
                assert time.monotonic() < deadline and child.poll() is None, message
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
                if case in ("include-activate", "include-decline", "include-decline-apply"):
                    prompt(rb"Type ACTIVATE ", "stock include did not reach instruction confirmation")
                    assert b'  | "' + instruction + b'"' in terminal, "archived instruction not displayed"
                    assert file_digest.encode() in terminal and not receipt.exists()
                    consent(b"ACTIVATE", case != "include-decline")
            if case in ("include-activate", "include-decline-apply", "apply-name-conflict"):
                consent(b"APPLY", case != "include-decline-apply")
                if case != "include-decline-apply":
                    server.handle_request()
                    expected_requests.append("/namespaces/" + namespace + "/agents/provision")
        else:
            prompt(rb"Type UPLOAD ", "no stock-verified upload prompt")
            (staged,) = scratch.glob("occ-import-*")
            if deny_cleanup:
                # Leave the copy readable for upload but deny unlink during real RemoveAll.
                staged.chmod(0o500)
                stack.callback(staged.chmod, 0o700)
            consent(b"UPLOAD", case != "cancel")
            if case != "cancel":
                server.handle_request()
                expected_requests.append(route)
        stdout, _ = child.communicate(timeout=60)
        stdout = stdout or b""
        while select.select([master], [], [], 0)[0]:
            terminal += os.read(master, 8192)
            assert len(terminal) <= 65536
        assert requests == expected_requests
        assert not select.select([server], [], [], 0)[0], "unexpected additional request"
        assert all(os.fsencode(p) not in terminal + stdout for p in (root, archive)), "private path disclosed"
        assert key_material.encode() not in terminal + stdout, "fixture key disclosed"
        if applying:
            assert not list(scratch.iterdir()) and (not activation or instruction not in stdout)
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
            assert b"/dev/full" not in terminal and b"/dev/stdout" not in terminal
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
              "preview-name-near-match") + apply_cases
    selected = sys.argv[3:] or cases
    assert all(case in cases for case in selected)
    with tempfile.TemporaryDirectory() as tmp:
        if any(case.startswith("include-") for case in selected):
            stock_archive, captures, instruction = stock_instructions(Path(tmp).resolve(), selected)
        for case in selected:
            archive = Path(sys.argv[2]).resolve()
            if case.startswith("include-"):
                archive = captures.get(case, stock_archive)
            verify(os.path.abspath(sys.argv[1]), archive, case, instruction if case.startswith("include-") else None)
            print(case + ": PASS (CLI wire contract)")
