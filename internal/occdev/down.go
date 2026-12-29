package occdev

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

// Down stops the selected Docker stack or the recorded Kubernetes stack.
// Without a Compute Driver selection it follows the state directory; see
// chooseDownStack.
func Down(ctx context.Context, opts Options) error {
	r := newRunner(opts)
	profile := resolveProfile(r.env)
	if err := profile.CheckSandboxDriver(); err != nil {
		return err
	}
	stateSetting := r.env["OCC_DEVELOPMENT_STATE_DIRECTORY"]
	choice, err := chooseDownStack(r.env, len(opts.ComposeArgs) > 0, func() (string, bool, error) {
		return recordedStateDirectoryFor(stateSetting, opts.Repository)
	})
	if err != nil {
		return err
	}
	// Standalone mode has no source checkout or Compose files; without recorded
	// state it still targets the standalone Kubernetes stack instead of Docker.
	if opts.Repository == "" && choice.Reason == downNoRecordedState {
		choice = downChoice{Profile: profile, Reason: downKubernetesSelected, StateDirectory: choice.StateDirectory}
	}
	if err := choice.Profile.CheckControlPlane(); err != nil {
		return err
	}
	switch choice.Profile.ComputeDriver {
	case "docker":
		if err := choice.Profile.CheckDockerCompute(); err != nil {
			return err
		}
		if opts.Repository == "" {
			return fmt.Errorf("Docker Compose preview (OCC_DEVELOPMENT_COMPUTE_DRIVER=docker) requires an OpenClaw Enterprise source checkout; default Kubernetes mode works standalone")
		}
		// Docker Compute stacks are started by scripts/dev-up with standalone
		// podman-compose; stop them with the same provider or compose down
		// removes nothing.
		if err := r.selectDockerComputeEngine(ctx, r.setting("OCC_DEVELOPMENT_CONTAINER_ENGINE", "auto")); err != nil {
			return err
		}
		browserEnvironment, err := DockerBrowserEnvironment(opts.Repository, false)
		if err != nil {
			return err
		}
		for key, value := range browserEnvironment {
			r.env[key] = value
		}
		// Compose interpolates secret paths even for down, which neither reads nor
		// mounts credentials. Cleanup must work without retained bootstrap inputs.
		r.env["OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE"] = "/dev/null"
		r.env["OCC_BOOTSTRAP_SERVICE_KEY_INPUT_FILE"] = "/dev/null"
		args := append([]string{"compose"}, opts.ComposeArgs...)
		if r.engine == "podman" {
			data, err := r.output(ctx, "podman", "info", "--format", "{{.Host.RemoteSocket.Path}}")
			if err != nil {
				return err
			}
			socket := strings.TrimPrefix(string(data), "unix://")
			if !strings.HasPrefix(socket, "/") {
				return fmt.Errorf("Podman did not report an absolute API socket path")
			}
			// The socket is on the engine host, so use it only for the worker mount.
			// Host-side Compose commands must retain Podman's selected connection.
			r.env["OCC_CONTAINER_ENGINE_SOCKET"] = socket
			composeArgs, err := podmanComposeArgs(opts.ComposeArgs, r.env["COMPOSE_FILE"], r.env["COMPOSE_PATH_SEPARATOR"])
			if err != nil {
				return err
			}
			args = append([]string{"compose"}, composeArgs...)
		}
		args = append([]string{"compose"}, dockerBrowserComposeArgs(args[1:], opts.Repository, r.env["COMPOSE_FILE"], r.env["COMPOSE_PATH_SEPARATOR"])...)
		args = append(args, "down")
		if opts.Volumes {
			args = append(args, "--volumes")
		}
		if err := r.run(ctx, r.engine, args...); err != nil {
			return err
		}
		if choice.Reason == downNoRecordedState {
			// Say why down chose Docker when nothing selected it.
			fmt.Fprintf(r.opts.Out, "Stopped Docker-compatible development stack (no recorded Kubernetes development state in %s).\n", choice.StateDirectory)
			return nil
		}
		fmt.Fprintln(r.opts.Out, "Stopped Docker-compatible development stack.")
		return nil
	case "kubernetes":
		if err := checkKubernetesPlatform(); err != nil {
			return err
		}
		if len(opts.ComposeArgs) > 0 {
			return fmt.Errorf("Compose options come from recorded Kubernetes development state")
		}
		// When down followed a recorded state directory, never fall back to
		// Docker: name the directory so the operator can repair or remove it.
		unusable := func(err error) error {
			if choice.Reason != downRecordedState {
				if errors.Is(err, fs.ErrNotExist) {
					if path, pathErr := stateDirectoryPathFor(stateSetting, opts.Repository); pathErr == nil {
						return fmt.Errorf("no recorded Kubernetes development state in %s: %w", path, err)
					}
				}
				return err
			}
			if opts.Repository == "" {
				return fmt.Errorf("development state directory %s exists but is not usable Kubernetes development state: %w; "+
					"occ dev down stopped nothing; repair it and retry", choice.StateDirectory, err)
			}
			return fmt.Errorf("development state directory %s exists but is not usable Kubernetes development state: %w; "+
				"occ dev down stopped nothing; repair it and retry, or select OCC_DEVELOPMENT_COMPUTE_DRIVER=docker to stop a Docker-compatible stack", choice.StateDirectory, err)
		}
		directory, err := stateDirectory(stateSetting, opts.Repository, true)
		if err != nil {
			return unusable(err)
		}
		lock, err := lockState(directory)
		if err != nil {
			return err
		}
		defer lock.Close()
		state, err := readState(directory)
		if err != nil {
			return unusable(err)
		}
		if state.Repository == "" {
			if err := checkExistingStateAncestors(filepath.Dir(directory)); err != nil {
				return unusable(err)
			}
		}
		// A state directory can be shared across checkouts, even when set explicitly.
		if (choice.Reason == downRecordedState || choice.Reason == downStateDirectorySelected) && !sameCheckout(state.Repository, opts.Repository) {
			switch {
			case state.Repository == "":
				return fmt.Errorf("development state directory %s records the standalone Kubernetes development stack %s, not this checkout %s; "+
					"occ dev down stopped nothing; run occ dev down outside a source checkout, or select OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes to stop that stack from here "+
					"(OCC_DEVELOPMENT_COMPUTE_DRIVER=docker stops this checkout's Docker-compatible stack)",
					directory, state.Cluster, opts.Repository)
			case opts.Repository == "":
				return fmt.Errorf("development state directory %s records the Kubernetes development stack %s of checkout %s, not a standalone stack; "+
					"occ dev down stopped nothing; run occ dev down from %s, or select OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes to stop that stack from here",
					directory, state.Cluster, state.Repository, state.Repository)
			default:
				return fmt.Errorf("development state directory %s records the Kubernetes development stack %s of checkout %s, not this checkout %s; "+
					"occ dev down stopped nothing; run occ dev down from %s, or select OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes to stop that stack from here "+
					"(OCC_DEVELOPMENT_COMPUTE_DRIVER=docker stops this checkout's Docker-compatible stack)",
					directory, state.Cluster, state.Repository, opts.Repository, state.Repository)
			}
		}
		r.env["KUBECONFIG"] = filepath.Join(directory, "kubeconfig")
		r.engine = state.ContainerEngine
		r.useEndpoint(state.DockerHost)
		cleanupCtx, cancel := context.WithTimeout(ctx, 5*time.Minute)
		defer cancel()
		if err := r.cleanup(cleanupCtx, state, true); err != nil {
			var setupErr k3dDeleteSetupError
			if errors.As(err, &setupErr) {
				if opts.Repository == "" {
					err = fmt.Errorf("%w\n  %s", err, kubernetesDownCommand(directory, state.SandboxDriver, ""))
				} else {
					repository, pathErr := filepath.Abs(opts.Repository)
					if pathErr != nil {
						err = errors.Join(err, fmt.Errorf("resolve checkout for cleanup retry: %w", pathErr))
					} else {
						err = fmt.Errorf("%w\n  %s", err, kubernetesDownCommand(directory, state.SandboxDriver, repository))
					}
				}
			}
			return fmt.Errorf("cleanup incomplete; preserving %s for recovery: %w", directory, err)
		}
		if err := r.verifyK3dImageVolumeAbsent(cleanupCtx, state); err != nil {
			return fmt.Errorf("cleanup incomplete; preserving %s for recovery: %w", directory, err)
		}
		if err := os.RemoveAll(directory); err != nil {
			return err
		}
		fmt.Fprintf(r.opts.Out, "Stopped Kubernetes development stack %s.\n", state.Cluster)
		return nil
	default:
		return choice.Profile.CheckComputeDriver()
	}
}

