package occcli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"slices"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

// The Helm hook is replaced before the next install or upgrade. Its result
// describes the retained Job, not current database contents or release health.
func (app *application) installationHandoffCommand(action string) *cobra.Command {
	var kubeconfig, kubeContext, namespace, release, expectedUID, receipt string
	cmd := &cobra.Command{
		Use:         action,
		Short:       "Read the chart initialization Job and show where to resume",
		Annotations: map[string]string{outputFormatsAnnotation: "text"},
		RunE: func(cmd *cobra.Command, _ []string) error {
			if strings.TrimSpace(kubeconfig) == "" || strings.TrimSpace(kubeContext) == "" || !dns1123Label(namespace) ||
				!helmReleaseName(release) {
				return errors.New("provide an explicit kubeconfig, context, Kubernetes namespace and Helm release name")
			}
			if cmd.Flags().Changed("expect-job-uid") && expectedUID == "" {
				return errors.New("--expect-job-uid must not be empty; use the UID recorded at the original installation")
			}
			// Match templates/jobs.yaml, including Helm release names whose
			// hook name is truncated. Verify the full release label below.
			name := initializationJobName(release)
			ctx, cancel := context.WithTimeout(cmd.Context(), app.parsedTimeout)
			defer cancel()
			out := &bytes.Buffer{}
			var result initializationResult
			if cmd.Flags().Changed("receipt") {
				if receipt == "" {
					return errors.New("--receipt requires the original installation receipt directory")
				}
				if expectedUID != "" {
					return errors.New("use --receipt or --expect-job-uid, not both")
				}
				intent, uid, err := loadInstallationReceipt(receipt, namespace, release)
				if err != nil {
					return err
				}
				work, err := os.MkdirTemp("", "occ-handoff-")
				if err != nil {
					return err
				}
				defer os.RemoveAll(work)
				frozen, cluster, err := snapshotInstallationConfig(ctx, kubeconfig, kubeContext, work)
				if err != nil {
					return err
				}
				if cluster != intent.ClusterSHA256 {
					return errors.New("Kubernetes connection does not match the recorded installation target")
				}
				outcome, err := readInstallationOutcome(receipt)
				if err != nil {
					return err
				}
				result = readInstallationAttempt(ctx, frozen, kubeContext, intent, uid)
				progress, err := installationBootstrapProgress(receipt)
				if err != nil {
					return err
				}
				fmt.Fprint(out, progress)
				fmt.Fprintf(out, "Helm outcome: %s.\n", outcome)
			} else {
				result = readInitialization(ctx, kubeconfig, kubeContext, namespace, name, release, expectedUID)
			}
			fmt.Fprintln(out, result.message)
			if action == "plan" {
				fmt.Fprintf(out, "Resume in order:\n1. %s\n", result.next())
				fmt.Fprintln(out, "2. If an API operation was attempted, inspect that original attempt before another write. Never replay an uncertain operation.")
				fmt.Fprintln(out, "3. Verify temporary access was removed, separately with the access owner.")
				fmt.Fprintln(out, "4. Qualify useful work from the installed Agent.")
			} else {
				fmt.Fprintln(out, "API attempt: if started, inspect the original attempt and its outcome. Do not replay an uncertain operation.")
				fmt.Fprintln(out, "Temporary access: removal unknown. Verify separately with the access owner.")
				fmt.Fprintln(out, "Runtime: not qualified by this check.")
			}
			if _, err := out.WriteTo(cmd.OutOrStdout()); err != nil {
				return err
			}
			if result.state != initializationComplete {
				return &ExitStatusError{Code: 1}
			}
			return nil
		},
		Args: cobra.NoArgs,
	}
	f := cmd.Flags()
	f.StringVar(&kubeconfig, "kubeconfig", "", "Trusted kubeconfig file to use")
	f.StringVar(&kubeContext, "context", "", "Kubernetes context in that file")
	f.StringVar(&namespace, "kube-namespace", "", "Kubernetes namespace of the release")
	f.StringVar(&release, "release", "", "Helm release name")
	f.StringVar(&expectedUID, "expect-job-uid", "", "Require the persisted Job UID recorded during the original installation")
	f.StringVar(&receipt, "receipt", "", "Read the original installation receipt directory")
	for _, name := range []string{"kubeconfig", "context", "kube-namespace", "release"} {
		_ = cmd.MarkFlagRequired(name)
	}
	if action == "plan" {
		cmd.Short = "Show the read-only handoff plan for this installation checkpoint"
	}
	return cmd
}

