package occdev

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"fmt"
	"io"
	"math"
	"math/big"
	"path"
	"slices"
	"strconv"
	"strings"
)

const (
	defaultDevelopmentCodexVersion        = "0.164.0"
	defaultSeccompErrnoRet         uint64 = 1
)

// reviewedCodexVersions lists the Codex releases whose bubblewrap namespace and
// mount flag requirements have been reviewed against the appended seccomp rules.
var reviewedCodexVersions = []string{
	"0.152.1",
	"0.154.0",
	"0.156.0",
	"0.158.0",
	"0.160.0",
	"0.163.0-alpha.1",
	"0.163.0-alpha.2",
	"0.164.0",
}

type seccompArchitectureGroup struct {
	native     string
	compatible []string
}

var supportedSeccompArchitectureGroups = []seccompArchitectureGroup{
	{
		native:     "SCMP_ARCH_X86_64",
		compatible: []string{"SCMP_ARCH_X86", "SCMP_ARCH_X32"},
	},
	{
		native:     "SCMP_ARCH_AARCH64",
		compatible: []string{"SCMP_ARCH_ARM"},
	},
}

type codexSeccompSourceProvenanceEntry struct {
	Name   string `json:"name"`
	Source string `json:"source"`
	SHA256 string `json:"sha256,omitempty"`
}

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
var codexBwrapSourceProvenance = []codexSeccompSourceProvenanceEntry{
	{
		Name:   "containerd RuntimeDefault seccomp",
		Source: "operator-captured RuntimeDefault OCI runtimeSpec.linux.seccomp",
	},
	{
		Name:   "Codex 0.152.1 and 0.154.0 bubblewrap launcher",
		Source: "openai/codex rust-v0.152.1 and rust-v0.154.0 codex-rs/linux-sandbox/src/bwrap.rs",
		SHA256: "bfce8aa44048b2441a7c02b301fe7366ae1b8b9ddd8ff8518711cd874a9e749e",
	},
	{
		Name:   "Codex 0.156.0 bubblewrap launcher",
		Source: "openai/codex rust-v0.156.0 codex-rs/linux-sandbox/src/bwrap.rs",
		SHA256: "e1c2a7a0ac805a70f3531ff7d584970b023da2d59fc221e0cb6bd0fa0c31729d",
	},
	{
		Name:   "Codex 0.158.0 bubblewrap launcher",
		Source: "openai/codex rust-v0.158.0 codex-rs/linux-sandbox/src/bwrap.rs",
		SHA256: "0049ed2a31ad66150d1f7e07056bf1732b6ae3c5e8f6ac33749b36475e069069",
	},
	{
		Name:   "Codex 0.160.0 bubblewrap launcher",
		Source: "openai/codex rust-v0.160.0 codex-rs/linux-sandbox/src/bwrap.rs",
		SHA256: "1d3dfe853f9b5f1cafd7283cf760e38ff739eb7c1ac54650ae2ed510b92b870a",
	},
	{
		Name:   "Codex 0.158.0 and 0.160.0 sandbox entry point",
		Source: "openai/codex rust-v0.158.0 and rust-v0.160.0 codex-rs/linux-sandbox/src/linux_run_main.rs",
		SHA256: "0dd784f70ff95b16c97dd9e8420c30db2ff39002a57e357c6da686c353464270",
	},
	{
		Name:   "Codex 0.163.0-alpha.1 and 0.163.0-alpha.2 bubblewrap launcher",
		Source: "openai/codex rust-v0.163.0-alpha.1 and rust-v0.163.0-alpha.2 codex-rs/linux-sandbox/src/bwrap.rs",
		SHA256: "4249718b4b50fa385ce27c539961d68c46a59f63fce4428a6380e43aa02c7b89",
	},
	{
		Name:   "Codex 0.163.0-alpha.1 and 0.163.0-alpha.2 sandbox entry point",
		Source: "openai/codex rust-v0.163.0-alpha.1 and rust-v0.163.0-alpha.2 codex-rs/linux-sandbox/src/linux_run_main.rs",
		SHA256: "3109246473ef2f8132c2d6555bec5b8116612ce58f28927608f322ac5c3fd8b1",
	},
	{
		Name:   "Codex 0.163.0-alpha.1 and 0.163.0-alpha.2 permission-aware launcher selection",
		Source: "openai/codex rust-v0.163.0-alpha.1 and rust-v0.163.0-alpha.2 codex-rs/linux-sandbox/src/launcher.rs",
		SHA256: "28da335d8f5647d1b401df74fe0fb4c67d4f59bc1e7f6f566cf7e9d7e28da45a",
	},
	{
		Name:   "Codex 0.164.0 bubblewrap launcher",
		Source: "openai/codex rust-v0.164.0 codex-rs/linux-sandbox/src/bwrap.rs",
		SHA256: "69a23ea16d525de5938c1fd47561c90d6047eb58f9864ca47749d696e5d9fa76",
	},
	{
		Name:   "Codex 0.164.0 sandbox entry point",
		Source: "openai/codex rust-v0.164.0 codex-rs/linux-sandbox/src/linux_run_main.rs",
		SHA256: "2c8cdf628b8b8467cccf38227cada5295f5cb6a04888b860ea1b882fe2d19d53",
	},
	{
		Name:   "Codex 0.164.0 permission-aware launcher selection",
		Source: "openai/codex rust-v0.164.0 codex-rs/linux-sandbox/src/launcher.rs",
		SHA256: "2121245986b3eace784d404d27cfe44612929206ebc008a7c617db05fa53151b",
	},
	{
		Name:   "bubblewrap mount setup",
		Source: "openai/codex rust-v0.152.1, rust-v0.154.0, rust-v0.156.0, rust-v0.158.0, rust-v0.160.0, rust-v0.163.0-alpha.1, rust-v0.163.0-alpha.2 and rust-v0.164.0 codex-rs/vendor/bubblewrap/bubblewrap.c",
		SHA256: "9bc38fb46080b6854e0c414ccb5fbd369d9d7c0230fdfa877283d31aef0c5720",
	},
	{
		Name:   "bubblewrap bind mount flags",
		Source: "openai/codex rust-v0.152.1, rust-v0.154.0, rust-v0.156.0, rust-v0.158.0, rust-v0.160.0, rust-v0.163.0-alpha.1, rust-v0.163.0-alpha.2 and rust-v0.164.0 codex-rs/vendor/bubblewrap/bind-mount.c",
		SHA256: "19a6ae020803e342667dd562efab027967b1c1f2965525ec7ee09521554f8f71",
	},
}