// verifyK3dImageVolumeAbsent checks the recorded endpoint to confirm the
// cluster's image volume is gone. k3d can report successful cluster deletion
// after only warning that its image volume could not be removed, so both
// teardown and startup rollback check even when the cluster is already absent.
func (r *runner) verifyK3dImageVolumeAbsent(ctx context.Context, state *developmentState) error {
	imageVolume := "k3d-" + state.Cluster + "-images"
	volumes, err := r.output(ctx, r.engine, "volume", "ls", "--filter", "label=k3d.cluster="+state.Cluster, "--format", "{{.Name}}")
	if err != nil {
		return fmt.Errorf("cannot confirm k3d image volume absence for %s: %w; "+
			"check access to the recorded %s endpoint %s; retry occ dev down with the same Kubernetes settings and state directory",
			imageVolume, err, r.engine, state.DockerHost)
	}
	for _, volume := range strings.Fields(string(volumes)) {
		if volume == imageVolume {
			// Teardown does not remove the volume itself; tell the operator how to finish.
			return fmt.Errorf("k3d image volume %s remains; "+
				"select the recorded %s endpoint %s, verify label k3d.cluster=%s and that the volume is unused before removing it there; "+
				"retry occ dev down with the same Kubernetes settings and state directory",
				imageVolume, r.engine, state.DockerHost, state.Cluster)
		}
	}
	return nil
}

