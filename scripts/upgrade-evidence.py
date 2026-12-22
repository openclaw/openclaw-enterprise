#!/usr/bin/env python3
"""Bind frozen upgrade inputs and recovery markers to the preparation record."""

import hashlib
import json
import os
import re
import stat
import sys
import tempfile
from copy import deepcopy


REQUIRED = (
    "candidate-values.yaml", "candidate-installation.yaml", "targets.jsonl",
    "selected-controller", "installation-id", "installation-secret-name",
    "installation-secret-key", "before-values.yaml", "before-installation.yaml",
    "before-live-values.yaml", "before-live-installation.yaml",
    "before-live-installation-secret.json", "before-helm-status.json",
    "inventory/restart-preflight.json",
    "prepared-helm-attempt.json",
)
OPTIONAL = (
    "before-candidate-installation-secret.json", "installation-changed",
    "installation-checksum", "agent-continuity.json", "controller-compatibility-results.json",
    "migration-secret-identities.json", "agent-interact-cutover",
)


def agent_chat_policy(before, candidate):
    """Classify only the reviewed IAM delta. The migration Job determines when it is legal."""
    original = {"iam": before["iam"]} if "iam" in before else {}
    proposed = {"iam": candidate["iam"]} if "iam" in candidate else {}
    expected = deepcopy(original)
    iam = expected.get("iam")
    roles = iam.get("roles") if isinstance(iam, dict) else None
    needs_conversion = False
    for role in roles if isinstance(roles, list) else []:
        permissions = role.get("permissions") if isinstance(role, dict) else None
        if (isinstance(permissions, list) and "agent:operate" in permissions
                and "agent:interact" not in permissions):
            permissions.append("agent:interact")
            needs_conversion = True

    # Compare object keys independently of order, but keep array order and JSON types.
    proposal = json.dumps(proposed, sort_keys=True, allow_nan=False)
    if proposal == json.dumps(original, sort_keys=True, allow_nan=False):
        return "omitted" if needs_conversion else "unchanged"
    if needs_conversion and proposal == json.dumps(expected, sort_keys=True, allow_nan=False):
        return "converted"
    raise ValueError("candidate Installation changes a protected setting. Only append agent:interact "
                     "once to every Role that grants agent:operate.")


def digest(directory, name, optional=False):
    path = os.path.join(directory, name)
    try:
        info = os.lstat(path)
    except FileNotFoundError:
        if optional:
            return None
        raise
    if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077:
        raise ValueError("upgrade evidence must be a private regular file")
    with open(path, "rb") as source:
        return hashlib.sha256(source.read()).hexdigest()


def compatibility_result(receipt):
    file_path = "tests/integration/postgres-migration-compatibility.test.mjs"
    required_cases = (
        "Released controller remains usable across candidate database writes",
        "Released controller remains usable after configured IAM activation",
    )
    if (not isinstance(receipt, dict) or type(receipt.get("version")) is not int or
            receipt["version"] != 1 or receipt.get("command") != "run" or
            receipt.get("lane") != "postgres" or receipt.get("scope") not in ("full", "focused") or
            not re.fullmatch(r"[a-f0-9]{40}", receipt.get("sourceSha", "")) or
            receipt.get("status") != "passed" or type(receipt.get("exitCode")) is not int or
            receipt["exitCode"] != 0 or receipt.get("issues") != []):
        raise ValueError("invalid PostgreSQL run receipt")
    files = receipt.get("files")
    if not isinstance(files, list) or not all(isinstance(item, dict) for item in files):
        raise ValueError("invalid file results")
    if receipt["scope"] == "focused" and len(files) != 1:
        raise ValueError("focused run must contain one file")
    # The producer counts test rows, then sums each file into the run summary.
    totals = dict.fromkeys(("passed", "failed", "skipped", "todo", "total"), 0)
    for item in files:
        tests = item.get("tests")
        if (not isinstance(tests, list) or not tests or
                not all(isinstance(test, dict) and "skip" not in test and "todo" not in test and
                        test.get("status") in
                        ("passed", "failed", "skipped", "todo") for test in tests)):
            raise ValueError("invalid test results")
        counts = {key: sum(test["status"] == key for test in tests)
                  for key in ("passed", "failed", "skipped", "todo")}
        counts["total"] = len(tests)
        recorded = item.get("counts", {})
        if (recorded != counts or not all(type(value) is int for value in recorded.values()) or
                item.get("status") != "passed" or type(item.get("nodeExitCode")) is not int or
                item["nodeExitCode"] != 0 or item.get("signal", "missing") is not None or
                item.get("issues") != [] or "fileFailure" in item or
                any(counts[key] != 0 for key in ("failed", "skipped", "todo")) or
                (item.get("cleanup") is not None and item["cleanup"].get("status") != "passed")):
            raise ValueError("inconsistent file result")
        for key in totals:
            totals[key] += counts[key]
    if (receipt.get("counts") != totals or
            not all(type(value) is int for value in receipt["counts"].values())):
        raise ValueError("inconsistent run counts")
    matches = [item for item in files if item.get("path") == file_path]
    if len(matches) != 1:
        raise ValueError("expected one compatibility file result")
    result = matches[0]
    counts = result["counts"]
    if (result.get("cleanup", {}).get("status") != "passed" or counts["passed"] == 0 or
            counts["passed"] != counts["total"]):
        raise ValueError("compatibility file or cleanup did not pass")
    tests = result["tests"]
    for name in required_cases:
        selected = [item for item in tests if item.get("name") == name]
        if (len(selected) != 1 or selected[0].get("status") != "passed" or
                selected[0].get("file") != file_path):
            raise ValueError("selected compatibility case did not pass")
    return result


