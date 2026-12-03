import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import {
  codexBwrapAdditionalSyscalls,
  deriveCodexBwrapProfile,
  validateRuntimeDefaultSeccompProfile,
} from "../../scripts/lib/codex-seccomp-profile.ts";
import {
  fixture,
  repositoryRoot,
  runtimeDefaultBaseline,
  writeJson,
} from "./codex-seccomp-preparation-fixture.ts";

const generatorPath = join(repositoryRoot, "scripts/generate-codex-seccomp.ts");

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseJsonObject(json: string, label: string): Record<string, unknown> {
  const value: unknown = JSON.parse(json);
  assert.ok(isJsonObject(value), `expected ${label} to be a JSON object`);
  return value;
}

export function registerSeccompProfileDerivationCases() {
  test("codex seccomp profile derivation preserves RuntimeDefault and adds only reviewed bwrap rules", () => {
    const profile = deriveCodexBwrapProfile(runtimeDefaultBaseline, {
      codexVersion: "0.164.0",
    });
    const added = profile.syscalls.slice(runtimeDefaultBaseline.syscalls.length);

    assert.deepEqual(profile.architectures, runtimeDefaultBaseline.architectures);
    assert.deepEqual(profile.syscalls.slice(0, runtimeDefaultBaseline.syscalls.length), [
      ...runtimeDefaultBaseline.syscalls,
    ]);
    assert.equal(profile.defaultAction, "SCMP_ACT_ERRNO");
    assert.equal(added.length, 78);
    assert.deepEqual(added, codexBwrapAdditionalSyscalls());
    assert.deepEqual(
      added.filter((rule) => rule.names.includes("unshare")),
      [
        {
          names: ["unshare"],
          action: "SCMP_ACT_ALLOW",
          args: [{ index: 0, op: "SCMP_CMP_EQ", value: 0x10000000 }],
        },
      ],
    );
    assert.deepEqual(
      added.filter((rule) => rule.names.includes("pivot_root")),
      [{ names: ["pivot_root"], action: "SCMP_ACT_ALLOW" }],
    );
    assert.deepEqual(
      added.filter((rule) => rule.names.includes("umount2")),
      [
        {
          names: ["umount2"],
          action: "SCMP_ACT_ALLOW",
          args: [{ index: 1, op: "SCMP_CMP_EQ", value: 2 }],
        },
      ],
    );
    assert.equal(
      added.some((rule) => rule.names.includes("clone3")),
      false,
      "clone3 must remain governed by the RuntimeDefault ENOSYS rule",
    );
  });

  test("codex seccomp profile derivation rejects unsupported baselines and versions", () => {
    assert.throws(
      () =>
        deriveCodexBwrapProfile({
          ...runtimeDefaultBaseline,
          defaultAction: "SCMP_ACT_ALLOW",
        }),
      /default-deny/,
    );
    assert.throws(
      () =>
        deriveCodexBwrapProfile({
          ...runtimeDefaultBaseline,
          syscalls: [{ names: ["read"], action: "SCMP_ACT_ALLOW" }],
        }),
      /clone3 ENOSYS/,
    );
    assert.throws(
      () =>
        deriveCodexBwrapProfile({
          ...runtimeDefaultBaseline,
          architectures: ["SCMP_ARCH_X86_64", "SCMP_ARCH_AARCH64"],
        }),
      /unsupported seccomp architecture grouping: SCMP_ARCH_X86_64, SCMP_ARCH_AARCH64/,
    );
    assert.throws(
      () =>
        deriveCodexBwrapProfile({
          ...runtimeDefaultBaseline,
          architectures: ["SCMP_ARCH_S390X", "SCMP_ARCH_S390"],
        }),
      /unsupported seccomp architecture grouping: SCMP_ARCH_S390X, SCMP_ARCH_S390/,
    );
    assert.throws(
      () =>
        deriveCodexBwrapProfile({
          ...runtimeDefaultBaseline,
          architectures: ["SCMP_ARCH_X86"],
        }),
      /unsupported seccomp architecture grouping: SCMP_ARCH_X86/,
    );
    assert.throws(
      () => deriveCodexBwrapProfile(runtimeDefaultBaseline, { codexVersion: "0.153.0" }),
      /reviewed Codex versions: 0\.152\.1, 0\.154\.0, 0\.156\.0/,
    );
  });

  test("codex seccomp profile derivation rejects CRI-O and other overriding denies for bwrap calls", () => {
    // CRI-O defaults to ENOSYS (38) and explicitly denies clone with EPERM (1) when any
    // of the seven CLONE_NEW* flags is set on index 0 (ORed in OCI seccomp).
    const crioCloneNamespaceFlags = [
      0x04000000, // CLONE_NEWUTS
      0x02000000, // CLONE_NEWCGROUP
      0x10000000, // CLONE_NEWUSER
      0x00020000, // CLONE_NEWNS
      0x20000000, // CLONE_NEWPID
      0x08000000, // CLONE_NEWIPC
      0x40000000, // CLONE_NEWNET
    ];
    const crioBaseline = {
      ...runtimeDefaultBaseline,
      defaultErrnoRet: 38,
      syscalls: [
        ...runtimeDefaultBaseline.syscalls,
        {
          names: ["clone"],
          action: "SCMP_ACT_ERRNO",
          errnoRet: 1,
          args: crioCloneNamespaceFlags.map((flag) => ({
            index: 0,
            op: "SCMP_CMP_MASKED_EQ",
            value: flag,
            valueTwo: flag,
          })),
        },
      ],
    };
    assert.throws(() => deriveCodexBwrapProfile(crioBaseline), /explicitly denies clone/);
    assert.doesNotThrow(() => validateRuntimeDefaultSeccompProfile(crioBaseline));

    // A non-default action (SCMP_ACT_KILL) and a deny constraining an argument index
    // unconstrained by the added allow rule must both be rejected conservatively.
    const killPivotRoot = {
      ...runtimeDefaultBaseline,
      syscalls: [
        ...runtimeDefaultBaseline.syscalls,
        { names: ["pivot_root"], action: "SCMP_ACT_KILL" },
      ],
    };
    assert.throws(() => deriveCodexBwrapProfile(killPivotRoot), /explicitly denies pivot_root/);

    const crossIndexDeny = {
      ...runtimeDefaultBaseline,
      defaultErrnoRet: 38,
      syscalls: [
        ...runtimeDefaultBaseline.syscalls,
        {
          names: ["clone"],
          action: "SCMP_ACT_ERRNO",
          errnoRet: 1,
          args: [{ index: 1, op: "SCMP_CMP_EQ", value: 0 }],
        },
      ],
    };
    assert.throws(() => deriveCodexBwrapProfile(crossIndexDeny), /explicitly denies clone/);
  });

  test("codex seccomp profile derivation admits default-equivalent and non-overlapping rules", () => {
    // runc/crun skip rules whose effective action + errno match the profile default,
    // so appended allow rules still apply on compatible baselines.
    const defaultEquivalentBaselines = [
      {
        ...runtimeDefaultBaseline,
        syscalls: [
          ...runtimeDefaultBaseline.syscalls,
          {
            names: ["clone"],
            action: "SCMP_ACT_ERRNO",
            errnoRet: 1,
            args: [{ index: 0, op: "SCMP_CMP_MASKED_EQ", value: 0x00020000, valueTwo: 0x00020000 }],
          },
        ],
      },
      {
        ...runtimeDefaultBaseline,
        syscalls: [
          ...runtimeDefaultBaseline.syscalls,
          { names: ["clone"], action: "SCMP_ACT_ERRNO" },
        ],
      },
      {
        ...runtimeDefaultBaseline,
        defaultErrnoRet: 38,
        syscalls: [
          ...runtimeDefaultBaseline.syscalls,
          {
            names: ["clone"],
            action: "SCMP_ACT_ERRNO",
            errnoRet: 38,
            args: [{ index: 0, op: "SCMP_CMP_MASKED_EQ", value: 0x10000000, valueTwo: 0x10000000 }],
          },
        ],
      },
    ];
    for (const baseline of defaultEquivalentBaselines) {
      assert.doesNotThrow(() => deriveCodexBwrapProfile(baseline));
    }

    const harmless = [
      {
        names: ["unshare"],
        action: "SCMP_ACT_ERRNO",
        errnoRet: 1,
        args: [{ index: 0, op: "SCMP_CMP_EQ", value: 0x40000000 }],
      },
      {
        names: ["unshare"],
        action: "SCMP_ACT_ERRNO",
        errnoRet: 1,
        args: [
          { index: 0, op: "SCMP_CMP_EQ", value: 0x40000000 },
          { index: 1, op: "SCMP_CMP_EQ", value: 0 },
        ],
      },
      { names: ["clone"], action: "SCMP_ACT_LOG" },
    ];
    for (const rule of harmless) {
      assert.doesNotThrow(() =>
        deriveCodexBwrapProfile({
          ...runtimeDefaultBaseline,
          defaultErrnoRet: 38,
          syscalls: [...runtimeDefaultBaseline.syscalls, rule],
        }),
      );
    }
  });

  test("codex seccomp profile derivation handles SCMP_CMP_MASKED_EQ high-bit and valueTwo edge cases", () => {
    // mount allows include MS_MGC_VAL (0xc0ed0000, bit 31 set); signed 32-bit bitwise ops would miss it.
    const deniesHighBitMount = {
      ...runtimeDefaultBaseline,
      defaultErrnoRet: 38,
      syscalls: [
        ...runtimeDefaultBaseline.syscalls,
        {
          names: ["mount"],
          action: "SCMP_ACT_ERRNO",
          errnoRet: 1,
          args: [{ index: 3, op: "SCMP_CMP_MASKED_EQ", value: 0xc0ed0000, valueTwo: 0xc0ed0000 }],
        },
      ],
    };
    assert.throws(() => deriveCodexBwrapProfile(deniesHighBitMount), /explicitly denies mount/);

    // Omitting valueTwo defaults to 0 (standard Go omitempty encoding for masked-zero checks).
    const deniesOmittedValueTwo = {
      ...runtimeDefaultBaseline,
      defaultErrnoRet: 38,
      syscalls: [
        ...runtimeDefaultBaseline.syscalls,
        {
          names: ["mount"],
          action: "SCMP_ACT_ERRNO",
          errnoRet: 1,
          args: [{ index: 3, op: "SCMP_CMP_MASKED_EQ", value: 0x80000000 }],
        },
      ],
    };
    assert.throws(() => deriveCodexBwrapProfile(deniesOmittedValueTwo), /explicitly denies mount/);

    // A mask above 32 bits must not wrap into a false match against 32-bit clone flags.
    const upperBitOnlyDeny = {
      ...runtimeDefaultBaseline,
      defaultErrnoRet: 38,
      syscalls: [
        ...runtimeDefaultBaseline.syscalls,
        {
          names: ["clone"],
          action: "SCMP_ACT_ERRNO",
          errnoRet: 1,
          args: [{ index: 0, op: "SCMP_CMP_MASKED_EQ", value: 0x100000000, valueTwo: 0x100000000 }],
        },
      ],
    };
    assert.doesNotThrow(() => deriveCodexBwrapProfile(upperBitOnlyDeny));

    for (const invalidValueTwo of [-1, 1.5, Number.NaN, "1"]) {
      assert.throws(
        () =>
          deriveCodexBwrapProfile({
            ...runtimeDefaultBaseline,
            syscalls: [
              ...runtimeDefaultBaseline.syscalls,
              {
                names: ["clone"],
                action: "SCMP_ACT_ERRNO",
                errnoRet: 38,
                args: [
                  {
                    index: 0,
                    op: "SCMP_CMP_MASKED_EQ",
                    value: 0x00020000,
                    valueTwo: invalidValueTwo,
                  },
                ],
              },
            ],
          }),
        /valueTwo must be a non-negative integer/,
      );
    }
  });

  test("codex seccomp profile derivation admits reviewed native architecture compat groups", () => {
    assert.deepEqual(
      deriveCodexBwrapProfile(
        {
          ...runtimeDefaultBaseline,
          architectures: ["SCMP_ARCH_X86_64", "SCMP_ARCH_X86", "SCMP_ARCH_X32"],
        },
        { codexVersion: "0.156.0" },
      ).architectures,
      ["SCMP_ARCH_X86_64", "SCMP_ARCH_X86", "SCMP_ARCH_X32"],
    );
    assert.deepEqual(
      deriveCodexBwrapProfile(
        { ...runtimeDefaultBaseline, architectures: ["SCMP_ARCH_AARCH64", "SCMP_ARCH_ARM"] },
        { codexVersion: "0.156.0" },
      ).architectures,
      ["SCMP_ARCH_AARCH64", "SCMP_ARCH_ARM"],
    );
  });

  test("offline codex seccomp generator writes immutable profile and nonsecret provenance", async (t) => {
    const root = await fixture(t);
    const baselinePath = join(root, "runtime-default.json");
    const profilePath = join(root, "codex-bwrap.json");
    const provenancePath = join(root, "codex-bwrap.provenance.json");
    await writeJson(baselinePath, { linux: { seccomp: runtimeDefaultBaseline } });

    const generated = spawnSync(
      process.execPath,
      [
        generatorPath,
        "--baseline",
        baselinePath,
        "--codex-version",
        "0.164.0",
        "--out",
        profilePath,
        "--provenance-out",
        provenancePath,
      ],
      { cwd: repositoryRoot, encoding: "utf8" },
    );

    assert.equal(generated.status, 0, generated.stderr);
    const summary = parseJsonObject(generated.stdout, "generator summary");
    const profile = parseJsonObject(await readFile(profilePath, "utf8"), "generated profile");
    const provenance = parseJsonObject(
      await readFile(provenancePath, "utf8"),
      "generator provenance",
    );
    assert.ok(Array.isArray(profile.syscalls), "expected generated profile syscalls");
    const syscalls: unknown[] = profile.syscalls;
    assert.equal(summary.profilePath, profilePath);
    assert.equal(summary.provenancePath, provenancePath);
    assert.deepEqual(syscalls.slice(0, runtimeDefaultBaseline.syscalls.length), [
      ...runtimeDefaultBaseline.syscalls,
    ]);
    assert.equal(provenance.codexVersion, "0.164.0");
    assert.ok(
      typeof summary.runtimeDefaultSha256 === "string" && typeof summary.profileSha256 === "string",
      "expected generator summary hashes",
    );
    assert.equal(provenance.runtimeDefaultSha256, summary.runtimeDefaultSha256);
    assert.equal(provenance.profileSha256, summary.profileSha256);
    assert.equal(provenance.addedRules, 78);
    assert.ok(Array.isArray(provenance.sourceProvenance));

    const overwrite = spawnSync(
      process.execPath,
      [
        generatorPath,
        "--baseline",
        baselinePath,
        "--codex-version",
        "0.164.0",
        "--out",
        profilePath,
        "--provenance-out",
        join(root, "other-provenance.json"),
      ],
      { cwd: repositoryRoot, encoding: "utf8" },
    );

    assert.equal(overwrite.status, 1);
    assert.match(overwrite.stderr, /already exists/);
  });

  test("offline codex seccomp generator rejects invalid arguments before writing outputs", async (t) => {
    const root = await fixture(t);
    const baselinePath = join(root, "runtime-default.json");
    const profilePath = join(root, "codex-bwrap.json");
    await writeJson(baselinePath, { linux: { seccomp: runtimeDefaultBaseline } });

    for (const args of [
      [
        "--baseline",
        baselinePath,
        "--codex-version",
        "0.156.0",
        "--out",
        profilePath,
        "--bogus",
        "1",
      ],
      [
        "--baseline",
        baselinePath,
        "--baseline",
        baselinePath,
        "--codex-version",
        "0.156.0",
        "--out",
        profilePath,
      ],
      [
        "--baseline",
        baselinePath,
        "--codex-version",
        "0.156.0",
        "--out",
        profilePath,
        "--provenance-out",
        profilePath,
      ],
    ]) {
      const generated = spawnSync(process.execPath, [generatorPath, ...args], {
        cwd: repositoryRoot,
        encoding: "utf8",
      });

      assert.equal(generated.status, 1);
      await assert.rejects(() => readFile(profilePath, "utf8"), { code: "ENOENT" });
    }
  });
}
