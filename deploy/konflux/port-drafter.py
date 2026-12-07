#!/usr/bin/env python3
"""Draft the mirror region of the Konflux runtime port from the upstream recipe.

deploy/docker/Dockerfile.konflux.oce-runtime ports deploy/runtime/Dockerfile by
hand to Hummingberry. Most upstream churn lands in the port's final stage,
which is a fixed Hummingbird preamble followed by a near-verbatim mirror of
upstream's runtime stage. This script regenerates only that mirror region,
between the "konflux-port: mirror" markers, so refresh-pins.sh can port
routine final-stage changes itself and propose them in its pull request.

The region starts at the "COPY --from=google-cli" line: upstream's Google CLI
installation collapses into that copy, and everything before it (base setup,
dnf, tini, gh, the node user) is hand-maintained. The script refuses, changing
nothing, when:

- the upstream runtime stage changed beyond its pins before the mirror region
  (OCE_REVIEWED_COMMIT in deploy/konflux/oce-runtime/build-args.conf records
  the last reviewed recipe; the comparison masks pin values, comments and
  blank lines, so routine pin bumps pass);
- a carried stage other than the runtime stage changed beyond its pins since
  OCE_REVIEWED_COMMIT: the drafter regenerates only the mirror region, so such
  a change needs a hand port before --ported runtime can record the recipe as
  reviewed;
- deploy/runtime/additional-download-clients.json changed since
  OCE_REVIEWED_COMMIT: --ported runtime records that selection as reviewed
  too, and the toolchains it selects flow into the image build;
- the body holds an instruction shape the rules below do not translate.

A refusal leaves the manual flow in place: oce_pins.py --check reports the
drift and refresh-pins.sh proposes a draft pull request with the diff.

Run from the repository root with full git history (the reviewed recipe is
read with git show):

    python3 deploy/konflux/port-drafter.py           # rewrite the mirror region
    python3 deploy/konflux/port-drafter.py --check   # exit 1 when it differs
"""

import difflib
import hashlib
import importlib.util
import re
import sys
from pathlib import Path

_SPEC = importlib.util.spec_from_file_location("oce_pins", Path(__file__).resolve().parent / "oce_pins.py")
oce_pins = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(oce_pins)

PORT = Path("deploy/docker/Dockerfile.konflux.oce-runtime")
RECIPE = "deploy/runtime/Dockerfile"
CONF = Path("deploy/konflux/oce-runtime/build-args.conf")
STAGE_NAME = "runtime"
# The first body instruction: everything before it in the runtime stage belongs
# to the hand-maintained preamble or collapses into the Google CLI copy.
BODY_ANCHOR = "COPY apps/controller/plugins/ /usr/local/lib/oce/plugin-catalog/"
# Upstream's Google CLI skills, release manifest and installer collapse into
# this copy of the google-cli build stage's output.
REGION_HEAD = "COPY --from=google-cli /out/ /"
BEGIN_MARKER = "# konflux-port: mirror begin"
END_MARKER = "# konflux-port: mirror end"