def check_compatibility_image(result, role, reference):
    # The runner records the reference suffix, not a platform manifest or config ID.
    expected = reference.rsplit("@", 1)[-1]
    if (not re.fullmatch(r"sha256:[a-f0-9]{64}", expected) or
            result.get("imageDigests", {}).get(role) != expected):
        raise ValueError("compatibility image selection does not match")


def released_history_statuses(result):
    measurements = result.get("measurements")
    if not isinstance(measurements, list):
        return []
    return [item.get("status") for item in measurements
            if isinstance(item, dict) and item.get("kind") == "released-controller-history"]


def compatibility_warnings(result, *, preview):
    history = released_history_statuses(result)
    recovery_guidance = (
        "Keep the report for the installed controller and candidate as the upgrade input. "
        "Obtain a PostgreSQL compatibility report with the intended recovery image as the released controller and the same candidate. "
        "You can reuse the upgrade report if it covers that exact pair. Then run recovery-history on the report for that pair. "
        "Before maintenance, require exactly one 'current' result and verify that the recovery controller can read writes the candidate acknowledged."
    )
    if "unsupported" in history:
        if preview:
            return [
                "The released controller rejected the upgraded migration history in at least one reported check.",
                "Helm rollback leaves committed migrations in place. Restoring an earlier backup can discard later writes.",
                "Before maintenance, test the recovery controller. Its migrator must accept the upgraded "
                "history, and the controller must be able to read later writes.",
                recovery_guidance,
            ]
        return ["The released controller rejected the candidate migration history. "
                "Qualify another recovery controller before maintenance.", recovery_guidance]
    if history == ["current"]:
        return []
    return ["The report does not confirm that the released controller accepts the upgraded migration history. "
            + recovery_guidance]


def validate_compatibility_preview(content, candidate):
    result = compatibility_result(json.loads(content.decode("utf-8")))
    check_compatibility_image(result, "candidateController", candidate)
    released = result.get("imageDigests", {}).get("releasedController", "")
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", released):
        raise ValueError("invalid reported released controller digest")
    return compatibility_warnings(result, preview=True)


def validate_compatibility(path, released, candidate):
    with open(path, encoding="utf-8") as source:
        result = compatibility_result(json.load(source))
    check_compatibility_image(result, "releasedController", released)
    check_compatibility_image(result, "candidateController", candidate)
    for warning in compatibility_warnings(result, preview=False):
        try:
            os.write(2, f"warning: {warning}\n".encode("utf-8"))
        except OSError:
            # An unavailable diagnostic stream must not change validation.
            pass


def unique_json_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate JSON field")
        result[key] = value
    return result


def reject_json_constant(_):
    raise ValueError("invalid JSON constant")