func initializationJobName(release string) string {
	name := release + "-initialization"
	return strings.TrimSuffix(name[:min(63, len(name))], "-")
}

func helmReleaseName(name string) bool {
	if len(name) > 53 {
		return false
	}
	for _, label := range strings.Split(name, ".") {
		if !dns1123Label(label) {
			return false
		}
	}
	return true
}

type initializationResult struct {
	message string
	state   initializationState
	// Present only after the observed Job matches the recorded UID and supported chart.
	original *initializationJobIdentity
	// The live installer can capture this UID while it owns the first install.
	captureUID string
}

type initializationJobIdentity struct {
	namespace, uid string
}

type initializationState int

const (
	initializationUnreadable initializationState = iota
	initializationLoginReported
	initializationRefusalReported
	initializationAbsent
	initializationOriginalNotFound
	initializationUnresolved
	initializationFailed
	initializationComplete
)

func (r initializationResult) next() string {
	switch r.state {
	case initializationUnreadable:
		return "Confirm the cluster target, kubectl and connectivity before checking this named Job again."
	case initializationLoginReported:
		return "Confirm the cluster target, then check this named Job with a separately authorized read-only session."
	case initializationRefusalReported:
		return "Confirm the cluster target and intended reader with the access owner. Do not restore temporary privilege or request broader access."
	case initializationAbsent:
		return "Confirm first-install intent and preflight with the database, identity and volume owners. Establish what already exists before considering bootstrap."
	case initializationOriginalNotFound:
		return "Recover the original installation record and reconcile that attempt. Do not replay initialization or substitute the current Job UID."
	case initializationFailed:
		if r.original != nil {
			return failedJobPodLookup(r.original.namespace, r.original.uid)
		}
	case initializationComplete:
		if r.original != nil {
			return "Continue from the completed migration and bootstrap for the recorded Job. Ask the release operator to check the Helm release status and whether its API and worker Deployments rolled out and are ready. Do not rerun initialization."
		}
		return "Establish whether this retained Job is the original. Without that link, the original outcome remains unknown."
	}
	return "Resolve the identity, progress and effects of this initialization Job before considering another attempt."
}

// Called only for a failed Job whose observed UID matched --expect-job-uid.
// The selector finds candidates; controller ownership, not the label, ties a Pod to the Job.
func failedJobPodLookup(ns, uid string) string {
	const inspect = "Ask an operator who can already list Pods in this namespace to find Pods controlled by this Job."
	const verify = "Use only Pods whose controlling owner UID equals the recorded Job UID before interpreting exit codes. " +
		"Neither an empty result nor an unreported current exit code proves that no Pod ran or no effects occurred."
	const diagnostic = " If needed, share only a short, redacted diagnostic."
	// Kubernetes normally assigns a UUID. Keep the guidance for unfamiliar UIDs,
	// but do not print a copyable command.
	if !dns1123Label(uid) {
		return inspect + " " + verify + diagnostic
	}
	command := fmt.Sprintf(`kubectl --kubeconfig="${POD_READER_KUBECONFIG:?select your Pod-reader kubeconfig}" --context="${POD_READER_CONTEXT:?select its matching context}" --namespace=%s get pods --selector=batch.kubernetes.io/controller-uid=%s -o 'custom-columns=POD:.metadata.name,CONTROLLER_UID:.metadata.ownerReferences[?(@.controller==true)].uid,MIGRATION_EXIT_CODE:.status.initContainerStatuses[?(@.name=="migration")].state.terminated.exitCode,BOOTSTRAP_EXIT_CODE:.status.containerStatuses[?(@.name=="bootstrap")].state.terminated.exitCode'`, ns, uid)
	return inspect + " Set POD_READER_KUBECONFIG and POD_READER_CONTEXT in that operator's shell before running:\n   " + command + "\n   " + verify +
		" <none> means no current terminated exit code was reported. The selected columns limit what is printed, not what Kubernetes authorizes or returns." + diagnostic
}