# Instructions realized in the port's preamble instead of the mirror region:
# the pins arrive as build arguments and both labels live in the preamble's
# LABEL block. Dropped together with their comments.
DROP_EXACT = {
    "ARG OPENCLAW_COMMIT",
    'ARG OCC_BUILD_REVISION=""',
    "LABEL org.openclaw.image.revision=${OPENCLAW_COMMIT}",
    "LABEL org.opencontainers.image.revision=${OCC_BUILD_REVISION}",
}
# Copies the port takes from the openclaw-runtime-assets stage, which holds
# both files under /tmp/oce, instead of the build context.
RESTAGED_COPIES = {
    "COPY scripts/build-runtime-assets.ts /tmp/build-runtime-assets.ts":
        "COPY --from=openclaw-runtime-assets /tmp/oce/build-runtime-assets.ts /tmp/build-runtime-assets.ts",
    "COPY scripts/lib/openclaw-source.ts /tmp/lib/openclaw-source.ts":
        "COPY --from=openclaw-runtime-assets /tmp/oce/lib/openclaw-source.ts /tmp/lib/",
}
# The inventory RUN's context binds become binds of build-stage outputs: the
# Konflux build strips the apt entries from runtime-download-clients.ts in its
# runtime-download-clients stage, and reads additional-download-clients.json
# from the oce-source stage's checkout.
RESTAGED_MOUNTS = {
    "scripts/lib/runtime-download-clients.ts": ("runtime-download-clients", "/out/runtime-download-clients.ts"),
    "deploy/runtime/additional-download-clients.json": ("oce-source", "/oce/deploy/runtime/additional-download-clients.json"),
}
# The port's repository-client-build stage works under /oce, not /build.
CLIENT_COPY_PREFIX = "COPY --from=repository-client-build /build/"
# Comments the port owns outright: upstream's managed-directory comments do
# not apply to Hummingbird, and the port words the runtime-user and final-copy
# comments its own way.
PORT_USER_COMMENT = [
    "# The runtime user can read the worker Git configuration, the managed MCP",
    "# policy plugin, the runtime audit plugin and run the credential helper, but",
    "# cannot change any of them.",
]
PORT_CLIENT_COMMENT = "# Keep this last: a client change then rebuilds only this layer."
CODEX_HOME_COMMENT = "# Codex writes a randomly named arg0 directory under CODEX_HOME; keep it out of the image."
MANAGED_DIR_PREFIX = "RUN install -d -m 1777"
VERIFICATION_PREFIX = "RUN cd /usr/local/lib/oce"


class DraftError(Exception):
    """The mirror region cannot be drafted; port the change by hand."""


def stage_lines(dockerfile):
    """Return the raw lines of the runtime stage of a Dockerfile."""
    out = []
    for line in dockerfile.splitlines(keepends=True):
        stage = oce_pins.STAGE.match(line)
        if stage:
            if out:
                break
            if (stage.group(1) or "").lower() != STAGE_NAME:
                continue
            out.append(line)
        elif out:
            out.append(line)
    if not out:
        raise DraftError(f"no '{STAGE_NAME}' stage in the recipe")
    return out


def parse_instructions(lines):
    """Split stage lines into instructions.

    Each instruction records the blank lines and comments that precede it and
    its own lines with continuations joined. Heredocs are refused: upstream's
    runtime stage uses none, and a new one needs a hand port.
    """
    instructions = []
    blanks = 0
    comments = []
    pending = None

    def finish(instruction):
        # Heredoc markers are read off the joined instruction, as the builder's
        # lexer does: a marker on a continuation line is a heredoc too.
        if oce_pins.heredoc_delimiters("".join(instruction)):
            raise DraftError(f"heredoc in the runtime stage; port it by hand: {instruction[0].strip()}")
        instructions.append({"blanks": blanks, "comments": comments, "lines": instruction})

    for raw in lines:
        line = raw.rstrip("\n")
        if pending is not None:
            pending.append(line)
            if not oce_pins.continues(line):
                finish(pending)
                blanks, comments, pending = 0, [], None
            continue
        stripped = line.strip()
        if not stripped or stripped.startswith("#"):
            if stripped:
                comments.append(line)
            elif not comments:
                blanks += 1
            continue
        if oce_pins.continues(line):
            pending = [line]
        else:
            finish([line])
            blanks, comments = 0, []
    if pending is not None or comments:
        raise DraftError("unterminated instruction at the end of the runtime stage")
    return instructions


def pin_values(text):
    """Tolerantly extract the pin values oce_pins.py derives from a recipe.

    Unlike oce_pins.dockerfile_pins, a pin the text does not carry is skipped,
    so tests can run on partial recipes; a pin with two values is an error.
    """
    values = {}
    for key, pattern in oce_pins.DOCKERFILE_PINS:
        found = set(re.findall(pattern, text, re.MULTILINE))
        if len(found) > 1:
            raise DraftError(f"ambiguous {key} in the recipe: {sorted(found)}")
        if found:
            values[key] = found.pop()
    return values