def check_recovery_lifecycle(lifecycle):
    if (not isinstance(lifecycle, dict) or lifecycle.get("status") != "passed" or
            lifecycle.get("interrupted", "missing") is not None):
        return False
    phases = lifecycle.get("phases")
    if not isinstance(phases, dict):
        return False
    for name in ("prepare", "run", "cleanup"):
        phase = phases.get(name)
        if (not isinstance(phase, dict) or phase.get("status") != "passed" or
                type(phase.get("exitCode")) is not int or phase["exitCode"] != 0 or
                phase.get("signal", "missing") is not None or phase.get("terminal") is not True or
                "error" in phase or "reason" in phase):
            return False
    return True


def recovery_history(arguments):
    if len(arguments) != 4:
        sys.exit("Usage: python3 scripts/upgrade-evidence.py recovery-history "
                 "REPORT RECOVERY_DIGEST CANDIDATE_DIGEST RUNNER_SHA")
    path, recovery, candidate, runner = arguments
    if (recovery == candidate or
            not all(re.fullmatch(r"sha256:[a-f0-9]{64}", value) for value in (recovery, candidate)) or
            not re.fullmatch(r"[a-f0-9]{40}", runner)):
        sys.exit("Supply two distinct lowercase sha256 digests and the full lowercase runner SHA.")
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, encoding="utf-8") as source:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                raise ValueError("expected a regular report file")
            report = json.load(source, object_pairs_hook=unique_json_object,
                               parse_constant=reject_json_constant)
    except (OSError, ValueError, RecursionError):
        sys.exit("Supply a readable regular PostgreSQL report with valid, unambiguous JSON.")

    try:
        result = compatibility_result(report)
        if report["sourceSha"] != runner:
            raise ValueError("runner SHA does not match")
        check_compatibility_image(result, "releasedController", recovery)
        check_compatibility_image(result, "candidateController", candidate)
    except (AttributeError, TypeError, ValueError):
        sys.exit("Supply a passing PostgreSQL compatibility report for the selected digests and runner SHA.")

    if not check_recovery_lifecycle(report.get("lifecycle")):
        sys.exit("Use a completed PostgreSQL runner report with successful prepare, run, and cleanup phases.")
    history = released_history_statuses(result)
    if history == ["unsupported"]:
        sys.exit("The recovery controller migrator refused the upgraded history. "
                 "Qualify a different recovery controller.")
    if history != ["current"]:
        sys.exit("Rerun compatibility with a runner that records exactly one current migration history measurement.")
    print("Reported recovery controller history is current for the selected compatibility pair.")


def main():
    if sys.argv[1:] == ["agent-chat-policy"]:
        before, candidate = json.load(sys.stdin)
        if len(before) == len(candidate) == 1:
            print(agent_chat_policy(before[0], candidate[0]))
        elif any("iam" in document for document in before + candidate):
            sys.exit("The IAM conversion requires one mapping in each Installation file.")
        else:
            print("unchanged")
        return
    if sys.argv[1:2] == ["recovery-history"]:
        recovery_history(sys.argv[2:])
        return
    if len(sys.argv) == 5 and sys.argv[1] == "compatibility":
        validate_compatibility(*sys.argv[2:])
        return
    if len(sys.argv) != 3 or sys.argv[1] not in ("capture", "verify"):
        raise ValueError("expected capture or verify and an evidence directory")
    action, directory = sys.argv[1:]
    parameters_path = os.path.join(directory, "parameters.json")
    with open(parameters_path, encoding="utf-8") as source:
        parameters = json.load(source)
    evidence = {name: digest(directory, name) for name in REQUIRED}
    evidence.update({name: digest(directory, name, optional=True) for name in OPTIONAL})
    if action == "verify":
        if parameters.get("preparedEvidence") != evidence:
            raise ValueError("prepared upgrade evidence changed")
        return
    parameters["preparedEvidence"] = evidence
    fd, temporary = tempfile.mkstemp(prefix="parameters.", dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as output:
            json.dump(parameters, output, sort_keys=True)
            output.write("\n")
        os.replace(temporary, parameters_path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


if __name__ == "__main__":
    try:
        main()
    except (OSError, AttributeError, TypeError, ValueError, json.JSONDecodeError):
        print("controller compatibility receipt verification failed" if sys.argv[1:2] == ["compatibility"]
              else "prepared upgrade evidence verification failed", file=sys.stderr)
        sys.exit(1)
