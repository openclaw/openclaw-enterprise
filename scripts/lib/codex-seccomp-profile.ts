import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const reviewedCodexVersions = Object.freeze([
  "0.152.1",
  "0.154.0",
  "0.156.0",
  "0.158.0",
  "0.160.0",
  "0.163.0-alpha.1",
  "0.163.0-alpha.2",
  "0.164.0",
]);
const supportedSeccompArchitectureGroups = Object.freeze([
  Object.freeze({
    native: "SCMP_ARCH_X86_64",
    compatible: Object.freeze(["SCMP_ARCH_X86", "SCMP_ARCH_X32"]),
  }),
  Object.freeze({
    native: "SCMP_ARCH_AARCH64",
    compatible: Object.freeze(["SCMP_ARCH_ARM"]),
  }),
]);

// The vendored Bubblewrap sources are byte-identical across the reviewed releases.
// Codex 0.156.0 adds socket masking with existing tmpfs and remount flags.
// Codex 0.158.0 extends mount masking without changing the default namespace flags.
// Codex 0.160.0 adjusts root aliases and device masks using the same mount flags.
// Its opt-in inherited PID namespace mode is outside this profile's reviewed scope.
// Codex 0.163.0-alpha.1 changes executable discovery and bind-data descriptor reuse,
// without changing the default namespace flags or mount operations.
// Codex 0.163.0-alpha.2 keeps every listed sandbox source byte-identical to 0.163.0-alpha.1.
// Codex 0.164.0 removes protected-create monitoring and renames the seccomp entry point.
// Its default namespace and mount operations remain unchanged.
// Version admission does not change the syscall rules or the live positive/negative probes.
const codexBwrapSourceProvenance = Object.freeze([
  {
    name: "containerd RuntimeDefault seccomp",
    source: "operator-captured RuntimeDefault OCI runtimeSpec.linux.seccomp",
  },
  {
    name: "Codex 0.152.1 and 0.154.0 bubblewrap launcher",
    source: "openai/codex rust-v0.152.1 and rust-v0.154.0 codex-rs/linux-sandbox/src/bwrap.rs",
    sha256: "bfce8aa44048b2441a7c02b301fe7366ae1b8b9ddd8ff8518711cd874a9e749e",
  },
  {
    name: "Codex 0.156.0 bubblewrap launcher",
    source: "openai/codex rust-v0.156.0 codex-rs/linux-sandbox/src/bwrap.rs",
    sha256: "e1c2a7a0ac805a70f3531ff7d584970b023da2d59fc221e0cb6bd0fa0c31729d",
  },
  {
    name: "Codex 0.158.0 bubblewrap launcher",
    source: "openai/codex rust-v0.158.0 codex-rs/linux-sandbox/src/bwrap.rs",
    sha256: "0049ed2a31ad66150d1f7e07056bf1732b6ae3c5e8f6ac33749b36475e069069",
  },
  {
    name: "Codex 0.160.0 bubblewrap launcher",
    source: "openai/codex rust-v0.160.0 codex-rs/linux-sandbox/src/bwrap.rs",
    sha256: "1d3dfe853f9b5f1cafd7283cf760e38ff739eb7c1ac54650ae2ed510b92b870a",
  },
  {
    name: "Codex 0.158.0 and 0.160.0 sandbox entry point",
    source:
      "openai/codex rust-v0.158.0 and rust-v0.160.0 codex-rs/linux-sandbox/src/linux_run_main.rs",
    sha256: "0dd784f70ff95b16c97dd9e8420c30db2ff39002a57e357c6da686c353464270",
  },
  {
    name: "Codex 0.163.0-alpha.1 and 0.163.0-alpha.2 bubblewrap launcher",
    source:
      "openai/codex rust-v0.163.0-alpha.1 and rust-v0.163.0-alpha.2 codex-rs/linux-sandbox/src/bwrap.rs",
    sha256: "4249718b4b50fa385ce27c539961d68c46a59f63fce4428a6380e43aa02c7b89",
  },
  {
    name: "Codex 0.163.0-alpha.1 and 0.163.0-alpha.2 sandbox entry point",
    source:
      "openai/codex rust-v0.163.0-alpha.1 and rust-v0.163.0-alpha.2 codex-rs/linux-sandbox/src/linux_run_main.rs",
    sha256: "3109246473ef2f8132c2d6555bec5b8116612ce58f28927608f322ac5c3fd8b1",
  },
  {
    name: "Codex 0.163.0-alpha.1 and 0.163.0-alpha.2 permission-aware launcher selection",
    source:
      "openai/codex rust-v0.163.0-alpha.1 and rust-v0.163.0-alpha.2 codex-rs/linux-sandbox/src/launcher.rs",
    sha256: "28da335d8f5647d1b401df74fe0fb4c67d4f59bc1e7f6f566cf7e9d7e28da45a",
  },
  {
    name: "Codex 0.164.0 bubblewrap launcher",
    source: "openai/codex rust-v0.164.0 codex-rs/linux-sandbox/src/bwrap.rs",
    sha256: "69a23ea16d525de5938c1fd47561c90d6047eb58f9864ca47749d696e5d9fa76",
  },
  {
    name: "Codex 0.164.0 sandbox entry point",
    source: "openai/codex rust-v0.164.0 codex-rs/linux-sandbox/src/linux_run_main.rs",
    sha256: "2c8cdf628b8b8467cccf38227cada5295f5cb6a04888b860ea1b882fe2d19d53",
  },
  {
    name: "Codex 0.164.0 permission-aware launcher selection",
    source: "openai/codex rust-v0.164.0 codex-rs/linux-sandbox/src/launcher.rs",
    sha256: "2121245986b3eace784d404d27cfe44612929206ebc008a7c617db05fa53151b",
  },
  {
    name: "bubblewrap mount setup",
    source:
      "openai/codex rust-v0.152.1, rust-v0.154.0, rust-v0.156.0, rust-v0.158.0, rust-v0.160.0, rust-v0.163.0-alpha.1, rust-v0.163.0-alpha.2 and rust-v0.164.0 codex-rs/vendor/bubblewrap/bubblewrap.c",
    sha256: "9bc38fb46080b6854e0c414ccb5fbd369d9d7c0230fdfa877283d31aef0c5720",
  },
  {
    name: "bubblewrap bind mount flags",
    source:
      "openai/codex rust-v0.152.1, rust-v0.154.0, rust-v0.156.0, rust-v0.158.0, rust-v0.160.0, rust-v0.163.0-alpha.1, rust-v0.163.0-alpha.2 and rust-v0.164.0 codex-rs/vendor/bubblewrap/bind-mount.c",
    sha256: "19a6ae020803e342667dd562efab027967b1c1f2965525ec7ee09521554f8f71",
  },
]);

