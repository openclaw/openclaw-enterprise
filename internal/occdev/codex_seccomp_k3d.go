package occdev

import (
	"bytes"
	"context"
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

//go:embed codex_sandbox_probe.sh
var codexSandboxProbeScript string

const (
	kubeletSeccompRoot          = "/var/lib/kubelet/seccomp"
	kubectlSeccompReqTimeout    = "75s"
	codexCommandMaxBuffer       = 16 * 1024 * 1024
	codexStderrTailLimit        = 400
	codexCommandTimeoutOverhead = 15 * time.Second
	codexCommandWaitDelay       = 2 * time.Second
	codexProbePollInterval      = 750 * time.Millisecond
	codexProbeReceiptMaxBytes   = 4096
	codexSandboxProbePrefix     = "OCE_SANDBOX_PROBE_V1:"
	codexSandboxGuideRef        = "docs/guides/deploy/codex-sandbox.md#identify-the-restriction"
	codexMaxStartupTimeout      = 24 * time.Hour
	codexISO8601Millis          = "2006-01-02T15:04:05.000Z"
)

var (
	immutableImageRefPattern   = regexp.MustCompile(`^\S+@sha256:[a-fA-F0-9]{64}$`)
	containerIDSchemePattern   = regexp.MustCompile(`^[^:]+://`)
	nonSlugRunPattern          = regexp.MustCompile(`[^a-z0-9]+`)
	whitespaceCollapsePattern  = regexp.MustCompile(`\s+`)
	probeTerminalLinePattern   = regexp.MustCompile(`^OCE_SANDBOX_PROBE_V1:([a-f0-9]{32}):END:(VERSION|PREPARE|SANDBOX|ASSERTIONS|CLEANUP|DONE):(0|[1-9][0-9]{0,2})$`)
	probeUIDPattern            = regexp.MustCompile(`^[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}$`)
	probeContainerIDPattern    = regexp.MustCompile(`^[a-fA-F0-9]{64}$`)
	probeNodeNamePattern       = regexp.MustCompile(`^[a-z0-9][a-z0-9.-]*$`)
	probeImageDigestPattern    = regexp.MustCompile(`(?:^|@|://)(sha256:[a-fA-F0-9]{64})$`)
	codexVersionMismatchRegex  = regexp.MustCompile(`(?i)codex version mismatch`)
	runtimeDefaultDenialRegex  = regexp.MustCompile(`(?i)bwrap|bubblewrap|clone|namespace|operation not permitted|permission denied|seccomp|unshare`)
	allowedReadinessWaitReason = []string{
		"ErrImageNeverPull",
		"ErrImagePull",
		"ImagePullBackOff",
		"CreateContainerConfigError",
		"CreateContainerError",
		"ContainerCreating",
	}
	reportableProbeFailureStages = []string{
		"VERSION",
		"PREPARE",
		"SANDBOX",
		"ASSERTIONS",
		"CLEANUP",
	}
)

type developmentCodexSeccompResult struct {
	Mode        string `json:"mode"`
	ProfileName string `json:"profileName"`
}

type codexCommandResult struct {
	stdout   string
	stderr   string
	exitCode int
	signal   string
	killed   bool
	timedOut bool
	errCode  string
}

type codexSandboxProbeReceipt struct {
	Stage   string `json:"stage"`
	Exit    int    `json:"exit"`
	Entered bool   `json:"entered"`
}

type codexCommandError struct {
	message  string
	stdout   string
	stderr   string
	exitCode *int
	signal   string
	killed   bool
	timedOut bool
	errCode  string
	probe    *codexSandboxProbeReceipt
	cause    error
}

func (e *codexCommandError) Error() string { return e.message }
func (e *codexCommandError) Unwrap() error { return e.cause }

type codexCleanupJoinedError struct {
	primary error
	message string
}

func (e *codexCleanupJoinedError) Error() string { return e.message }
func (e *codexCleanupJoinedError) Unwrap() error { return e.primary }

type codexExecFunc func(ctx context.Context, command string, args []string, timeout time.Duration) (codexCommandResult, error)

type codexDevelopmentRequest struct {
	directory          string
	image              string
	timeout            time.Duration
	expectedRepository string
	expectedDockerHost string
	codexVersion       string
	exec               codexExecFunc
	errOut             io.Writer
	pollInterval       time.Duration
	now                func() time.Time
}

type codexClusterSelection struct {
	kubeconfig string
	context    string
}

type selectedCodexCluster struct {
	name       string
	directory  string
	kubeconfig string
	context    string
	engine     string
}

type codexProbeOptions struct {
	exec                                 codexExecFunc
	kubectl                              string
	docker                               string
	timeout                              time.Duration
	commandTimeout                       time.Duration
	pollInterval                         time.Duration
	directory                            string
	codexVersion                         string
	errOut                               io.Writer
	allowRuntimeDefault                  bool
	reportRuntimeDefaultReadinessFailure bool
	now                                  func() time.Time
}

type codexProfileObservation struct {
	profileVerification    string
	effectiveProfileSHA256 *string
}

type limitedCommandBuffer struct {
	buf        bytes.Buffer
	limit      int
	overflowed *atomic.Bool
	onOverflow context.CancelFunc
}

func (b *limitedCommandBuffer) Write(p []byte) (int, error) {
	if b.buf.Len()+len(p) > b.limit {
		if remaining := b.limit - b.buf.Len(); remaining > 0 {
			b.buf.Write(p[:remaining])
		}
		if b.overflowed.CompareAndSwap(false, true) && b.onOverflow != nil {
			b.onOverflow()
		}
		return len(p), nil
	}
	return b.buf.Write(p)
}

// codexCommandFailureMessage names why a command failed and keeps only the tail
// of its stderr. Never include stdout: CRI inspection output can contain mount details.
func codexCommandFailureMessage(command, reason, stderr string) string {
	detail := whitespaceCollapsePattern.ReplaceAllString(strings.TrimSpace(stderr), " ")
	runes := []rune(detail)
	tail := detail
	if len(runes) > codexStderrTailLimit {
		tail = "..." + string(runes[len(runes)-codexStderrTailLimit:])
	}
	if tail == "" {
		return fmt.Sprintf("%s failed (%s).", command, reason)
	}
	return fmt.Sprintf("%s failed (%s): %s", command, reason, tail)
}

func (r *runner) runCodexSeccompCommand(ctx context.Context, command string, args []string, timeout time.Duration) (codexCommandResult, error) {
	cmdCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	overflowed := new(atomic.Bool)
	stdout := &limitedCommandBuffer{limit: codexCommandMaxBuffer, overflowed: overflowed, onOverflow: cancel}
	stderr := &limitedCommandBuffer{limit: codexCommandMaxBuffer, overflowed: overflowed, onOverflow: cancel}

	cmd := r.command(cmdCtx, command, args...)
	cmd.Stdout = stdout
	cmd.Stderr = stderr
	cmd.WaitDelay = codexCommandWaitDelay
	started := time.Now()
	err := cmd.Run()
	r.commandTiming(command, args, started, err)

	outStr := stdout.buf.String()
	errStr := stderr.buf.String()
	if err == nil && !overflowed.Load() {
		return codexCommandResult{stdout: outStr, stderr: errStr}, nil
	}

	cmdErr := &codexCommandError{
		stdout: outStr,
		stderr: errStr,
		cause:  err,
	}
	var reason string
	switch {
	case overflowed.Load():
		cmdErr.errCode = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
		cmdErr.killed = true
		reason = cmdErr.errCode
	case errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist):
		cmdErr.errCode = "ENOENT"
		reason = "ENOENT"
	default:
		var exitErr *exec.ExitError
		isExit := errors.As(err, &exitErr)
		if !isExit {
			if code := codexErrnoCode(err); code != "" {
				cmdErr.errCode = code
				reason = code
				break
			}
		}
		switch {
		case errors.Is(cmdCtx.Err(), context.DeadlineExceeded):
			cmdErr.killed = true
			cmdErr.timedOut = true
			if ctx.Err() != nil {
				cmdErr.cause = errors.Join(ctx.Err(), err)
			}
			reason = "timed out"
		case errors.Is(ctx.Err(), context.Canceled):
			cmdErr.killed = true
			cmdErr.cause = errors.Join(ctx.Err(), err)
			if isExit {
				cmdErr.signal = codexExitSignal(exitErr)
			}
			if cmdErr.signal != "" {
				reason = "signal " + cmdErr.signal
			} else {
				reason = "canceled"
			}
		case isExit:
			if sig := codexExitSignal(exitErr); sig != "" {
				cmdErr.signal = sig
				reason = "signal " + sig
			} else {
				code := exitErr.ExitCode()
				cmdErr.exitCode = &code
				reason = fmt.Sprintf("exit %d", code)
			}
		default:
			reason = err.Error()
		}
	}
	cmdErr.message = codexCommandFailureMessage(command, reason, errStr)
	return codexCommandResult{}, cmdErr
}