def mask_pin_values(text):
    """Mask the pin values oce_pins.py derives from the runtime stage.

    Every value is extracted before any replacement, so one pin's value
    appearing inside another pin's pattern cannot break its extraction.
    """
    for key, value in pin_values(text).items():
        text = text.replace(value, f"<{key}>")
    return text


def prefix_fingerprint(lines):
    """Return the pin-masked, comment-free text of the stage before the body.

    Compared between the current recipe and OCE_REVIEWED_COMMIT's, this is the
    gate that keeps preamble changes (base setup, dnf, gh, the Google CLI
    anchor) in the manual flow.
    """
    processed = mask_pin_values(oce_pins.build_lines("".join(lines)))
    split = processed.splitlines()
    found = split.count(BODY_ANCHOR)
    if found != 1:
        raise DraftError(f"expected one '{BODY_ANCHOR}' line in the runtime stage, found {found}")
    return "".join(line + "\n" for line in split[: split.index(BODY_ANCHOR)])


def check_prefix(current, reviewed):
    """Refuse when the runtime stage changed beyond its pins before the body."""
    before, after = prefix_fingerprint(reviewed), prefix_fingerprint(current)
    if before != after:
        diff = difflib.unified_diff(
            before.splitlines(keepends=True),
            after.splitlines(keepends=True),
            f"runtime stage prefix@reviewed",
            "runtime stage prefix",
        )
        raise DraftError(
            "the runtime stage changed beyond its pins before the mirror region; "
            "port it by hand and record it with --ported runtime\n" + "".join(diff)
        )


def stage_chunks(dockerfile):
    """Split a masked recipe into its carried stages, as (name, text) chunks.

    Masked with oce_pins.masked, so the chunks carry exactly the lines
    oce_pins.py counts as recipe drift: pin values masked (tolerantly, so
    partial recipes work), comments, blank lines and the skipped compile
    stages dropped, heredoc bodies significant.
    """
    masked = oce_pins.masked(dockerfile, pin_values(dockerfile))
    chunks = []
    name = "preamble"
    body = []
    for line in masked.splitlines(keepends=True):
        stage = oce_pins.STAGE.match(line)
        if stage:
            chunks.append((name, "".join(body)))
            name = (stage.group(1) or f"unnamed stage {len(chunks)}").lower()
            body = [line]
        else:
            body.append(line)
    chunks.append((name, "".join(body)))
    return chunks


def check_other_stages(current, reviewed):
    """Refuse when a carried stage other than the runtime stage drifted.

    The drafter brings only the runtime stage's mirror region up to date, so a
    change anywhere else needs a hand port. Refusing keeps refresh-pins.sh from
    recording the whole recipe as reviewed (--ported runtime) while such a
    change is still unported.
    """
    before, after = stage_chunks(reviewed), stage_chunks(current)
    if [name for name, _ in before] != [name for name, _ in after]:
        raise DraftError(
            "the carried stages of the recipe changed; port it by hand and record it with --ported runtime\n"
            f"  reviewed: {[name for name, _ in before]}\n"
            f"  current: {[name for name, _ in after]}"
        )
    for (name, was), (_, now) in zip(before, after):
        if name == STAGE_NAME or was == now:
            continue
        diff = difflib.unified_diff(
            was.splitlines(keepends=True),
            now.splitlines(keepends=True),
            f"{name} stage@reviewed",
            f"{name} stage",
        )
        raise DraftError(
            f"the '{name}' stage changed beyond its pins; the mirror region does not cover it, "
            "so port it by hand and record it with --ported runtime\n" + "".join(diff)
        )