const (
	linuxSIGCHLD      uint64 = 0x00000011
	linuxCloneNewNS   uint64 = 0x00020000
	linuxCloneNewUser uint64 = 0x10000000
	linuxCloneNewIPC  uint64 = 0x08000000
	linuxCloneNewPID  uint64 = 0x20000000
	linuxCloneNewNet  uint64 = 0x40000000

	linuxMSReadOnly   uint64 = 0x00000001
	linuxMSNoSUID     uint64 = 0x00000002
	linuxMSNoDev      uint64 = 0x00000004
	linuxMSNoExec     uint64 = 0x00000008
	linuxMSRemount    uint64 = 0x00000020
	linuxMSNoATime    uint64 = 0x00000400
	linuxMSNoDirATime uint64 = 0x00000800
	linuxMSBind       uint64 = 0x00001000
	linuxMSRec        uint64 = 0x00004000
	linuxMSSilent     uint64 = 0x00008000
	linuxMSPrivate    uint64 = 0x00040000
	linuxMSSlave      uint64 = 0x00080000
	linuxMSRelATime   uint64 = 0x00200000
	linuxMSMGCVal     uint64 = 0xc0ed0000
)

type seccompArgument struct {
	Index    uint64  `json:"index"`
	Op       string  `json:"op"`
	Value    uint64  `json:"value"`
	ValueTwo *uint64 `json:"valueTwo,omitempty"`
}

type seccompRule struct {
	Names    []string          `json:"names"`
	Action   string            `json:"action"`
	ErrnoRet *uint64           `json:"errnoRet,omitempty"`
	Args     []seccompArgument `json:"args,omitempty"`
}

type validatedRuntimeDefaultSeccomp struct {
	defaultAction   string
	defaultErrnoRet *uint64
	syscalls        []seccompRule
}

type jsonObjectMember struct {
	name  string
	value jsontext.Value
}

