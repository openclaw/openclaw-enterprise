package occdev

import (
	"bytes"
	"context"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const (
	testCodexImage       = "registry.invalid/runtime@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	testCodexImageDigest = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
	testCodexDockerHost  = "unix:///tmp/codex-seccomp-test.sock"
	testCodexCluster     = "occ-dev-seccomp"
	testCodexNode        = "k3d-occ-dev-seccomp-server-0"
	testCodexPodUID      = "12345678-1234-1234-1234-1234567890ab"
	testCodexContainerID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	testCodexNonce       = "0123456789abcdef0123456789abcdef"
)

func setupCodexSeccompState(t *testing.T, stateOverride map[string]any) (stateDir, repoDir string) {
	t.Helper()
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	stateDir = filepath.Join(root, "state")
	repoDir = filepath.Join(root, "repo")
	if err := os.Mkdir(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(repoDir, 0o700); err != nil {
		t.Fatal(err)
	}
	state := map[string]any{
		"version":         3,
		"repository":      repoDir,
		"computeDriver":   "kubernetes",
		"deploymentMode":  "k3d",
		"sandboxDriver":   "none",
		"containerEngine": "docker",
		"cluster":         testCodexCluster,
		"dockerHost":      testCodexDockerHost,
	}
	for k, v := range stateOverride {
		if v == nil {
			delete(state, k)
		} else {
			state[k] = v
		}
	}
	data, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	for name, content := range map[string][]byte{
		".openclaw-development": []byte(stateMarker),
		"state.json":            data,
		"kubeconfig":            []byte("{}\n"),
	} {
		if err := os.WriteFile(filepath.Join(stateDir, name), content, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	return stateDir, repoDir
}

func makeProbePodJSON(name, containerID string) string {
	return fmt.Sprintf(`{
  "metadata": {"name": %q, "uid": %q},
  "spec": {
    "nodeName": %q,
    "securityContext": {"runAsNonRoot": true, "runAsUser": 1000, "runAsGroup": 1000},
    "containers": [{
      "name": "probe",
      "securityContext": {
        "allowPrivilegeEscalation": false,
        "readOnlyRootFilesystem": true,
        "capabilities": {"drop": ["ALL"]}
      }
    }]
  },
  "status": {
    "containerStatuses": [{
      "name": "probe",
      "ready": true,
      "containerID": "containerd://%s",
      "imageID": "registry.invalid/runtime@%s"
    }]
  }
}`, name, testCodexPodUID, testCodexNode, containerID, testCodexImageDigest)
}

func makeExitCommandError(command string, code int, stdout, stderr string) *codexCommandError {
	c := code
	return &codexCommandError{
		message:  codexCommandFailureMessage(command, fmt.Sprintf("exit %d", code), stderr),
		stdout:   stdout,
		stderr:   stderr,
		exitCode: &c,
	}
}

func probeReceiptText(nonce, stage string, exit int, entered bool, extra string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "OCE_SANDBOX_PROBE_V1:%s:START\n", nonce)
	if entered {
		fmt.Fprintf(&b, "OCE_SANDBOX_PROBE_V1:%s:ENTERED\n", nonce)
	}
	if extra != "" {
		b.WriteString(extra)
		if !strings.HasSuffix(extra, "\n") {
			b.WriteByte('\n')
		}
	}
	fmt.Fprintf(&b, "OCE_SANDBOX_PROBE_V1:%s:END:%s:%d\n", nonce, stage, exit)
	return b.String()
}

func newAdvancingClock(step time.Duration) func() time.Time {
	base := time.Date(2026, 6, 1, 12, 0, 0, 0, time.UTC)
	var ticks atomic.Int64
	return func() time.Time {
		n := ticks.Add(1) - 1
		return base.Add(time.Duration(n) * step)
	}
}

func TestEmbeddedCodexSandboxProbeShellExecution(t *testing.T) {
	shBin, err := exec.LookPath("sh")
	if err != nil {
		t.Skip("sh not on PATH")
	}
	// Verify syntax of the verbatim embedded script.
	syntaxCmd := exec.Command(shBin, "-n")
	syntaxCmd.Stdin = strings.NewReader(codexSandboxProbeScript)
	if out, err := syntaxCmd.CombinedOutput(); err != nil {
		t.Fatalf("sh -n failed on embedded script: %v\n%s", err, out)
	}

	// Execute verbatim embedded script with a fake codex returning a wrong version.
	t.Run("verbatim version mismatch", func(t *testing.T) {
		bin := t.TempDir()
		fakeCodex := "#!/bin/sh\necho 'codex-cli 0.150.0'\n"
		if err := os.WriteFile(filepath.Join(bin, "codex"), []byte(fakeCodex), 0o700); err != nil {
			t.Fatal(err)
		}
		cmd := exec.Command(shBin, "-c", codexSandboxProbeScript, "codex-sandbox-probe", "0.164.0", testCodexNonce)
		cmd.Env = []string{"PATH=" + bin + ":" + os.Getenv("PATH")}
		var stdout, stderr bytes.Buffer
		cmd.Stdout = &stdout
		cmd.Stderr = &stderr
		err := cmd.Run()
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 64 {
			t.Fatalf("got err=%v stderr=%q, want exit 64", err, stderr.String())
		}
		receipt := receiveCodexSandboxProbe(stdout.String(), stderr.String(), testCodexNonce)
		if receipt == nil || receipt.Stage != "VERSION" || receipt.Exit != 64 || receipt.Entered {
			t.Fatalf("got receipt %+v, stderr=%q", receipt, stderr.String())
		}
	})

	// Execute script with /home/node and /workspace redirected to temp dirs to exercise
	// every stage through DONE, denial before ENTERED, and escape after ENTERED.
	for _, tc := range []struct {
		name        string
		codexScript string
		wantExit    int
		wantStage   string
		wantEntered bool
	}{
		{
			name: "success",
			codexScript: `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.164.0"; exit 0; fi
while [ "$1" != "--" ]; do shift; done
shift
chmod 0555 "$HOME_DIR"
chmod 0444 "$HOME_DIR/codex-seccomp-outside"
"$@"
rc=$?
chmod 0755 "$HOME_DIR"
chmod 0644 "$HOME_DIR/codex-seccomp-outside"
exit $rc
`,
			wantExit:    0,
			wantStage:   "DONE",
			wantEntered: true,
		},
		{
			name: "denied before entering sandbox",
			codexScript: `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.164.0"; exit 0; fi
echo "bwrap: setting up uid map: Operation not permitted" >&2
exit 1
`,
			wantExit:    1,
			wantStage:   "SANDBOX",
			wantEntered: false,
		},
		{
			name: "outside write escape after enter",
			codexScript: `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.164.0"; exit 0; fi
while [ "$1" != "--" ]; do shift; done
shift
"$@"
`,
			wantExit:    70,
			wantStage:   "SANDBOX",
			wantEntered: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			bin := filepath.Join(root, "bin")
			homeDir := filepath.Join(root, "home")
			workDir := filepath.Join(root, "workspace")
			for _, d := range []string{bin, homeDir, workDir} {
				if err := os.Mkdir(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			if err := os.WriteFile(filepath.Join(bin, "codex"), []byte(tc.codexScript), 0o700); err != nil {
				t.Fatal(err)
			}
			script := strings.ReplaceAll(codexSandboxProbeScript, "/home/node", homeDir)
			script = strings.ReplaceAll(script, "/workspace", workDir)
			cmd := exec.Command(shBin, "-c", script, "codex-sandbox-probe", "0.164.0", testCodexNonce)
			cmd.Env = []string{
				"PATH=" + bin + ":" + os.Getenv("PATH"),
				"HOME_DIR=" + homeDir,
			}
			var stdout, stderr bytes.Buffer
			cmd.Stdout = &stdout
			cmd.Stderr = &stderr
			err := cmd.Run()
			gotExit := 0
			if err != nil {
				var exitErr *exec.ExitError
				if !errors.As(err, &exitErr) {
					t.Fatalf("unexpected error: %v", err)
				}
				gotExit = exitErr.ExitCode()
			}
			if gotExit != tc.wantExit {
				t.Fatalf("got exit %d, want %d (stderr=%q)", gotExit, tc.wantExit, stderr.String())
			}
			receipt := receiveCodexSandboxProbe(stdout.String(), stderr.String(), testCodexNonce)
			if receipt == nil || receipt.Stage != tc.wantStage || receipt.Exit != tc.wantExit || receipt.Entered != tc.wantEntered {
				t.Fatalf("got receipt %+v, want stage=%s exit=%d entered=%t (stderr=%q)", receipt, tc.wantStage, tc.wantExit, tc.wantEntered, stderr.String())
			}
		})
	}
}

func TestReceiveCodexSandboxProbeMatrix(t *testing.T) {
	otherNonce := "fedcba9876543210fedcba9876543210"
	valid2 := probeReceiptText(testCodexNonce, "SANDBOX", 1, false, "bwrap denied")
	valid3 := probeReceiptText(testCodexNonce, "DONE", 0, true, "")
	if r := receiveCodexSandboxProbe("", valid2, testCodexNonce); r == nil || r.Stage != "SANDBOX" || r.Exit != 1 || r.Entered {
		t.Fatalf("valid 2-line receipt rejected: %+v", r)
	}
	if r := receiveCodexSandboxProbe("", valid3, testCodexNonce); r == nil || r.Stage != "DONE" || r.Exit != 0 || !r.Entered {
		t.Fatalf("valid 3-line receipt rejected: %+v", r)
	}

	for _, tc := range []struct {
		name   string
		stdout string
		stderr string
	}{
		{"over 4096 bytes", strings.Repeat("x", 4097-len(valid3)), valid3},
		{"prefix in stdout", "OCE_SANDBOX_PROBE_V1:forged\n", valid3},
		{"missing trailing newline", "", strings.TrimSuffix(valid3, "\n")},
		{"wrong nonce in START", "", fmt.Sprintf("OCE_SANDBOX_PROBE_V1:%s:START\nOCE_SANDBOX_PROBE_V1:%s:END:SANDBOX:1\n", otherNonce, testCodexNonce)},
		{"wrong nonce in ENTERED", "", fmt.Sprintf("OCE_SANDBOX_PROBE_V1:%s:START\nOCE_SANDBOX_PROBE_V1:%s:ENTERED\nOCE_SANDBOX_PROBE_V1:%s:END:DONE:0\n", testCodexNonce, otherNonce, testCodexNonce)},
		{"wrong nonce in END", "", fmt.Sprintf("OCE_SANDBOX_PROBE_V1:%s:START\nOCE_SANDBOX_PROBE_V1:%s:END:SANDBOX:1\n", testCodexNonce, otherNonce)},
		{"duplicate marker", "", fmt.Sprintf("OCE_SANDBOX_PROBE_V1:%s:START\nOCE_SANDBOX_PROBE_V1:%s:START\nOCE_SANDBOX_PROBE_V1:%s:END:SANDBOX:1\n", testCodexNonce, testCodexNonce, testCodexNonce)},
		{"single line only", "", fmt.Sprintf("OCE_SANDBOX_PROBE_V1:%s:START\n", testCodexNonce)},
		{"DONE with non-zero exit", "", probeReceiptText(testCodexNonce, "DONE", 1, true, "")},
		{"SANDBOX with zero exit", "", probeReceiptText(testCodexNonce, "SANDBOX", 0, false, "")},
		{"entered in VERSION", "", probeReceiptText(testCodexNonce, "VERSION", 64, true, "")},
		{"entered in PREPARE", "", probeReceiptText(testCodexNonce, "PREPARE", 1, true, "")},
		{"not entered in ASSERTIONS", "", probeReceiptText(testCodexNonce, "ASSERTIONS", 1, false, "")},
		{"not entered in CLEANUP", "", probeReceiptText(testCodexNonce, "CLEANUP", 1, false, "")},
		{"not entered in DONE", "", probeReceiptText(testCodexNonce, "DONE", 0, false, "")},
		{"exit above 255", "", fmt.Sprintf("OCE_SANDBOX_PROBE_V1:%s:START\nOCE_SANDBOX_PROBE_V1:%s:END:SANDBOX:256\n", testCodexNonce, testCodexNonce)},
		{"leading zero exit", "", fmt.Sprintf("OCE_SANDBOX_PROBE_V1:%s:START\nOCE_SANDBOX_PROBE_V1:%s:END:SANDBOX:01\n", testCodexNonce, testCodexNonce)},
		{"CRLF line endings", "", strings.ReplaceAll(valid3, "\n", "\r\n")},
		{"extra text on START line", "", fmt.Sprintf("prefix OCE_SANDBOX_PROBE_V1:%s:START\nOCE_SANDBOX_PROBE_V1:%s:END:SANDBOX:1\n", testCodexNonce, testCodexNonce)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := receiveCodexSandboxProbe(tc.stdout, tc.stderr, testCodexNonce); got != nil {
				t.Fatalf("expected nil receipt, got %+v", got)
			}
		})
	}

	// failedCodexSandboxProbe rejects timeout, killed, signal, errCode, and exit mismatch.
	one := 1
	two := 2
	for _, tc := range []struct {
		name string
		err  *codexCommandError
	}{
		{"timedOut", &codexCommandError{stderr: valid2, exitCode: &one, timedOut: true}},
		{"killed", &codexCommandError{stderr: valid2, exitCode: &one, killed: true}},
		{"signal", &codexCommandError{stderr: valid2, exitCode: &one, signal: "SIGTERM"}},
		{"errCode", &codexCommandError{stderr: valid2, exitCode: &one, errCode: "ENOENT"}},
		{"exit mismatch", &codexCommandError{stderr: valid2, exitCode: &two}},
	} {
		t.Run("failed/"+tc.name, func(t *testing.T) {
			if got := failedCodexSandboxProbe(tc.err, testCodexNonce); got != nil {
				t.Fatalf("expected nil, got %+v", got)
			}
		})
	}
}

func TestPrepareDevelopmentCodexSeccompRuntimeDefaultShortCircuit(t *testing.T) {
	stateDir, repoDir := setupCodexSeccompState(t, nil)
	var dockerCalls int
	var deletedNS string
	execFn := func(_ context.Context, command string, args []string, _ time.Duration) (codexCommandResult, error) {
		if command == "docker" {
			dockerCalls++
			return codexCommandResult{}, fmt.Errorf("unexpected docker call: %v", args)
		}
		sub := args[6:]
		switch {
		case sub[0] == "get" && sub[1] == "nodes":
			return codexCommandResult{stdout: fmt.Sprintf(`{"items":[{"metadata":{"name":%q}}]}`, testCodexNode)}, nil
		case sub[0] == "create" && sub[1] == "namespace":
			return codexCommandResult{}, nil
		case sub[0] == "apply" && sub[1] == "-f":
			return codexCommandResult{}, nil
		case sub[0] == "get" && sub[1] == "pod":
			return codexCommandResult{stdout: makeProbePodJSON(sub[2], testCodexContainerID)}, nil
		case sub[0] == "exec":
			nonce := sub[len(sub)-1]
			return codexCommandResult{stderr: probeReceiptText(nonce, "DONE", 0, true, "")}, nil
		case sub[0] == "delete" && sub[1] == "namespace":
			deletedNS = sub[2]
			return codexCommandResult{}, nil
		default:
			return codexCommandResult{}, fmt.Errorf("unexpected kubectl: %v", sub)
		}
	}

	res, err := prepareDevelopmentCodexSeccompProfile(t.Context(), codexDevelopmentRequest{
		directory:          stateDir,
		image:              testCodexImage,
		timeout:            2 * time.Second,
		expectedRepository: repoDir,
		expectedDockerHost: testCodexDockerHost,
		exec:               execFn,
		pollInterval:       time.Millisecond,
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if res.Mode != "RuntimeDefault" || res.ProfileName != "" {
		t.Fatalf("got result %+v, want RuntimeDefault with empty profileName", res)
	}
	if dockerCalls != 0 {
		t.Fatalf("expected zero docker calls on RuntimeDefault short-circuit, got %d", dockerCalls)
	}
	if !strings.HasPrefix(deletedNS, "openclaw-dev-seccomp-") {
		t.Fatalf("expected ephemeral namespace deletion, got %q", deletedNS)
	}
	if _, err := os.Stat(filepath.Join(stateDir, "codex-seccomp-provenance.json")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("unexpected provenance file on RuntimeDefault short-circuit")
	}
	assertNoScratchDirs(t, stateDir)
}

func TestPrepareDevelopmentCodexSeccompLocalhostHappyPath(t *testing.T) {
	for _, specStyle := range []string{"info-object", "status-info-string"} {
		t.Run(specStyle, func(t *testing.T) {
			stateDir, repoDir := setupCodexSeccompState(t, nil)
			derivedJSON, err := deriveCodexBwrapProfile(jsontext.Value(testRuntimeDefaultBaseline), "0.164.0")
			if err != nil {
				t.Fatal(err)
			}
			expectedDigest := sha256HexBytes(derivedJSON)
			expectedProfileName, err := developmentCodexProfileName(derivedJSON, "0.164.0")
			if err != nil {
				t.Fatal(err)
			}
			baselineStable, err := formatStableJSON(jsontext.Value(testRuntimeDefaultBaseline))
			if err != nil {
				t.Fatal(err)
			}
			expectedBaselineDigest := sha256HexBytes(baselineStable)

			// Reorder top-level keys of the effective profile to verify structural deep-equality.
			var derivedObj map[string]jsontext.Value
			if err := json.Unmarshal(derivedJSON, &derivedObj); err != nil {
				t.Fatal(err)
			}
			reorderedEffective := fmt.Sprintf(`{"syscalls":%s,"architectures":%s,"defaultAction":%s}`,
				derivedObj["syscalls"], derivedObj["architectures"], derivedObj["defaultAction"])

			var missingProfilePath string
			var dockerOps []string
			var installedBytes []byte
			var tempNodePath string
			var destNodePath string
			var execCount int

			wrapCRI := func(seccompJSON string) string {
				spec := fmt.Sprintf(`{"linux":{"seccomp":%s}}`, seccompJSON)
				if specStyle == "status-info-string" {
					quoted, _ := json.Marshal(spec)
					return fmt.Sprintf(`{"status":{"info":{"runtimeSpec":%s}}}`, quoted)
				}
				return fmt.Sprintf(`{"info":{"runtimeSpec":%s}}`, spec)
			}

			execFn := func(_ context.Context, command string, args []string, _ time.Duration) (codexCommandResult, error) {
				if command == "docker" {
					dockerOps = append(dockerOps, strings.Join(args, " "))
					switch {
					case args[0] == "exec" && args[2] == "crictl" && args[3] == "inspect":
						if args[4] == testCodexContainerID {
							return codexCommandResult{stdout: wrapCRI(testRuntimeDefaultBaseline)}, nil
						}
						return codexCommandResult{stdout: wrapCRI(reorderedEffective)}, nil
					case args[0] == "exec" && args[2] == "mkdir":
						return codexCommandResult{}, nil
					case args[0] == "exec" && args[2] == "sh":
						tempNodePath = args[7]
						return codexCommandResult{}, nil
					case args[0] == "cp":
						info, err := os.Stat(args[1])
						if err != nil {
							return codexCommandResult{}, err
						}
						if info.Mode().Perm() != 0o600 {
							return codexCommandResult{}, fmt.Errorf("expected 0600 temp file, got %o", info.Mode().Perm())
						}
						installedBytes, err = os.ReadFile(args[1])
						return codexCommandResult{}, err
					case args[0] == "exec" && (args[2] == "chown" || args[2] == "chmod"):
						return codexCommandResult{}, nil
					case args[0] == "exec" && args[2] == "ln":
						if args[3] != tempNodePath {
							return codexCommandResult{}, fmt.Errorf("ln source mismatch: %s != %s", args[3], tempNodePath)
						}
						destNodePath = args[4]
						return codexCommandResult{}, nil
					case args[0] == "exec" && args[2] == "sha256sum":
						return codexCommandResult{stdout: expectedDigest + "  " + destNodePath + "\n"}, nil
					case args[0] == "exec" && args[2] == "stat":
						return codexCommandResult{stdout: "0:0 644\n"}, nil
					case args[0] == "exec" && args[2] == "rm":
						return codexCommandResult{}, nil
					default:
						return codexCommandResult{}, fmt.Errorf("unexpected docker call: %v", args)
					}
				}
				sub := args[6:]
				switch {
				case sub[0] == "get" && sub[1] == "nodes":
					return codexCommandResult{stdout: fmt.Sprintf(`{"items":[{"metadata":{"name":%q}}]}`, testCodexNode)}, nil
				case sub[0] == "create" && sub[1] == "namespace":
					return codexCommandResult{}, nil
				case sub[0] == "apply" && sub[1] == "-f":
					info, err := os.Stat(sub[2])
					if err != nil || info.Mode().Perm() != 0o600 {
						return codexCommandResult{}, fmt.Errorf("manifest must be 0600")
					}
					raw, _ := os.ReadFile(sub[2])
					var pod probePodManifest
					if err := json.Unmarshal(raw, &pod); err != nil {
						return codexCommandResult{}, err
					}
					if strings.HasPrefix(pod.Metadata.Name, "missing-seccomp-") {
						missingProfilePath = path.Join(kubeletSeccompRoot, pod.Spec.Containers[0].SecurityContext.SeccompProfile.LocalhostProfile)
					}
					return codexCommandResult{}, nil
				case sub[0] == "get" && sub[1] == "pod":
					podName := sub[2]
					switch {
					case strings.HasPrefix(podName, "runtime-default-"):
						return codexCommandResult{stdout: makeProbePodJSON(podName, testCodexContainerID)}, nil
					case strings.HasPrefix(podName, "codex-seccomp-"):
						return codexCommandResult{stdout: makeProbePodJSON(podName, strings.Repeat("c", 64))}, nil
					case strings.HasPrefix(podName, "missing-seccomp-"):
						msg := fmt.Sprintf("failed to create containerd container: cannot load seccomp profile %q: open %s: no such file or directory", missingProfilePath, missingProfilePath)
						body, _ := json.Marshal(map[string]any{
							"status": map[string]any{
								"containerStatuses": []map[string]any{
									{
										"name": "probe",
										"state": map[string]any{
											"waiting": map[string]any{
												"reason":  "CreateContainerError",
												"message": msg,
											},
										},
									},
								},
							},
						})
						return codexCommandResult{stdout: string(body)}, nil
					}
				case sub[0] == "exec":
					execCount++
					nonce := sub[len(sub)-1]
					if execCount == 1 {
						return codexCommandResult{}, makeExitCommandError(
							"kubectl", 1, "",
							probeReceiptText(nonce, "SANDBOX", 1, false, "bwrap: Operation not permitted"),
						)
					}
					return codexCommandResult{stderr: probeReceiptText(nonce, "DONE", 0, true, "")}, nil
				case sub[0] == "get" && sub[1] == "node":
					return codexCommandResult{stdout: `{"status":{"nodeInfo":{"architecture":"amd64","kernelVersion":"6.8.0","osImage":"Alpine Linux","containerRuntimeVersion":"containerd://2.0.0"}}}`}, nil
				case sub[0] == "delete" && sub[1] == "namespace":
					if !slices.Equal(sub[3:], []string{"--ignore-not-found=true", "--wait=true"}) {
						return codexCommandResult{}, fmt.Errorf("unexpected delete args: %v", sub)
					}
					return codexCommandResult{}, nil
				}
				return codexCommandResult{}, fmt.Errorf("unexpected kubectl: %v", sub)
			}

			var errOut bytes.Buffer
			res, err := prepareDevelopmentCodexSeccompProfile(t.Context(), codexDevelopmentRequest{
				directory:          stateDir,
				image:              testCodexImage,
				timeout:            2 * time.Second,
				expectedRepository: repoDir,
				expectedDockerHost: testCodexDockerHost,
				exec:               execFn,
				errOut:             &errOut,
				pollInterval:       time.Millisecond,
			})
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if res.Mode != "Localhost" || res.ProfileName != expectedProfileName {
				t.Fatalf("got %+v, want Localhost / %s", res, expectedProfileName)
			}
			if !bytes.Equal(installedBytes, derivedJSON) {
				t.Fatal("installed profile bytes did not match derived stableJSON")
			}
			if destNodePath != path.Join(kubeletSeccompRoot, expectedProfileName) {
				t.Fatalf("unexpected destination: %s", destNodePath)
			}
			// Must use ln (create-only hard link), never mv, and remove temp file.
			sawLn, sawRm := false, false
			for _, op := range dockerOps {
				if strings.Contains(op, " mv ") {
					t.Fatalf("forbidden mv in node install: %s", op)
				}
				if strings.HasPrefix(op, "exec "+testCodexNode+" ln ") {
					sawLn = true
				}
				if op == "exec "+testCodexNode+" rm -f "+tempNodePath {
					sawRm = true
				}
			}
			if !sawLn || !sawRm {
				t.Fatalf("expected ln and rm -f in docker ops: %v", dockerOps)
			}
			if errOut.Len() != 0 {
				t.Fatalf("unexpected stderr on success: %s", &errOut)
			}

			provPath := filepath.Join(stateDir, "codex-seccomp-provenance.json")
			provInfo, err := os.Stat(provPath)
			if err != nil {
				t.Fatalf("missing provenance file: %v", err)
			}
			if provInfo.Mode().Perm() != 0o600 {
				t.Fatalf("provenance mode = %o, want 0600", provInfo.Mode().Perm())
			}
			rawProv, err := os.ReadFile(provPath)
			if err != nil {
				t.Fatal(err)
			}
			var prov developmentCodexSeccompProvenance
			if err := json.Unmarshal(rawProv, &prov); err != nil {
				t.Fatal(err)
			}
			if prov.Node != testCodexNode ||
				prov.Image != testCodexImage ||
				prov.CodexVersion != "0.164.0" ||
				prov.Architecture != "amd64" ||
				prov.KernelVersion != "6.8.0" ||
				prov.OSImage != "Alpine Linux" ||
				prov.ContainerRuntimeVersion != "containerd://2.0.0" ||
				prov.RuntimeDefaultSHA256 != expectedBaselineDigest ||
				prov.ProfileSHA256 != expectedDigest ||
				prov.ProfileName != expectedProfileName ||
				len(prov.SourceProvenance) != 14 {
				t.Fatalf("unexpected provenance: %+v", prov)
			}
			assertNoScratchDirs(t, stateDir)
		})
	}
}

func TestInstallTempCleanupPreservesPrimaryError(t *testing.T) {
	tempDir := t.TempDir()
	primaryErr := errors.New("ln: File exists")
	rmCalled := false
	opts := codexProbeOptions{
		docker:         "docker",
		commandTimeout: time.Second,
		exec: func(ctx context.Context, _ string, args []string, _ time.Duration) (codexCommandResult, error) {
			if args[0] == "exec" && args[2] == "ln" {
				return codexCommandResult{}, primaryErr
			}
			if args[0] == "exec" && args[2] == "rm" {
				rmCalled = true
				if ctx.Err() != nil {
					t.Errorf("rm cleanup used expired context: %v", ctx.Err())
				}
				return codexCommandResult{}, errors.New("rm failed")
			}
			return codexCommandResult{}, nil
		},
	}
	err := installDevelopmentCodexProfile(t.Context(), testCodexNode, "openclaw/codex-0.164.0-"+strings.Repeat("a", 64)+".json", []byte("{}\n"), sha256HexBytes([]byte("{}\n")), tempDir, opts)
	if !rmCalled {
		t.Fatal("expected rm -f cleanup of temporary node file")
	}
	if !errors.Is(err, primaryErr) || !strings.Contains(err.Error(), "rm failed") {
		t.Fatalf("got %v, want primary error wrapped with cleanup error", err)
	}

	for _, tc := range []struct {
		name    string
		shaOut  string
		statOut string
		wantErr string
	}{
		{
			name:    "hash mismatch",
			shaOut:  strings.Repeat("0", 64) + "  /dest\n",
			statOut: "0:0 644\n",
			wantErr: "hash mismatch",
		},
		{
			name:    "unexpected mode",
			shaOut:  sha256HexBytes([]byte("{}\n")) + "  /dest\n",
			statOut: "0:0 666\n",
			wantErr: "unexpected ownership or mode",
		},
		{
			name:    "unexpected owner",
			shaOut:  sha256HexBytes([]byte("{}\n")) + "  /dest\n",
			statOut: "1000:1000 644\n",
			wantErr: "unexpected ownership or mode",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cleaned := false
			verifyOpts := codexProbeOptions{
				docker:         "docker",
				commandTimeout: time.Second,
				exec: func(_ context.Context, _ string, args []string, _ time.Duration) (codexCommandResult, error) {
					switch {
					case args[0] == "exec" && args[2] == "sha256sum":
						return codexCommandResult{stdout: tc.shaOut}, nil
					case args[0] == "exec" && args[2] == "stat":
						return codexCommandResult{stdout: tc.statOut}, nil
					case args[0] == "exec" && args[2] == "rm":
						cleaned = true
						return codexCommandResult{}, nil
					default:
						return codexCommandResult{}, nil
					}
				},
			}
			err := installDevelopmentCodexProfile(t.Context(), testCodexNode, "openclaw/codex-0.164.0-"+strings.Repeat("a", 64)+".json", []byte("{}\n"), sha256HexBytes([]byte("{}\n")), tempDir, verifyOpts)
			if !cleaned {
				t.Fatal("expected rm -f cleanup after verification failure")
			}
			if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("got %v, want substring %q", err, tc.wantErr)
			}
		})
	}
}

func TestProbeFailureReportsBeforeCleanupAndIgnoresEPIPE(t *testing.T) {
	for _, tc := range []struct {
		name             string
		mismatchProfile  bool
		versionMismatch  bool
		closedPipe       bool
		wantMode         string
		wantVerification string
		wantVerifiedVer  bool
		wantProbeStage   string
		wantErrSubstring string
	}{
		{
			name:             "localhost probe failure",
			wantMode:         "Localhost",
			wantVerification: "passed",
			wantVerifiedVer:  true,
			wantProbeStage:   "SANDBOX",
			wantErrSubstring: "kubectl failed (exit 1)",
		},
		{
			name:             "localhost effective profile mismatch",
			mismatchProfile:  true,
			wantMode:         "Localhost",
			wantVerification: "failed",
			wantVerifiedVer:  false,
			wantErrSubstring: "must equal the installed profile",
		},
		{
			name:             "runtime-default version mismatch does not touch node",
			versionMismatch:  true,
			wantMode:         "RuntimeDefault",
			wantVerification: "not-checked",
			wantVerifiedVer:  false,
			wantProbeStage:   "VERSION",
			wantErrSubstring: "kubectl failed (exit 64)",
		},
		{
			name:             "localhost probe failure with closed stderr pipe",
			closedPipe:       true,
			wantMode:         "Localhost",
			wantVerification: "passed",
			wantVerifiedVer:  true,
			wantProbeStage:   "SANDBOX",
			wantErrSubstring: "kubectl failed (exit 1)",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stateDir, repoDir := setupCodexSeccompState(t, nil)
			derivedJSON, err := deriveCodexBwrapProfile(jsontext.Value(testRuntimeDefaultBaseline), "0.164.0")
			if err != nil {
				t.Fatal(err)
			}
			expectedDigest := sha256HexBytes(derivedJSON)

			var diagBuf bytes.Buffer
			var sawReportBeforeDelete bool
			var dockerCalls int
			var execCount int

			var errWriter = &diagBuf
			var pipeWriter *os.File
			if tc.closedPipe {
				r, w, err := os.Pipe()
				if err != nil {
					t.Fatal(err)
				}
				_ = r.Close()
				defer w.Close()
				pipeWriter = w
			}

			execFn := func(_ context.Context, command string, args []string, _ time.Duration) (codexCommandResult, error) {
				if command == "docker" {
					dockerCalls++
					switch {
					case args[0] == "exec" && args[2] == "crictl":
						if args[4] == testCodexContainerID {
							return codexCommandResult{stdout: fmt.Sprintf(`{"info":{"runtimeSpec":{"linux":{"seccomp":%s}}}}`, testRuntimeDefaultBaseline)}, nil
						}
						if tc.mismatchProfile {
							return codexCommandResult{stdout: fmt.Sprintf(`{"info":{"runtimeSpec":{"linux":{"seccomp":%s}}}}`, testRuntimeDefaultBaseline)}, nil
						}
						return codexCommandResult{stdout: fmt.Sprintf(`{"info":{"runtimeSpec":{"linux":{"seccomp":%s}}}}`, derivedJSON)}, nil
					case args[0] == "exec" && args[2] == "sha256sum":
						return codexCommandResult{stdout: expectedDigest + "  /dest\n"}, nil
					case args[0] == "exec" && args[2] == "stat":
						return codexCommandResult{stdout: "0:0 644\n"}, nil
					default:
						return codexCommandResult{}, nil
					}
				}
				sub := args[6:]
				switch {
				case sub[0] == "get" && sub[1] == "nodes":
					return codexCommandResult{stdout: fmt.Sprintf(`{"items":[{"metadata":{"name":%q}}]}`, testCodexNode)}, nil
				case sub[0] == "create" && sub[1] == "namespace", sub[0] == "apply" && sub[1] == "-f":
					return codexCommandResult{}, nil
				case sub[0] == "get" && sub[1] == "pod":
					cid := testCodexContainerID
					if strings.HasPrefix(sub[2], "codex-seccomp-") {
						cid = strings.Repeat("c", 64)
					}
					return codexCommandResult{stdout: makeProbePodJSON(sub[2], cid)}, nil
				case sub[0] == "exec":
					execCount++
					nonce := sub[len(sub)-1]
					if tc.versionMismatch {
						return codexCommandResult{}, makeExitCommandError(
							"kubectl", 64, "secret-stdout-sentinel",
							probeReceiptText(nonce, "VERSION", 64, false, "Codex version mismatch: expected 0.164.0, got 0.150.0 (seccomp)"),
						)
					}
					if execCount == 1 {
						return codexCommandResult{}, makeExitCommandError(
							"kubectl", 1, "",
							probeReceiptText(nonce, "SANDBOX", 1, false, "bwrap namespace denied"),
						)
					}
					return codexCommandResult{}, makeExitCommandError(
						"kubectl", 1, "private-probe-stdout",
						probeReceiptText(nonce, "SANDBOX", 1, false, "private-probe-stderr"),
					)
				case sub[0] == "delete" && sub[1] == "namespace":
					sawReportBeforeDelete = strings.Contains(diagBuf.String(), "OCE_CODEX_SECCOMP_PROBE_FAILURE ")
					return codexCommandResult{}, nil
				}
				return codexCommandResult{}, fmt.Errorf("unexpected kubectl: %v", sub)
			}

			req := codexDevelopmentRequest{
				directory:          stateDir,
				image:              testCodexImage,
				timeout:            2 * time.Second,
				expectedRepository: repoDir,
				expectedDockerHost: testCodexDockerHost,
				exec:               execFn,
				errOut:             errWriter,
				pollInterval:       time.Millisecond,
			}
			if tc.closedPipe {
				req.errOut = pipeWriter
			}
			_, err = prepareDevelopmentCodexSeccompProfile(t.Context(), req)
			if err == nil || !strings.Contains(err.Error(), tc.wantErrSubstring) {
				t.Fatalf("got error %v, want substring %q", err, tc.wantErrSubstring)
			}
			if tc.versionMismatch && dockerCalls != 0 {
				t.Fatalf("version mismatch must not touch node; got %d docker calls", dockerCalls)
			}
			assertNoScratchDirs(t, stateDir)
			if tc.closedPipe {
				return
			}
			if !sawReportBeforeDelete {
				t.Fatalf("OCE_CODEX_SECCOMP_PROBE_FAILURE must be emitted before namespace deletion; got %q", diagBuf.String())
			}
			line := strings.TrimSuffix(diagBuf.String(), "\n")
			if strings.Contains(line, "private-probe") || strings.Contains(line, "secret-stdout-sentinel") || strings.Contains(line, "OCE_SANDBOX_PROBE_V1") {
				t.Fatalf("probe failure report leaked probe output: %s", line)
			}
			payload, ok := strings.CutPrefix(line, "OCE_CODEX_SECCOMP_PROBE_FAILURE ")
			if !ok {
				t.Fatalf("unexpected report prefix: %s", line)
			}
			var report codexProbeFailureReport
			if err := json.Unmarshal([]byte(payload), &report); err != nil {
				t.Fatalf("invalid report JSON: %v\n%s", err, payload)
			}
			if report.Mode != tc.wantMode || report.ProfileVerification != tc.wantVerification {
				t.Fatalf("got mode=%s verification=%s", report.Mode, report.ProfileVerification)
			}
			if report.RuntimeImageDigest == nil || *report.RuntimeImageDigest != testCodexImageDigest {
				t.Fatalf("unexpected runtimeImageDigest: %v", report.RuntimeImageDigest)
			}
			if (report.VerifiedCodexVersion != nil) != tc.wantVerifiedVer {
				t.Fatalf("verifiedCodexVersion = %v, want non-nil=%t", report.VerifiedCodexVersion, tc.wantVerifiedVer)
			}
			if tc.wantProbeStage != "" {
				if report.Probe == nil || report.Probe.Stage != tc.wantProbeStage {
					t.Fatalf("got probe=%+v, want stage=%s", report.Probe, tc.wantProbeStage)
				}
			} else if report.Probe != nil {
				t.Fatalf("expected nil probe, got %+v", report.Probe)
			}
		})
	}
}

func TestReadinessFailureReportAllowlistAndTiming(t *testing.T) {
	for _, tc := range []struct {
		name       string
		reason     string
		wantReason string
	}{
		{"allowed reason", "ErrImageNeverPull", `"ErrImageNeverPull"`},
		{"disallowed reason", "arbitrary-reason-sentinel", `null`},
		{"absent reason", "", `null`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stateDir, repoDir := setupCodexSeccompState(t, nil)
			var diag bytes.Buffer
			var beforeDelete string
			var calls [][]string
			var appliedManifest probePodManifest
			var createdNS string
			var observations int
			var sawExec bool
			execFn := func(_ context.Context, _ string, args []string, _ time.Duration) (codexCommandResult, error) {
				sub := slices.Clone(args[6:])
				calls = append(calls, sub)
				switch {
				case sub[0] == "get" && sub[1] == "nodes":
					return codexCommandResult{stdout: fmt.Sprintf(`{"items":[{"metadata":{"name":%q}}]}`, testCodexNode)}, nil
				case sub[0] == "create" && sub[1] == "namespace":
					createdNS = sub[2]
					return codexCommandResult{}, nil
				case sub[0] == "apply" && sub[1] == "-f":
					raw, err := os.ReadFile(sub[2])
					if err != nil {
						return codexCommandResult{}, err
					}
					if err := json.Unmarshal(raw, &appliedManifest); err != nil {
						return codexCommandResult{}, err
					}
					return codexCommandResult{}, nil
				case sub[0] == "get" && sub[1] == "pod":
					observations++
					waiting := map[string]any{"message": "waiting-message-sentinel"}
					if tc.reason != "" {
						waiting["reason"] = tc.reason
					}
					body, _ := json.Marshal(map[string]any{
						"status": map[string]any{
							"containerStatuses": []map[string]any{
								{"name": "unrelated", "state": map[string]any{"waiting": map[string]any{"reason": "ImagePullBackOff"}}},
								{"name": "probe", "ready": false, "state": map[string]any{"waiting": waiting}},
							},
						},
					})
					return codexCommandResult{stdout: string(body)}, nil
				case sub[0] == "exec":
					sawExec = true
					return codexCommandResult{}, fmt.Errorf("unexpected exec before readiness")
				case sub[0] == "delete" && sub[1] == "namespace":
					beforeDelete = diag.String()
					return codexCommandResult{}, nil
				}
				return codexCommandResult{}, fmt.Errorf("unexpected kubectl: %v", sub)
			}

			_, err := prepareDevelopmentCodexSeccompProfile(t.Context(), codexDevelopmentRequest{
				directory:          stateDir,
				image:              testCodexImage,
				timeout:            time.Second,
				expectedRepository: repoDir,
				expectedDockerHost: testCodexDockerHost,
				exec:               execFn,
				errOut:             &diag,
				pollInterval:       time.Millisecond,
				now:                newAdvancingClock(400 * time.Millisecond),
			})
			if err == nil || !strings.Contains(err.Error(), "Timed out waiting for Pod ") {
				t.Fatalf("got %v, want timeout", err)
			}
			if observations < 1 || observations > 3 {
				t.Fatalf("expected 1..3 pod observations, got %d", observations)
			}
			if sawExec {
				t.Fatal("unexpected kubectl exec on unready probe pod")
			}
			if createdNS == "" {
				t.Fatal("expected probe namespace creation")
			}
			wantDelete := []string{"delete", "namespace", createdNS, "--ignore-not-found=true", "--wait=true"}
			if len(calls) == 0 || !slices.Equal(calls[len(calls)-1], wantDelete) {
				t.Fatalf("last kubectl call = %v, want %v", calls[len(calls)-1], wantDelete)
			}
			assertNoScratchDirs(t, stateDir)
			assertRuntimeDefaultProbeManifest(t, appliedManifest, testCodexImage)
			wantLine := fmt.Sprintf("OCE_CODEX_SECCOMP_READINESS_FAILURE {\"operation\":\"runtime-default-pod-readiness\",\"reason\":%s}\n", tc.wantReason)
			if beforeDelete != wantLine {
				t.Fatalf("before cleanup stderr = %q, want %q", beforeDelete, wantLine)
			}
			if strings.Count(diag.String(), "OCE_CODEX_SECCOMP_READINESS_FAILURE") != 1 {
				t.Fatalf("expected exactly one readiness marker, got %q", diag.String())
			}
			if strings.Contains(diag.String(), "waiting-message-sentinel") || strings.Contains(diag.String(), "arbitrary-reason-sentinel") {
				t.Fatalf("readiness report leaked waiting message or unknown reason: %q", diag.String())
			}
		})
	}
}

func TestWaitForMissingCodexProfileFailureMatrix(t *testing.T) {
	missingProfile := "openclaw/missing-deadbeef-codex.json"
	profilePath := path.Join(kubeletSeccompRoot, missingProfile)
	exact := fmt.Sprintf("cannot load seccomp profile %q: open %s: no such file or directory", profilePath, profilePath)
	wrapped := "failed to create containerd container: " + exact

	for _, tc := range []struct {
		name      string
		status    map[string]any
		wantErr   string
		wantPolls int
	}{
		{
			name:   "exact bare message",
			status: map[string]any{"name": "probe", "state": map[string]any{"waiting": map[string]any{"reason": "CreateContainerError", "message": exact}}},
		},
		{
			name:   "exact wrapped message",
			status: map[string]any{"name": "probe", "state": map[string]any{"waiting": map[string]any{"reason": "CreateContainerError", "message": wrapped}}},
		},
		{
			name:      "containerID stops polling immediately",
			status:    map[string]any{"name": "probe", "containerID": "containerd://" + testCodexContainerID},
			wantErr:   "unexpectedly started a container",
			wantPolls: 1,
		},
		{
			name:    "wrong waiting reason times out",
			status:  map[string]any{"name": "probe", "state": map[string]any{"waiting": map[string]any{"reason": "CreateContainerConfigError", "message": exact}}},
			wantErr: "Timed out waiting for Pod",
		},
		{
			name:    "partial message times out",
			status:  map[string]any{"name": "probe", "state": map[string]any{"waiting": map[string]any{"reason": "CreateContainerError", "message": "cannot load seccomp profile"}}},
			wantErr: "Timed out waiting for Pod",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			polls := 0
			body, _ := json.Marshal(map[string]any{"status": map[string]any{"containerStatuses": []any{tc.status}}})
			opts := codexProbeOptions{
				kubectl:        "kubectl",
				timeout:        time.Second,
				commandTimeout: 2 * time.Second,
				pollInterval:   time.Millisecond,
				now:            newAdvancingClock(400 * time.Millisecond),
				exec: func(_ context.Context, _ string, _ []string, _ time.Duration) (codexCommandResult, error) {
					polls++
					return codexCommandResult{stdout: string(body)}, nil
				},
			}
			err := waitForMissingCodexProfileFailure(t.Context(), codexClusterSelection{kubeconfig: "/k", context: "c"}, "ns", "pod", missingProfile, opts)
			if tc.wantErr == "" && err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantErr)) {
				t.Fatalf("got error %v, want substring %q", err, tc.wantErr)
			}
			if tc.wantPolls > 0 && polls != tc.wantPolls {
				t.Fatalf("got %d polls, want %d (must stop immediately on containerID)", polls, tc.wantPolls)
			}
		})
	}
}

