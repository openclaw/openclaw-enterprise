"""Observe completed writes from the dedicated Harness, including identical bytes."""

import ctypes
import json
import os
from pathlib import Path
import select
import signal
import struct
import sys
import time

successor = len(sys.argv) > 2 and sys.argv[2] == "successor"
if successor:
    # The predecessor's dispatched write may have finished or been interrupted.
    # Both are valid. No later poll may overwrite a successor's own file.
    Path(sys.argv[1]).write_bytes(b"successor")

# Each overwrite of the existing file closes one writable handle. A content
# comparison alone would miss an identical write on every five-second poll.
libc = ctypes.CDLL(None, use_errno=True)
fd = libc.inotify_init1(os.O_CLOEXEC)
close_write = 0x8
if fd < 0 or libc.inotify_add_watch(fd, os.fsencode(sys.argv[1]), close_write) < 0:
    raise OSError(ctypes.get_errno(), "Cannot observe the Harness workspace file")


def wrote(timeout):
    if not select.select([fd], [], [], timeout)[0]:
        return False
    _, mask, _, _ = struct.unpack("iIII", os.read(fd, 16))
    if mask != close_write:
        raise RuntimeError("Lost observation of the workspace file")
    return True


if successor:
    if wrote(6) or Path(sys.argv[1]).read_bytes() != b"successor":
        raise AssertionError("A retired publisher changed the successor's file")
    sys.exit(0)

if wrote(11):
    raise AssertionError("Acknowledged bytes were resent to the same connection")

# Retire only the workspace node session leader managed by this test Pod's
# supervisor. Leave the Codex process, Gateway, Pod and saved pairing intact.
config = os.fsencode("OPENCLAW_CONFIG_PATH=" + os.environ["OPENCLAW_NODE_STATE_DIR"] + "/openclaw.json")
leaders = []
for proc in Path("/proc").glob("[0-9]*"):
    pid = int(proc.name)
    try:
        if os.getsid(pid) == pid and config in (proc / "environ").read_bytes().split(b"\0"):
            leaders.append(pid)
    except (PermissionError, ProcessLookupError, FileNotFoundError):
        continue
if len(leaders) != 1:
    raise RuntimeError("Expected one supervised workspace node")
started = time.monotonic()
os.kill(leaders[0], signal.SIGTERM)
if not wrote(120):
    raise AssertionError("The reconnect did not republish the file")
elapsed = round((time.monotonic() - started) * 1000)
if wrote(11):
    raise AssertionError("The reconnect published more than once")
print(json.dumps({"writes": 1, "elapsedMs": elapsed}))
