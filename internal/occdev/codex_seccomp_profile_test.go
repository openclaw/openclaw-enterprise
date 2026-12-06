package occdev

import (
	"bytes"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

const testRuntimeDefaultBaseline = `{
  "defaultAction": "SCMP_ACT_ERRNO",
  "architectures": [
    "SCMP_ARCH_X86_64",
    "SCMP_ARCH_X86",
    "SCMP_ARCH_X32"
  ],
  "syscalls": [
    {
      "names": [
        "read",
        "write"
      ],
      "action": "SCMP_ACT_ALLOW"
    },
    {
      "names": [
        "clone3"
      ],
      "action": "SCMP_ACT_ERRNO",
      "errnoRet": 38
    }
  ]
}`

func TestCodexBwrapAdditionalSyscallsExactRulesAndOrder(t *testing.T) {
	rules := codexBwrapAdditionalSyscalls()
	if len(rules) != 78 {
		t.Fatalf("got %d additional rules, want 78", len(rules))
	}

	// 3 clone rules.
	wantClone := []uint64{0x10020011, 0x38020011, 0x78020011}
	for i, want := range wantClone {
		rule := rules[i]
		if !slices.Equal(rule.Names, []string{"clone"}) || rule.Action != "SCMP_ACT_ALLOW" ||
			len(rule.Args) != 1 || rule.Args[0].Index != 0 || rule.Args[0].Op != "SCMP_CMP_EQ" || rule.Args[0].Value != want {
			t.Fatalf("clone rule %d = %+v, want value 0x%x", i, rule, want)
		}
	}

	// 1 unshare rule.
	unshare := rules[3]
	if !slices.Equal(unshare.Names, []string{"unshare"}) || unshare.Action != "SCMP_ACT_ALLOW" ||
		len(unshare.Args) != 1 || unshare.Args[0].Index != 0 || unshare.Args[0].Op != "SCMP_CMP_EQ" || unshare.Args[0].Value != 0x10000000 {
		t.Fatalf("unshare rule = %+v", unshare)
	}

	// 8 direct mount rules sorted ascending numerically as uint64 (MS_MGC_VAL sets bit 31).
	wantDirect := []uint64{
		0x00000006,
		0x0000000a,
		0x0000000e,
		0x00009000,
		0x0000d000,
		0x0004c000,
		0x0008c000,
		0xc0edd000,
	}
	for i, want := range wantDirect {
		rule := rules[4+i]
		if !slices.Equal(rule.Names, []string{"mount"}) || rule.Action != "SCMP_ACT_ALLOW" ||
			len(rule.Args) != 1 || rule.Args[0].Index != 3 || rule.Args[0].Op != "SCMP_CMP_EQ" || rule.Args[0].Value != want {
			t.Fatalf("direct mount rule %d = %+v, want value 0x%x", i, rule, want)
		}
	}

	// 64 bind-mount rules in recursive DFS order (without-flag before with-flag, NOT sorted).
	bindStart := 4 + len(wantDirect)
	base := uint64(0x9022) // MS_BIND | MS_SILENT | MS_REMOUNT | MS_NOSUID
	if got := rules[bindStart].Args[0].Value; got != base {
		t.Fatalf("first bind mount flag = 0x%x, want 0x%x", got, base)
	}
	// Last variable flag is MS_RELATIME (0x200000), toggled first in DFS.
	if got := rules[bindStart+1].Args[0].Value; got != base|0x200000 {
		t.Fatalf("second bind mount flag = 0x%x, want 0x%x (DFS order)", got, base|0x200000)
	}
	// Third entry toggles MS_NODIRATIME (0x800) without MS_RELATIME, smaller than entry 1.
	if got := rules[bindStart+2].Args[0].Value; got != base|0x800 {
		t.Fatalf("third bind mount flag = 0x%x, want 0x%x (unsorted DFS)", got, base|0x800)
	}
	for i := range 64 {
		rule := rules[bindStart+i]
		if !slices.Equal(rule.Names, []string{"mount"}) || len(rule.Args) != 1 || rule.Args[0].Index != 3 || rule.Args[0].Op != "SCMP_CMP_EQ" {
			t.Fatalf("bind mount rule %d = %+v", i, rule)
		}
	}

	// 1 pivot_root rule with no args.
	pivot := rules[76]
	if !slices.Equal(pivot.Names, []string{"pivot_root"}) || pivot.Action != "SCMP_ACT_ALLOW" || pivot.Args != nil {
		t.Fatalf("pivot_root rule = %+v", pivot)
	}

	// 1 umount2 rule with index 1 == 2.
	umount := rules[77]
	if !slices.Equal(umount.Names, []string{"umount2"}) || umount.Action != "SCMP_ACT_ALLOW" ||
		len(umount.Args) != 1 || umount.Args[0].Index != 1 || umount.Args[0].Op != "SCMP_CMP_EQ" || umount.Args[0].Value != 2 {
		t.Fatalf("umount2 rule = %+v", umount)
	}

	for _, rule := range rules {
		if slices.Contains(rule.Names, "clone3") {
			t.Fatal("clone3 must remain governed by the baseline ENOSYS rule")
		}
	}
}

func TestDeriveCodexBwrapProfileValidationAndArchGroups(t *testing.T) {
	for _, tc := range []struct {
		name    string
		version string
		input   string
		wantErr string
	}{
		{
			name:    "unreviewed version",
			version: "0.153.0",
			input:   testRuntimeDefaultBaseline,
			wantErr: "reviewed Codex versions: 0.152.1, 0.154.0, 0.156.0",
		},
		{
			name:    "null baseline",
			input:   `null`,
			wantErr: "must be an object",
		},
		{
			name:    "array baseline",
			input:   `[]`,
			wantErr: "must be an object",
		},
		{
			name:    "defaultAction allow",
			input:   `{"defaultAction":"SCMP_ACT_ALLOW","architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`,
			wantErr: "must default-deny with SCMP_ACT_ERRNO",
		},
		{
			name:    "negative defaultErrnoRet",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","defaultErrnoRet":-1,"architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`,
			wantErr: "defaultErrnoRet must be a non-negative integer",
		},
		{
			name:    "null defaultErrnoRet",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","defaultErrnoRet":null,"architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`,
			wantErr: "defaultErrnoRet must be a non-negative integer",
		},
		{
			name:    "empty architectures",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":[],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`,
			wantErr: "at least one architecture",
		},
		{
			name:    "mixed native architectures",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_X86_64","SCMP_ARCH_AARCH64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`,
			wantErr: "unsupported seccomp architecture grouping: SCMP_ARCH_X86_64, SCMP_ARCH_AARCH64",
		},
		{
			name:    "compat only x86",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_X86"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`,
			wantErr: "unsupported seccomp architecture grouping: SCMP_ARCH_X86",
		},
		{
			name:    "unknown s390x",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_S390X"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`,
			wantErr: "unsupported seccomp architecture grouping: SCMP_ARCH_S390X",
		},
		{
			name:    "empty syscalls",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_X86_64"],"syscalls":[]}`,
			wantErr: "syscall rules must be non-empty",
		},
		{
			name:    "missing clone3 ENOSYS",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["read"],"action":"SCMP_ACT_ALLOW"}]}`,
			wantErr: "clone3 ENOSYS",
		},
		{
			name:    "clone3 wrong errnoRet",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":1}]}`,
			wantErr: "clone3 ENOSYS",
		},
		{
			name:    "empty syscall name",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":[""],"action":"SCMP_ACT_ALLOW"},{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`,
			wantErr: "syscall names must be non-empty",
		},
		{
			name:    "invalid float valueTwo",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38,"args":[{"index":0,"op":"SCMP_CMP_MASKED_EQ","value":1,"valueTwo":1.5}]}]}`,
			wantErr: "valueTwo must be a non-negative integer",
		},
		{
			name:    "invalid negative valueTwo",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38,"args":[{"index":0,"op":"SCMP_CMP_MASKED_EQ","value":1,"valueTwo":-1}]}]}`,
			wantErr: "valueTwo must be a non-negative integer",
		},
		{
			name:    "invalid string valueTwo",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38,"args":[{"index":0,"op":"SCMP_CMP_MASKED_EQ","value":1,"valueTwo":"1"}]}]}`,
			wantErr: "valueTwo must be a non-negative integer",
		},
		{
			name:    "invalid null valueTwo",
			input:   `{"defaultAction":"SCMP_ACT_ERRNO","architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38,"args":[{"index":0,"op":"SCMP_CMP_MASKED_EQ","value":1,"valueTwo":null}]}]}`,
			wantErr: "valueTwo must be a non-negative integer",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := deriveCodexBwrapProfile(jsontext.Value(tc.input), tc.version)
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("got error %v, want substring %q", err, tc.wantErr)
			}
		})
	}

	for _, arches := range []string{
		`["SCMP_ARCH_X86_64"]`,
		`["SCMP_ARCH_X86_64","SCMP_ARCH_X86","SCMP_ARCH_X32"]`,
		`["SCMP_ARCH_AARCH64"]`,
		`["SCMP_ARCH_AARCH64","SCMP_ARCH_ARM"]`,
	} {
		raw := `{"defaultAction":"SCMP_ACT_ERRNO","architectures":` + arches + `,"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`
		if _, err := deriveCodexBwrapProfile(jsontext.Value(raw), "0.164.0"); err != nil {
			t.Fatalf("expected architectures %s to be accepted, got %v", arches, err)
		}
	}
}

