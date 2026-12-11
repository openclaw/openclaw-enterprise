#!/usr/bin/env python3
"""Read the development launcher's pinned runtime build identity."""

import datetime
import json
import re
import sys


def read_source(path):
    with open(path, encoding="utf-8") as source_file:
        source = json.load(source_file)
    required = {"commit", "sourceArchiveSha256", "buildTimestamp"}
    if not isinstance(source, dict) or set(source) not in (
        required,
        required | {"requiredMcpPolicy"},
    ):
        raise ValueError("require the complete runtime source identity")
    for field, pattern in (
        ("commit", r"[a-f0-9]{40}"),
        ("sourceArchiveSha256", r"[a-f0-9]{64}"),
        ("buildTimestamp", r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z"),
    ):
        if not isinstance(source[field], str) or not re.fullmatch(pattern, source[field]):
            raise ValueError(f"invalid {field}")
    datetime.datetime.strptime(source["buildTimestamp"], "%Y-%m-%dT%H:%M:%SZ")
    if "requiredMcpPolicy" in source:
        policy = source["requiredMcpPolicy"]
        git_fields = {"commit", "tree"}
        hash_fields = {"patchSha256", "commitSha256", "lockfileSha256"}
        if not isinstance(policy, dict) or set(policy) != git_fields | hash_fields:
            raise ValueError("require complete requiredMcpPolicy identities")
        for field in git_fields | hash_fields:
            pattern = r"[a-f0-9]{40}" if field in git_fields else r"[a-f0-9]{64}"
            if not isinstance(policy[field], str) or not re.fullmatch(pattern, policy[field]):
                raise ValueError(f"invalid requiredMcpPolicy.{field}")
    return source


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit("Usage: read-openclaw-source.py <manifest>")
    try:
        source = read_source(sys.argv[1])
        print(source["commit"], source["sourceArchiveSha256"], source["buildTimestamp"])
    except (OSError, ValueError) as error:
        sys.exit(f"{sys.argv[1]}: {error}")