// sameCheckout reports whether two checkout ownership values refer to the same
// source checkout (including through a symlinked path), or both represent a
// standalone stack (empty string). An empty string never matches a checkout.
func sameCheckout(recorded, current string) bool {
	if recorded == "" || current == "" {
		return recorded == current
	}
	if filepath.Clean(recorded) == filepath.Clean(current) {
		return true
	}
	a, err := os.Stat(recorded)
	if err != nil {
		return false
	}
	b, err := os.Stat(current)
	return err == nil && os.SameFile(a, b)
}

func (r *runner) cleanup(ctx context.Context, s *developmentState, clusterAttempted bool) error {
	var failures []error
	if err := r.reconcileOpenShellImageTag(ctx, s); err != nil {
		failures = append(failures, err)
	}
	// A recorded import attachment must not keep either profile's owned network alive.
	if clusterAttempted {
		if err := r.detachRecordedDevelopmentImageRegistry(ctx, s); err != nil {
			return errors.Join(append(failures, err)...)
		}
	}
	if s.DeploymentMode == "k3d" {
		if clusterAttempted {
			exists, err := r.clusterExists(ctx, s.Cluster)
			if err != nil {
				failures = append(failures, err)
			} else if exists {
				if s.SignIn == developmentSignInKeycloak {
					r.removeDevelopmentKeycloak(ctx, s)
				}
				if err := r.deleteDevelopmentCluster(ctx, s.Cluster); err != nil {
					failures = append(failures, err)
				}
			}
		}
		return errors.Join(failures...)
	}
	// Stop reconcilers before removing their cluster and database. Continue after failures to reclaim what we can.
	if err := r.stopComposeReconcilers(ctx, s); err != nil {
		failures = append(failures, err)
	}
	if r.composeUnsettled.Load() {
		return errors.Join(failures...)
	}
	if clusterAttempted {
		exists, err := r.clusterExists(ctx, s.Cluster)
		if err != nil {
			failures = append(failures, err)
		} else if exists {
			if err := r.deleteDevelopmentCluster(ctx, s.Cluster); err != nil {
				failures = append(failures, err)
			}
		}
	}
	if err := r.removeComposeResources(ctx, s); err != nil {
		failures = append(failures, err)
	}
	return errors.Join(failures...)
}