func TestRunCodexSeccompCommandSemantics(t *testing.T) {
	tools := t.TempDir()
	writeTool := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(tools, name), []byte("#!/bin/sh\n"+body+"\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	writeTool("fail-with-stdout", `echo "mount-detail-secret-stdout"
printf "line one\n   line\ttwo   \n" >&2
exit 7`)
	writeTool("long-stderr", `printf '%0500d' 0 | tr 0 a >&2
printf 'TAIL_SENTINEL' >&2
exit 3`)
	writeTool("signal-kill", `kill -9 $$`)
	writeTool("hang", `while :; do :; done`)

	t.Setenv("PATH", tools+":"+os.Getenv("PATH"))
	r := newRunner(Options{})

	t.Run("suppresses stdout and reports stderr", func(t *testing.T) {
		_, err := r.runCodexSeccompCommand(t.Context(), "fail-with-stdout", nil, 5*time.Second)
		if err == nil {
			t.Fatal("expected error")
		}
		if strings.Contains(err.Error(), "mount-detail-secret-stdout") {
			t.Fatalf("error leaked stdout: %v", err)
		}
		if err.Error() != "fail-with-stdout failed (exit 7): line one line two" {
			t.Fatalf("unexpected error message: %q", err.Error())
		}
		var exitErr *exec.ExitError
		if !errors.As(err, &exitErr) || exitErr.ExitCode() != 7 {
			t.Fatalf("expected wrapped *exec.ExitError(7), got %v", err)
		}
	})

	t.Run("truncates stderr to last 400 chars", func(t *testing.T) {
		_, err := r.runCodexSeccompCommand(t.Context(), "long-stderr", nil, 5*time.Second)
		if err == nil {
			t.Fatal("expected error")
		}
		_, detail, ok := strings.Cut(err.Error(), ": ")
		if !ok || !strings.HasPrefix(detail, "...") || !strings.HasSuffix(detail, "TAIL_SENTINEL") || len(detail) != 3+codexStderrTailLimit {
			t.Fatalf("unexpected truncated stderr: len=%d %q", len(detail), detail)
		}
	})

	t.Run("reports ENOENT", func(t *testing.T) {
		_, err := r.runCodexSeccompCommand(t.Context(), "definitely-missing-codex-tool-xyz", nil, 5*time.Second)
		if err == nil || err.Error() != "definitely-missing-codex-tool-xyz failed (ENOENT)." {
			t.Fatalf("got %v, want ENOENT", err)
		}
	})

	t.Run("reports signal", func(t *testing.T) {
		_, err := r.runCodexSeccompCommand(t.Context(), "signal-kill", nil, 5*time.Second)
		var cmdErr *codexCommandError
		if !errors.As(err, &cmdErr) || cmdErr.signal != "SIGKILL" || !strings.Contains(err.Error(), "signal-kill failed (signal SIGKILL)") {
			t.Fatalf("got %v (cmdErr=%+v), want SIGKILL", err, cmdErr)
		}
	})

	t.Run("reports timeout", func(t *testing.T) {
		_, err := r.runCodexSeccompCommand(t.Context(), "hang", nil, 50*time.Millisecond)
		var cmdErr *codexCommandError
		if !errors.As(err, &cmdErr) || !cmdErr.timedOut || !cmdErr.killed || !strings.Contains(err.Error(), "hang failed (timed out)") {
			t.Fatalf("got %v (cmdErr=%+v), want timed out", err, cmdErr)
		}
	})

	t.Run("limited buffer triggers cancel once past limit", func(t *testing.T) {
		overflowed := new(atomic.Bool)
		cancels := 0
		b := &limitedCommandBuffer{limit: 5, overflowed: overflowed, onOverflow: func() { cancels++ }}
		if _, err := b.Write([]byte("12345")); err != nil || overflowed.Load() || cancels != 0 {
			t.Fatalf("exact limit should not overflow: err=%v overflow=%t cancels=%d", err, overflowed.Load(), cancels)
		}
		if _, err := b.Write([]byte("67")); err != nil || !overflowed.Load() || cancels != 1 {
			t.Fatalf("overflow should trigger once: err=%v overflow=%t cancels=%d", err, overflowed.Load(), cancels)
		}
		if _, err := b.Write([]byte("89")); err != nil || cancels != 1 || b.buf.String() != "12345" {
			t.Fatalf("subsequent write corrupted buffer or re-canceled: cancels=%d buf=%q", cancels, b.buf.String())
		}
	})
}

func TestWithCodexProbeCleanupPrecedenceAndFreshContext(t *testing.T) {
	tempDir := t.TempDir()
	primary := errors.New("primary failure")
	var cleanupCtxAlive bool
	opts := codexProbeOptions{
		kubectl:        "kubectl",
		commandTimeout: time.Second,
		exec: func(ctx context.Context, _ string, _ []string, _ time.Duration) (codexCommandResult, error) {
			cleanupCtxAlive = ctx.Err() == nil
			return codexCommandResult{}, errors.New("delete namespace failed")
		},
	}
	_, err := withCodexProbeCleanup(
		codexClusterSelection{kubeconfig: "/k", context: "c"},
		"openclaw-dev-seccomp-deadbeef",
		tempDir,
		opts,
		func() bool { return true },
		true,
		"Development Codex probe cleanup failed",
		func() (string, error) { return "", primary },
	)
	if !cleanupCtxAlive {
		t.Fatal("cleanup must use a fresh non-canceled context")
	}
	if !errors.Is(err, primary) || err.Error() != "primary failure; cleanup also failed: delete namespace failed" {
		t.Fatalf("unexpected joined error: %v", err)
	}
	if _, statErr := os.Stat(tempDir); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("tempDir was not removed: %v", statErr)
	}

	// Primary success + cleanup failure returns cleanup error.
	tempDir2 := t.TempDir()
	_, err = withCodexProbeCleanup(
		codexClusterSelection{kubeconfig: "/k", context: "c"},
		"openclaw-dev-seccomp-deadbeef",
		tempDir2,
		opts,
		func() bool { return true },
		true,
		"Development Codex probe cleanup failed",
		func() (string, error) { return "ok", nil },
	)
	if err == nil || err.Error() != "Development Codex probe cleanup failed: delete namespace failed" {
		t.Fatalf("unexpected cleanup-only error: %v", err)
	}
}

func TestSelectDevelopmentCodexClusterOwnershipAndStandalone(t *testing.T) {
	t.Run("standalone k3d with empty repository", func(t *testing.T) {
		stateDir, _ := setupCodexSeccompState(t, map[string]any{"repository": ""})
		selected, err := selectDevelopmentCodexCluster(stateDir, "", testCodexDockerHost)
		if err != nil {
			t.Fatalf("expected standalone k3d empty repository to succeed, got %v", err)
		}
		if selected.name != testCodexCluster || selected.context != "k3d-"+testCodexCluster || selected.engine != "docker" {
			t.Fatalf("unexpected selection: %+v", selected)
		}
	})

	t.Run("compose mode with empty repository rejected", func(t *testing.T) {
		stateDir, _ := setupCodexSeccompState(t, map[string]any{
			"deploymentMode": nil,
			"composeProject": "owned-k8s",
			"repository":     "",
		})
		if _, err := selectDevelopmentCodexCluster(stateDir, "", testCodexDockerHost); err == nil {
			t.Fatal("expected compose mode with empty repository to be rejected")
		}
	})

	t.Run("compose mode with matching repository accepted", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, map[string]any{
			"deploymentMode": nil,
			"composeProject": "owned-k8s",
		})
		if _, err := selectDevelopmentCodexCluster(stateDir, repoDir, testCodexDockerHost); err != nil {
			t.Fatalf("expected compose mode to be accepted, got %v", err)
		}
	})

	t.Run("compose mode with explicit null deploymentMode rejected", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		raw := fmt.Sprintf(`{"version":3,"repository":%q,"computeDriver":"kubernetes","deploymentMode":null,"composeProject":"owned-k8s","sandboxDriver":"none","containerEngine":"docker","cluster":%q,"dockerHost":%q}`, repoDir, testCodexCluster, testCodexDockerHost)
		if err := os.WriteFile(filepath.Join(stateDir, "state.json"), []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := selectDevelopmentCodexCluster(stateDir, repoDir, testCodexDockerHost); err == nil {
			t.Fatal("expected explicit null deploymentMode to be rejected")
		}
	})

	t.Run("explicit null repository rejected", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		raw := fmt.Sprintf(`{"version":3,"repository":null,"computeDriver":"kubernetes","deploymentMode":"k3d","sandboxDriver":"none","containerEngine":"docker","cluster":%q,"dockerHost":%q}`, testCodexCluster, testCodexDockerHost)
		if err := os.WriteFile(filepath.Join(stateDir, "state.json"), []byte(raw), 0o600); err != nil {
			t.Fatal(err)
		}
		if _, err := selectDevelopmentCodexCluster(stateDir, "", testCodexDockerHost); err == nil {
			t.Fatal("expected explicit null repository to be rejected in standalone mode")
		}
		if _, err := selectDevelopmentCodexCluster(stateDir, repoDir, testCodexDockerHost); err == nil {
			t.Fatal("expected explicit null repository to be rejected with expected repository")
		}
	})

	t.Run("relative expected repository resolves before symlink comparison", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		t.Chdir(filepath.Dir(repoDir))
		if _, err := selectDevelopmentCodexCluster(stateDir, filepath.Base(repoDir), testCodexDockerHost); err != nil {
			t.Fatalf("expected relative expectedRepository to match canonical state repository, got %v", err)
		}
	})

	t.Run("mismatched repository rejected", func(t *testing.T) {
		stateDir, _ := setupCodexSeccompState(t, nil)
		otherRepo := t.TempDir()
		if _, err := selectDevelopmentCodexCluster(stateDir, otherRepo, testCodexDockerHost); err == nil {
			t.Fatal("expected repository mismatch to be rejected")
		}
	})

	t.Run("mismatched docker host rejected", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		if _, err := selectDevelopmentCodexCluster(stateDir, repoDir, "unix:///tmp/other.sock"); err == nil {
			t.Fatal("expected docker host mismatch to be rejected")
		}
	})

	t.Run("existing installation.yaml rejected", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		if err := os.WriteFile(filepath.Join(stateDir, "installation.yaml"), []byte("{}\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := selectDevelopmentCodexCluster(stateDir, repoDir, testCodexDockerHost)
		if err == nil || !strings.Contains(err.Error(), "must precede Installation creation") {
			t.Fatalf("got %v, want installation.yaml refusal", err)
		}
	})

	t.Run("world-readable state.json rejected", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		if err := os.Chmod(filepath.Join(stateDir, "state.json"), 0o644); err != nil {
			t.Fatal(err)
		}
		if _, err := selectDevelopmentCodexCluster(stateDir, repoDir, testCodexDockerHost); err == nil {
			t.Fatal("expected non-private state.json to be rejected")
		}
	})

	t.Run("symlink state directory rejected", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		link := filepath.Join(filepath.Dir(stateDir), "state-link")
		if err := os.Symlink(stateDir, link); err != nil {
			t.Fatal(err)
		}
		if _, err := selectDevelopmentCodexCluster(link, repoDir, testCodexDockerHost); err == nil {
			t.Fatal("expected symlink directory to be rejected")
		}
	})

	t.Run("timeout bounds rejected", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		for _, bad := range []time.Duration{0, 500 * time.Millisecond, 25 * time.Hour} {
			_, err := prepareDevelopmentCodexSeccompProfile(t.Context(), codexDevelopmentRequest{
				directory:          stateDir,
				image:              testCodexImage,
				timeout:            bad,
				expectedRepository: repoDir,
				expectedDockerHost: testCodexDockerHost,
				exec: func(context.Context, string, []string, time.Duration) (codexCommandResult, error) {
					return codexCommandResult{}, nil
				},
			})
			if err == nil || !strings.Contains(err.Error(), "startup timeout") {
				t.Fatalf("timeout %v: got %v", bad, err)
			}
		}
	})

	t.Run("mutable image reference rejected", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		_, err := prepareDevelopmentCodexSeccompProfile(t.Context(), codexDevelopmentRequest{
			directory:          stateDir,
			image:              "registry.invalid/runtime:latest",
			timeout:            time.Second,
			expectedRepository: repoDir,
			expectedDockerHost: testCodexDockerHost,
			exec: func(context.Context, string, []string, time.Duration) (codexCommandResult, error) {
				return codexCommandResult{}, nil
			},
		})
		if err == nil || !strings.Contains(err.Error(), "immutable image@sha256") {
			t.Fatalf("got %v", err)
		}
	})

	t.Run("multi-node cluster rejected", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		_, err := prepareDevelopmentCodexSeccompProfile(t.Context(), codexDevelopmentRequest{
			directory:          stateDir,
			image:              testCodexImage,
			timeout:            time.Second,
			expectedRepository: repoDir,
			expectedDockerHost: testCodexDockerHost,
			exec: func(context.Context, string, []string, time.Duration) (codexCommandResult, error) {
				return codexCommandResult{stdout: fmt.Sprintf(`{"items":[{"metadata":{"name":%q}},{"metadata":{"name":"k3d-%s-agent-0"}}]}`, testCodexNode, testCodexCluster)}, nil
			},
		})
		if err == nil || !strings.Contains(err.Error(), "single-node k3d cluster") {
			t.Fatalf("got %v", err)
		}
	})
}

func TestCodexSeccompClosedStderrFD2DoesNotSigpipe(t *testing.T) {
	if os.Getenv("OCC_TEST_CLOSED_STDERR_FD2") == "1" {
		stateDir := os.Getenv("OCC_TEST_STATE_DIR")
		repoDir := os.Getenv("OCC_TEST_REPO_DIR")
		r := newRunner(Options{Repository: repoDir, Out: io.Discard, Err: os.Stderr})
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		err := r.concurrently(ctx, func(ctx context.Context, step *runner) error {
			profile, err := step.prepareDevelopmentCodexSandbox(ctx, &developmentState{directory: stateDir}, testCodexImage, 1)
			if profile != "" {
				t.Errorf("expected empty profile on readiness timeout, got %q", profile)
			}
			return err
		})
		if err == nil || !strings.Contains(err.Error(), "dedicated Codex sandbox preparation failed: Timed out waiting for Pod ") {
			t.Fatalf("unexpected error: %v", err)
		}
		// Also verify probe failure diagnostics survive closed fd 2 directly.
		writeCodexDiagnosticLine(os.Stderr, "OCE_CODEX_SECCOMP_PROBE_FAILURE", map[string]string{"mode": "Localhost"})
		if _, statErr := os.Stat(filepath.Join(stateDir, "deleted")); statErr != nil {
			t.Fatalf("namespace deletion did not run: %v", statErr)
		}
		assertNoScratchDirs(t, stateDir)
		if writeErr := os.WriteFile(filepath.Join(stateDir, "survived"), []byte("ok\n"), 0o600); writeErr != nil {
			t.Fatal(writeErr)
		}
		return
	}

	stateDir, repoDir := setupCodexSeccompState(t, nil)
	tools := t.TempDir()
	fixture := `#!/bin/sh
case "$7 $8" in
"get nodes") echo '{"items":[{"metadata":{"name":"` + testCodexNode + `"}}]}' ;;
"get pod") echo '{"status":{"containerStatuses":[{"name":"probe","state":{"waiting":{"reason":"ErrImageNeverPull","message":"waiting-message-sentinel"}}}]}}' ;;
"create namespace"|"apply -f") ;;
"delete namespace") printf 'deleted\n' > "${2%/*}/deleted" ;;
*) exit 90 ;;
esac
`
	if err := os.WriteFile(filepath.Join(tools, "kubectl"), []byte(fixture), 0o700); err != nil {
		t.Fatal(err)
	}
	reader, writer, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	// Close the read end before starting the child so fd 2 in the child is a broken pipe from entry.
	if err := reader.Close(); err != nil {
		writer.Close()
		t.Fatal(err)
	}
	defer writer.Close()

	cmd := exec.Command(os.Args[0], "-test.run=^TestCodexSeccompClosedStderrFD2DoesNotSigpipe$")
	cmd.Env = append(os.Environ(),
		"OCC_TEST_CLOSED_STDERR_FD2=1",
		"OCC_TEST_STATE_DIR="+stateDir,
		"OCC_TEST_REPO_DIR="+repoDir,
		"DOCKER_HOST="+testCodexDockerHost,
		"PATH="+tools,
	)
	var stdout bytes.Buffer
	cmd.Stdout = &stdout
	cmd.Stderr = writer
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	_ = writer.Close()
	if err := cmd.Wait(); err != nil {
		t.Fatalf("child failed or died from SIGPIPE on closed fd 2: %v\nstdout: %s", err, stdout.String())
	}
	if _, err := os.Stat(filepath.Join(stateDir, "deleted")); err != nil {
		t.Fatalf("namespace deletion marker missing: %v", err)
	}
	if _, err := os.Stat(filepath.Join(stateDir, "survived")); err != nil {
		t.Fatalf("child did not reach completion after broken fd 2 writes: %v", err)
	}
}

func TestWriteBestEffortNoSigpipeBounded(t *testing.T) {
	if !unixBoundedDiagnosticTestsSupported {
		t.Skip("unix-only bounded pipe/socket diagnostic test")
	}

	t.Run("multi-chunk write completes on draining pipe", func(t *testing.T) {
		reader, writer, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer reader.Close()
		defer writer.Close()

		payload := bytes.Repeat([]byte("diagnostic-chunk-"), 100) // 1700 bytes (> 3 * 512)
		payload = append(payload, '\n')
		gotCh := make(chan []byte, 1)
		errCh := make(chan error, 1)
		go func() {
			data, readErr := io.ReadAll(reader)
			if readErr != nil {
				errCh <- readErr
				return
			}
			gotCh <- data
		}()

		writeBestEffortNoSigpipe(writer, payload)
		if err := writer.Close(); err != nil {
			t.Fatal(err)
		}
		select {
		case readErr := <-errCh:
			t.Fatalf("read failed: %v", readErr)
		case got := <-gotCh:
			if !bytes.Equal(got, payload) {
				t.Fatalf("got %d bytes, want %d bytes", len(got), len(payload))
			}
		case <-time.After(5 * time.Second):
			t.Fatal("timed out reading multi-chunk diagnostic from pipe")
		}
	})

	t.Run("drops writes on full open pipe without mutating O_NONBLOCK", func(t *testing.T) {
		reader, writer, err := os.Pipe()
		if err != nil {
			t.Fatal(err)
		}
		defer reader.Close()
		defer writer.Close()

		fillPipeToCapacity(t, writer)
		before := fdIsNonBlocking(t, writer)
		start := time.Now()
		writeBestEffortNoSigpipe(writer, bytes.Repeat([]byte("z"), 1024))
		elapsed := time.Since(start)
		if elapsed >= 2*time.Second {
			t.Fatalf("writeBestEffortNoSigpipe blocked too long on full pipe: %v", elapsed)
		}
		if after := fdIsNonBlocking(t, writer); after != before {
			t.Fatalf("O_NONBLOCK mutated from %t to %t", before, after)
		}
	})

	t.Run("drops writes on full open unix socket without mutating O_NONBLOCK", func(t *testing.T) {
		reader, writer := newUnixStreamSocketPair(t)
		defer reader.Close()
		defer writer.Close()

		fillSocketToCapacity(t, writer)
		before := fdIsNonBlocking(t, writer)
		start := time.Now()
		writeBestEffortNoSigpipe(writer, bytes.Repeat([]byte("s"), 1024))
		elapsed := time.Since(start)
		if elapsed >= 2*time.Second {
			t.Fatalf("writeBestEffortNoSigpipe blocked too long on full socket: %v", elapsed)
		}
		if after := fdIsNonBlocking(t, writer); after != before {
			t.Fatalf("O_NONBLOCK mutated from %t to %t", before, after)
		}
	})
}

func TestCodexSeccompStalledOpenStderrFD2DoesNotHang(t *testing.T) {
	if os.Getenv("OCC_TEST_STALLED_STDERR_FD2") == "1" {
		wantNonBlock := os.Getenv("OCC_TEST_STALLED_STDERR_MODE") == "nonblocking"
		if wantNonBlock && os.Getenv("OCC_TEST_STALLED_STDERR_NONBLOCK_READY") != "1" {
			reexecWithNonBlockingStderr(t, "OCC_TEST_STALLED_STDERR_NONBLOCK_READY")
			return
		}
		if got := fdIsNonBlocking(t, os.Stderr); got != wantNonBlock {
			t.Fatalf("initial stderr O_NONBLOCK = %t, want %t", got, wantNonBlock)
		}
		if wantNonBlock {
			if err := os.Stderr.SetWriteDeadline(time.Now().Add(time.Second)); err != nil {
				t.Fatalf("expected runtime-pollable stderr with inherited O_NONBLOCK: %v", err)
			}
			_ = os.Stderr.SetWriteDeadline(time.Time{})
		}
		stateDir := os.Getenv("OCC_TEST_STATE_DIR")
		repoDir := os.Getenv("OCC_TEST_REPO_DIR")
		r := newRunner(Options{Repository: repoDir, Out: io.Discard, Err: os.Stderr})
		ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
		defer cancel()
		err := r.concurrently(ctx, func(ctx context.Context, step *runner) error {
			profile, err := step.prepareDevelopmentCodexSandbox(ctx, &developmentState{directory: stateDir}, testCodexImage, 1)
			if profile != "" {
				t.Errorf("expected empty profile on readiness timeout, got %q", profile)
			}
			return err
		})
		if err == nil || !strings.Contains(err.Error(), "dedicated Codex sandbox preparation failed: Timed out waiting for Pod ") {
			t.Fatalf("unexpected error: %v", err)
		}
		// Exercise a >512-byte probe failure diagnostic on the same stalled fd 2.
		writeCodexDiagnosticLine(os.Stderr, "OCE_CODEX_SECCOMP_PROBE_FAILURE", map[string]string{
			"mode": "Localhost",
			"pad":  strings.Repeat("p", 700),
		})
		if got := fdIsNonBlocking(t, os.Stderr); got != wantNonBlock {
			t.Fatalf("stderr O_NONBLOCK mutated to %t, want %t", got, wantNonBlock)
		}
		if _, statErr := os.Stat(filepath.Join(stateDir, "deleted")); statErr != nil {
			t.Fatalf("namespace deletion did not run: %v", statErr)
		}
		assertNoScratchDirs(t, stateDir)
		if writeErr := os.WriteFile(filepath.Join(stateDir, "survived"), []byte("ok\n"), 0o600); writeErr != nil {
			t.Fatal(writeErr)
		}
		return
	}

	if !unixBoundedDiagnosticTestsSupported {
		t.Skip("unix-only stalled pipe fd 2 regression test")
	}

	for _, mode := range []string{"blocking", "nonblocking"} {
		t.Run(mode, func(t *testing.T) {
			stateDir, repoDir := setupCodexSeccompState(t, nil)
			tools := t.TempDir()
			fixture := `#!/bin/sh