func (r *runner) prepareDevelopmentCodexSeccomp(ctx context.Context, directory, image string, timeout time.Duration) (developmentCodexSeccompResult, error) {
	return prepareDevelopmentCodexSeccompProfile(ctx, codexDevelopmentRequest{
		directory:          directory,
		image:              image,
		timeout:            timeout,
		expectedRepository: r.opts.Repository,
		expectedDockerHost: r.env["DOCKER_HOST"],
		codexVersion:       defaultDevelopmentCodexVersion,
		exec:               r.runCodexSeccompCommand,
		errOut:             r.opts.Err,
		pollInterval:       codexProbePollInterval,
		now:                time.Now,
	})
}

func codexRandomHex(numBytes int) (string, error) {
	buf := make([]byte, numBytes)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return hex.EncodeToString(buf), nil
}

func codexSlug(value string) string {
	s := nonSlugRunPattern.ReplaceAllString(strings.ToLower(value), "-")
	return strings.Trim(s, "-")
}

func truncateASCII(value string, maxLen int) string {
	if len(value) <= maxLen {
		return value
	}
	return value[:maxLen]
}

func validateImmutableImageReference(image string) error {
	if !immutableImageRefPattern.MatchString(image) {
		return fmt.Errorf("Codex runtime image must be an immutable image@sha256 reference.")
	}
	return nil
}

type observedDevelopmentState struct {
	Version         int            `json:"version"`
	ComputeDriver   string         `json:"computeDriver"`
	DeploymentMode  jsontext.Value `json:"deploymentMode"`
	ComposeProject  string         `json:"composeProject"`
	SandboxDriver   string         `json:"sandboxDriver"`
	Cluster         string         `json:"cluster"`
	ContainerEngine string         `json:"containerEngine"`
	DockerHost      string         `json:"dockerHost"`
	Repository      jsontext.Value `json:"repository"`
}

func selectDevelopmentCodexCluster(directory, expectedRepository, expectedDockerHost string) (selectedCodexCluster, error) {
	if !filepath.IsAbs(directory) {
		return selectedCodexCluster{}, fmt.Errorf("Development state directory must be an absolute canonical path.")
	}
	canonicalDir, err := filepath.EvalSymlinks(directory)
	if err != nil || canonicalDir != directory {
		return selectedCodexCluster{}, fmt.Errorf("Development state directory must be an absolute canonical path.")
	}
	if err := privateOwned(directory, true); err != nil {
		return selectedCodexCluster{}, err
	}
	for _, name := range []string{".openclaw-development", "state.json", "kubeconfig"} {
		if err := privateOwned(filepath.Join(directory, name), false); err != nil {
			return selectedCodexCluster{}, err
		}
	}
	marker, err := os.ReadFile(filepath.Join(directory, ".openclaw-development"))
	if err != nil {
		return selectedCodexCluster{}, err
	}
	if string(marker) != stateMarker {
		return selectedCodexCluster{}, fmt.Errorf("The selected directory is not owned by the development launcher.")
	}
	rawState, err := os.ReadFile(filepath.Join(directory, "state.json"))
	if err != nil {
		return selectedCodexCluster{}, err
	}
	var state observedDevelopmentState
	if err := json.Unmarshal(rawState, &state); err != nil {
		return selectedCodexCluster{}, err
	}
	var isK3d, isCompose bool
	if len(state.DeploymentMode) == 0 {
		isCompose = projectName.MatchString(state.ComposeProject)
	} else if state.DeploymentMode.Kind() == '"' {
		var mode string
		if err := json.Unmarshal(state.DeploymentMode, &mode); err == nil && mode == "k3d" {
			isK3d = true
		}
	}
	var stateRepo string
	repoValid := true
	if len(state.Repository) > 0 {
		if state.Repository.Kind() != '"' {
			repoValid = false
		} else if err := json.Unmarshal(state.Repository, &stateRepo); err != nil {
			repoValid = false
		}
	}
	if state.Version != 3 ||
		state.ComputeDriver != "kubernetes" ||
		(!isK3d && !isCompose) ||
		state.SandboxDriver != "none" ||
		state.Cluster == "" ||
		!clusterName.MatchString(state.Cluster) ||
		len(state.Cluster) > 63 ||
		(state.ContainerEngine != "docker" && state.ContainerEngine != "podman") ||
		!strings.HasPrefix(state.DockerHost, "unix:///") ||
		state.DockerHost != expectedDockerHost ||
		!repoValid ||
		!developmentRepositoryMatches(stateRepo, expectedRepository, isK3d) {
		return selectedCodexCluster{}, fmt.Errorf("Invalid or mismatched Kubernetes development ownership state.")
	}
	if _, err := os.Lstat(filepath.Join(directory, "installation.yaml")); err == nil {
		return selectedCodexCluster{}, fmt.Errorf("Codex profile preparation must precede Installation creation.")
	} else if !errors.Is(err, os.ErrNotExist) {
		return selectedCodexCluster{}, err
	}
	return selectedCodexCluster{
		name:       state.Cluster,
		directory:  directory,
		kubeconfig: filepath.Join(directory, "kubeconfig"),
		context:    "k3d-" + state.Cluster,
		engine:     state.ContainerEngine,
	}, nil
}

func developmentRepositoryMatches(stateRepo, expectedRepo string, isK3d bool) bool {
	if expectedRepo == "" {
		return isK3d && stateRepo == ""
	}
	if stateRepo == "" {
		return false
	}
	resolvedState, err := filepath.EvalSymlinks(stateRepo)
	if err != nil {
		return false
	}
	absExpected, err := filepath.Abs(expectedRepo)
	if err != nil {
		return false
	}
	resolvedExpected, err := filepath.EvalSymlinks(absExpected)
	if err != nil {
		return false
	}
	return resolvedState == resolvedExpected
}

func codexKubectlArgs(selection codexClusterSelection, args ...string) []string {
	full := make([]string, 0, 6+len(args))
	full = append(full,
		"--kubeconfig", selection.kubeconfig,
		"--context", selection.context,
		"--request-timeout", kubectlSeccompReqTimeout,
	)
	return append(full, args...)
}

func codexKubectl(ctx context.Context, selection codexClusterSelection, opts codexProbeOptions, args ...string) (string, error) {
	res, err := opts.exec(ctx, opts.kubectl, codexKubectlArgs(selection, args...), opts.commandTimeout)
	if err != nil {
		return "", err
	}
	return res.stdout, nil
}