def check_download_clients(reviewed):
    """Refuse when the developer toolchain selection changed since the review.

    --ported runtime records deploy/runtime/additional-download-clients.json
    as reviewed too, and the toolchains it selects flow into the image build,
    so a refresh must not record the file while its change is unreviewed.
    """
    before = oce_pins.repo_file_or_empty(reviewed, oce_pins.DOWNLOAD_CLIENTS)
    after = oce_pins.repo_file_or_empty(None, oce_pins.DOWNLOAD_CLIENTS)
    if before != after:
        diff = difflib.unified_diff(
            before.splitlines(keepends=True),
            after.splitlines(keepends=True),
            f"{oce_pins.DOWNLOAD_CLIENTS}@reviewed",
            oce_pins.DOWNLOAD_CLIENTS,
        )
        raise DraftError(
            f"{oce_pins.DOWNLOAD_CLIENTS} changed since OCE_REVIEWED_COMMIT; review the developer "
            "toolchains the port installs and record it with --ported runtime\n" + "".join(diff)
        )


def anchor_matches(prefix):
    """Whether the prefix ends with upstream's Google CLI anchor."""
    if len(prefix) < 3:
        return False
    texts = ["\n".join(inst["lines"]).strip() for inst in prefix[-3:]]
    return (
        texts[0].startswith("COPY apps/controller/plugins/oce-google-workspace/")
        and texts[1].startswith("COPY apps/controller/plugins/oce-google-workspace/")
        and texts[2].startswith("RUN ")
        and "install-gog.mts" in texts[2]
    )


def split_run(lines):
    """Split a RUN instruction into its leading -- flags and command lines."""
    flags, command = [], []
    for index, line in enumerate(lines):
        text = line[len("RUN "):] if index == 0 else line
        if not command and text.strip().startswith("--"):
            flags.append(text.strip().rstrip("\\").strip())
        else:
            command.append(text)
    return flags, command


def check_bind_flags(flags):
    """Refuse any RUN flag that is not a bind mount.

    The mirror region's RUNs carry context binds and the inventory RUN's
    restaged binds; a secret, cache or network flag needs a hand port.
    """
    for flag in flags:
        if not flag.startswith("--mount=type=bind,"):
            raise DraftError(f"unsupported RUN flag in the mirror region; port it by hand: {flag}")


def restyle_mount(flag):
    """Translate one --mount flag for the Konflux build."""
    match = re.fullmatch(r"--mount=type=bind,source=(\S+),target=(\S+)", flag)
    if not match:
        raise DraftError(f"unsupported bind mount in the mirror region; port it by hand: {flag}")
    source, target = match.group(1), match.group(2)
    if source in RESTAGED_MOUNTS:
        stage, staged = RESTAGED_MOUNTS[source]
        return f"--mount=type=bind,from={stage},source={staged},target={target}"
    # A context bind works in the Konflux build as it does upstream.
    return flag


def transform_inventory(flags, command):
    """Restyle the runtime inventory RUN: stage binds and a heredoc body.

    The command lines are kept verbatim inside the heredoc: bash reads
    backslash continuations and '&&' chains from its input exactly as the
    upstream continuation-style RUN executes them, so no line is ever
    reclassified and quoted content cannot be corrupted. A '#' line inside
    the chain would be a syntax error, so the port's CODEX_HOME note travels
    as a Dockerfile comment above the RUN instead.
    """
    mounts = [restyle_mount(flag) for flag in flags]
    head = "RUN " + " \\\n    ".join([*mounts, "/bin/bash -euo pipefail <<'EOF'"])
    return head + "\n" + "\n".join(command) + "\nEOF"


def replace_once(text, before, after, what):
    """Replace the one occurrence of a pattern, refusing when it is missing.

    A bare replace that no-ops would emit a region referencing a build
    argument the port does not define, so the shapes are asserted.
    """
    count = text.count(before)
    if count != 1:
        raise DraftError(f"expected one {what} in the provenance pair, found {count}; port it by hand")
    return text.replace(before, after)


def combine_provenance(first, second):
    """Join upstream's two label/provenance RUNs into the port's single RUN."""
    a = replace_once(first.strip(), '"$OPENCLAW_COMMIT"', '"${OPENCLAW_COMMIT}"', "OPENCLAW_COMMIT argument")
    b = replace_once(second.strip(), '"$OCC_BUILD_REVISION"', '"${OCE_COMMIT}"', "OCC_BUILD_REVISION argument")
    return a + " \\\n    && " + b[len("RUN "):]


