"""Build the lab-only Localhost profile from a checked containerd RuntimeDefault."""

import copy
import hashlib
import json
import sys

AMD64_ARCHITECTURES = {
    "native": "SCMP_ARCH_X86_64",
    "allowed": {"SCMP_ARCH_X86_64", "SCMP_ARCH_X86", "SCMP_ARCH_X32"},
}

UBUNTU_221_AMD64 = "f1caea254f543990ecb22750bef2b0c55d31e5c120583fe4788fca4271473f7f"
CONTAINERD_238_AMD64 = "8df67ae0ca210c03eb7b1229d80dfa78b97827fd7412302bed8c3ac713a2eaba"

BASELINES = {
    # Linux arm64, containerd 2.2.10-k3s1, nonroot user namespaces, drop ALL.
    "e3ac895975aa081e0425db9a5144c6f04d916eecd29c24b2eef5af0b5fd01b12": {
        "native": "SCMP_ARCH_AARCH64",
        "allowed": {"SCMP_ARCH_AARCH64", "SCMP_ARCH_ARM"},
    },
    # Linux amd64, containerd 2.2.7-k3s1 (K3s v1.35.9+k3s1), nonroot user namespaces, drop ALL.
    "78ff78a367b4eb58d9520e1e742bed04daf6ca9cd05260162b6e4d4393c99114": AMD64_ARCHITECTURES,
    # Linux amd64, containerd 2.3.8, nonroot user namespaces, drop ALL.
    CONTAINERD_238_AMD64: AMD64_ARCHITECTURES,
}


MASKED = {
    "/proc/acpi",
    "/proc/asound",
    "/proc/interrupts",
    "/proc/kcore",
    "/proc/keys",
    "/proc/latency_stats",
    "/proc/sched_debug",
    "/proc/scsi",
    "/proc/timer_list",
    "/proc/timer_stats",
    "/sys/firmware",
    "/sys/devices/virtual/powercap",
}
READONLY = {"/proc/bus", "/proc/fs", "/proc/irq", "/proc/sys", "/proc/sysrq-trigger"}


def generate(linux, baselines=BASELINES):
    if set(linux["maskedPaths"]) != MASKED or set(linux["readonlyPaths"]) != READONLY:
        raise ValueError("unreviewed containerd kernel paths")
    profile = copy.deepcopy(linux["seccomp"])
    canonical = json.dumps(profile, sort_keys=True, separators=(",", ":"))
    digest = hashlib.sha256(canonical.encode()).hexdigest()
    if digest == UBUNTU_221_AMD64:
        # Only this exact input has the single socket != 40 rule at index 1.
        # Replace it entirely and require the complete reviewed target before
        # adding any Box rules.
        profile["syscalls"][1:2] = [
            {
                "action": "SCMP_ACT_ALLOW",
                "args": [{"index": 0, "op": "SCMP_CMP_" + op, "value": value}],
                "names": ["socket"],
            }
            for op, value in [("LT", 38), ("EQ", 39)] + [("EQ", n) for n in range(41, 46)]
        ]
        canonical = json.dumps(profile, sort_keys=True, separators=(",", ":"))
        digest = hashlib.sha256(canonical.encode()).hexdigest()
        if digest != CONTAINERD_238_AMD64:
            raise ValueError("unexpected tightened RuntimeDefault")
        # Keep the output stable for this input regardless of the CRI object key order.
        profile = json.loads(canonical)
    expected = baselines.get(digest)
    if expected is None:
        raise ValueError("unreviewed RuntimeDefault")
    architectures = profile.get("architectures")
    if (
        not isinstance(architectures, list)
        or not all(isinstance(arch, str) for arch in architectures)
        or expected["native"] not in architectures
        or not set(architectures).issubset(expected["allowed"])
    ):
        raise ValueError("unexpected RuntimeDefault architectures")

    def allow(name, index, values):
        for value in values:
            profile["syscalls"].append(
                {
                    "names": [name],
                    "action": "SCMP_ACT_ALLOW",
                    "args": [{"index": index, "op": "SCMP_CMP_EQ", "value": value}],
                }
            )

    # Private user, mount/IPC/UTS/network, then PID namespaces.
    allow("unshare", 0, [0x10000000, 0x4C020000, 0x20000000])
    # Recursive private and bind, empty-file bind, fresh mounts and bind remounts
    # (including 0x1026 writable+executable nosuid+nodev for LeafBox shell:spawn tools).
    # AppArmor additionally restricts their targets to Box's staging tree.
    allow(
        "mount",
        3,
        [0x44000, 0x5000, 0x1000, 0x7, 0xE, 0xF, 0x102A, 0x102F, 0x1027, 0x102E, 0x1026],
    )
    profile["syscalls"].append({"names": ["pivot_root"], "action": "SCMP_ACT_ALLOW"})
    allow("umount2", 1, [2])  # MNT_DETACH
    return profile


if __name__ == "__main__":
    print(json.dumps(generate(json.load(sys.stdin)), indent=2))