func codexKubectlJSON[T any](ctx context.Context, selection codexClusterSelection, opts codexProbeOptions, args ...string) (T, error) {
	var zero T
	withJSON := append(append([]string{}, args...), "-o", "json")
	stdout, err := codexKubectl(ctx, selection, opts, withJSON...)
	if err != nil {
		return zero, err
	}
	var out T
	if err := json.Unmarshal([]byte(stdout), &out); err != nil {
		return zero, err
	}
	return out, nil
}

type seccompProfileManifest struct {
	Type             string `json:"type"`
	LocalhostProfile string `json:"localhostProfile,omitempty"`
}

type probePodManifest struct {
	APIVersion string                   `json:"apiVersion"`
	Kind       string                   `json:"kind"`
	Metadata   probePodMetadataManifest `json:"metadata"`
	Spec       probePodSpecManifest     `json:"spec"`
}

type probePodMetadataManifest struct {
	Name      string            `json:"name"`
	Namespace string            `json:"namespace"`
	Labels    map[string]string `json:"labels"`
}

type probePodSecurityManifest struct {
	RunAsNonRoot   bool                   `json:"runAsNonRoot"`
	RunAsUser      int                    `json:"runAsUser"`
	RunAsGroup     int                    `json:"runAsGroup"`
	FSGroup        int                    `json:"fsGroup"`
	SeccompProfile seccompProfileManifest `json:"seccompProfile"`
}

type probeCapabilitiesManifest struct {
	Drop []string `json:"drop"`
}

type probeContainerSecurityManifest struct {
	AllowPrivilegeEscalation bool                      `json:"allowPrivilegeEscalation"`
	ReadOnlyRootFilesystem   bool                      `json:"readOnlyRootFilesystem"`
	Capabilities             probeCapabilitiesManifest `json:"capabilities"`
	SeccompProfile           *seccompProfileManifest   `json:"seccompProfile,omitempty"`
}

type probeEnvVarManifest struct {
	Name  string `json:"name"`
	Value string `json:"value"`
}

type probeVolumeMountManifest struct {
	Name      string `json:"name"`
	MountPath string `json:"mountPath"`
}

type probeContainerManifest struct {
	Name            string                         `json:"name"`
	Image           string                         `json:"image"`
	ImagePullPolicy string                         `json:"imagePullPolicy"`
	Command         []string                       `json:"command"`
	Env             []probeEnvVarManifest          `json:"env"`
	SecurityContext probeContainerSecurityManifest `json:"securityContext"`
	VolumeMounts    []probeVolumeMountManifest     `json:"volumeMounts"`
}

type probeVolumeManifest struct {
	Name     string   `json:"name"`
	EmptyDir struct{} `json:"emptyDir"`
}

type probePodSpecManifest struct {
	AutomountServiceAccountToken  bool                     `json:"automountServiceAccountToken"`
	EnableServiceLinks            bool                     `json:"enableServiceLinks"`
	RestartPolicy                 string                   `json:"restartPolicy"`
	TerminationGracePeriodSeconds int                      `json:"terminationGracePeriodSeconds"`
	NodeName                      string                   `json:"nodeName"`
	SecurityContext               probePodSecurityManifest `json:"securityContext"`
	Containers                    []probeContainerManifest `json:"containers"`
	Volumes                       []probeVolumeManifest    `json:"volumes"`
}

func restrictedProbePod(name, namespace, nodeName, image, localhostProfile string) probePodManifest {
	var seccomp *seccompProfileManifest
	if localhostProfile != "" {
		seccomp = &seccompProfileManifest{
			Type:             "Localhost",
			LocalhostProfile: localhostProfile,
		}
	}
	return probePodManifest{
		APIVersion: "v1",
		Kind:       "Pod",
		Metadata: probePodMetadataManifest{
			Name:      name,
			Namespace: namespace,
			Labels:    map[string]string{"openclaw.dev/ci-seccomp-probe": "true"},
		},
		Spec: probePodSpecManifest{
			AutomountServiceAccountToken: false,
			EnableServiceLinks:           false,
			RestartPolicy:                "Never",
			// The probe's Node process runs as PID 1 and ignores SIGTERM. Without a
			// short grace period, the cleanup's Namespace deletion waits 30 seconds.
			TerminationGracePeriodSeconds: 1,
			NodeName:                      nodeName,
			SecurityContext: probePodSecurityManifest{
				RunAsNonRoot:   true,
				RunAsUser:      1000,
				RunAsGroup:     1000,
				FSGroup:        1000,
				SeccompProfile: seccompProfileManifest{Type: "RuntimeDefault"},
			},
			Containers: []probeContainerManifest{
				{
					Name:            "probe",
					Image:           image,
					ImagePullPolicy: "Never",
					Command:         []string{"node", "-e", "setInterval(()=>{},1000)"},
					Env:             []probeEnvVarManifest{{Name: "CODEX_HOME", Value: "/home/node/.codex"}},
					SecurityContext: probeContainerSecurityManifest{
						AllowPrivilegeEscalation: false,
						ReadOnlyRootFilesystem:   true,
						Capabilities:             probeCapabilitiesManifest{Drop: []string{"ALL"}},
						SeccompProfile:           seccomp,
					},
					VolumeMounts: []probeVolumeMountManifest{
						{Name: "tmp", MountPath: "/tmp"},
						{Name: "work", MountPath: "/workspace"},
						{Name: "home", MountPath: "/home/node"},
					},
				},
			},
			Volumes: []probeVolumeManifest{
				{Name: "tmp"},
				{Name: "work"},
				{Name: "home"},
			},
		},
	}
}

func applyCodexProbeManifest(ctx context.Context, selection codexClusterSelection, manifest probePodManifest, opts codexProbeOptions) error {
	data, err := json.Marshal(manifest)
	if err != nil {
		return err
	}
	data = append(data, '\n')
	manifestPath := filepath.Join(opts.directory, manifest.Metadata.Name+".json")
	if err := exclusiveWrite(manifestPath, data, 0o600); err != nil {
		return err
	}
	_, err = opts.exec(ctx, opts.kubectl, codexKubectlArgs(selection, "apply", "-f", manifestPath), opts.commandTimeout)
	return err
}

type observedPodCapabilities struct {
	Drop jsontext.Value `json:"drop"`
	Add  jsontext.Value `json:"add"`
}

type observedPodSecurity struct {
	RunAsNonRoot             jsontext.Value           `json:"runAsNonRoot"`
	RunAsUser                jsontext.Value           `json:"runAsUser"`
	RunAsGroup               jsontext.Value           `json:"runAsGroup"`
	AllowPrivilegeEscalation jsontext.Value           `json:"allowPrivilegeEscalation"`
	ReadOnlyRootFilesystem   jsontext.Value           `json:"readOnlyRootFilesystem"`
	Capabilities             *observedPodCapabilities `json:"capabilities"`
}

type observedContainerStatus struct {
	Name        string `json:"name"`
	ContainerID string `json:"containerID"`
	ImageID     string `json:"imageID"`
	Ready       bool   `json:"ready"`
	State       struct {
		Waiting *struct {
			Reason  string `json:"reason"`
			Message string `json:"message"`
		} `json:"waiting"`
	} `json:"state"`
}

type observedProbePod struct {
	Metadata struct {
		Name string `json:"name"`
		UID  string `json:"uid"`
	} `json:"metadata"`
	Spec struct {
		NodeName        string               `json:"nodeName"`
		SecurityContext *observedPodSecurity `json:"securityContext"`
		Containers      []struct {
			Name            string               `json:"name"`
			SecurityContext *observedPodSecurity `json:"securityContext"`
		} `json:"containers"`
	} `json:"spec"`
	Status struct {
		ContainerStatuses []observedContainerStatus `json:"containerStatuses"`
	} `json:"status"`
}

type observedNodeList struct {
	Items []struct {
		Metadata struct {
			Name string `json:"name"`
		} `json:"metadata"`
	} `json:"items"`
}