func readInitialization(ctx context.Context, config, kctx, ns, name, release, expectedUID string) initializationResult {
	return readInitializationWithAttempt(ctx, config, kctx, ns, name, release, expectedUID, "")
}

func readInitializationWithAttempt(ctx context.Context, config, kctx, ns, name, release, expectedUID, expectedAttempt string) initializationResult {
	// Let one kubectl invocation resolve the server, TLS settings and credentials
	// together. Reading the server first and passing it back with --server can
	// send credentials to the wrong cluster if kubeconfig changes between reads.
	// kubectl may read API discovery and check the namespace after a missing Job.
	cmd := exec.CommandContext(ctx, "kubectl", "--kubeconfig="+config, "--context="+kctx,
		"get", "jobs.v1.batch", name, "--namespace="+ns, "--output=json")
	cmd.Env = append(os.Environ(), "KUBECTL_KUBERC=false")
	cmd.WaitDelay = time.Second
	var out, diagnostic doctorBuffer
	cmd.Stdout, cmd.Stderr = &out, &diagnostic
	if err := cmd.Run(); err != nil {
		var exit *exec.ExitError
		completeDiagnostic := errors.As(err, &exit) && exit.ExitCode() == 1 && ctx.Err() == nil && !out.overflow && !diagnostic.overflow
		// An absence report must come from a failed read that emitted no Job output.
		if completeDiagnostic && out.buf.Len() == 0 && strings.TrimSpace(diagnostic.buf.String()) ==
			fmt.Sprintf("Error from server (NotFound): jobs.batch %q not found", name) {
			if expectedAttempt != "" && expectedUID == "" {
				return initializationResult{state: initializationOriginalNotFound, message: "Initialization Job: not found. The original UID was not recorded and the outcome remains unknown."}
			}
			if expectedUID != "" {
				return initializationResult{state: initializationOriginalNotFound, message: fmt.Sprintf("Initialization Job: not found at this target; expected UID %+q. The original outcome remains unknown.", expectedUID)}
			}
			return initializationResult{state: initializationAbsent, message: "Initialization Job: not found at the selected target. For a first install, confirm the intended database, identity and volume state with their owners. Absence does not establish a new database or authorize bootstrap or retry."}
		}
		if completeDiagnostic {
			switch reportedKubectlReadProblem(diagnostic.buf.String()) {
			case initializationLoginReported:
				return initializationResult{state: initializationLoginReported, message: "Initialization: unknown. kubectl reported a login problem while reading the named Job. Do not assume it is absent."}
			case initializationRefusalReported:
				return initializationResult{state: initializationRefusalReported, message: "Initialization: unknown. kubectl reported a refusal while reading the named Job. Do not assume it is absent."}
			}
		}
		return initializationResult{state: initializationUnreadable, message: "Initialization: unknown. Could not read the named Job; check target, kubectl and connectivity. Do not assume it is absent."}
	}
	return initializationEvidence(out.buf.Bytes(), ns, name, release, expectedUID, expectedAttempt)
}

// These single-line kubectl prefixes only guide the operator. They do not
// establish the HTTP status, cause of a login problem, or Job state.
func reportedKubectlReadProblem(stderr string) initializationState {
	line := strings.TrimSuffix(strings.TrimSuffix(stderr, "\n"), "\r")
	if strings.ContainsAny(line, "\r\n") {
		return initializationUnreadable
	}
	if strings.HasPrefix(line, "error: You must be logged in to the server (") && strings.HasSuffix(line, ")") {
		return initializationLoginReported
	}
	if strings.HasPrefix(line, "Error from server (Forbidden): ") && len(line) > len("Error from server (Forbidden): ") {
		return initializationRefusalReported
	}
	return initializationUnreadable
}

// Bound both streams even when an auth plugin or endpoint misbehaves.
type doctorBuffer struct {
	buf      bytes.Buffer
	overflow bool
}

func (b *doctorBuffer) Write(p []byte) (int, error) {
	if len(p) > (4<<20)-b.buf.Len() {
		b.overflow = true
		return 0, errors.New("kubectl output too large")
	}
	return b.buf.Write(p)
}