func sha256HexBytes(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func allowSyscallNoArgs(name string) seccompRule {
	return seccompRule{
		Names:  []string{name},
		Action: "SCMP_ACT_ALLOW",
	}
}

func allowSyscallEq(name string, index, value uint64) seccompRule {
	return seccompRule{
		Names:  []string{name},
		Action: "SCMP_ACT_ALLOW",
		Args: []seccompArgument{
			{
				Index: index,
				Op:    "SCMP_CMP_EQ",
				Value: value,
			},
		},
	}
}

// bindMountFlagAllowlist enumerates the 64 reviewed bind-remount flag masks in
// recursive depth-first order (without-flag before with-flag), matching
// scripts/lib/codex-seccomp-profile.ts verbatim.
func bindMountFlagAllowlist() []uint64 {
	base := linuxMSBind | linuxMSSilent | linuxMSRemount | linuxMSNoSUID
	variable := []uint64{
		linuxMSReadOnly,
		linuxMSNoDev,
		linuxMSNoExec,
		linuxMSNoATime,
		linuxMSNoDirATime,
		linuxMSRelATime,
	}
	flags := make([]uint64, 0, 1<<len(variable))
	var appendFlags func(index int, value uint64)
	appendFlags = func(index int, value uint64) {
		if index == len(variable) {
			flags = append(flags, value)
			return
		}
		appendFlags(index+1, value)
		appendFlags(index+1, value|variable[index])
	}
	appendFlags(0, base)
	return flags
}

// codexBwrapAdditionalSyscalls returns the 78 reviewed SCMP_ACT_ALLOW rules
// appended to containerd's RuntimeDefault profile for Codex bubblewrap.
func codexBwrapAdditionalSyscalls() []seccompRule {
	mountNSClone := linuxCloneNewUser | linuxCloneNewNS | linuxSIGCHLD
	namespaceCloneFlags := []uint64{
		mountNSClone,
		mountNSClone | linuxCloneNewPID | linuxCloneNewIPC,
		mountNSClone | linuxCloneNewNet | linuxCloneNewPID | linuxCloneNewIPC,
	}
	directMountFlags := []uint64{
		linuxMSNoSUID | linuxMSNoDev,
		linuxMSNoSUID | linuxMSNoExec,
		linuxMSNoSUID | linuxMSNoDev | linuxMSNoExec,
		linuxMSSilent | linuxMSBind,
		linuxMSSilent | linuxMSBind | linuxMSRec,
		linuxMSSilent | linuxMSPrivate | linuxMSRec,
		linuxMSSilent | linuxMSSlave | linuxMSRec,
		linuxMSMGCVal | linuxMSBind | linuxMSSilent | linuxMSRec,
	}
	slices.Sort(directMountFlags)

	bindFlags := bindMountFlagAllowlist()
	rules := make([]seccompRule, 0, len(namespaceCloneFlags)+1+len(directMountFlags)+len(bindFlags)+2)
	for _, flags := range namespaceCloneFlags {
		rules = append(rules, allowSyscallEq("clone", 0, flags))
	}
	rules = append(rules, allowSyscallEq("unshare", 0, linuxCloneNewUser))
	for _, flags := range directMountFlags {
		rules = append(rules, allowSyscallEq("mount", 3, flags))
	}
	for _, flags := range bindFlags {
		rules = append(rules, allowSyscallEq("mount", 3, flags))
	}
	rules = append(rules, allowSyscallNoArgs("pivot_root"))
	rules = append(rules, allowSyscallEq("umount2", 1, 2))
	return rules
}

func validateReviewedCodexVersion(codexVersion string) error {
	if !slices.Contains(reviewedCodexVersions, codexVersion) {
		return fmt.Errorf(
			"Codex seccomp profile verification is limited to reviewed Codex versions: %s.",
			strings.Join(reviewedCodexVersions, ", "),
		)
	}
	return nil
}

func validateLocalhostProfileName(profileName string) error {
	if profileName == "" {
		return fmt.Errorf("Codex seccomp profile name must be non-empty.")
	}
	if path.IsAbs(profileName) {
		return fmt.Errorf("Codex seccomp profile name must be relative.")
	}
	for _, part := range strings.Split(profileName, "/") {
		if part == "" || part == "." || part == ".." {
			return fmt.Errorf("Codex seccomp profile name must not traverse directories.")
		}
	}
	if strings.Contains(profileName, "\\") {
		return fmt.Errorf("Codex seccomp profile name must use POSIX path separators.")
	}
	if strings.Contains(strings.ToLower(profileName), "unconfined") {
		return fmt.Errorf("Codex seccomp profile name must not select unconfined mode.")
	}
	return nil
}

func developmentCodexProfileName(profileJSON []byte, codexVersion string) (string, error) {
	if err := validateReviewedCodexVersion(codexVersion); err != nil {
		return "", err
	}
	name := fmt.Sprintf("openclaw/codex-%s-%s.json", codexVersion, sha256HexBytes(profileJSON))
	if err := validateLocalhostProfileName(name); err != nil {
		return "", err
	}
	return name, nil
}

func reviewedArchitectureGroupDescription() string {
	parts := make([]string, 0, len(supportedSeccompArchitectureGroups))
	for _, group := range supportedSeccompArchitectureGroups {
		members := make([]string, 0, 1+len(group.compatible))
		members = append(members, group.native)
		members = append(members, group.compatible...)
		parts = append(parts, strings.Join(members, ", "))
	}
	return strings.Join(parts, " or ")
}

func validateSupportedArchitectures(architectures []string, description string) error {
	matches := 0
	for _, group := range supportedSeccompArchitectureGroups {
		if !slices.Contains(architectures, group.native) {
			continue
		}
		allAllowed := true
		for _, arch := range architectures {
			if arch != group.native && !slices.Contains(group.compatible, arch) {
				allAllowed = false
				break
			}
		}
		if allAllowed {
			matches++
		}
	}
	if matches != 1 {
		return fmt.Errorf(
			"%s contains unsupported seccomp architecture grouping: %s. Codex bwrap syscall argument allowlists are reviewed only for native groups %s.",
			description,
			strings.Join(architectures, ", "),
			reviewedArchitectureGroupDescription(),
		)
	}
	return nil
}

func decodeOrderedObject(raw jsontext.Value, description string) ([]jsonObjectMember, error) {
	dec := jsontext.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.ReadToken()
	if err != nil || tok.Kind() != '{' {
		return nil, fmt.Errorf("%s must be an object.", description)
	}
	var members []jsonObjectMember
	for dec.PeekKind() != '}' {
		keyTok, err := dec.ReadToken()
		if err != nil {
			return nil, fmt.Errorf("%s must be an object.", description)
		}
		key := keyTok.String()
		val, err := dec.ReadValue()
		if err != nil {
			return nil, fmt.Errorf("%s must be an object.", description)
		}
		members = append(members, jsonObjectMember{
			name:  key,
			value: val.Clone(),
		})
	}
	if _, err := dec.ReadToken(); err != nil {
		return nil, fmt.Errorf("%s must be an object.", description)
	}
	if _, err := dec.ReadToken(); err != io.EOF {
		return nil, fmt.Errorf("%s must be an object.", description)
	}
	return members, nil
}

func findObjectMember(members []jsonObjectMember, name string) (jsontext.Value, bool) {
	for _, member := range members {
		if member.name == name {
			return member.value, true
		}
	}
	return nil, false
}

func decodeJSONArray(raw jsontext.Value, message string) ([]jsontext.Value, error) {
	dec := jsontext.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.ReadToken()
	if err != nil || tok.Kind() != '[' {
		return nil, fmt.Errorf("%s", message)
	}
	items := make([]jsontext.Value, 0)
	for dec.PeekKind() != ']' {
		val, err := dec.ReadValue()
		if err != nil {
			return nil, fmt.Errorf("%s", message)
		}
		items = append(items, val.Clone())
	}
	if _, err := dec.ReadToken(); err != nil {
		return nil, fmt.Errorf("%s", message)
	}
	if _, err := dec.ReadToken(); err != io.EOF {
		return nil, fmt.Errorf("%s", message)
	}
	return items, nil
}

func decodeJSONString(raw jsontext.Value, message string) (string, error) {
	dec := jsontext.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.ReadToken()
	if err != nil || tok.Kind() != '"' {
		return "", fmt.Errorf("%s", message)
	}
	s := tok.String()
	if _, err := dec.ReadToken(); err != io.EOF {
		return "", fmt.Errorf("%s", message)
	}
	return s, nil
}

func decodeNonNegativeJSONUint64(raw jsontext.Value, message string) (uint64, error) {
	dec := jsontext.NewDecoder(bytes.NewReader(raw))
	tok, err := dec.ReadToken()
	if err != nil || tok.Kind() != '0' {
		return 0, fmt.Errorf("%s", message)
	}
	s := tok.String()
	if _, err := dec.ReadToken(); err != io.EOF {
		return 0, fmt.Errorf("%s", message)
	}
	if v, err := strconv.ParseUint(s, 10, 64); err == nil {
		return v, nil
	}
	if strings.HasPrefix(s, "-") {
		return 0, fmt.Errorf("%s", message)
	}
	rat, ok := new(big.Rat).SetString(s)
	if !ok || rat.Sign() < 0 || !rat.IsInt() {
		return 0, fmt.Errorf("%s", message)
	}
	num := rat.Num()
	if !num.IsUint64() {
		return 0, fmt.Errorf("%s", message)
	}
	return num.Uint64(), nil
}

func validateSyscallRule(raw jsontext.Value, description string) (seccompRule, error) {
	members, err := decodeOrderedObject(raw, description+" syscall rule")
	if err != nil {
		return seccompRule{}, err
	}
	namesRaw, hasNames := findObjectMember(members, "names")
	if !hasNames {
		return seccompRule{}, fmt.Errorf("%s syscall rule names must be an array.", description)
	}
	nameItems, err := decodeJSONArray(namesRaw, description+" syscall rule names must be an array.")
	if err != nil {
		return seccompRule{}, err
	}
	if len(nameItems) == 0 {
		return seccompRule{}, fmt.Errorf("%s syscall rule must name at least one syscall.", description)
	}
	names := make([]string, 0, len(nameItems))
	for _, item := range nameItems {
		name, err := decodeJSONString(item, description+" syscall names must be strings.")
		if err != nil {
			return seccompRule{}, err
		}
		if name == "" {
			return seccompRule{}, fmt.Errorf("%s syscall names must be non-empty.", description)
		}
		names = append(names, name)
	}
	actionRaw, hasAction := findObjectMember(members, "action")
	if !hasAction {
		return seccompRule{}, fmt.Errorf("%s syscall action must be a string.", description)
	}
	action, err := decodeJSONString(actionRaw, description+" syscall action must be a string.")
	if err != nil {
		return seccompRule{}, err
	}
	rule := seccompRule{
		Names:  names,
		Action: action,
	}
	if errnoRaw, hasErrno := findObjectMember(members, "errnoRet"); hasErrno {
		errnoVal, err := decodeNonNegativeJSONUint64(errnoRaw, description+" syscall errnoRet must be a non-negative integer.")
		if err != nil {
			return seccompRule{}, err
		}
		rule.ErrnoRet = &errnoVal
	}
	if argsRaw, hasArgs := findObjectMember(members, "args"); hasArgs {
		argItems, err := decodeJSONArray(argsRaw, description+" syscall args must be an array.")
		if err != nil {
			return seccompRule{}, err
		}
		args := make([]seccompArgument, 0, len(argItems))
		for _, item := range argItems {
			argMembers, err := decodeOrderedObject(item, description+" syscall arg")
			if err != nil {
				return seccompRule{}, err
			}
			indexRaw, hasIndex := findObjectMember(argMembers, "index")
			if !hasIndex {
				return seccompRule{}, fmt.Errorf("%s syscall arg index must be a non-negative integer.", description)
			}
			indexVal, err := decodeNonNegativeJSONUint64(indexRaw, description+" syscall arg index must be a non-negative integer.")
			if err != nil {
				return seccompRule{}, err
			}
			opRaw, hasOp := findObjectMember(argMembers, "op")
			if !hasOp {
				return seccompRule{}, fmt.Errorf("%s syscall arg op must be a string.", description)
			}
			opVal, err := decodeJSONString(opRaw, description+" syscall arg op must be a string.")
			if err != nil {
				return seccompRule{}, err
			}
			valueRaw, hasValue := findObjectMember(argMembers, "value")
			if !hasValue {
				return seccompRule{}, fmt.Errorf("%s syscall arg value must be a non-negative integer.", description)
			}
			valueVal, err := decodeNonNegativeJSONUint64(valueRaw, description+" syscall arg value must be a non-negative integer.")
			if err != nil {
				return seccompRule{}, err
			}
			arg := seccompArgument{
				Index: indexVal,
				Op:    opVal,
				Value: valueVal,
			}
			if valueTwoRaw, hasValueTwo := findObjectMember(argMembers, "valueTwo"); hasValueTwo {
				valueTwoVal, err := decodeNonNegativeJSONUint64(valueTwoRaw, description+" syscall arg valueTwo must be a non-negative integer.")
				if err != nil {
					return seccompRule{}, err
				}
				arg.ValueTwo = &valueTwoVal
			}
			args = append(args, arg)
		}
		rule.Args = args
	}
	return rule, nil
}

func validateRuntimeDefaultSeccompProfile(raw jsontext.Value, description string) (validatedRuntimeDefaultSeccomp, []jsonObjectMember, []jsontext.Value, error) {
	if description == "" {
		description = "RuntimeDefault seccomp profile"
	}
	members, err := decodeOrderedObject(raw, description)
	if err != nil {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, err
	}
	defaultActionRaw, hasDefaultAction := findObjectMember(members, "defaultAction")
	if !hasDefaultAction {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, fmt.Errorf("%s must default-deny with SCMP_ACT_ERRNO.", description)
	}
	defaultAction, err := decodeJSONString(defaultActionRaw, description+" must default-deny with SCMP_ACT_ERRNO.")
	if err != nil || defaultAction != "SCMP_ACT_ERRNO" {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, fmt.Errorf("%s must default-deny with SCMP_ACT_ERRNO.", description)
	}
	var defaultErrnoRet *uint64
	if errnoRaw, hasErrno := findObjectMember(members, "defaultErrnoRet"); hasErrno {
		v, err := decodeNonNegativeJSONUint64(errnoRaw, description+" defaultErrnoRet must be a non-negative integer.")
		if err != nil {
			return validatedRuntimeDefaultSeccomp{}, nil, nil, err
		}
		defaultErrnoRet = &v
	}
	archRaw, hasArch := findObjectMember(members, "architectures")
	if !hasArch {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, fmt.Errorf("%s must name architectures.", description)
	}
	archItems, err := decodeJSONArray(archRaw, description+" must name architectures.")
	if err != nil {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, err
	}
	if len(archItems) == 0 {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, fmt.Errorf("%s must name at least one architecture.", description)
	}
	architectures := make([]string, 0, len(archItems))
	for _, item := range archItems {
		arch, err := decodeJSONString(item, description+" seccomp architectures must be strings.")
		if err != nil {
			return validatedRuntimeDefaultSeccomp{}, nil, nil, err
		}
		architectures = append(architectures, arch)
	}
	if err := validateSupportedArchitectures(architectures, description); err != nil {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, err
	}
	syscallsRaw, hasSyscalls := findObjectMember(members, "syscalls")
	if !hasSyscalls {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, fmt.Errorf("%s must contain syscall rules.", description)
	}
	syscallItems, err := decodeJSONArray(syscallsRaw, description+" must contain syscall rules.")
	if err != nil {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, err
	}
	if len(syscallItems) == 0 {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, fmt.Errorf("%s syscall rules must be non-empty.", description)
	}
	rules := make([]seccompRule, 0, len(syscallItems))
	hasClone3ENOSYS := false
	for _, item := range syscallItems {
		rule, err := validateSyscallRule(item, description)
		if err != nil {
			return validatedRuntimeDefaultSeccomp{}, nil, nil, err
		}
		if rule.Action == "SCMP_ACT_ERRNO" && rule.ErrnoRet != nil && *rule.ErrnoRet == 38 && slices.Contains(rule.Names, "clone3") {
			hasClone3ENOSYS = true
		}
		rules = append(rules, rule)
	}
	if !hasClone3ENOSYS {
		return validatedRuntimeDefaultSeccomp{}, nil, nil, fmt.Errorf("%s must preserve the containerd clone3 ENOSYS rule.", description)
	}
	return validatedRuntimeDefaultSeccomp{
		defaultAction:   defaultAction,
		defaultErrnoRet: defaultErrnoRet,
		syscalls:        rules,
	}, members, syscallItems, nil
}

func seccompArgumentMatches(arg seccompArgument, actual uint64) bool {
	valueTwo := uint64(0)
	if arg.ValueTwo != nil {
		valueTwo = *arg.ValueTwo
	}
	switch arg.Op {
	case "SCMP_CMP_NE":
		return actual != arg.Value
	case "SCMP_CMP_LT":
		return actual < arg.Value
	case "SCMP_CMP_LE":
		return actual <= arg.Value
	case "SCMP_CMP_EQ":
		return actual == arg.Value
	case "SCMP_CMP_GE":
		return actual >= arg.Value
	case "SCMP_CMP_GT":
		return actual > arg.Value
	case "SCMP_CMP_MASKED_EQ":
		return (actual & arg.Value) == valueTwo
	default:
		return true
	}
}

func isSeccompRuleEquivalentToDefault(rule seccompRule, defaultAction string, defaultErrnoRet *uint64) bool {
	if rule.Action != defaultAction {
		return false
	}
	if defaultAction == "SCMP_ACT_ERRNO" {
		ruleErrno := defaultSeccompErrnoRet
		if rule.ErrnoRet != nil {
			ruleErrno = *rule.ErrnoRet
		}
		defErrno := defaultSeccompErrnoRet
		if defaultErrnoRet != nil {
			defErrno = *defaultErrnoRet
		}
		return ruleErrno == defErrno
	}
	return true
}

func seccompDenialOverlapsAddition(rule, addition seccompRule, defaultAction string, defaultErrnoRet *uint64) bool {
	if rule.Action == "SCMP_ACT_ALLOW" ||
		rule.Action == "SCMP_ACT_LOG" ||
		isSeccompRuleEquivalentToDefault(rule, defaultAction, defaultErrnoRet) {
		return false
	}
	sharesName := false
	for _, name := range rule.Names {
		if slices.Contains(addition.Names, name) {
			sharesName = true
			break
		}
	}
	if !sharesName {
		return false
	}
	// OCI seccomp (runc/crun) ORs conditions on the same argument index and ANDs
	// conditions on different indices. Conditions on indices unconstrained by the
	// added rule still overlap conservatively.
	for _, added := range addition.Args {
		foundIndex := false
		matched := false
		for _, arg := range rule.Args {
			if arg.Index != added.Index {
				continue
			}
			foundIndex = true
			if seccompArgumentMatches(arg, added.Value) {
				matched = true
				break
			}
		}
		if foundIndex && !matched {
			return false
		}
	}
	return true
}

// formatStableJSON emits canonical 2-space indented JSON with a trailing newline,
// preserving object member order and unknown fields verbatim so SHA-256 digests
// match JSON.stringify(value, null, 2) + "\n".
func formatStableJSON(raw jsontext.Value) ([]byte, error) {
	var buf bytes.Buffer
	dec := jsontext.NewDecoder(bytes.NewReader(raw))
	enc := jsontext.NewEncoder(&buf, jsontext.WithIndent("  "))
	for {
		tok, err := dec.ReadToken()
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
		switch tok.Kind() {
		case '0':
			numStr := tok.String()
			if exact, ok := parseExactJSONIntToken(numStr); ok {
				err = enc.WriteToken(exact)
			} else if f, parseErr := strconv.ParseFloat(numStr, 64); parseErr == nil && !math.IsNaN(f) && !math.IsInf(f, 0) {
				if f == 0 {
					f = 0
				}
				err = enc.WriteToken(jsontext.Float(f))
			} else {
				err = enc.WriteToken(tok)
			}
			if err != nil {
				return nil, err
			}
		default:
			if err := enc.WriteToken(tok); err != nil {
				return nil, err
			}
		}
	}
	out := buf.Bytes()
	if len(out) == 0 || out[len(out)-1] != '\n' {
		out = append(out, '\n')
	}
	return out, nil
}

func parseExactJSONIntToken(numStr string) (jsontext.Token, bool) {
	if u, err := strconv.ParseUint(numStr, 10, 64); err == nil {
		return jsontext.Uint(u), true
	}
	if i, err := strconv.ParseInt(numStr, 10, 64); err == nil {
		return jsontext.Int(i), true
	}
	if f, err := strconv.ParseFloat(numStr, 64); err != nil || math.IsNaN(f) || math.IsInf(f, 0) || f < math.MinInt64-1 || f > math.MaxUint64*2 {
		return jsontext.Token{}, false
	}
	rat, ok := new(big.Rat).SetString(numStr)
	if !ok || !rat.IsInt() {
		return jsontext.Token{}, false
	}
	num := rat.Num()
	if num.Sign() == 0 {
		return jsontext.Uint(0), true
	}
	if num.IsUint64() {
		return jsontext.Uint(num.Uint64()), true
	}
	if num.IsInt64() {
		return jsontext.Int(num.Int64()), true
	}
	return jsontext.Token{}, false
}

func marshalStableJSON(value any) ([]byte, error) {
	raw, err := json.Marshal(value)
	if err != nil {
		return nil, err
	}
	return formatStableJSON(jsontext.Value(raw))
}

// deriveCodexBwrapProfile validates the RuntimeDefault baseline, rejects any
// overriding deny overlapping the 78 reviewed bwrap rules, and appends those
// rules while preserving baseline member order and unknown fields.
func deriveCodexBwrapProfile(baseline jsontext.Value, codexVersion string) ([]byte, error) {
	if codexVersion == "" {
		codexVersion = defaultDevelopmentCodexVersion
	}
	if err := validateReviewedCodexVersion(codexVersion); err != nil {
		return nil, err
	}
	validated, members, syscallItems, err := validateRuntimeDefaultSeccompProfile(baseline, "RuntimeDefault seccomp profile")
	if err != nil {
		return nil, err
	}
	additions := codexBwrapAdditionalSyscalls()
	var denied []string
	deniedSeen := make(map[string]bool)
	for _, addition := range additions {
		overlaps := false
		for _, rule := range validated.syscalls {
			if seccompDenialOverlapsAddition(rule, addition, validated.defaultAction, validated.defaultErrnoRet) {
				overlaps = true
				break
			}
		}
		if overlaps {
			for _, name := range addition.Names {
				if !deniedSeen[name] {
					deniedSeen[name] = true
					denied = append(denied, name)
				}
			}
		}
	}
	if len(denied) > 0 {
		return nil, fmt.Errorf(
			"RuntimeDefault seccomp profile explicitly denies %s, which the bwrap rules must allow. Appending allow rules cannot override that deny (for example in a CRI-O baseline), so this generator does not support the baseline.",
			strings.Join(denied, ", "),
		)
	}

	var combined bytes.Buffer
	enc := jsontext.NewEncoder(&combined)
	if err := enc.WriteToken(jsontext.BeginObject); err != nil {
		return nil, err
	}
	for _, member := range members {
		if err := enc.WriteToken(jsontext.String(member.name)); err != nil {
			return nil, err
		}
		if member.name != "syscalls" {
			if err := enc.WriteValue(member.value); err != nil {
				return nil, err
			}
			continue
		}
		if err := enc.WriteToken(jsontext.BeginArray); err != nil {
			return nil, err
		}
		for _, existing := range syscallItems {
			if err := enc.WriteValue(existing); err != nil {
				return nil, err
			}
		}
		for _, addition := range additions {
			encoded, err := json.Marshal(addition)
			if err != nil {
				return nil, err
			}
			if err := enc.WriteValue(jsontext.Value(encoded)); err != nil {
				return nil, err
			}
		}
		if err := enc.WriteToken(jsontext.EndArray); err != nil {
			return nil, err
		}
	}
	if err := enc.WriteToken(jsontext.EndObject); err != nil {
		return nil, err
	}
	return formatStableJSON(jsontext.Value(combined.Bytes()))
}

// jsonDeepEqual reports whether two JSON values are structurally equal
// regardless of object key order or numeric formatting (e.g., 1 vs 1.0),
// preserving exact arbitrary-precision integer comparisons.
func jsonDeepEqual(left, right jsontext.Value) (bool, error) {
	lv, err := parseComparableJSON(left)
	if err != nil {
		return false, err
	}
	rv, err := parseComparableJSON(right)
	if err != nil {
		return false, err
	}
	return comparableJSONEqual(lv, rv), nil
}

type jsonNumberValue struct {
	raw string
}

func parseComparableJSON(raw jsontext.Value) (any, error) {
	dec := jsontext.NewDecoder(bytes.NewReader(raw))
	val, err := readComparableJSON(dec)
	if err != nil {
		return nil, err
	}
	if _, err := dec.ReadToken(); err != io.EOF {
		return nil, fmt.Errorf("unexpected trailing JSON token")
	}
	return val, nil
}

func readComparableJSON(dec *jsontext.Decoder) (any, error) {
	tok, err := dec.ReadToken()
	if err != nil {
		return nil, err
	}
	switch tok.Kind() {
	case 'n':
		return nil, nil
	case 't', 'f':
		return tok.Bool(), nil
	case '"':
		return tok.String(), nil
	case '0':
		return jsonNumberValue{raw: tok.String()}, nil
	case '[':
		items := make([]any, 0)
		for dec.PeekKind() != ']' {
			item, err := readComparableJSON(dec)
			if err != nil {
				return nil, err
			}
			items = append(items, item)
		}
		if _, err := dec.ReadToken(); err != nil {
			return nil, err
		}
		return items, nil
	case '{':
		obj := make(map[string]any)
		for dec.PeekKind() != '}' {
			keyTok, err := dec.ReadToken()
			if err != nil {
				return nil, err
			}
			key := keyTok.String()
			val, err := readComparableJSON(dec)
			if err != nil {
				return nil, err
			}
			obj[key] = val
		}
		if _, err := dec.ReadToken(); err != nil {
			return nil, err
		}
		return obj, nil
	default:
		return nil, fmt.Errorf("unexpected JSON token kind %q", tok.Kind())
	}
}

func comparableJSONEqual(left, right any) bool {
	if left == nil || right == nil {
		return left == right
	}
	switch lv := left.(type) {
	case bool:
		rv, ok := right.(bool)
		return ok && lv == rv
	case string:
		rv, ok := right.(string)
		return ok && lv == rv
	case jsonNumberValue:
		rv, ok := right.(jsonNumberValue)
		if !ok {
			return false
		}
		if lv.raw == rv.raw {
			return true
		}
		lr, lok := new(big.Rat).SetString(lv.raw)
		rr, rok := new(big.Rat).SetString(rv.raw)
		return lok && rok && lr.Cmp(rr) == 0
	case []any:
		rv, ok := right.([]any)
		if !ok || len(lv) != len(rv) {
			return false
		}
		for i := range lv {
			if !comparableJSONEqual(lv[i], rv[i]) {
				return false
			}
		}
		return true
	case map[string]any:
		rv, ok := right.(map[string]any)
		if !ok || len(lv) != len(rv) {
			return false
		}
		for k, lval := range lv {
			rval, exists := rv[k]
			if !exists || !comparableJSONEqual(lval, rval) {
				return false
			}
		}
		return true
	default:
		return false
	}
}