func (r *runner) stopComposeReconcilers(ctx context.Context, s *developmentState) error {
	if r.engine != "podman" {
		return r.compose(ctx, s, "stop", "controller", "worker-kubernetes")
	}
	var failures []error
	for _, service := range []string{"controller", "worker-kubernetes"} {
		id, err := r.composeServiceID(ctx, s, service)
		if err == nil && len(id) != 0 {
			err = r.run(ctx, r.engine, "stop", string(id))
		}
		failures = append(failures, err)
	}
	return errors.Join(failures...)
}

func (r *runner) removeComposeResources(ctx context.Context, s *developmentState) error {
	if r.engine != "podman" {
		if err := r.compose(ctx, s, "down", "--volumes"); err != nil {
			return err
		}
		// Docker Compose can warn about busy volumes or networks and exit zero.
		// Check the project labels that block startup, but leave removal to Compose.
		for _, kind := range []string{"container", "volume", "network"} {
			remaining, err := r.composeResources(ctx, s, kind)
			if err != nil {
				return fmt.Errorf("cannot confirm %s removal for Compose project %s: %w; "+
					"check access to the recorded Docker endpoint %s, then retry occ dev down with the same state directory",
					kind, s.ComposeProject, err, s.DockerHost)
			}
			if len(remaining) != 0 {
				return fmt.Errorf("Compose project %s still has %ss; "+
					"check what is using them on the recorded Docker endpoint %s, then retry occ dev down with the same state directory",
					s.ComposeProject, kind, s.DockerHost)
			}
		}
		return nil
	}
	// Podman Compose does not propagate every removal failure. Remove and
	// verify by exact project labels without requiring the original provider.
	var failures []error
	failures = append(failures, r.removeComposeContainers(ctx, s))
	for _, kind := range []string{"volume", "network"} {
		names, err := r.composeResources(ctx, s, kind)
		if err != nil {
			failures = append(failures, err)
			continue
		}
		for _, name := range names {
			failures = append(failures, r.run(ctx, r.engine, kind, "rm", name))
		}
		remaining, err := r.composeResources(ctx, s, kind)
		if err != nil {
			failures = append(failures, err)
		} else if len(remaining) != 0 {
			failures = append(failures, fmt.Errorf("project-owned %s resources remain after cleanup", kind))
		}
	}
	return errors.Join(failures...)
}

func (r *runner) removeComposeContainers(ctx context.Context, s *developmentState) error {
	names, err := r.composeResources(ctx, s, "container")
	if err != nil {
		return err
	}
	for len(names) != 0 {
		// Podman rejects removal of a prerequisite until its dependants are gone.
		// Retry while the owned set shrinks; --depend could remove someone else's
		// container, so never cascade beyond the exact project inventory.
		_, removalErr := r.output(ctx, r.engine, append([]string{"container", "rm", "--force", "--volumes"}, names...)...)
		remaining, err := r.composeResources(ctx, s, "container")
		if err != nil {
			return errors.Join(removalErr, err)
		}
		if len(remaining) >= len(names) {
			return errors.Join(removalErr, fmt.Errorf("project-owned containers remain after cleanup"))
		}
		names = remaining
	}
	return nil
}

func (r *runner) composeResources(ctx context.Context, s *developmentState, kind string) ([]string, error) {
	args := []string{kind, "ls", "--quiet"}
	switch {
	case kind == "container" && r.engine == "docker":
		// Match ensureAbsent's Docker query, including stopped containers.
		args = []string{"ps", "--all", "--quiet"}
	case kind == "container":
		args = append(args, "--all")
	}
	var names []string
	for _, prefix := range []string{"com.docker.compose", "io.podman.compose"} {
		data, err := r.output(ctx, r.engine, append(args, "--filter", "label="+prefix+".project="+s.ComposeProject)...)
		if err != nil {
			return nil, err
		}
		names = append(names, strings.Fields(string(data))...)
	}
	slices.Sort(names)
	return slices.Compact(names), nil
}