case "$7 $8" in
"get nodes") printf '%s\n' '{"items":[{"metadata":{"name":"` + testCodexNode + `"}}]}' ;;
"get pod") printf '%s\n' '{"status":{"containerStatuses":[{"name":"probe","state":{"waiting":{"reason":"ErrImageNeverPull","message":"waiting-message-sentinel"}}}]}}' ;;
"create namespace"|"apply -f") ;;
"delete namespace") printf 'deleted\n' > "${2%/*}/deleted" ;;
*) exit 90 ;;
esac
`
			if err := os.WriteFile(filepath.Join(tools, "kubectl"), []byte(fixture), 0o700); err != nil {
				t.Fatal(err)
			}
			reader, writer, err := os.Pipe()
			if err != nil {
				t.Fatal(err)
			}
			// Keep the read end open and intentionally unread so fd 2 stays full and stalled.
			defer reader.Close()
			defer writer.Close()
			fillPipeToCapacity(t, writer)

			ctx, cancel := context.WithTimeout(t.Context(), 10*time.Second)
			defer cancel()
			cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestCodexSeccompStalledOpenStderrFD2DoesNotHang$")
			cmd.Env = append(os.Environ(),
				"OCC_TEST_STALLED_STDERR_FD2=1",
				"OCC_TEST_STALLED_STDERR_MODE="+mode,
				"OCC_TEST_STATE_DIR="+stateDir,
				"OCC_TEST_REPO_DIR="+repoDir,
				"DOCKER_HOST="+testCodexDockerHost,
				"PATH="+tools,
			)
			var stdout bytes.Buffer
			cmd.Stdout = &stdout
			cmd.Stderr = writer
			start := time.Now()
			if err := cmd.Start(); err != nil {
				t.Fatal(err)
			}
			_ = writer.Close()
			if err := cmd.Wait(); err != nil {
				t.Fatalf("child failed or hung on stalled open fd 2 (%s): %v\nstdout: %s", mode, err, stdout.String())
			}
			if elapsed := time.Since(start); elapsed >= 5*time.Second {
				t.Fatalf("child took %v on stalled open fd 2 (%s), want < 5s", elapsed, mode)
			}
			if _, err := os.Stat(filepath.Join(stateDir, "deleted")); err != nil {
				t.Fatalf("namespace deletion marker missing: %v", err)
			}
			if _, err := os.Stat(filepath.Join(stateDir, "survived")); err != nil {
				t.Fatalf("child did not reach completion after stalled fd 2 writes: %v", err)
			}
		})
	}
}

func TestPrepareDevelopmentCodexSandboxFailureReports(t *testing.T) {
	t.Run("failed node probe reports stderr without stdout", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		tools := t.TempDir()
		fixture := `#!/bin/sh
