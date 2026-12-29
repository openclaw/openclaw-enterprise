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


def verify(occ, archive, case):
    assert os.geteuid() != 0, "cleanup permission proof requires an unprivileged user"
    assert 0 < archive.stat().st_size <= 16 << 20, "use the small disposable stock backup"
    digest = hashlib.sha256(archive.read_bytes()).hexdigest()
    namespace = "ns_" + str(uuid.uuid4())
    preview = str(uuid.uuid4())
    target = {"name": "cleanup-check", "model": "openai/test", "sourceId": "cs_" + str(uuid.uuid4())}
    route = "/namespaces/" + namespace + "/agents/import-preview"
    requests = []

    class Reply(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"

        def log_message(self, *args):
            pass  # The transcript and upload are private, including on failure.

        def do_POST(self):
            self.connection.settimeout(10)
            assert self.path == route and self.headers["Content-Type"] == "application/gzip"
            assert int(self.headers["Content-Length"]) == archive.stat().st_size
            self.send_response_only(103)
            self.send_header("x-occ-import-ready", "reserved")
            self.end_headers()
            assert hashlib.sha256(self.rfile.read(archive.stat().st_size)).hexdigest() == digest
            data = {
                **target, "previewId": preview, "installationId": "ins_" + str(uuid.uuid4()),
                "namespaceId": namespace, "actorId": "fixture-actor",
                "expiresAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + 600)),
                "imageDigest": "sha256:" + "b" * 64, "archiveDigest": digest,
                "inventory": [], "inventoryDigest": hashlib.sha256(b"[]").hexdigest(),
                "report": [], "sourceReview": {
                    "version": 1, "sha256": "d" * 64, "excludedMetadata": 0,
                    "excludedRows": {"agent": 0, "shared": 0},
                },
            }
            if case == "target":
                data["name"] = "different"
            elif case == "archive":
                data["archiveDigest"] = "0" * 64
            elif case == "namespace":
                data["namespaceId"] = "ns_" + str(uuid.uuid4())
            request_id = "invalid" if case == "envelope" else "req_" + str(uuid.uuid4())
            payload = json.dumps({"data": data, "meta": {"requestId": request_id}}).encode()
            self.send_response_only(201)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(payload)))
            self.send_header("Connection", "close")
            self.end_headers()
            self.wfile.write(payload)
            requests.append(self.path)

    with ExitStack() as stack:
        root = Path(stack.enter_context(tempfile.TemporaryDirectory())).resolve()
        scratch = root / "private-scratch"
        scratch.mkdir(mode=0o700)
        key = root / "fixture-key"
        key.write_text(json.dumps({"data": {"key": uuid.uuid4().hex}}))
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
        child = stack.enter_context(subprocess.Popen(
            cmd, stdin=slave, stderr=slave, stdout=subprocess.PIPE, cwd=root, start_new_session=True,
            env={"PATH": os.environ["PATH"], "HOME": str(root), "TMPDIR": str(scratch)},
        ))
        def stop_child():
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGKILL)  # Include any verifier still preparing the copy.
                child.wait()
        stack.callback(stop_child)
        terminal = bytearray()
        deadline = time.monotonic() + 60
        while not (challenge := re.search(rb"Type (UPLOAD [0-9a-f]{16}) to [^\r\n]+: ", terminal)):
            assert time.monotonic() < deadline and child.poll() is None, "no stock-verified upload prompt"
            if select.select([master], [], [], 0.1)[0]:
                terminal += os.read(master, 8192)
                assert len(terminal) <= 65536

        # Leave the verified file readable for upload but deny unlink during real RemoveAll.
        (staged,) = scratch.glob("occ-import-*")
        if case != "clean":
            staged.chmod(0o500)
            stack.callback(staged.chmod, 0o700)
        os.write(master, (b"" if case == "cancel" else challenge[1]) + b"\r")
        if case != "cancel":
            server.handle_request()
        stdout, _ = child.communicate(timeout=15)
        while select.select([master], [], [], 0)[0]:
            terminal += os.read(master, 8192)
            assert len(terminal) <= 65536
        assert requests == ([] if case == "cancel" else [route])
        assert not select.select([server], [], [], 0)[0], "unexpected additional request"
        assert all(os.fsencode(p) not in terminal + stdout for p in (root, archive)), "private path disclosed"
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


if __name__ == "__main__":
    if not __debug__:
        sys.exit("run the cleanup contract with Python assertions enabled")
    cases = ("clean", "json", "table", "yaml", "target", "archive", "namespace", "envelope", "cancel")
    for selected in sys.argv[3:] or cases:
        assert selected in cases
        verify(os.path.abspath(sys.argv[1]), Path(sys.argv[2]).resolve(), selected)
        print(selected + ": PASS (client cleanup contract)")