def transform_body(instructions):
    """Translate the body instructions into mirror-region text blocks.

    Returns a list of (blank lines before, comments, text) in upstream order.
    Anything the rules do not recognize refuses the whole draft.
    """
    emitted = []
    held = None
    # The restaged copies and the instruction that follows them (the inventory
    # RUN) form one block in the port: upstream's blank between them drops.
    swallow_blank = False
    # A dropped instruction's blank separator moves to the next instruction,
    # so dropping the ARG and LABEL lines between the provenance pair keeps
    # the blank that precedes them.
    carry = 0
    for inst in instructions:
        text = "\n".join(inst["lines"])
        stripped = text.strip()
        first = inst["lines"][0]
        if stripped in DROP_EXACT:
            carry = max(carry, inst["blanks"])
            continue
        blanks = 0 if swallow_blank else max(carry, inst["blanks"])
        carry = 0
        swallow_blank = False
        if held is not None and not (first.startswith("RUN ") and '"/opt/oce/runtime/build.json"' in text):
            raise DraftError(f"instruction between the provenance pair; port it by hand:\n{text}")
        if first.startswith("COPY "):
            if stripped in RESTAGED_COPIES:
                emitted.append((blanks, list(inst["comments"]), RESTAGED_COPIES[stripped] + "\n"))
                swallow_blank = True
            elif stripped.startswith(CLIENT_COPY_PREFIX):
                ported = stripped.replace("/build/", "/oce/", 1)
                emitted.append((blanks, [PORT_CLIENT_COMMENT], ported + "\n"))
            else:
                emitted.append((blanks, list(inst["comments"]), text + "\n"))
            continue
        if first.startswith("RUN "):
            flags, command = split_run(inst["lines"])
            check_bind_flags(flags)
            # The inventory RUN is the one that binds a file the Konflux build
            # restages; any other RUN keeps upstream's shape verbatim.
            sources = (re.match(r"^--mount=type=bind,source=([^,]+),", flag) for flag in flags)
            if any(match and match.group(1) in RESTAGED_MOUNTS for match in sources):
                comments = [*inst["comments"], CODEX_HOME_COMMENT]
                emitted.append((blanks, comments, transform_inventory(flags, command) + "\n"))
                continue
            if command and command[0].startswith("node -e") and "provenance.json" in text:
                if held is not None:
                    raise DraftError("two provenance RUNs in the mirror region")
                held = dict(inst, blanks=blanks)
                continue
            if command and command[0].startswith("node -e") and '"/opt/oce/runtime/build.json"' in text:
                if held is None:
                    raise DraftError("a build.json RUN without its provenance pair")
                emitted.append((held["blanks"], list(held["comments"]), combine_provenance("\n".join(held["lines"]), text) + "\n"))
                held = None
                continue
            comments = list(inst["comments"])
            if text.startswith(MANAGED_DIR_PREFIX):
                comments = []
            elif text.startswith(VERIFICATION_PREFIX):
                comments = list(PORT_USER_COMMENT)
            emitted.append((blanks, comments, text + "\n"))
            continue
        if stripped == "USER node":
            emitted.append((blanks, list(inst["comments"]), text + "\n"))
            continue
        raise DraftError(f"cannot translate this instruction; port it by hand:\n{text}")
    if held is not None:
        raise DraftError("a provenance RUN without its build.json pair")
    return emitted


def assemble(emitted):
    """Join translated instructions, preserving upstream's blank separators."""
    parts = []
    for index, (blanks, comments, text) in enumerate(emitted):
        if index > 0:
            parts.extend("\n" * blanks)
        parts.extend(comment + "\n" for comment in comments)
        parts.append(text)
    return "".join(parts)