type initializationJobStatus struct {
	Succeeded, Active, Terminating int
	Conditions                     []struct{ Type, Status string }
}

func initializationEvidence(data []byte, namespace, name, release, expectedUID, expectedAttempt string) initializationResult {
	type container struct {
		Name, RestartPolicy string
		Command, Args       []string
	}
	var job struct {
		Kind, APIVersion string
		Metadata         struct {
			Name, Namespace, UID string
			DeletionTimestamp    *string
			Labels, Annotations  map[string]string
		}
		Spec struct {
			ManagedBy *string
			Template  struct {
				Spec struct{ InitContainers, Containers []container }
			}
		}
		Status initializationJobStatus
	}
	err := json.Unmarshal(data, &job)
	m := job.Metadata
	unrecognized := initializationResult{state: initializationUnresolved, message: "Initialization: unknown. The response did not identify a retained initialization Job for this release."}
	if err != nil || job.Kind != "Job" || job.APIVersion != "batch/v1" || m.Name != name || m.Namespace != namespace || m.UID == "" {
		return unrecognized
	}
	if expectedAttempt != "" && m.Annotations[installationAttemptAnnotation] != expectedAttempt {
		return initializationResult{state: initializationOriginalNotFound, message: "Initialization: unknown. The retained Job does not identify the recorded installation attempt. Do not substitute its UID or replay install."}
	}
	if expectedUID != "" && m.UID != expectedUID {
		return initializationResult{state: initializationOriginalNotFound, message: fmt.Sprintf("Initialization Job %s/%s: expected UID %+q, observed UID %+q. This is a different Job; the original outcome remains unknown.", namespace, name, expectedUID, m.UID)}
	}
	l := m.Labels
	if m.DeletionTimestamp != nil || l["app.kubernetes.io/instance"] != release ||
		l["app.kubernetes.io/name"] != "openclaw-enterprise" || l["app.kubernetes.io/component"] != "initialization" ||
		l["app.kubernetes.io/managed-by"] != "Helm" || m.Annotations["helm.sh/hook"] != "pre-install,pre-upgrade" {
		return unrecognized
	}
	if job.Spec.ManagedBy != nil && *job.Spec.ManagedBy != "kubernetes.io/job-controller" {
		return initializationResult{state: initializationUnresolved, message: "Initialization: unknown. The Job uses an unsupported Job controller."}
	}
	p := job.Spec.Template.Spec
	init := p.InitContainers
	// A native sidecar only has to start before the next container runs.
	// The Job can complete without that initialization step ever succeeding.
	for _, step := range init {
		if step.RestartPolicy == "Always" {
			return initializationResult{state: initializationUnresolved, message: "Initialization: unknown. The Job runs an initialization step as a sidecar; Job completion does not show that step succeeded."}
		}
	}
	// Match the chart's Node invocation and the exact contents of
	// deploy/helm/openclaw-enterprise/files/check-installation.mjs.
	checked := len(init) == 2 && init[0].Name == "installation-check" && slices.Equal(init[0].Command, []string{"node"}) &&
		len(init[0].Args) == 3 && init[0].Args[0] == "--input-type=module" && init[0].Args[1] == "-e" &&
		supportedInstallationCheck(init[0].Args[2])
	if checked {
		init = init[1:]
	}
	is := func(cs []container, name string, args ...string) bool {
		return len(cs) == 1 && cs[0].Name == name && len(cs[0].Command) == 0 && slices.Equal(cs[0].Args, args)
	}
	const guardedMigrationSHA256 = "c8719ed6cf87bca2f389663f517c7191b0118d7045ebb359344905234c5f2282"
	const legacyMigrationSHA256 = "4a6a55d777d238c127c3e0b9d357d87bdcdd91ad9937a2e5460a43e6dd7dd202"
	// Match the chart wrapper exactly, while recognizing retained direct-path Jobs.
	migration := func(flags ...string) bool {
		if len(init) != 1 || init[0].Name != "migration" || len(init[0].Command) != 0 {
			return false
		}
		a := init[0].Args
		if len(a) == 3+len(flags) && a[0] == "-e" && a[2] == "--" && slices.Equal(a[3:], flags) {
			switch fmt.Sprintf("%x", sha256.Sum256([]byte(a[1]))) {
			case guardedMigrationSHA256:
				return true
			case legacyMigrationSHA256:
				// Older wrappers could invoke image programs that ignored flags.
				return len(flags) == 0
			}
		}
		// A direct historical JavaScript entry may also ignore mode flags.
		return is(init, "migration", append([]string{"scripts/migrate-production.ts"}, flags...)...) ||
			(len(flags) == 0 && is(init, "migration", "scripts/migrate-production.mjs"))
	}
	var hook string
	switch {
	case checked && migration("--expect-empty"):
		hook = "install"
	case checked && expectedAttempt == "" && migration():
		hook = "upgrade"
	case checked && expectedAttempt == "" && migration("--require-current"):
		hook = "separate upgrade"
	}
	bootstrap := is(p.Containers, "bootstrap", "scripts/bootstrap-installation.mjs") ||
		(hook == "install" && is(p.Containers, "bootstrap", "scripts/bootstrap-installation.mjs", "--require-fresh"))
	if hook == "" || !bootstrap {
		return initializationResult{state: initializationUnresolved, message: "Initialization: unknown. Job steps do not match the supported chart."}
	}
	state := job.Status.state()
	message := "Initialization Job: completion not established. Inspect this attempt before any retry."
	switch state {
	case initializationFailed:
		message = "Initialization Job: failed. Inspect this attempt; migration or bootstrap might already have taken effect."
	case initializationComplete:
		steps := "migration and bootstrap completed (created or verified existing installation)"
		if hook == "separate upgrade" {
			steps = "schema verification and bootstrap completed (created or verified existing installation)"
		}
		message = "Initialization Job (" + hook + " hook): complete. The chart reports " + steps + ". Current database state and external provisioning are not verified. This Job does not establish Helm release status or whether the API and worker Deployments rolled out and are ready."
	}
	// Helm reuses the name; the UID identifies this Job, not an API attempt.
	message += fmt.Sprintf("\nObserved Job %s/%s, UID %+q", namespace, name, m.UID)
	if expectedAttempt != "" && expectedUID == "" {
		return initializationResult{
			state: initializationOriginalNotFound, captureUID: m.UID,
			message: message + ". The attempt marker matches, but the original UID was not recorded. The original Job outcome remains unknown.",
		}
	}
	var original *initializationJobIdentity
	if expectedUID != "" {
		message += " matches the recorded UID. This identifies only this Job; it does not establish an API attempt, its effects or permission to retry."
		original = &initializationJobIdentity{namespace: m.Namespace, uid: m.UID}
	} else {
		message += " (compare with the installation record)."
	}
	return initializationResult{state: state, message: message, original: original}
}