function sha256Hex(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function stableJson(value: object) {
  return `${JSON.stringify(value, null, 2)}\n`;
}

interface SeccompArgument {
  index: number;
  op: string;
  value: number;
  valueTwo?: number;
}

interface SeccompRule {
  names: string[];
  action: string;
  errnoRet?: number;
  args?: SeccompArgument[];
}

interface RuntimeDefaultSeccompProfile {
  defaultAction: "SCMP_ACT_ERRNO";
  defaultErrnoRet?: number;
  architectures: string[];
  syscalls: SeccompRule[];
}

function assertObject(
  value: unknown,
  description: string,
): asserts value is Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object", `${description} must be an object.`);
}

function assertArray(value: unknown, message: string): asserts value is unknown[] {
  assert.ok(Array.isArray(value), message);
}

function allowSyscall(name: string): SeccompRule;
function allowSyscall(name: string, index: number, value: number): SeccompRule;
function allowSyscall(name: string, index?: number, value?: number): SeccompRule {
  return {
    names: [name],
    action: "SCMP_ACT_ALLOW",
    ...(index === undefined || value === undefined
      ? {}
      : { args: [{ index, op: "SCMP_CMP_EQ", value }] }),
  };
}

const linuxCloneFlags = Object.freeze({
  SIGCHLD: 0x00000011,
  CLONE_NEWNS: 0x00020000,
  CLONE_NEWUSER: 0x10000000,
  CLONE_NEWIPC: 0x08000000,
  CLONE_NEWPID: 0x20000000,
  CLONE_NEWNET: 0x40000000,
});