printf 'mount-detail-that-must-not-print\n'
printf 'Unable to connect to the server: connection refused\n' >&2
exit 1
`
		if err := os.WriteFile(filepath.Join(tools, "kubectl"), []byte(fixture), 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("PATH", tools)
		t.Setenv("DOCKER_HOST", testCodexDockerHost)

		var out, errOut bytes.Buffer
		r := newRunner(Options{Repository: repoDir, Out: &out, Err: &errOut})
		profile, err := r.prepareDevelopmentCodexSandbox(t.Context(), &developmentState{directory: stateDir}, testCodexImage, 1)
		if err == nil {
			t.Fatal("expected node probe failure")
		}
		if profile != "" {
			t.Fatalf("expected empty profile, got %q", profile)
		}
		stderr := errOut.String()
		if strings.Contains(stderr, "OCE_CODEX_SECCOMP_READINESS_FAILURE") {
			t.Fatalf("unexpected readiness marker on node lookup failure: %q", stderr)
		}
		want := "Development Codex sandbox preparation failed: kubectl failed (exit 1): Unable to connect to the server: connection refused"
		if !strings.Contains(stderr, want) {
			t.Fatalf("stderr = %q, want substring %q", stderr, want)
		}
		if strings.Contains(stderr, "mount-detail-that-must-not-print") || strings.Contains(err.Error(), "mount-detail-that-must-not-print") {
			t.Fatalf("stdout leaked into diagnostic: err=%v stderr=%q", err, stderr)
		}
		assertNoScratchDirs(t, stateDir)
	})

	t.Run("missing kubectl reports ENOENT", func(t *testing.T) {
		stateDir, repoDir := setupCodexSeccompState(t, nil)
		tools := t.TempDir()
		t.Setenv("PATH", tools)
		t.Setenv("DOCKER_HOST", testCodexDockerHost)

		var errOut bytes.Buffer
		r := newRunner(Options{Repository: repoDir, Out: io.Discard, Err: &errOut})
		profile, err := r.prepareDevelopmentCodexSandbox(t.Context(), &developmentState{directory: stateDir}, testCodexImage, 1)
		if err == nil {
			t.Fatal("expected missing kubectl failure")
		}
		if profile != "" {
			t.Fatalf("expected empty profile, got %q", profile)
		}
		stderr := errOut.String()
		if strings.Contains(stderr, "OCE_CODEX_SECCOMP_READINESS_FAILURE") {
			t.Fatalf("unexpected readiness marker on missing kubectl: %q", stderr)
		}
		if !strings.Contains(stderr, "Development Codex sandbox preparation failed: kubectl failed (ENOENT)") {
			t.Fatalf("stderr = %q, want ENOENT diagnostic", stderr)
		}
		assertNoScratchDirs(t, stateDir)
	})

	for _, tc := range []struct {
		name       string
		reasonJSON string
		wantReason string
	}{
		{name: "ErrImageNeverPull", reasonJSON: `"ErrImageNeverPull"`, wantReason: `"ErrImageNeverPull"`},
		{name: "arbitrary-reason-sentinel", reasonJSON: `"arbitrary-reason-sentinel"`, wantReason: `null`},
		{name: "absent", reasonJSON: "", wantReason: `null`},
	} {
		t.Run("readiness waiting reason "+tc.name, func(t *testing.T) {
			stateDir, repoDir := setupCodexSeccompState(t, nil)
			tools := t.TempDir()
			waiting := `"message":"waiting-message-sentinel"`
			if tc.reasonJSON != "" {
				waiting = `"reason":` + tc.reasonJSON + `,` + waiting
			}
			podJSON := `{"status":{"containerStatuses":[{"name":"unrelated","state":{"waiting":{"reason":"ImagePullBackOff"}}},{"name":"probe","ready":false,"state":{"waiting":{` + waiting + `}}}]}}`
			fixture := `#!/bin/sh