// Match the exact chart programs so a retained Job remains readable after an upgrade.
func supportedInstallationCheck(script string) bool {
	switch fmt.Sprintf("%x", sha256.Sum256([]byte(script))) {
	case "97aa996f8a12849316b306be19a5f7cfed31cc43a1d7ef602401cf0c4bc64ede": // Current Helm chart.
		return true
	case "05c8a4081001e15f750ac1c098d63253c54e748b0ce5731f8843b0c9d79ff741": // Before shared public Gateway routing.
		return true
	case "c7af073c69b22fb132011d0167e65725f8b29182588e519ef812f035fe15fdde": // Before legacy egress removal.
		return true
	default:
		return false
	}
}

func (status initializationJobStatus) state() initializationState {
	var complete, failed, failureTarget, successCriteriaMet, suspended bool
	for _, c := range status.Conditions {
		if c.Status != "True" {
			continue
		}
		switch c.Type {
		case "Failed":
			failed = true
		case "FailureTarget":
			failureTarget = true
		case "Complete":
			complete = true
		case "SuccessCriteriaMet":
			successCriteriaMet = true
		case "Suspended":
			suspended = true
		}
	}
	if status.Active != 0 || status.Terminating != 0 || suspended {
		return initializationUnresolved
	}
	if complete && (failed || failureTarget) || failed && (successCriteriaMet || status.Succeeded != 0) {
		return initializationUnresolved
	}
	if failed {
		return initializationFailed
	}
	if complete && status.Succeeded == 1 {
		return initializationComplete
	}
	return initializationUnresolved
}