const linuxMountFlags = Object.freeze({
  MS_RDONLY: 0x00000001,
  MS_NOSUID: 0x00000002,
  MS_NODEV: 0x00000004,
  MS_NOEXEC: 0x00000008,
  MS_BIND: 0x00001000,
  MS_REC: 0x00004000,
  MS_SILENT: 0x00008000,
  MS_PRIVATE: 0x00040000,
  MS_SLAVE: 0x00080000,
  MS_REMOUNT: 0x00000020,
  MS_NOATIME: 0x00000400,
  MS_NODIRATIME: 0x00000800,
  MS_RELATIME: 0x00200000,
  MS_MGC_VAL: 0xc0ed0000,
});

const mountNamespaceCloneFlags =
  linuxCloneFlags.CLONE_NEWUSER | linuxCloneFlags.CLONE_NEWNS | linuxCloneFlags.SIGCHLD;
const namespaceCloneFlags = Object.freeze([
  mountNamespaceCloneFlags,
  mountNamespaceCloneFlags | linuxCloneFlags.CLONE_NEWPID | linuxCloneFlags.CLONE_NEWIPC,
  mountNamespaceCloneFlags |
    linuxCloneFlags.CLONE_NEWNET |
    linuxCloneFlags.CLONE_NEWPID |
    linuxCloneFlags.CLONE_NEWIPC,
]);

function bindMountFlagAllowlist() {
  const base =
    linuxMountFlags.MS_BIND |
    linuxMountFlags.MS_SILENT |
    linuxMountFlags.MS_REMOUNT |
    linuxMountFlags.MS_NOSUID;
  const variable = [
    linuxMountFlags.MS_RDONLY,
    linuxMountFlags.MS_NODEV,
    linuxMountFlags.MS_NOEXEC,
    linuxMountFlags.MS_NOATIME,
    linuxMountFlags.MS_NODIRATIME,
    linuxMountFlags.MS_RELATIME,
  ];
  const flags: number[] = [];

  function append(index: number, value: number) {
    const flag = variable[index];
    if (flag === undefined) {
      flags.push(value);
      return;
    }
    append(index + 1, value);
    append(index + 1, value | flag);
  }

  append(0, base);
  return flags;
}

function codexBwrapAdditionalSyscalls() {
  const directMountFlags = [
    linuxMountFlags.MS_NOSUID | linuxMountFlags.MS_NODEV,
    linuxMountFlags.MS_NOSUID | linuxMountFlags.MS_NOEXEC,
    linuxMountFlags.MS_NOSUID | linuxMountFlags.MS_NODEV | linuxMountFlags.MS_NOEXEC,
    linuxMountFlags.MS_SILENT | linuxMountFlags.MS_BIND,
    linuxMountFlags.MS_SILENT | linuxMountFlags.MS_BIND | linuxMountFlags.MS_REC,
    linuxMountFlags.MS_SILENT | linuxMountFlags.MS_PRIVATE | linuxMountFlags.MS_REC,
    linuxMountFlags.MS_SILENT | linuxMountFlags.MS_SLAVE | linuxMountFlags.MS_REC,
    (linuxMountFlags.MS_MGC_VAL |
      linuxMountFlags.MS_BIND |
      linuxMountFlags.MS_SILENT |
      linuxMountFlags.MS_REC) >>>
      0,
  ].sort((left, right) => left - right);
  const mountFlags = [...directMountFlags, ...bindMountFlagAllowlist()];

  return [
    ...namespaceCloneFlags.map((flags) => allowSyscall("clone", 0, flags)),
    allowSyscall("unshare", 0, linuxCloneFlags.CLONE_NEWUSER),
    ...mountFlags.map((flags) => allowSyscall("mount", 3, flags)),
    allowSyscall("pivot_root"),
    allowSyscall("umount2", 1, 2),
  ];
}

function assertNonNegativeInteger(value: unknown, message: string): asserts value is number {
  assert.ok(typeof value === "number" && Number.isInteger(value) && value >= 0, message);
}