state="${2%/*}"
shift 6
printf '%s\n' "$*" >> "$state/calls.log"
case "$1 $2" in
"get nodes")
  printf '%s\n' '{"items":[{"metadata":{"name":"` + testCodexNode + `"}}]}'
  ;;
"create namespace")
  printf '%s' "$3" > "$state/namespace"
  ;;
"apply -f")
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\n' "$line"
  done < "$3" > "$state/manifest.json"
  ;;
"get pod")
  printf '%s\n' '` + podJSON + `'
  ;;
"delete namespace")
  while IFS= read -r line || [ -n "$line" ]; do
    printf '%s\n' "$line"
  done < "$state/stderr.log" > "$state/before-cleanup.log"
  ;;
*)
  exit 90
  ;;
esac
`
			if err := os.WriteFile(filepath.Join(tools, "kubectl"), []byte(fixture), 0o700); err != nil {
				t.Fatal(err)
			}
			stderrPath := filepath.Join(stateDir, "stderr.log")
			stderrFile, err := os.OpenFile(stderrPath, os.O_CREATE|os.O_EXCL|os.O_RDWR, 0o600)
			if err != nil {
				t.Fatal(err)
			}
			defer stderrFile.Close()

			t.Setenv("PATH", tools)
			t.Setenv("DOCKER_HOST", testCodexDockerHost)

			r := newRunner(Options{Repository: repoDir, Out: io.Discard, Err: stderrFile})
			profile, err := r.prepareDevelopmentCodexSandbox(t.Context(), &developmentState{directory: stateDir}, testCodexImage, 1)
			if err == nil || !strings.Contains(err.Error(), "Timed out waiting for Pod ") {
				t.Fatalf("got err=%v, want readiness timeout", err)
			}
			if profile != "" {
				t.Fatalf("expected empty profile, got %q", profile)
			}

			rawCalls, err := os.ReadFile(filepath.Join(stateDir, "calls.log"))
			if err != nil {
				t.Fatal(err)
			}
			calls := strings.Split(strings.TrimSpace(string(rawCalls)), "\n")
			observations := 0
			for _, call := range calls {
				if strings.HasPrefix(call, "get pod ") {
					observations++
				}
				if strings.HasPrefix(call, "exec ") {
					t.Fatalf("unexpected kubectl exec before readiness: %s", call)
				}
			}
			if observations < 1 || observations > 2 {
				t.Fatalf("expected 1..2 pod readiness observations, got %d (%v)", observations, calls)
			}
			createdNSBytes, err := os.ReadFile(filepath.Join(stateDir, "namespace"))
			if err != nil {
				t.Fatal(err)
			}
			wantDelete := fmt.Sprintf("delete namespace %s --ignore-not-found=true --wait=true", string(createdNSBytes))
			if calls[len(calls)-1] != wantDelete {
				t.Fatalf("last kubectl call = %q, want %q", calls[len(calls)-1], wantDelete)
			}
			assertNoScratchDirs(t, stateDir)

			rawManifest, err := os.ReadFile(filepath.Join(stateDir, "manifest.json"))
			if err != nil {
				t.Fatal(err)
			}
			var manifest probePodManifest
			if err := json.Unmarshal(rawManifest, &manifest); err != nil {
				t.Fatal(err)
			}
			assertRuntimeDefaultProbeManifest(t, manifest, testCodexImage)

			wantMarker := fmt.Sprintf("OCE_CODEX_SECCOMP_READINESS_FAILURE {\"operation\":\"runtime-default-pod-readiness\",\"reason\":%s}", tc.wantReason)
			beforeCleanup, err := os.ReadFile(filepath.Join(stateDir, "before-cleanup.log"))
			if err != nil {
				t.Fatal(err)
			}
			if string(beforeCleanup) != wantMarker+"\n" {
				t.Fatalf("before-cleanup stderr = %q, want %q", string(beforeCleanup), wantMarker+"\n")
			}

			rawStderr, err := os.ReadFile(stderrPath)
			if err != nil {
				t.Fatal(err)
			}
			stderr := string(rawStderr)
			var markers []string
			for line := range strings.SplitSeq(stderr, "\n") {
				if strings.HasPrefix(line, "OCE_CODEX_SECCOMP_READINESS_FAILURE") {
					markers = append(markers, line)
				}
			}
			if !slices.Equal(markers, []string{wantMarker}) {
				t.Fatalf("readiness markers = %v, want [%q]", markers, wantMarker)
			}
			if !strings.Contains(stderr, "Development Codex sandbox preparation failed: Timed out waiting for Pod ") ||
				!strings.Contains(stderr, " to become ready.") {
				t.Fatalf("stderr missing final failure line: %q", stderr)
			}
			if strings.Contains(stderr, "waiting-message-sentinel") || strings.Contains(stderr, "arbitrary-reason-sentinel") {
				t.Fatalf("stderr leaked waiting message or disallowed reason: %q", stderr)
			}
		})
	}
}

func TestPrepareDevelopmentCodexSandboxAdapterProbeBinding(t *testing.T) {
	for _, mode := range []string{"exit1", "exit2", "signal", "done_error", "success"} {
		t.Run(mode, func(t *testing.T) {
			stateDir, repoDir := setupCodexSeccompState(t, nil)
			tools := t.TempDir()
			reachedPath := filepath.Join(t.TempDir(), "profile-derivation")
			receivedScriptPath := filepath.Join(t.TempDir(), "received-probe.sh")

			kubectlFixture := `#!/bin/sh