func podmanComposeArgs(args []string, files, separator string) ([]string, error) {
	result := make([]string, 0, len(args)+2)
	explicit, override := false, false
	for i := 0; i < len(args); i++ {
		arg, value := args[i], ""
		switch {
		case arg == "-f" || arg == "--file":
			result = append(result, arg)
			if i+1 < len(args) {
				i++
				value = args[i]
				result = append(result, value)
			}
		case strings.HasPrefix(arg, "--file="):
			value = strings.TrimPrefix(arg, "--file=")
			result = append(result, arg)
		case strings.HasPrefix(arg, "-f") && len(arg) > 2:
			// Podman can interpret an "h" in -fFILE as help. Match scripts/dev-up.
			value = strings.TrimPrefix(arg[2:], "=")
			result = append(result, "--file="+value)
		default:
			result = append(result, arg)
			continue
		}
		if value == "" {
			return nil, fmt.Errorf("--file requires a Compose file path")
		}
		explicit = true
		if filepath.Base(value) == "compose.podman.yaml" {
			override = true
		}
	}
	if !explicit {
		if files == "" {
			result = append(result, "-f", "compose.yaml")
		} else {
			if separator == "" {
				separator = string(os.PathListSeparator)
			}
			for _, file := range strings.Split(files, separator) {
				result = append(result, "-f", file)
				if filepath.Base(file) == "compose.podman.yaml" {
					override = true
				}
			}
		}
	}
	if !override {
		result = append(result, "-f", "compose.podman.yaml")
	}
	return result, nil
}

// k3dDeleteSetupError marks failures before k3d starts that can require a
// different TMPDIR. It keeps the underlying error available to callers.
type k3dDeleteSetupError struct{ error }

func (e k3dDeleteSetupError) Error() string {
	return fmt.Sprintf("%v\nSet TMPDIR to the absolute path of a writable directory with no %q in the path. Then retry cleanup.", e.error, os.PathListSeparator)
}

func (e k3dDeleteSetupError) Unwrap() error { return e.error }

// k3d delete rewrites the default kubeconfig and removes its per-cluster
// kubeconfig. Give both writes private targets, even before startup has
// created the development kubeconfig.
func (r *runner) deleteDevelopmentCluster(ctx context.Context, cluster string) (result error) {
	parent, err := filepath.Abs(os.TempDir())
	if err != nil {
		return k3dDeleteSetupError{fmt.Errorf("resolve temporary directory for k3d cluster deletion: %w", err)}
	}
	if strings.ContainsRune(parent, os.PathListSeparator) {
		return k3dDeleteSetupError{fmt.Errorf("temporary directory for k3d cluster deletion contains the kubeconfig path list separator %q", os.PathListSeparator)}
	}
	dir, err := os.MkdirTemp(parent, "occ-dev-k3d-delete-")
	if err != nil {
		return k3dDeleteSetupError{fmt.Errorf("create private directory for k3d cluster deletion: %w", err)}
	}
	defer func() {
		if err := os.RemoveAll(dir); err != nil {
			result = errors.Join(result, fmt.Errorf("remove private k3d deletion directory: %w", err))
		}
	}()
	config := filepath.Join(dir, "kubeconfig")
	if err := exclusiveWrite(config, []byte("apiVersion: v1\nkind: Config\n"), 0600); err != nil {
		return k3dDeleteSetupError{fmt.Errorf("prepare private kubeconfig for k3d cluster deletion: %w", err)}
	}

	deleteRunner := runner{opts: r.opts, env: maps.Clone(r.env)}
	deleteRunner.env["KUBECONFIG"] = config
	deleteRunner.env["XDG_CONFIG_HOME"] = dir
	return deleteRunner.run(ctx, "k3d", "cluster", "delete", cluster)
}