function assertSyscallRule(rule: unknown, description: string): asserts rule is SeccompRule {
  assertObject(rule, `${description} syscall rule`);
  assertArray(rule.names, `${description} syscall rule names must be an array.`);
  assert.ok(rule.names.length > 0, `${description} syscall rule must name at least one syscall.`);
  for (const name of rule.names) {
    assert.ok(typeof name === "string", `${description} syscall names must be strings.`);
    assert.ok(name.length > 0, `${description} syscall names must be non-empty.`);
  }
  assert.equal(typeof rule.action, "string", `${description} syscall action must be a string.`);
  if (rule.errnoRet !== undefined) {
    assertNonNegativeInteger(
      rule.errnoRet,
      `${description} syscall errnoRet must be a non-negative integer.`,
    );
  }
  if (rule.args !== undefined) {
    assertArray(rule.args, `${description} syscall args must be an array.`);
    for (const arg of rule.args) {
      assertObject(arg, `${description} syscall arg`);
      assertNonNegativeInteger(
        arg.index,
        `${description} syscall arg index must be a non-negative integer.`,
      );
      assert.equal(typeof arg.op, "string", `${description} syscall arg op must be a string.`);
      assertNonNegativeInteger(
        arg.value,
        `${description} syscall arg value must be a non-negative integer.`,
      );
      if (arg.valueTwo !== undefined) {
        assertNonNegativeInteger(
          arg.valueTwo,
          `${description} syscall arg valueTwo must be a non-negative integer.`,
        );
      }
    }
  }
}

function reviewedArchitectureGroupDescription() {
  return supportedSeccompArchitectureGroups
    .map((group) => [group.native, ...group.compatible].join(", "))
    .join(" or ");
}

function assertSupportedArchitectures(architectures: string[], description: string) {
  const matchingGroups = supportedSeccompArchitectureGroups.filter((group) => {
    const allowed = new Set([group.native, ...group.compatible]);
    return (
      architectures.includes(group.native) &&
      architectures.every((architecture) => allowed.has(architecture))
    );
  });

  assert.equal(
    matchingGroups.length,
    1,
    `${description} contains unsupported seccomp architecture grouping: ${architectures.join(
      ", ",
    )}. Codex bwrap syscall argument allowlists are reviewed only for native groups ${reviewedArchitectureGroupDescription()}.`,
  );
}

function assertReviewedCodexVersion(codexVersion: string) {
  assert.ok(
    reviewedCodexVersions.includes(codexVersion),
    `Codex seccomp profile verification is limited to reviewed Codex versions: ${reviewedCodexVersions.join(
      ", ",
    )}.`,
  );
}

function validateRuntimeDefaultSeccompProfile(
  profile: unknown,
  description = "RuntimeDefault seccomp profile",
): asserts profile is RuntimeDefaultSeccompProfile {
  assertObject(profile, description);
  assert.equal(
    profile.defaultAction,
    "SCMP_ACT_ERRNO",
    `${description} must default-deny with SCMP_ACT_ERRNO.`,
  );
  if (profile.defaultErrnoRet !== undefined) {
    assertNonNegativeInteger(
      profile.defaultErrnoRet,
      `${description} defaultErrnoRet must be a non-negative integer.`,
    );
  }
  assertArray(profile.architectures, `${description} must name architectures.`);
  assert.ok(
    profile.architectures.length > 0,
    `${description} must name at least one architecture.`,
  );
  for (const architecture of profile.architectures) {
    assert.ok(
      typeof architecture === "string",
      `${description} seccomp architectures must be strings.`,
    );
  }
  const architectures = profile.architectures.filter(
    (architecture): architecture is string => typeof architecture === "string",
  );
  assertSupportedArchitectures(architectures, description);
  assertArray(profile.syscalls, `${description} must contain syscall rules.`);
  assert.ok(profile.syscalls.length > 0, `${description} syscall rules must be non-empty.`);
  const rules = profile.syscalls.map((rule) => {
    assertSyscallRule(rule, description);
    return rule;
  });
  assert.ok(
    rules.some(
      (rule) =>
        rule.action === "SCMP_ACT_ERRNO" &&
        "errnoRet" in rule &&
        rule.errnoRet === 38 &&
        Array.isArray(rule.names) &&
        rule.names.includes("clone3"),
    ),
    `${description} must preserve the containerd clone3 ENOSYS rule.`,
  );
}

const defaultSeccompErrnoRet = 1;

function seccompArgumentMatches({ op, value, valueTwo = 0 }: SeccompArgument, actual: number) {
  switch (op) {
    case "SCMP_CMP_NE":
      return actual !== value;
    case "SCMP_CMP_LT":
      return actual < value;
    case "SCMP_CMP_LE":
      return actual <= value;
    case "SCMP_CMP_EQ":
      return actual === value;
    case "SCMP_CMP_GE":
      return actual >= value;
    case "SCMP_CMP_GT":
      return actual > value;
    case "SCMP_CMP_MASKED_EQ":
      if (
        !Number.isSafeInteger(actual) ||
        !Number.isSafeInteger(value) ||
        !Number.isSafeInteger(valueTwo)
      ) {
        return true;
      }
      return (BigInt(actual) & BigInt(value)) === BigInt(valueTwo);
    default:
      return true;
  }
}