shift 6
case "$1 $2" in
"get nodes")
  printf '%s\n' '{"items":[{"metadata":{"name":"` + testCodexNode + `"}}]}'
  ;;
"create namespace"|"apply -f"|"delete namespace")
  ;;
"get pod")
  printf '%s\n' '{"status":{"containerStatuses":[{"name":"probe","ready":true,"containerID":"containerd://fixture"}]}}'
  ;;
"exec "*)
  shift 5
  if [ "$#" -ne 6 ] || [ "$1" != "sh" ] || [ "$2" != "-c" ] || [ "$4" != "codex-sandbox-probe" ] || [ "$5" != "0.164.0" ]; then
    exit 72
  fi
  printf '%s' "$3" > "$OCC_TEST_RECEIVED_SCRIPT"
  prefix="OCE_SANDBOX_PROBE_V1:$6:"
  printf '%sSTART\n' "$prefix" >&2
  case "$OCC_TEST_PROBE_MODE" in
  done_error|success)
    printf '%sENTERED\n%sEND:DONE:0\n' "$prefix" "$prefix" >&2
    ;;
  *)
    printf 'bwrap: namespace: Operation not permitted\n%sEND:SANDBOX:1\n' "$prefix" >&2
    ;;
  esac
  case "$OCC_TEST_PROBE_MODE" in
  signal) kill -TERM $$ ;;
  success) exit 0 ;;
  exit2) exit 2 ;;
  *) exit 1 ;;
  esac
  ;;