func TestDeriveCodexBwrapProfileOverridingDenies(t *testing.T) {
	wrap := func(extraHeader, extraRule string) jsontext.Value {
		return jsontext.Value(`{"defaultAction":"SCMP_ACT_ERRNO"` + extraHeader + `,"architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38},` + extraRule + `]}`)
	}

	for _, tc := range []struct {
		name    string
		header  string
		rule    string
		wantErr string
	}{
		{
			name:    "CRI-O clone masked eq",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["clone"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":0,"op":"SCMP_CMP_MASKED_EQ","value":67108864,"valueTwo":67108864},{"index":0,"op":"SCMP_CMP_MASKED_EQ","value":268435456,"valueTwo":268435456}]}`,
			wantErr: "explicitly denies clone",
		},
		{
			name:    "kill pivot_root",
			rule:    `{"names":["pivot_root"],"action":"SCMP_ACT_KILL"}`,
			wantErr: "explicitly denies pivot_root",
		},
		{
			name:    "cross-index unconstrained conservative overlap",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["clone"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":1,"op":"SCMP_CMP_EQ","value":0}]}`,
			wantErr: "explicitly denies clone",
		},
		{
			name:    "high-bit MS_MGC_VAL mount deny",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["mount"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":3,"op":"SCMP_CMP_MASKED_EQ","value":3236757504,"valueTwo":3236757504}]}`,
			wantErr: "explicitly denies mount",
		},
		{
			name:    "omitted valueTwo defaults to zero",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["mount"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":3,"op":"SCMP_CMP_MASKED_EQ","value":2147483648}]}`,
			wantErr: "explicitly denies mount",
		},
		{
			name:    "unknown op conservatively overlaps",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["unshare"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":0,"op":"SCMP_CMP_FUTURE","value":0}]}`,
			wantErr: "explicitly denies unshare",
		},
		{
			name:    "SCMP_CMP_NE match",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["umount2"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":1,"op":"SCMP_CMP_NE","value":1}]}`,
			wantErr: "explicitly denies umount2",
		},
		{
			name:    "SCMP_CMP_LT match",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["umount2"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":1,"op":"SCMP_CMP_LT","value":3}]}`,
			wantErr: "explicitly denies umount2",
		},
		{
			name:    "SCMP_CMP_LE match",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["umount2"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":1,"op":"SCMP_CMP_LE","value":2}]}`,
			wantErr: "explicitly denies umount2",
		},
		{
			name:    "SCMP_CMP_GE match",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["umount2"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":1,"op":"SCMP_CMP_GE","value":2}]}`,
			wantErr: "explicitly denies umount2",
		},
		{
			name:    "SCMP_CMP_GT match",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["umount2"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":1,"op":"SCMP_CMP_GT","value":1}]}`,
			wantErr: "explicitly denies umount2",
		},
		{
			name:    "omitted rule errnoRet defaults to 1 differing from default 38",
			header:  `,"defaultErrnoRet":38`,
			rule:    `{"names":["unshare"],"action":"SCMP_ACT_ERRNO"}`,
			wantErr: "explicitly denies unshare",
		},
	} {
		t.Run("reject/"+tc.name, func(t *testing.T) {
			_, err := deriveCodexBwrapProfile(wrap(tc.header, tc.rule), "0.164.0")
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("got error %v, want substring %q", err, tc.wantErr)
			}
		})
	}

	for _, tc := range []struct {
		name   string
		header string
		rule   string
	}{
		{
			name: "default equivalent explicit errnoRet 1",
			rule: `{"names":["clone"],"action":"SCMP_ACT_ERRNO","errnoRet":1}`,
		},
		{
			name: "default equivalent omitted errnoRet",
			rule: `{"names":["clone"],"action":"SCMP_ACT_ERRNO"}`,
		},
		{
			name:   "default equivalent errnoRet 38",
			header: `,"defaultErrnoRet":38`,
			rule:   `{"names":["clone"],"action":"SCMP_ACT_ERRNO","errnoRet":38}`,
		},
		{
			name:   "SCMP_ACT_LOG harmless",
			header: `,"defaultErrnoRet":38`,
			rule:   `{"names":["clone"],"action":"SCMP_ACT_LOG"}`,
		},
		{
			name:   "SCMP_ACT_ALLOW harmless",
			header: `,"defaultErrnoRet":38`,
			rule:   `{"names":["clone"],"action":"SCMP_ACT_ALLOW"}`,
		},
		{
			name:   "non-overlapping unshare flag",
			header: `,"defaultErrnoRet":38`,
			rule:   `{"names":["unshare"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":0,"op":"SCMP_CMP_EQ","value":1073741824}]}`,
		},
		{
			name:   "AND across indices fails on index 0",
			header: `,"defaultErrnoRet":38`,
			rule:   `{"names":["unshare"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":0,"op":"SCMP_CMP_EQ","value":1073741824},{"index":1,"op":"SCMP_CMP_EQ","value":0}]}`,
		},
		{
			name:   "mask above 32 bits does not wrap",
			header: `,"defaultErrnoRet":38`,
			rule:   `{"names":["clone"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":0,"op":"SCMP_CMP_MASKED_EQ","value":4294967296,"valueTwo":4294967296}]}`,
		},
		{
			name:   "non-matching LT and GT",
			header: `,"defaultErrnoRet":38`,
			rule:   `{"names":["umount2"],"action":"SCMP_ACT_ERRNO","errnoRet":1,"args":[{"index":1,"op":"SCMP_CMP_LT","value":2},{"index":1,"op":"SCMP_CMP_GT","value":2}]}`,
		},
	} {
		t.Run("admit/"+tc.name, func(t *testing.T) {
			if _, err := deriveCodexBwrapProfile(wrap(tc.header, tc.rule), "0.164.0"); err != nil {
				t.Fatalf("expected rule to be admitted, got %v", err)
			}
		})
	}
}

func TestValidateLocalhostProfileName(t *testing.T) {
	if err := validateLocalhostProfileName("openclaw/codex-0.164.0-" + strings.Repeat("a", 64) + ".json"); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	for _, bad := range []string{
		"",
		"/openclaw/codex.json",
		"openclaw//codex.json",
		"openclaw/./codex.json",
		"openclaw/../codex.json",
		"openclaw\\codex.json",
		"openclaw/unconfined.json",
		"openclaw/UnCoNfInEd-profile.json",
		"openclaw/",
	} {
		if err := validateLocalhostProfileName(bad); err == nil {
			t.Errorf("expected %q to be rejected", bad)
		}
	}
}

func TestJSONDeepEqual(t *testing.T) {
	for _, tc := range []struct {
		name  string
		left  string
		right string
		want  bool
	}{
		{"reordered object keys", `{"a":1,"b":{"x":true,"y":[1,2]}}`, `{"b":{"y":[1,2],"x":true},"a":1}`, true},
		{"numeric equivalence", `{"v":1}`, `{"v":1.0}`, true},
		{"large uint64 exact match", `{"v":18446744073709551615}`, `{"v":18446744073709551615}`, true},
		{"large uint64 mismatch beyond float64", `{"v":18446744073709551615}`, `{"v":18446744073709551614}`, false},
		{"array order matters", `[1,2]`, `[2,1]`, false},
		{"null vs missing key", `{"a":null}`, `{}`, false},
		{"number vs string", `{"a":1}`, `{"a":"1"}`, false},
		{"bool vs number", `{"a":false}`, `{"a":0}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got, err := jsonDeepEqual(jsontext.Value(tc.left), jsontext.Value(tc.right))
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if got != tc.want {
				t.Fatalf("got %t, want %t", got, tc.want)
			}
		})
	}
}

func TestFormatStableJSONNumericNormalization(t *testing.T) {
	input := `{"negZero":-0,"negZeroFloat":-0.0,"negZeroExp":-0e0,"negUnderflow":-1e-400,"bigInt53Plus1":9007199254740993.0,"maxUint64Float":18446744073709551615.0,"minInt64Float":-9223372036854775808.0,"frac":1.5}`
	got, err := formatStableJSON(jsontext.Value(input))
	if err != nil {
		t.Fatal(err)
	}
	want := "{\n" +
		"  \"negZero\": 0,\n" +
		"  \"negZeroFloat\": 0,\n" +
		"  \"negZeroExp\": 0,\n" +
		"  \"negUnderflow\": 0,\n" +
		"  \"bigInt53Plus1\": 9007199254740993,\n" +
		"  \"maxUint64Float\": 18446744073709551615,\n" +
		"  \"minInt64Float\": -9223372036854775808,\n" +
		"  \"frac\": 1.5\n" +
		"}\n"
	if string(got) != want {
		t.Fatalf("got:\n%s\nwant:\n%s", got, want)
	}
}

func TestCodexSandboxProbeScriptParity(t *testing.T) {
	sourcePath := filepath.Join("..", "..", "scripts", "lib", "codex-sandbox-probe.sh")
	diskBytes, err := os.ReadFile(sourcePath)
	if err != nil {
		t.Fatalf("read %s: %v", sourcePath, err)
	}
	if !bytes.Equal([]byte(codexSandboxProbeScript), diskBytes) {
		t.Fatalf("embedded codex_sandbox_probe.sh differs from %s", sourcePath)
	}
}

func TestCodexSeccompProfileCrossLanguageParity(t *testing.T) {
	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Skip("node not on PATH; skipping cross-language TypeScript parity test")
	}

	baselines := []struct {
		name string
		raw  string
	}{
		{
			name: "standard x86_64",
			raw:  testRuntimeDefaultBaseline,
		},
		{
			name: "non-alphabetical keys unknown fields and aarch64",
			raw: `{
  "listenerMetadata": "opaque-meta",
  "syscalls": [
    {
      "comment": "keep me",
      "action": "SCMP_ACT_ALLOW",
      "names": ["read", "close"],
      "includes": {},
      "excludes": {"caps": []}
    },
    {
      "errnoRet": 38,
      "names": ["clone3"],
      "action": "SCMP_ACT_ERRNO",
      "args": []
    }
  ],
  "defaultErrnoRet": 1,
  "architectures": ["SCMP_ARCH_AARCH64", "SCMP_ARCH_ARM"],
  "defaultAction": "SCMP_ACT_ERRNO",
  "flags": ["SECCOMP_FILTER_FLAG_LOG"]
}`,
		},
		{
			name: "escaped string and float integer",
			raw:  `{"defaultAction":"SCMP_ACT_ERRNO","defaultErrnoRet":1.0,"comment":"\u0041<>&","architectures":["SCMP_ARCH_X86_64"],"syscalls":[{"names":["clone3"],"action":"SCMP_ACT_ERRNO","errnoRet":38}]}`,
		},
	}

	const script = `
import {
  codexBwrapSourceProvenance,
  deriveCodexBwrapProfile,
  reviewedCodexVersions,
  sha256Hex,
  stableJson,
} from "../../scripts/lib/codex-seccomp-profile.ts";
import { developmentCodexProfileName } from "../../scripts/lib/codex-seccomp-k3d.ts";

const input = JSON.parse(process.argv[1]);
const results = input.map(({ name, raw }) => {
  const baseline = JSON.parse(raw);
  const derived = deriveCodexBwrapProfile(baseline, { codexVersion: "0.164.0" });
  const profileJson = stableJson(derived);
  return {
    name,
    baselineJson: stableJson(baseline),
    profileJson,
    profileSha256: sha256Hex(profileJson),
    profileName: developmentCodexProfileName(derived, "0.164.0"),
  };
});
process.stdout.write(JSON.stringify({
  reviewedCodexVersions,
  sourceProvenance: codexBwrapSourceProvenance,
  results,
}));
`
	type payloadEntry struct {
		Name string `json:"name"`
		Raw  string `json:"raw"`
	}
	payload := make([]payloadEntry, len(baselines))
	for i, b := range baselines {
		payload[i] = payloadEntry{Name: b.name, Raw: b.raw}
	}
	encodedPayload, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(nodeBin, "--input-type=module", "-e", script, string(encodedPayload))
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("node parity script failed: %v\n%s", err, out)
	}
	var ts struct {
		ReviewedCodexVersions []string                            `json:"reviewedCodexVersions"`
		SourceProvenance      []codexSeccompSourceProvenanceEntry `json:"sourceProvenance"`
		Results               []struct {
			Name          string `json:"name"`
			BaselineJSON  string `json:"baselineJson"`
			ProfileJSON   string `json:"profileJson"`
			ProfileSHA256 string `json:"profileSha256"`
			ProfileName   string `json:"profileName"`
		} `json:"results"`
	}
	if err := json.Unmarshal(out, &ts); err != nil {
		t.Fatalf("decode node parity output: %v", err)
	}

	if !slices.Equal(reviewedCodexVersions, ts.ReviewedCodexVersions) {
		t.Fatalf("reviewedCodexVersions mismatch:\nGo: %v\nTS: %v", reviewedCodexVersions, ts.ReviewedCodexVersions)
	}
	if !slices.Equal(codexBwrapSourceProvenance, ts.SourceProvenance) {
		t.Fatalf("sourceProvenance mismatch:\nGo: %+v\nTS: %+v", codexBwrapSourceProvenance, ts.SourceProvenance)
	}
	if len(codexBwrapSourceProvenance) != 14 {
		t.Fatalf("expected 14 sourceProvenance entries, got %d", len(codexBwrapSourceProvenance))
	}

	for i, b := range baselines {
		t.Run(b.name, func(t *testing.T) {
			goBaseline, err := formatStableJSON(jsontext.Value(b.raw))
			if err != nil {
				t.Fatal(err)
			}
			if string(goBaseline) != ts.Results[i].BaselineJSON {
				t.Fatalf("baseline stableJSON mismatch:\n--- Go ---\n%s\n--- TS ---\n%s", goBaseline, ts.Results[i].BaselineJSON)
			}
			goDerived, err := deriveCodexBwrapProfile(jsontext.Value(b.raw), "0.164.0")
			if err != nil {
				t.Fatal(err)
			}
			if string(goDerived) != ts.Results[i].ProfileJSON {
				t.Fatalf("derived profile JSON mismatch (Go len=%d, TS len=%d)", len(goDerived), len(ts.Results[i].ProfileJSON))
			}
			if got := sha256HexBytes(goDerived); got != ts.Results[i].ProfileSHA256 {
				t.Fatalf("profile SHA-256 = %s, want %s", got, ts.Results[i].ProfileSHA256)
			}
			goName, err := developmentCodexProfileName(goDerived, "0.164.0")
			if err != nil {
				t.Fatal(err)
			}
			if goName != ts.Results[i].ProfileName {
				t.Fatalf("profileName = %s, want %s", goName, ts.Results[i].ProfileName)
			}
		})
	}
}