type observedNodeInfo struct {
	Status struct {
		NodeInfo struct {
			Architecture            string `json:"architecture"`
			KernelVersion           string `json:"kernelVersion"`
			OSImage                 string `json:"osImage"`
			ContainerRuntimeVersion string `json:"containerRuntimeVersion"`
		} `json:"nodeInfo"`
	} `json:"status"`
}

func (p *observedProbePod) containerStatus(name string) *observedContainerStatus {
	if p == nil {
		return nil
	}
	for i := range p.Status.ContainerStatuses {
		if p.Status.ContainerStatuses[i].Name == name {
			return &p.Status.ContainerStatuses[i]
		}
	}
	return nil
}

func extractProbeContainerID(pod *observedProbePod, containerName string) (string, error) {
	status := pod.containerStatus(containerName)
	id := ""
	if status != nil {
		id = containerIDSchemePattern.ReplaceAllString(status.ContainerID, "")
	}
	if id == "" {
		return "", fmt.Errorf("Pod %s did not expose a %s container ID.", pod.Metadata.Name, containerName)
	}
	return id, nil
}

func extractRuntimeSpecSeccomp(raw []byte) (jsontext.Value, error) {
	var envelope struct {
		Info *struct {
			RuntimeSpec jsontext.Value `json:"runtimeSpec"`
		} `json:"info"`
		Status *struct {
			Info *struct {
				RuntimeSpec jsontext.Value `json:"runtimeSpec"`
			} `json:"info"`
		} `json:"status"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil {
		return nil, fmt.Errorf("CRI inspect returned an invalid runtime specification.")
	}
	var specRaw jsontext.Value
	if envelope.Info != nil && isPresentNonNullJSON(envelope.Info.RuntimeSpec) {
		specRaw = envelope.Info.RuntimeSpec
	} else if envelope.Status != nil && envelope.Status.Info != nil && isPresentNonNullJSON(envelope.Status.Info.RuntimeSpec) {
		specRaw = envelope.Status.Info.RuntimeSpec
	}
	if len(specRaw) == 0 {
		return nil, fmt.Errorf("CRI inspect did not expose runtimeSpec.linux.seccomp.")
	}
	if specRaw.Kind() == '"' {
		var embedded string
		if err := json.Unmarshal(specRaw, &embedded); err != nil {
			return nil, fmt.Errorf("CRI inspect returned an invalid runtime specification.")
		}
		specRaw = jsontext.Value(embedded)
	}
	var spec struct {
		Linux *struct {
			Seccomp jsontext.Value `json:"seccomp"`
		} `json:"linux"`
	}
	if err := json.Unmarshal(specRaw, &spec); err != nil {
		return nil, fmt.Errorf("CRI inspect returned an invalid runtime specification.")
	}
	if spec.Linux == nil || !isPresentNonNullJSON(spec.Linux.Seccomp) {
		return nil, fmt.Errorf("CRI inspect did not expose runtimeSpec.linux.seccomp.")
	}
	return spec.Linux.Seccomp.Clone(), nil
}

func isPresentNonNullJSON(v jsontext.Value) bool {
	return len(bytes.TrimSpace(v)) > 0 && v.Kind() != 'n'
}

func inspectContainerSeccompProfile(ctx context.Context, nodeName, containerID string, opts codexProbeOptions) (jsontext.Value, error) {
	res, err := opts.exec(ctx, opts.docker, []string{"exec", nodeName, "crictl", "inspect", containerID}, opts.commandTimeout)
	if err != nil {
		return nil, err
	}
	return extractRuntimeSpecSeccomp([]byte(res.stdout))
}

func receiveCodexSandboxProbe(stdout, stderr, nonce string) *codexSandboxProbeReceipt {
	if len(stdout)+len(stderr) > codexProbeReceiptMaxBytes {
		return nil
	}
	var lines []string
	for _, line := range strings.Split(stderr, "\n") {
		if strings.Contains(line, codexSandboxProbePrefix) {
			lines = append(lines, line)
		}
	}
	entered := len(lines) == 3
	if len(lines) != 2 && !entered {
		return nil
	}
	if lines[0] != codexSandboxProbePrefix+nonce+":START" {
		return nil
	}
	if entered && lines[1] != codexSandboxProbePrefix+nonce+":ENTERED" {
		return nil
	}
	match := probeTerminalLinePattern.FindStringSubmatch(lines[len(lines)-1])
	if match == nil ||
		match[1] != nonce ||
		!strings.HasSuffix(stderr, "\n") ||
		strings.Contains(stdout, codexSandboxProbePrefix) {
		return nil
	}
	exitCode, err := strconv.Atoi(match[3])
	if err != nil || exitCode > 255 {
		return nil
	}
	stage := match[2]
	if (stage == "DONE") != (exitCode == 0) {
		return nil
	}
	if entered && (stage == "VERSION" || stage == "PREPARE") {
		return nil
	}
	if !entered && (stage == "ASSERTIONS" || stage == "CLEANUP" || stage == "DONE") {
		return nil
	}
	return &codexSandboxProbeReceipt{
		Stage:   stage,
		Exit:    exitCode,
		Entered: entered,
	}
}

func failedCodexSandboxProbe(cmdErr *codexCommandError, nonce string) *codexSandboxProbeReceipt {
	if cmdErr == nil ||
		cmdErr.exitCode == nil ||
		*cmdErr.exitCode <= 0 ||
		*cmdErr.exitCode > 255 ||
		cmdErr.signal != "" ||
		cmdErr.timedOut ||
		cmdErr.killed ||
		cmdErr.errCode != "" {
		return nil
	}
	receipt := receiveCodexSandboxProbe(cmdErr.stdout, cmdErr.stderr, nonce)
	if receipt == nil || receipt.Exit != *cmdErr.exitCode {
		return nil
	}
	return receipt
}

func successfulCodexCommandResult(res codexCommandResult) bool {
	return res.exitCode == 0 && res.signal == "" && !res.killed && !res.timedOut && res.errCode == ""
}

func execCodexSandboxProbe(ctx context.Context, selection codexClusterSelection, namespace, podName string, opts codexProbeOptions) error {
	nonce, err := codexRandomHex(16)
	if err != nil {
		return err
	}
	res, err := opts.exec(
		ctx,
		opts.kubectl,
		codexKubectlArgs(
			selection,
			"exec",
			podName,
			"--namespace",
			namespace,
			"--",
			"sh",
			"-c",
			codexSandboxProbeScript,
			"codex-sandbox-probe",
			opts.codexVersion,
			nonce,
		),
		opts.commandTimeout,
	)
	if err != nil {
		var cmdErr *codexCommandError
		if errors.As(err, &cmdErr) {
			cmdErr.probe = failedCodexSandboxProbe(cmdErr, nonce)
		}
		return err
	}
	var receipt *codexSandboxProbeReceipt
	if successfulCodexCommandResult(res) {
		receipt = receiveCodexSandboxProbe(res.stdout, res.stderr, nonce)
	}
	if receipt == nil || receipt.Stage != "DONE" || receipt.Exit != 0 || !receipt.Entered {
		return fmt.Errorf("Codex sandbox probe did not return complete invocation-bound success evidence.")
	}
	return nil
}

func isRuntimeDefaultSandboxDenial(err error) bool {
	var cmdErr *codexCommandError
	if !errors.As(err, &cmdErr) {
		return false
	}
	probe := cmdErr.probe
	if cmdErr.timedOut ||
		cmdErr.killed ||
		cmdErr.signal != "" ||
		probe == nil ||
		probe.Stage != "SANDBOX" ||
		probe.Exit != 1 ||
		probe.Entered {
		return false
	}
	var parts []string
	if cmdErr.stderr != "" {
		parts = append(parts, cmdErr.stderr)
	}
	if cmdErr.stdout != "" {
		parts = append(parts, cmdErr.stdout)
	}
	diagnostic := strings.Join(parts, "\n")
	return !codexVersionMismatchRegex.MatchString(diagnostic) && runtimeDefaultDenialRegex.MatchString(diagnostic)
}

func verifyRuntimeDefaultDeniesCodexSandbox(ctx context.Context, selection codexClusterSelection, namespace, podName string, opts codexProbeOptions) (bool, error) {
	if err := execCodexSandboxProbe(ctx, selection, namespace, podName, opts); err != nil {
		if !isRuntimeDefaultSandboxDenial(err) {
			return false, err
		}
		return false, nil
	}
	return true, nil
}

func safeProbeField(value string, pattern *regexp.Regexp) *string {
	if value == "" || len(value) > 253 || !pattern.MatchString(value) {
		return nil
	}
	v := value
	return &v
}

func probeImageDigest(value string) *string {
	match := probeImageDigestPattern.FindStringSubmatch(value)
	if match == nil {
		return nil
	}
	v := match[1]
	return &v
}

func coalesceJSONValue(first, second jsontext.Value) jsontext.Value {
	if isPresentNonNullJSON(first) {
		return first
	}
	if isPresentNonNullJSON(second) {
		return second
	}
	return nil
}

func safeJSONBool(raw jsontext.Value) *bool {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	var v bool
	if raw.Kind() != 't' && raw.Kind() != 'f' {
		return nil
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil
	}
	return &v
}

func safeJSONNonNegID(raw jsontext.Value) *uint64 {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	v, err := decodeNonNegativeJSONUint64(raw, "id")
	if err != nil {
		return nil
	}
	return &v
}

type codexProbeSecurityReport struct {
	RunAsNonRoot             *bool   `json:"runAsNonRoot"`
	RunAsUser                *uint64 `json:"runAsUser"`
	RunAsGroup               *uint64 `json:"runAsGroup"`
	AllowPrivilegeEscalation *bool   `json:"allowPrivilegeEscalation"`
	ReadOnlyRootFilesystem   *bool   `json:"readOnlyRootFilesystem"`
	DropAllCapabilities      *bool   `json:"dropAllCapabilities"`
}

func safeProbeSecurity(pod *observedProbePod) codexProbeSecurityReport {
	var podSec, containerSec *observedPodSecurity
	if pod != nil {
		podSec = pod.Spec.SecurityContext
		for i := range pod.Spec.Containers {
			if pod.Spec.Containers[i].Name == "probe" {
				containerSec = pod.Spec.Containers[i].SecurityContext
				break
			}
		}
	}
	pick := func(get func(*observedPodSecurity) jsontext.Value) jsontext.Value {
		var c, p jsontext.Value
		if containerSec != nil {
			c = get(containerSec)
		}
		if podSec != nil {
			p = get(podSec)
		}
		return coalesceJSONValue(c, p)
	}
	var dropAll *bool
	if containerSec != nil && containerSec.Capabilities != nil && isPresentNonNullJSON(containerSec.Capabilities.Drop) && containerSec.Capabilities.Drop.Kind() == '[' {
		var drops []jsontext.Value
		if err := json.Unmarshal(containerSec.Capabilities.Drop, &drops); err == nil {
			hasAll := false
			for _, item := range drops {
				if s, err := decodeJSONString(item, ""); err == nil && s == "ALL" {
					hasAll = true
					break
				}
			}
			hasAdd := false
			if isPresentNonNullJSON(containerSec.Capabilities.Add) && containerSec.Capabilities.Add.Kind() == '[' {
				var adds []jsontext.Value
				if err := json.Unmarshal(containerSec.Capabilities.Add, &adds); err == nil && len(adds) > 0 {
					hasAdd = true
				}
			}
			v := hasAll && !hasAdd
			dropAll = &v
		}
	}
	var allowPrivEsc, readOnlyRoot jsontext.Value
	if containerSec != nil {
		allowPrivEsc = containerSec.AllowPrivilegeEscalation
		readOnlyRoot = containerSec.ReadOnlyRootFilesystem
	}
	return codexProbeSecurityReport{
		RunAsNonRoot:             safeJSONBool(pick(func(s *observedPodSecurity) jsontext.Value { return s.RunAsNonRoot })),
		RunAsUser:                safeJSONNonNegID(pick(func(s *observedPodSecurity) jsontext.Value { return s.RunAsUser })),
		RunAsGroup:               safeJSONNonNegID(pick(func(s *observedPodSecurity) jsontext.Value { return s.RunAsGroup })),
		AllowPrivilegeEscalation: safeJSONBool(allowPrivEsc),
		ReadOnlyRootFilesystem:   safeJSONBool(readOnlyRoot),
		DropAllCapabilities:      dropAll,
	}
}

type codexProbeFailureReport struct {
	Mode                   string                    `json:"mode"`
	PodUID                 *string                   `json:"podUid"`
	ContainerID            *string                   `json:"containerId"`
	Node                   *string                   `json:"node"`
	RuntimeImageDigest     *string                   `json:"runtimeImageDigest"`
	ObservedImageDigest    *string                   `json:"observedImageDigest"`
	ProfileVerification    string                    `json:"profileVerification"`
	EffectiveProfileSHA256 *string                   `json:"effectiveProfileSha256"`
	ExpectedCodexVersion   string                    `json:"expectedCodexVersion"`
	VerifiedCodexVersion   *string                   `json:"verifiedCodexVersion"`
	Security               codexProbeSecurityReport  `json:"security"`
	Probe                  *codexSandboxProbeReceipt `json:"probe"`
	StartedAt              string                    `json:"startedAt"`
	FinishedAt             string                    `json:"finishedAt"`
	Guide                  string                    `json:"guide"`
}

type codexReadinessFailureReport struct {
	Operation string  `json:"operation"`
	Reason    *string `json:"reason"`
}

func writeCodexDiagnosticLine(w io.Writer, prefix string, payload any) {
	if w == nil {
		return
	}
	data, err := json.Marshal(payload)
	if err != nil {
		return
	}
	line := make([]byte, 0, len(prefix)+1+len(data)+1)
	line = append(line, prefix...)
	line = append(line, ' ')
	line = append(line, data...)
	line = append(line, '\n')
	// Diagnostic collection is best effort: ignore EPIPE and avoid SIGPIPE on
	// fd 1/2 so teardown and the primary error remain authoritative.
	writeBestEffortNoSigpipe(w, line)
}

func withCodexProbeFailureReport[T any](
	ctx context.Context,
	pod *observedProbePod,
	mode string,
	image string,
	opts codexProbeOptions,
	operation func(observation *codexProfileObservation) (T, error),
) (T, error) {
	startedAt := opts.now().UTC().Format(codexISO8601Millis)
	observation := &codexProfileObservation{
		profileVerification: "not-checked",
	}
	value, err := operation(observation)
	if err == nil {
		return value, nil
	}
	if !errors.Is(ctx.Err(), context.Canceled) {
		status := pod.containerStatus("probe")
		var cmdErr *codexCommandError
		var probe *codexSandboxProbeReceipt
		if errors.As(err, &cmdErr) && cmdErr.probe != nil {
			cp := cmdErr.probe
			if slices.Contains(reportableProbeFailureStages, cp.Stage) && cp.Exit >= 1 && cp.Exit <= 255 {
				probe = &codexSandboxProbeReceipt{
					Stage:   cp.Stage,
					Exit:    cp.Exit,
					Entered: cp.Entered,
				}
			}
		}
		var containerIDRaw, imageIDRaw string
		if status != nil {
			containerIDRaw = containerIDSchemePattern.ReplaceAllString(status.ContainerID, "")
			imageIDRaw = status.ImageID
		}
		var verifiedVersion *string
		if probe != nil && probe.Stage != "VERSION" {
			v := opts.codexVersion
			verifiedVersion = &v
		}
		var podUID, nodeName string
		if pod != nil {
			podUID = pod.Metadata.UID
			nodeName = pod.Spec.NodeName
		}
		report := codexProbeFailureReport{
			Mode:                   mode,
			PodUID:                 safeProbeField(podUID, probeUIDPattern),
			ContainerID:            safeProbeField(containerIDRaw, probeContainerIDPattern),
			Node:                   safeProbeField(nodeName, probeNodeNamePattern),
			RuntimeImageDigest:     probeImageDigest(image),
			ObservedImageDigest:    probeImageDigest(imageIDRaw),
			ProfileVerification:    observation.profileVerification,
			EffectiveProfileSHA256: observation.effectiveProfileSHA256,
			ExpectedCodexVersion:   opts.codexVersion,
			VerifiedCodexVersion:   verifiedVersion,
			Security:               safeProbeSecurity(pod),
			Probe:                  probe,
			StartedAt:              startedAt,
			FinishedAt:             opts.now().UTC().Format(codexISO8601Millis),
			Guide:                  codexSandboxGuideRef,
		}
		// Emit while the probe's resources still exist; never include probe stdout or stderr.
		writeCodexDiagnosticLine(opts.errOut, "OCE_CODEX_SECCOMP_PROBE_FAILURE", report)
	}
	return value, err
}

func codexWaitFor[T any](
	ctx context.Context,
	description string,
	timeout time.Duration,
	interval time.Duration,
	now func() time.Time,
	operation func() (T, bool, error),
) (T, error) {
	var zero T
	if interval <= 0 {
		interval = codexProbePollInterval
	}
	deadline := now().Add(timeout)
	var lastErr error
	for now().Before(deadline) {
		if ctx.Err() != nil {
			return zero, ctx.Err()
		}
		val, done, err := operation()
		if err != nil {
			if ctx.Err() != nil {
				return zero, err
			}
			lastErr = err
		} else if done {
			return val, nil
		}
		remaining := deadline.Sub(now())
		if remaining <= 0 {
			break
		}
		sleep := interval
		if remaining < sleep {
			sleep = remaining
		}
		timer := time.NewTimer(sleep)
		select {
		case <-ctx.Done():
			timer.Stop()
			return zero, ctx.Err()
		case <-timer.C:
		}
	}
	if lastErr != nil {
		return zero, fmt.Errorf("Timed out waiting for %s. Last error: %s", description, lastErr.Error())
	}
	return zero, fmt.Errorf("Timed out waiting for %s.", description)
}

func listOwnedCodexK3dNodes(ctx context.Context, selection codexClusterSelection, clusterName string, opts codexProbeOptions) ([]string, error) {
	list, err := codexKubectlJSON[observedNodeList](ctx, selection, opts, "get", "nodes")
	if err != nil {
		return nil, err
	}
	names := make([]string, 0, len(list.Items))
	for _, item := range list.Items {
		if item.Metadata.Name != "" {
			names = append(names, item.Metadata.Name)
		}
	}
	if len(names) == 0 {
		return nil, fmt.Errorf("The selected k3d cluster must expose at least one node.")
	}
	prefix := "k3d-" + clusterName + "-"
	for _, name := range names {
		if !strings.HasPrefix(name, prefix) {
			return nil, fmt.Errorf("Refusing to install seccomp profile on node outside the owned k3d cluster: %s", name)
		}
	}
	return names, nil
}

func waitForCodexProbePodReady(
	ctx context.Context,
	selection codexClusterSelection,
	namespace string,
	name string,
	opts codexProbeOptions,
	observe func(*observedProbePod),
) (*observedProbePod, error) {
	return codexWaitFor(
		ctx,
		fmt.Sprintf("Pod %s/%s to become ready", namespace, name),
		opts.timeout,
		opts.pollInterval,
		opts.now,
		func() (*observedProbePod, bool, error) {
			pod, err := codexKubectlJSON[observedProbePod](ctx, selection, opts, "get", "pod", name, "--namespace", namespace)
			if err != nil {
				return nil, false, err
			}
			if observe != nil {
				observe(&pod)
			}
			status := pod.containerStatus("probe")
			if status != nil && status.Ready {
				return &pod, true, nil
			}
			return nil, false, nil
		},
	)
}

func waitForMissingCodexProfileFailure(
	ctx context.Context,
	selection codexClusterSelection,
	namespace string,
	name string,
	missingProfile string,
	opts codexProbeOptions,
) error {
	profilePath := path.Join(kubeletSeccompRoot, missingProfile)
	quotedPath, err := json.Marshal(profilePath)
	if err != nil {
		return err
	}
	// containerd's WithProfile read error, optionally wrapped by CreateContainer.
	// Match the complete diagnostic: mentioning seccomp or another profile is not proof.
	missingMessage := fmt.Sprintf("cannot load seccomp profile %s: open %s: no such file or directory", quotedPath, profilePath)
	wrappedMessage := "failed to create containerd container: " + missingMessage
	pod, err := codexWaitFor(
		ctx,
		fmt.Sprintf("Pod %s/%s to fail closed on a missing localhost seccomp profile", namespace, name),
		opts.timeout,
		opts.pollInterval,
		opts.now,
		func() (*observedProbePod, bool, error) {
			pod, err := codexKubectlJSON[observedProbePod](ctx, selection, opts, "get", "pod", name, "--namespace", namespace)
			if err != nil {
				return nil, false, err
			}
			status := pod.containerStatus("probe")
			if status != nil && status.ContainerID != "" {
				// Exit polling immediately before rejecting: codexWaitFor retries transient errors.
				return &pod, true, nil
			}
			if status != nil && status.State.Waiting != nil && status.State.Waiting.Reason == "CreateContainerError" {
				msg := status.State.Waiting.Message
				if msg == missingMessage || msg == wrappedMessage {
					return &pod, true, nil
				}
			}
			return nil, false, nil
		},
	)
	if err != nil {
		return err
	}
	if status := pod.containerStatus("probe"); status != nil && status.ContainerID != "" {
		return fmt.Errorf("Missing localhost seccomp profile unexpectedly started a container.")
	}
	return nil
}

func runtimeDefaultProfileForNode(
	ctx context.Context,
	selection codexClusterSelection,
	namespace string,
	nodeName string,
	image string,
	opts codexProbeOptions,
) (jsontext.Value, error) {
	suffix, err := codexRandomHex(3)
	if err != nil {
		return nil, err
	}
	podName := fmt.Sprintf("runtime-default-%s-%s", truncateASCII(codexSlug(nodeName), 40), suffix)
	if err := applyCodexProbeManifest(ctx, selection, restrictedProbePod(podName, namespace, nodeName, image, ""), opts); err != nil {
		return nil, err
	}
	var lastObserved *observedProbePod
	pod, err := waitForCodexProbePodReady(ctx, selection, namespace, podName, opts, func(observed *observedProbePod) {
		lastObserved = observed
	})
	if err != nil {
		if opts.reportRuntimeDefaultReadinessFailure && !errors.Is(ctx.Err(), context.Canceled) {
			var reason *string
			if status := lastObserved.containerStatus("probe"); status != nil && status.State.Waiting != nil {
				candidate := status.State.Waiting.Reason
				if slices.Contains(allowedReadinessWaitReason, candidate) {
					reason = &candidate
				}
			}
			writeCodexDiagnosticLine(opts.errOut, "OCE_CODEX_SECCOMP_READINESS_FAILURE", codexReadinessFailureReport{
				Operation: "runtime-default-pod-readiness",
				Reason:    reason,
			})
		}
		return nil, err
	}
	return withCodexProbeFailureReport(ctx, pod, "RuntimeDefault", image, opts, func(*codexProfileObservation) (jsontext.Value, error) {
		allowed, err := verifyRuntimeDefaultDeniesCodexSandbox(ctx, selection, namespace, podName, opts)
		if err != nil {
			return nil, err
		}
		if allowed {
			if opts.allowRuntimeDefault {
				return nil, nil
			}
			return nil, fmt.Errorf("RuntimeDefault unexpectedly allowed the Codex sandbox probe.")
		}
		containerID, err := extractProbeContainerID(pod, "probe")
		if err != nil {
			return nil, err
		}
		return inspectContainerSeccompProfile(ctx, nodeName, containerID, opts)
	})
}

func installDevelopmentCodexProfile(
	ctx context.Context,
	nodeName string,
	profileName string,
	profileData []byte,
	digest string,
	directory string,
	opts codexProbeOptions,
) (installErr error) {
	sourceSuffix, err := codexRandomHex(6)
	if err != nil {
		return err
	}
	tempSuffix, err := codexRandomHex(6)
	if err != nil {
		return err
	}
	source := filepath.Join(directory, fmt.Sprintf("profile-%s.json", sourceSuffix))
	destination := path.Join(kubeletSeccompRoot, profileName)
	targetDirectory := path.Dir(destination)
	temporary := fmt.Sprintf("%s.%s.tmp", destination, tempSuffix)
	if err := exclusiveWrite(source, profileData, 0o600); err != nil {
		return err
	}
	temporaryClaimed := false
	defer func() {
		if !temporaryClaimed {
			return
		}
		cleanupCtx, cancel := context.WithTimeout(context.Background(), opts.commandTimeout)
		defer cancel()
		_, rmErr := opts.exec(cleanupCtx, opts.docker, []string{"exec", nodeName, "rm", "-f", temporary}, opts.commandTimeout)
		if rmErr != nil {
			if installErr != nil {
				installErr = &codexCleanupJoinedError{
					primary: installErr,
					message: fmt.Sprintf("%s; temporary profile cleanup also failed: %s", installErr.Error(), rmErr.Error()),
				}
			} else {
				installErr = rmErr
			}
		}
	}()
	// Never replace an existing file at a content-addressed path.
	if _, err := opts.exec(ctx, opts.docker, []string{"exec", nodeName, "mkdir", "-p", targetDirectory}, opts.commandTimeout); err != nil {
		return err
	}
	if _, err := opts.exec(
		ctx,
		opts.docker,
		[]string{
			"exec",
			nodeName,
			"sh",
			"-c",
			`test ! -L "$1" && test ! -e "$2" && test ! -L "$2"`,
			"sh",
			targetDirectory,
			temporary,
		},
		opts.commandTimeout,
	); err != nil {
		return err
	}
	temporaryClaimed = true
	if _, err := opts.exec(ctx, opts.docker, []string{"cp", source, fmt.Sprintf("%s:%s", nodeName, temporary)}, opts.commandTimeout); err != nil {
		return err
	}
	if _, err := opts.exec(ctx, opts.docker, []string{"exec", nodeName, "chown", "0:0", temporary}, opts.commandTimeout); err != nil {
		return err
	}
	if _, err := opts.exec(ctx, opts.docker, []string{"exec", nodeName, "chmod", "0644", temporary}, opts.commandTimeout); err != nil {
		return err
	}
	if _, err := opts.exec(ctx, opts.docker, []string{"exec", nodeName, "ln", temporary, destination}, opts.commandTimeout); err != nil {
		return err
	}
	verified, err := opts.exec(ctx, opts.docker, []string{"exec", nodeName, "sha256sum", destination}, opts.commandTimeout)
	if err != nil {
		return err
	}
	fields := strings.Fields(verified.stdout)
	if len(fields) == 0 || fields[0] != digest {
		return fmt.Errorf("Installed development Codex profile hash mismatch.")
	}
	ownership, err := opts.exec(ctx, opts.docker, []string{"exec", nodeName, "stat", "-c", "%u:%g %a", destination}, opts.commandTimeout)
	if err != nil {
		return err
	}
	if strings.TrimSpace(ownership.stdout) != "0:0 644" {
		return fmt.Errorf("Installed development Codex profile has unexpected ownership or mode.")
	}
	return nil
}

func verifyInstalledCodexProfile(
	ctx context.Context,
	selection codexClusterSelection,
	namespace string,
	nodeName string,
	image string,
	profileName string,
	expectedProfileJSON []byte,
	opts codexProbeOptions,
) error {
	suffix, err := codexRandomHex(3)
	if err != nil {
		return err
	}
	podName := fmt.Sprintf("codex-seccomp-%s-%s", truncateASCII(codexSlug(nodeName), 42), suffix)
	if err := applyCodexProbeManifest(ctx, selection, restrictedProbePod(podName, namespace, nodeName, image, profileName), opts); err != nil {
		return err
	}
	pod, err := waitForCodexProbePodReady(ctx, selection, namespace, podName, opts, nil)
	if err != nil {
		return err
	}
	_, err = withCodexProbeFailureReport(ctx, pod, "Localhost", image, opts, func(observation *codexProfileObservation) (struct{}, error) {
		containerID, err := extractProbeContainerID(pod, "probe")
		if err != nil {
			return struct{}{}, err
		}
		effective, err := inspectContainerSeccompProfile(ctx, nodeName, containerID, opts)
		if err != nil {
			return struct{}{}, err
		}
		effectiveStable, err := formatStableJSON(effective)
		if err != nil {
			return struct{}{}, err
		}
		effectiveDigest := sha256HexBytes(effectiveStable)
		observation.effectiveProfileSHA256 = &effectiveDigest
		matches, err := jsonDeepEqual(effective, jsontext.Value(expectedProfileJSON))
		if err != nil {
			observation.profileVerification = "failed"
			return struct{}{}, err
		}
		if matches {
			observation.profileVerification = "passed"
		} else {
			observation.profileVerification = "failed"
			return struct{}{}, fmt.Errorf("Effective seccomp profile on %s must equal the installed profile.", nodeName)
		}
		return struct{}{}, execCodexSandboxProbe(ctx, selection, namespace, podName, opts)
	})
	return err
}

func verifyMissingCodexProfileFailsClosed(
	ctx context.Context,
	selection codexClusterSelection,
	namespace string,
	nodeName string,
	image string,
	profileName string,
	opts codexProbeOptions,
) error {
	podSuffix, err := codexRandomHex(3)
	if err != nil {
		return err
	}
	profileSuffix, err := codexRandomHex(4)
	if err != nil {
		return err
	}
	podName := fmt.Sprintf("missing-seccomp-%s-%s", truncateASCII(codexSlug(nodeName), 38), podSuffix)
	missingProfile := path.Join(
		path.Dir(profileName),
		fmt.Sprintf("missing-%s-%s", profileSuffix, path.Base(profileName)),
	)
	if err := applyCodexProbeManifest(ctx, selection, restrictedProbePod(podName, namespace, nodeName, image, missingProfile), opts); err != nil {
		return err
	}
	return waitForMissingCodexProfileFailure(ctx, selection, namespace, podName, missingProfile, opts)
}

func withCodexProbeCleanup[T any](
	selection codexClusterSelection,
	namespace string,
	tempDir string,
	opts codexProbeOptions,
	isCreated func() bool,
	wait bool,
	label string,
	operation func() (T, error),
) (T, error) {
	result, primaryErr := operation()
	var cleanupMessages []string
	if isCreated() {
		cleanupCtx, cancel := context.WithTimeout(context.Background(), opts.commandTimeout)
		_, delErr := codexKubectl(
			cleanupCtx,
			selection,
			opts,
			"delete",
			"namespace",
			namespace,
			"--ignore-not-found=true",
			fmt.Sprintf("--wait=%t", wait),
		)
		cancel()
		if delErr != nil {
			cleanupMessages = append(cleanupMessages, delErr.Error())
		}
	}
	if rmErr := os.RemoveAll(tempDir); rmErr != nil {
		cleanupMessages = append(cleanupMessages, rmErr.Error())
	}
	if len(cleanupMessages) > 0 {
		cleanupMsg := strings.Join(cleanupMessages, "; ")
		if primaryErr != nil {
			var zero T
			return zero, &codexCleanupJoinedError{
				primary: primaryErr,
				message: fmt.Sprintf("%s; cleanup also failed: %s", primaryErr.Error(), cleanupMsg),
			}
		}
		var zero T
		return zero, fmt.Errorf("%s: %s", label, cleanupMsg)
	}
	return result, primaryErr
}

type developmentCodexSeccompProvenance struct {
	Node                    string                              `json:"node"`
	Image                   string                              `json:"image"`
	CodexVersion            string                              `json:"codexVersion"`
	Architecture            string                              `json:"architecture"`
	KernelVersion           string                              `json:"kernelVersion"`
	OSImage                 string                              `json:"osImage"`
	ContainerRuntimeVersion string                              `json:"containerRuntimeVersion"`
	RuntimeDefaultSHA256    string                              `json:"runtimeDefaultSha256"`
	ProfileSHA256           string                              `json:"profileSha256"`
	ProfileName             string                              `json:"profileName"`
	SourceProvenance        []codexSeccompSourceProvenanceEntry `json:"sourceProvenance"`
}

func prepareDevelopmentCodexSeccompProfile(ctx context.Context, req codexDevelopmentRequest) (developmentCodexSeccompResult, error) {
	if req.directory == "" || req.image == "" || req.timeout < time.Second || req.timeout > codexMaxStartupTimeout {
		return developmentCodexSeccompResult{}, fmt.Errorf("Expected the owned development state directory, immutable runtime image, and startup timeout.")
	}
	cluster, err := selectDevelopmentCodexCluster(req.directory, req.expectedRepository, req.expectedDockerHost)
	if err != nil {
		return developmentCodexSeccompResult{}, err
	}
	if err := validateImmutableImageReference(req.image); err != nil {
		return developmentCodexSeccompResult{}, err
	}
	if req.exec == nil {
		return developmentCodexSeccompResult{}, fmt.Errorf("Codex seccomp preparation requires execFile.")
	}
	codexVersion := req.codexVersion
	if codexVersion == "" {
		codexVersion = defaultDevelopmentCodexVersion
	}
	if err := validateReviewedCodexVersion(codexVersion); err != nil {
		return developmentCodexSeccompResult{}, err
	}
	nsSuffix, err := codexRandomHex(4)
	if err != nil {
		return developmentCodexSeccompResult{}, err
	}
	namespace := "openclaw-dev-seccomp-" + nsSuffix
	tempDir, err := os.MkdirTemp(cluster.directory, "codex-seccomp-")
	if err != nil {
		return developmentCodexSeccompResult{}, err
	}
	if err := os.Chmod(tempDir, 0o700); err != nil {
		_ = os.RemoveAll(tempDir)
		return developmentCodexSeccompResult{}, err
	}
	now := req.now
	if now == nil {
		now = time.Now
	}
	pollInterval := req.pollInterval
	if pollInterval <= 0 {
		pollInterval = codexProbePollInterval
	}
	selection := codexClusterSelection{
		kubeconfig: cluster.kubeconfig,
		context:    cluster.context,
	}
	opts := codexProbeOptions{
		exec:                                 req.exec,
		kubectl:                              "kubectl",
		docker:                               cluster.engine,
		timeout:                              req.timeout,
		commandTimeout:                       req.timeout + codexCommandTimeoutOverhead,
		pollInterval:                         pollInterval,
		directory:                            tempDir,
		codexVersion:                         codexVersion,
		errOut:                               req.errOut,
		allowRuntimeDefault:                  true,
		reportRuntimeDefaultReadinessFailure: true,
		now:                                  now,
	}
	namespaceCreated := false
	return withCodexProbeCleanup(
		selection,
		namespace,
		tempDir,
		opts,
		func() bool { return namespaceCreated },
		true,
		"Development Codex probe cleanup failed",
		func() (developmentCodexSeccompResult, error) {
			nodes, err := listOwnedCodexK3dNodes(ctx, selection, cluster.name, opts)
			if err != nil {
				return developmentCodexSeccompResult{}, err
			}
			expectedNode := "k3d-" + cluster.name + "-server-0"
			if len(nodes) != 1 || nodes[0] != expectedNode {
				return developmentCodexSeccompResult{}, fmt.Errorf("Development Codex profile requires the owned single-node k3d cluster.")
			}
			nodeName := nodes[0]
			if _, err := codexKubectl(ctx, selection, opts, "create", "namespace", namespace); err != nil {
				return developmentCodexSeccompResult{}, err
			}
			namespaceCreated = true
			baseline, err := runtimeDefaultProfileForNode(ctx, selection, namespace, nodeName, req.image, opts)
			if err != nil {
				return developmentCodexSeccompResult{}, err
			}
			if baseline == nil {
				return developmentCodexSeccompResult{Mode: "RuntimeDefault", ProfileName: ""}, nil
			}
			profileJSON, err := deriveCodexBwrapProfile(baseline, codexVersion)
			if err != nil {
				return developmentCodexSeccompResult{}, err
			}
			baselineJSON, err := formatStableJSON(baseline)
			if err != nil {
				return developmentCodexSeccompResult{}, err
			}
			digest := sha256HexBytes(profileJSON)
			profileName, err := developmentCodexProfileName(profileJSON, codexVersion)
			if err != nil {
				return developmentCodexSeccompResult{}, err
			}
			if err := installDevelopmentCodexProfile(ctx, nodeName, profileName, profileJSON, digest, tempDir, opts); err != nil {
				return developmentCodexSeccompResult{}, err
			}
			if err := verifyInstalledCodexProfile(ctx, selection, namespace, nodeName, req.image, profileName, profileJSON, opts); err != nil {
				return developmentCodexSeccompResult{}, err
			}
			if err := verifyMissingCodexProfileFailsClosed(ctx, selection, namespace, nodeName, req.image, profileName, opts); err != nil {
				return developmentCodexSeccompResult{}, err
			}
			node, err := codexKubectlJSON[observedNodeInfo](ctx, selection, opts, "get", "node", nodeName)
			if err != nil {
				return developmentCodexSeccompResult{}, err
			}
			info := node.Status.NodeInfo
			for _, field := range []struct {
				name  string
				value string
			}{
				{"architecture", info.Architecture},
				{"kernelVersion", info.KernelVersion},
				{"osImage", info.OSImage},
				{"containerRuntimeVersion", info.ContainerRuntimeVersion},
			} {
				if field.value == "" {
					return developmentCodexSeccompResult{}, fmt.Errorf("Development node is missing %s for Codex profile provenance.", field.name)
				}
			}
			provenanceJSON, err := marshalStableJSON(developmentCodexSeccompProvenance{
				Node:                    nodeName,
				Image:                   req.image,
				CodexVersion:            codexVersion,
				Architecture:            info.Architecture,
				KernelVersion:           info.KernelVersion,
				OSImage:                 info.OSImage,
				ContainerRuntimeVersion: info.ContainerRuntimeVersion,
				RuntimeDefaultSHA256:    sha256HexBytes(baselineJSON),
				ProfileSHA256:           digest,
				ProfileName:             profileName,
				SourceProvenance:        codexBwrapSourceProvenance,
			})
			if err != nil {
				return developmentCodexSeccompResult{}, err
			}
			if err := exclusiveWrite(filepath.Join(cluster.directory, "codex-seccomp-provenance.json"), provenanceJSON, 0o600); err != nil {
				return developmentCodexSeccompResult{}, err
			}
			return developmentCodexSeccompResult{Mode: "Localhost", ProfileName: profileName}, nil
		},
	)
}