*)
  exit 90
  ;;
esac
`
			dockerFixture := `#!/bin/sh
printf 'reached' > "$OCC_TEST_PROBE_REACHED"
exit 71
`
			if err := os.WriteFile(filepath.Join(tools, "kubectl"), []byte(kubectlFixture), 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(tools, "docker"), []byte(dockerFixture), 0o700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", tools)
			t.Setenv("DOCKER_HOST", testCodexDockerHost)
			t.Setenv("OCC_TEST_PROBE_MODE", mode)
			t.Setenv("OCC_TEST_PROBE_REACHED", reachedPath)
			t.Setenv("OCC_TEST_RECEIVED_SCRIPT", receivedScriptPath)

			r := newRunner(Options{Repository: repoDir, Out: io.Discard, Err: io.Discard})
			profile, err := r.prepareDevelopmentCodexSandbox(t.Context(), &developmentState{directory: stateDir}, testCodexImage, 5)
			if mode == "success" {
				if err != nil {
					t.Fatalf("unexpected error on success mode: %v", err)
				}
				if profile != "" {
					t.Fatalf("expected RuntimeDefault empty profile, got %q", profile)
				}
			} else if err == nil {
				t.Fatalf("expected failure for mode %s", mode)
			}

			gotScript, readErr := os.ReadFile(receivedScriptPath)
			if readErr != nil {
				t.Fatalf("kubectl exec did not record probe script: %v", readErr)
			}
			if string(gotScript) != codexSandboxProbeScript {
				t.Fatal("kubectl exec did not receive exact embedded codex_sandbox_probe.sh")
			}

			reachedData, reachedErr := os.ReadFile(reachedPath)
			if mode == "exit1" {
				if reachedErr != nil || string(reachedData) != "reached" {
					t.Fatalf("expected exit1 denial to reach docker derivation, got err=%v data=%q", reachedErr, reachedData)
				}
			} else if !errors.Is(reachedErr, os.ErrNotExist) {
				t.Fatalf("mode %s must not reach docker derivation, got err=%v data=%q", mode, reachedErr, reachedData)
			}
			assertNoScratchDirs(t, stateDir)
		})
	}
}

func assertRuntimeDefaultProbeManifest(t *testing.T, manifest probePodManifest, wantImage string) {
	t.Helper()
	if len(manifest.Spec.Containers) != 1 {
		t.Fatalf("expected 1 probe container, got %d", len(manifest.Spec.Containers))
	}
	probe := manifest.Spec.Containers[0]
	if probe.Image != wantImage {
		t.Fatalf("probe image = %q, want %q", probe.Image, wantImage)
	}
	if probe.ImagePullPolicy != "Never" {
		t.Fatalf("imagePullPolicy = %q, want Never", probe.ImagePullPolicy)
	}
	if manifest.Spec.SecurityContext.SeccompProfile != (seccompProfileManifest{Type: "RuntimeDefault"}) {
		t.Fatalf("pod seccompProfile = %+v, want RuntimeDefault", manifest.Spec.SecurityContext.SeccompProfile)
	}
	if !manifest.Spec.SecurityContext.RunAsNonRoot {
		t.Fatal("expected runAsNonRoot = true")
	}
	if manifest.Spec.AutomountServiceAccountToken {
		t.Fatal("expected automountServiceAccountToken = false")
	}
	if manifest.Spec.TerminationGracePeriodSeconds != 1 {
		t.Fatalf("terminationGracePeriodSeconds = %d, want 1", manifest.Spec.TerminationGracePeriodSeconds)
	}
	if probe.SecurityContext.AllowPrivilegeEscalation ||
		!probe.SecurityContext.ReadOnlyRootFilesystem ||
		!slices.Equal(probe.SecurityContext.Capabilities.Drop, []string{"ALL"}) ||
		probe.SecurityContext.SeccompProfile != nil {
		t.Fatalf("unexpected probe container securityContext: %+v", probe.SecurityContext)
	}
}

func assertNoScratchDirs(t *testing.T, stateDir string) {
	t.Helper()
	entries, err := os.ReadDir(stateDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), "codex-seccomp-") && entry.Name() != "codex-seccomp-provenance.json" {
			t.Fatalf("scratch directory remained after cleanup: %s", entry.Name())
		}
	}
}