function isRuleEquivalentToDefault(
  rule: SeccompRule,
  defaultAction: string,
  defaultErrnoRet?: number,
) {
  if (rule.action !== defaultAction) {
    return false;
  }
  if (defaultAction === "SCMP_ACT_ERRNO") {
    return (
      (rule.errnoRet ?? defaultSeccompErrnoRet) === (defaultErrnoRet ?? defaultSeccompErrnoRet)
    );
  }
  return true;
}

function denialOverlapsAddition(
  rule: SeccompRule,
  addition: SeccompRule,
  defaultAction: string,
  defaultErrnoRet?: number,
) {
  if (
    rule.action === "SCMP_ACT_ALLOW" ||
    rule.action === "SCMP_ACT_LOG" ||
    isRuleEquivalentToDefault(rule, defaultAction, defaultErrnoRet)
  ) {
    return false;
  }
  if (!rule.names.some((name) => addition.names.includes(name))) {
    return false;
  }
  // OCI seccomp (runc/crun) ORs conditions on the same argument index and ANDs
  // conditions on different indices. Conditions on indices unconstrained by the
  // added rule still overlap conservatively.
  const ruleArgs = rule.args ?? [];
  return (addition.args ?? []).every((added) => {
    const sameIndexArgs = ruleArgs.filter((arg) => arg.index === added.index);
    return (
      sameIndexArgs.length === 0 ||
      sameIndexArgs.some((arg) => seccompArgumentMatches(arg, added.value))
    );
  });
}

function deriveCodexBwrapProfile(
  baseline: unknown,
  { codexVersion = "0.164.0" }: { codexVersion?: string } = {},
) {
  assertReviewedCodexVersion(codexVersion);
  validateRuntimeDefaultSeccompProfile(baseline);
  const additions = codexBwrapAdditionalSyscalls();
  const denied = new Set(
    additions
      .filter((addition) =>
        baseline.syscalls.some((rule) =>
          denialOverlapsAddition(rule, addition, baseline.defaultAction, baseline.defaultErrnoRet),
        ),
      )
      .flatMap((addition) => addition.names),
  );
  assert.equal(
    denied.size,
    0,
    `RuntimeDefault seccomp profile explicitly denies ${[...denied].join(", ")}, which the bwrap rules must allow. Appending allow rules cannot override that deny (for example in a CRI-O baseline), so this generator does not support the baseline.`,
  );
  const profile = structuredClone(baseline);
  profile.syscalls = [...profile.syscalls, ...additions];
  return profile;
}

function buildCodexBwrapProfileArtifact({
  baseline,
  codexVersion,
}: {
  baseline: unknown;
  codexVersion: string;
}) {
  const profile = deriveCodexBwrapProfile(baseline, { codexVersion });
  validateRuntimeDefaultSeccompProfile(baseline);
  const baselineJson = stableJson(baseline);
  const profileJson = stableJson(profile);

  return {
    profile,
    profileJson,
    provenance: {
      codexVersion,
      sourceProvenance: codexBwrapSourceProvenance,
      architectures: profile.architectures,
      runtimeDefaultSha256: sha256Hex(baselineJson),
      profileSha256: sha256Hex(profileJson),
      addedRules: profile.syscalls.length - baseline.syscalls.length,
      proofLimits: [
        "Generated from an operator-captured RuntimeDefault OCI seccomp profile.",
        "Architecture proof is limited to native x86_64 with x86/x32 compat entries or native aarch64 with ARM compat entries.",
        "The generated profile must still be installed and verified on each selected node.",
      ],
    },
  };
}

export {
  assertReviewedCodexVersion,
  buildCodexBwrapProfileArtifact,
  codexBwrapAdditionalSyscalls,
  codexBwrapSourceProvenance,
  deriveCodexBwrapProfile,
  reviewedCodexVersions,
  sha256Hex,
  stableJson,
  supportedSeccompArchitectureGroups,
  validateRuntimeDefaultSeccompProfile,
};