def draft(upstream, reviewed):
    """Return the mirror region drafted from the upstream runtime stage."""
    current_stage = stage_lines(upstream)
    check_prefix(current_stage, stage_lines(reviewed))
    check_other_stages(upstream, reviewed)
    instructions = parse_instructions(current_stage)
    body_start = next(
        (index for index, inst in enumerate(instructions) if "\n".join(inst["lines"]).strip() == BODY_ANCHOR),
        None,
    )
    if body_start is None:
        raise DraftError(f"no '{BODY_ANCHOR}' instruction in the runtime stage")
    prefix = instructions[:body_start]
    if not anchor_matches(prefix):
        raise DraftError("the runtime stage no longer ends its preamble with the Google CLI anchor; port it by hand")
    body = transform_body(instructions[body_start:])
    if not body:
        raise DraftError("no instructions after the body anchor")
    return REGION_HEAD + "\n" + assemble(body)


def find_markers(port):
    """Return the (begin, end) marker line indexes of the port's mirror region."""
    lines = port.splitlines(keepends=True)
    begin = [index for index, line in enumerate(lines) if line.startswith(BEGIN_MARKER)]
    end = [index for index, line in enumerate(lines) if line.startswith(END_MARKER)]
    if len(begin) != 1 or len(end) != 1 or begin[0] >= end[0]:
        raise DraftError(
            f"{PORT} needs exactly one '{BEGIN_MARKER}' line above one '{END_MARKER}' line "
            "around the mirror region"
        )
    return begin[0], end[0]


def splice(port, region):
    """Return the port file with the mirror region between its markers replaced."""
    lines = port.splitlines(keepends=True)
    begin, end = find_markers(port)
    return "".join(lines[: begin + 1]) + region + "".join(lines[end:])


def current_region(port):
    """Return the mirror region currently between the port's markers."""
    lines = port.splitlines(keepends=True)
    begin, end = find_markers(port)
    return "".join(lines[begin + 1 : end])


def port_fingerprint(text):
    """The port fingerprint oce_pins.port_digest computes, for text not yet written.

    Comments and whitespace drop out of it, so a comments-only rewrite of the
    region leaves the fingerprint, and with it OCE_PORT_SHA256, unchanged.
    """
    return hashlib.sha256(oce_pins.build_lines(oce_pins.DIGEST.sub("@sha256:<DIGEST>", text)).encode()).hexdigest()


def classify(port, region):
    """Classify a drafted region against the port it would replace.

    "current" leaves the port as it is, "comments only" rewrites text the
    fingerprint ignores (so --ported would refuse), and "updated" changes the
    port and needs --ported runtime.
    """
    rewritten = splice(port, region)
    if rewritten == port:
        return "current"
    if port_fingerprint(rewritten) == port_fingerprint(port):
        return "comments only"
    return "updated"


def update(check_only=False):
    """Draft the region and rewrite the port, or compare it with --check."""
    upstream = Path(RECIPE).read_text()
    reviewed_commit = oce_pins.require(CONF.read_text(), "OCE_REVIEWED_COMMIT")
    try:
        check_download_clients(reviewed_commit)
        region = draft(upstream, oce_pins.repo_file(reviewed_commit, RECIPE))
    except DraftError as error:
        if check_only:
            # A refusal cannot verify the region, and oce_pins.py --check
            # already gates the drift itself, so the lane reports it without
            # failing: a manual port stays a valid way back to green.
            print(f"WARNING: {error}")
            return
        raise
    port = PORT.read_text()
    change = classify(port, region)
    if change == "current":
        print(f"{PORT}: the mirror region is current")
        return
    if check_only:
        before, after = current_region(port), region
        diff = difflib.unified_diff(
            before.splitlines(keepends=True), after.splitlines(keepends=True), "committed mirror region", "drafted mirror region"
        )
        print(f"ERROR: {PORT}: the mirror region differs from the draft\n" + "".join(diff))
        sys.exit(1)
    PORT.write_text(splice(port, region))
    print(f"{PORT}: updated the mirror region ({change})")


def main():
    if len(sys.argv) == 1:
        update()
    elif sys.argv[1:] == ["--check"]:
        update(check_only=True)
    else:
        sys.exit("usage: port-drafter.py [--check]")
    return 0


if __name__ == "__main__":
    try:
        main()
    except (DraftError, oce_pins.RecipeError, OSError) as error:
        print(f"ERROR: {error}")
        sys.exit(1)
