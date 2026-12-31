"""Wait for a real File Transfer overwrite of a dedicated test file."""

import fcntl
import os
from pathlib import Path
import signal
import sys

# The pinned node verifies the existing file, then opens that inode r+.
# A read lease lets preflight reads through but blocks that writable open.
progress = Path("/tmp/retirement-write")
signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGIO})
with open(sys.argv[1], "rb") as target:
    assert target.read() == b"initial", "Missing initial transfer"
    fcntl.fcntl(target, fcntl.F_SETLEASE, fcntl.F_RDLCK)
    progress.write_text("ready")
    if not signal.sigtimedwait({signal.SIGIO}, 30):
        raise RuntimeError("No writable open reached the Harness")
    # Remain blocked until Pod teardown. A timeout bounds the lease even
    # when the test itself fails before it can request Stop or replacement.
    progress.write_text("pending")
    signal.sigtimedwait({signal.SIGIO}, 25)
