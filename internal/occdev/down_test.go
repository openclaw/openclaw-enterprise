//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// These are command-boundary tests, not engine integration. Legacy recovery
// covers k3d absence and deletion failures on both engines; these cases add
// volume outcomes and the older Compose layout without repeating that matrix.
func TestDownImageVolumeRecovery(t *testing.T) {
	for _, tc := range []struct {
		name, engine, mode, cluster, volume, want string
	}{
		{"present/docker", "docker", "k3d", "success", "present", "k3d image volume k3d-occ-dev-recorded-images remains"},
		{"present/podman-compose", "podman", "", "success", "present", "k3d image volume k3d-occ-dev-recorded-images remains"},
		{"unconfirmed/podman", "podman", "k3d", "success", "unconfirmed", "cannot confirm k3d image volume absence"},
		{"unconfirmed/docker-compose", "docker", "", "success", "unconfirmed", "cannot confirm k3d image volume absence"},
		{"absent/docker-compose", "docker", "", "success", "", ""},
		{"absent/podman-compose", "podman", "", "success", "", ""},
		{"other-volume/docker", "docker", "k3d", "success", "other", ""},
		{"other-volume/podman", "podman", "k3d", "success", "other", ""},
		{"already-absent/docker-compose", "docker", "", "absent", "", ""},
		{"already-absent/podman-compose", "podman", "", "absent", "", ""},
		{"delete-fails/docker-compose", "docker", "", "fail", "", "k3d failed"},
		{"delete-fails/podman-compose", "podman", "", "fail", "", "k3d failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			directory, log, sentinel := downVolumeFixture(t, tc.engine, tc.mode, tc.cluster)
			t.Setenv("DOWN_VOLUME", tc.volume)
			t.Setenv("DOWN_STOP_DELAY", "")
			switch tc.name {
			case "absent/docker-compose":
				// A normal stop can take longer than the configured startup budget.
				t.Setenv("OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS", "1")
				t.Setenv("DOWN_STOP_DELAY", "2")
			case "already-absent/docker-compose":
				// Recovery must also work when the inherited startup value is invalid.
				t.Setenv("OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS", "invalid")
			}
			checkKubeconfigs := k3dDeleteKubeconfigFixture(t, filepath.Dir(directory), "occ-dev-recorded")
			config := filepath.Join(directory, "kubeconfig")
			if err := os.WriteFile(config, []byte(k3dFixtureKubeconfig), 0600); err != nil {
				t.Fatal(err)
			}
			// Keep the recorded endpoint and cluster behavior while modeling the
			// kubeconfig effects of a successful delete.
			bin := os.Getenv("PATH")
			wrapper := t.TempDir()
			script := "#!/bin/sh\n" + shellQuote(filepath.Join(bin, "k3d")) + ` "$@" || exit $?
if [ "$1 $2" = 'cluster delete' ]; then
` + k3dDeleteKubeconfigEffects + `
fi
`
			if err := os.WriteFile(filepath.Join(wrapper, "k3d"), []byte(script), 0700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", wrapper+string(os.PathListSeparator)+bin)

			// The child runs from the checkout, so a relative TMPDIR belongs to
			// a different directory than the child's working directory.
			scratch := filepath.Join(filepath.Dir(directory), "caller")
			if err := os.MkdirAll(filepath.Join(scratch, "delete-temp"), 0700); err != nil {
				t.Fatal(err)
			}
			t.Chdir(scratch)
			t.Setenv("TMPDIR", "delete-temp")
			run := func(want string) {
				t.Helper()
				var output bytes.Buffer
				err := Down(context.Background(), Options{Repository: filepath.Dir(directory), Out: &output})
				if want != "" {
					if err == nil || !strings.Contains(err.Error(), "cleanup incomplete; preserving "+directory) || !strings.Contains(err.Error(), want) {
						t.Errorf("want recovery diagnostic %q, got %v", want, err)
					}
					if want == "cannot confirm k3d image volume absence" && err != nil && strings.Contains(err.Error(), " remains") {
						t.Errorf("unconfirmed volume reported present: %v", err)
					}
					if err != nil && (tc.volume == "present" || tc.volume == "unconfirmed") {
						// Check the advice separately from the wrapped OS error and paths.
						detail := strings.TrimPrefix(err.Error(), "cleanup incomplete; preserving "+directory+" for recovery: ")
						_, advice, _ := strings.Cut(detail, "; ")
						if !strings.Contains(advice, tc.engine+" endpoint unix:///recorded-engine.sock") || strings.Contains(advice, "volume rm") {
							t.Errorf("recovery advice lacks recorded endpoint context or includes a removal command: %s", advice)
						}
						if tc.volume == "present" && !strings.Contains(advice, "k3d.cluster=occ-dev-recorded ") {
							t.Errorf("recovery advice lacks exact cluster ownership: %s", advice)
						}
						if tc.volume == "unconfirmed" {
							var exitError *exec.ExitError
							if !errors.As(err, &exitError) || exitError.ExitCode() != 8 {
								t.Errorf("inspection error was not preserved: %v", err)
							}
							if strings.Contains(advice, "remov") {
								t.Errorf("unconfirmed inspection advises removal: %s", advice)
							}
						}
					}
					if output.Len() != 0 {
						t.Errorf("premature output: %q", output.String())
					}
					if _, err := readState(directory); err != nil {
						t.Errorf("lost recovery state: %v", err)
					}
					if data, err := os.ReadFile(config); err != nil || string(data) != k3dFixtureKubeconfig {
						t.Errorf("recorded kubeconfig changed during incomplete cleanup (read error %v)", err)
					}
				} else {
					if err != nil {
						t.Fatalf("Down: %v", err)
					}
					if output.String() != "Stopped Kubernetes development stack occ-dev-recorded.\n" {
						t.Errorf("unexpected output: %q", output.String())
					}
					if _, err := os.Stat(directory); !os.IsNotExist(err) {
						t.Errorf("state remains: %v", err)
					}
				}
				checkKubeconfigs()
				if files, err := os.ReadDir(filepath.Join(scratch, "delete-temp")); err != nil || len(files) != 0 {
					t.Errorf("private deletion files remain: %v, %v", files, err)
				}
				if data, err := os.ReadFile(sentinel); err != nil || string(data) != "keep" {
					t.Fatalf("unrelated fixture changed: %q, %v", data, err)
				}
			}
			run(tc.want)
			calls, err := os.ReadFile(log)
			if err != nil {
				t.Fatal(err)
			}
			imageVolumeQuery := "volume ls --filter label=k3d.cluster=occ-dev-recorded --format {{.Name}}"
			if tc.cluster == "fail" && bytes.Contains(calls, []byte(imageVolumeQuery)) {
				t.Errorf("observed volume after failed cleanup: %s", calls)
			}
			if tc.mode == "" {
				stopCommand := " stop controller worker-kubernetes"
				downCommand := " down --volumes"
				if tc.engine == "podman" {
					// Podman checks reconcilers and confirms owned resource absence
					// directly before the final k3d image-volume check.
					stopCommand = "ps --all --quiet --filter label=com.docker.compose.project=recorded --filter label=com.docker.compose.service=worker-kubernetes"
					downCommand = "network ls --quiet --filter label=io.podman.compose.project=recorded"
				}
				stop := strings.Index(string(calls), stopCommand)
				cluster := strings.Index(string(calls), "cluster list -o json")
				down := strings.LastIndex(string(calls), downCommand)
				volume := strings.Index(string(calls), imageVolumeQuery)
				if stop < 0 || cluster < stop || down < cluster || (volume >= 0 && volume < down) {
					t.Errorf("Compose cleanup order: %s", calls)
				}
			}
			if tc.volume == "present" || tc.volume == "unconfirmed" {
				// The fake cluster delete removes its cluster marker. Subsequent lists
				// are absent, but volume presence or uncertainty must still retain state.
				run(tc.want)
				t.Setenv("DOWN_VOLUME", "")
				run("")
				calls, err = os.ReadFile(log)
				if err != nil {
					t.Fatal(err)
				}
				if strings.Count(string(calls), "cluster delete occ-dev-recorded") != 1 {
					t.Errorf("retried cluster deletion: %s", calls)
				}
			}
		})
	}
}

func TestDownDockerComposeRecovery(t *testing.T) {
	for _, tc := range []struct {
		outcome, want string
		exitCode      int
	}{
		{"volume", "Compose project recorded still has volumes", 0},
		{"container", "Compose project recorded still has containers", 0},
		{"unconfirmed", "cannot confirm network removal for Compose project recorded", 9},
		{"failed", "docker Compose failed", 7},
	} {
		t.Run(tc.outcome, func(t *testing.T) {
			directory, log, _ := downVolumeFixture(t, "docker", "", "success")
			t.Setenv("OCC_DEVELOPMENT_COMPOSE_PROJECT", "unrelated")
			t.Setenv("DOWN_VOLUME", "")
			t.Setenv("DOWN_COMPOSE", tc.outcome)
			var output bytes.Buffer
			opts := Options{Repository: filepath.Dir(directory), Out: &output}
			err := Down(t.Context(), opts)
			if err == nil || !strings.Contains(err.Error(), "cleanup incomplete; preserving "+directory) ||
				!strings.Contains(err.Error(), tc.want) || strings.Contains(output.String(), "Stopped Kubernetes") {
				t.Fatalf("want incomplete cleanup (%s), got %v, output %q", tc.want, err, output.String())
			}
			if tc.outcome != "failed" && (!strings.Contains(err.Error(), "unix:///recorded-engine.sock") || !strings.Contains(err.Error(), "retry occ dev down")) {
				t.Errorf("missing recovery advice: %v", err)
			}
			if tc.exitCode != 0 {
				var exit *exec.ExitError
				if !errors.As(err, &exit) || exit.ExitCode() != tc.exitCode {
					t.Errorf("lost command failure: %v", err)
				}
			}
			if _, err := readState(directory); err != nil {
				t.Fatalf("lost recovery state: %v", err)
			}

			// The cluster is already gone. Only a confirmed empty project releases state.
			t.Setenv("DOWN_COMPOSE", "")
			if err := Down(t.Context(), opts); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(directory); !os.IsNotExist(err) {
				t.Fatalf("state remains after retry: %v", err)
			}
			calls, err := os.ReadFile(log)
			if err != nil || bytes.Count(calls, []byte(" down --volumes\n")) != 2 || bytes.Count(calls, []byte("cluster delete occ-dev-recorded")) != 1 ||
				bytes.Contains(calls, []byte(" rm ")) || bytes.Contains(calls, []byte("prune")) {
				t.Errorf("unexpected cleanup commands: %s, %v", calls, err)
			}
		})
	}
}

func TestDownRetriesOriginalDefaultStateAfterUnsafeDeleteTempDirectory(t *testing.T) {
	directory, log, sentinel := downVolumeFixture(t, "docker", "k3d", "success")
	root := filepath.Dir(directory)
	unsafeDir := filepath.Join(root, "path with 'quotes'"+string(os.PathListSeparator)+"list")
	if err := os.Mkdir(unsafeDir, 0700); err != nil {
		t.Fatal(err)
	}
	state, err := readState(directory)
	if err != nil {
		t.Fatal(err)
	}
	// Start with state at the default location and no current profile exports.
	// The retained state can come from a different shell with OpenShell selected.
	state.directory = filepath.Join(unsafeDir, "openclaw-development")
	state.KeyPath = filepath.Join(state.directory, "initial-admin-service-key.json")
	state.SandboxDriver = "openshell"
	if err := os.Rename(directory, state.directory); err != nil {
		t.Fatal(err)
	}
	if err := rewriteState(state); err != nil {
		t.Fatal(err)
	}

	// The current checkout can be addressed through a relative symlink. The
	// printed command must use the caller's path, even when the receipt differs.
	checkout := "checkout's link"
	if err := os.Symlink(root, filepath.Join(root, checkout)); err != nil {
		t.Fatal(err)
	}
	t.Chdir(root)
	t.Setenv("DOWN_VOLUME", "")
	t.Setenv("TMPDIR", unsafeDir)
	t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", "")
	t.Setenv("OCC_DEVELOPMENT_CONTROL_PLANE", "")
	t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", "")
	t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", "")
	opts := Options{Repository: checkout}
	err = Down(context.Background(), opts)
	if err == nil || !strings.Contains(err.Error(), "cleanup incomplete; preserving "+state.directory) ||
		!strings.Contains(err.Error(), "kubeconfig path list separator") ||
		strings.Count(err.Error(), "Set TMPDIR") != 1 ||
		!strings.Contains(err.Error(), "Set TMPDIR to the absolute path of a writable directory with no "+fmt.Sprintf("%q", os.PathListSeparator)) {
		t.Fatalf("expected retry advice for the unsafe temporary path, got %v", err)
	}
	wantCommand := "env OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes OCC_DEVELOPMENT_SANDBOX_DRIVER=openshell " +
		"OCC_DEVELOPMENT_STATE_DIRECTORY=" + shellQuote(state.directory) + " " +
		shellQuote(filepath.Join(root, checkout, "bin", "occ")) + " dev down"
	if _, command, _ := strings.Cut(err.Error(), "\n  "); command != wantCommand {
		t.Fatalf("retry command = %q, want %q", command, wantCommand)
	}
	if _, err := readState(state.directory); err != nil {
		t.Fatalf("lost recovery state: %v", err)
	}
	if calls, err := os.ReadFile(log); err != nil || string(calls) != "cluster list -o json\n" {
		t.Fatalf("unexpected calls before a safe retry: %q, %v", calls, err)
	}

	// Apply the printed assignments directly so the test never launches an occ
	// executable. The existing fixture isolates PATH to the inert engine tools.
	t.Setenv("TMPDIR", root)
	t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", "kubernetes")
	t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", "openshell")
	t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", state.directory)
	opts.Repository = filepath.Join(root, checkout)
	if err := Down(context.Background(), opts); err != nil {
		t.Fatalf("retry with safe TMPDIR failed: %v", err)
	}
	if _, err := os.Stat(state.directory); !os.IsNotExist(err) {
		t.Errorf("state remains after retry: %v", err)
	}
	wantCalls := "cluster list -o json\ncluster list -o json\ncluster delete occ-dev-recorded\n" +
		"volume ls --filter label=k3d.cluster=occ-dev-recorded --format {{.Name}}\n"
	if calls, err := os.ReadFile(log); err != nil || string(calls) != wantCalls {
		t.Errorf("retry selected unexpected commands: %q, %v", calls, err)
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "keep" {
		t.Errorf("unrelated fixture changed: %q, %v", data, err)
	}
}

// Reuse the recorded-state, endpoint, cluster and unrelated-marker fixture.
// Only the selected engine gets the additional exact cleanup grammar.
func downVolumeFixture(t *testing.T, engine, mode, cluster string) (string, string, string) {
	t.Helper()
	directory, log, sentinel := recoveryFixture(t, "oce-system", "none", engine, cluster)
	state, err := readState(directory)
	if err != nil {
		t.Fatal(err)
	}
	state.DeploymentMode = mode
	cleanupCases := ""
	if mode == "" {
		t.Setenv("DOWN_COMPOSE", "")
		state.ComposeProject = "recorded"
		if err := os.WriteFile(filepath.Join(directory, "compose.yaml"), []byte("services: {}\n"), 0600); err != nil {
			t.Fatal(err)
		}
		if engine == "podman" {
			cleanupCases = `
'ps --all --quiet --filter label=com.docker.compose.project=recorded --filter label=com.docker.compose.service=controller'|\
'ps --all --quiet --filter label=com.docker.compose.project=recorded --filter label=com.docker.compose.service=worker-kubernetes'|\
'container ls --quiet --all --filter label=com.docker.compose.project=recorded'|\
'container ls --quiet --all --filter label=io.podman.compose.project=recorded') ;;
`
		} else {
			prefix := strings.Join(state.composeCommand(), " ")
			cleanupCases = shellQuote(prefix+" stop controller worker-kubernetes") + `)
  if [ -n "$DOWN_STOP_DELAY" ]; then /bin/sleep "$DOWN_STOP_DELAY"; fi ;;
` + shellQuote(prefix+" down --volumes") + `)
  [ "$DOWN_COMPOSE" != failed ] || exit 7 ;;
'ps --all --quiet --filter label=com.docker.compose.project=recorded') ;;
'ps --all --quiet --filter label=io.podman.compose.project=recorded')
  if [ "$DOWN_COMPOSE" = container ]; then echo 0123456789ab; fi ;;
`
		}
		// Compose can exit zero while an exact project query still finds resources.
		cleanupCases += `
'volume ls --quiet --filter label=com.docker.compose.project=recorded')
  if [ "$DOWN_COMPOSE" = volume ]; then echo recorded_occ_postgres_data; fi ;;
'volume ls --quiet --filter label=io.podman.compose.project=recorded') ;;
'network ls --quiet --filter label=com.docker.compose.project=recorded') ;;
'network ls --quiet --filter label=io.podman.compose.project=recorded')
  if [ "$DOWN_COMPOSE" = unconfirmed ]; then exit 9; fi ;;
`
	}
	if err := rewriteState(state); err != nil {
		t.Fatal(err)
	}
	bin := os.Getenv("PATH") // recoveryFixture supplies an isolated, inert PATH.
	script := `#!/bin/sh
[ "$DOCKER_HOST" = unix:///recorded-engine.sock ] || exit 91
[ -z "$DOCKER_CONTEXT$DOCKER_TLS_VERIFY$DOCKER_CERT_PATH" ] || exit 92
if [ "$RECOVERY_ENGINE" = podman ]; then
 [ "$CONTAINER_HOST" = "$DOCKER_HOST" ] && [ -z "$CONTAINER_CONNECTION" ] || exit 93
fi
printf '%s\n' "$*" >> "$RECOVERY_LOG"
case "$*" in
 'volume ls --filter label=k3d.cluster=occ-dev-recorded --format {{.Name}}')
  case "$DOWN_VOLUME" in
   present) echo k3d-occ-dev-recorded-images ;;
   unconfirmed) exit 8 ;;
   other) echo k3d-occ-dev-recorded-images-other ;;
   '') ;;
   *) exit 94 ;;
  esac ;;
` + cleanupCases + ` *) exit 95 ;;
esac
`
	if err := os.WriteFile(filepath.Join(bin, engine), []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	return directory, log, sentinel
}

func TestDownKubernetesComposeModeDoesNotRequireWorkingProvider(t *testing.T) {
	// Podman cleanup uses only the recorded engine. Even a stale explicit
	// selection with another provider on PATH must not block recovery.
	for _, scenario := range []string{"absent", "broken", "stale selection"} {
		t.Run(scenario, func(t *testing.T) {
			directory, _, sentinel := downVolumeFixture(t, "podman", "", "absent")
			bin := os.Getenv("PATH") // recoveryFixture supplies an isolated, inert PATH.
			t.Setenv("PODMAN_COMPOSE_PROVIDER", "")
			if scenario != "absent" {
				if err := os.WriteFile(filepath.Join(bin, "docker-compose"), []byte("#!/bin/sh\nexit 96\n"), 0700); err != nil {
					t.Fatal(err)
				}
			}
			if scenario == "stale selection" {
				t.Setenv("PODMAN_COMPOSE_PROVIDER", filepath.Join(bin, "podman-compose"))
			}
			var output bytes.Buffer
			if err := Down(context.Background(), Options{Repository: filepath.Dir(directory), Out: &output}); err != nil {
				t.Fatalf("Down: %v", err)
			}
			if output.String() != "Stopped Kubernetes development stack occ-dev-recorded.\n" {
				t.Errorf("unexpected output: %q", output.String())
			}
			if _, err := os.Stat(directory); !os.IsNotExist(err) {
				t.Errorf("state remains: %v", err)
			}
			if data, err := os.ReadFile(sentinel); err != nil || string(data) != "keep" {
				t.Fatalf("unrelated fixture changed: %q, %v", data, err)
			}
		})
	}
}

// moveFixtureToDefaultStateDirectory relocates a fixture's state directory to
// TMPDIR/openclaw-development and clears OCC_DEVELOPMENT_STATE_DIRECTORY so
// tests exercise unselected default-state routing.
func moveFixtureToDefaultStateDirectory(t *testing.T, directory, engine string) string {
	t.Helper()
	root := filepath.Dir(directory)
	target := filepath.Join(root, "openclaw-development")
	state, err := readState(directory)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(directory, target); err != nil {
		t.Fatal(err)
	}
	state.directory = target
	state.KeyPath = filepath.Join(target, "initial-admin-service-key.json")
	if err := rewriteState(state); err != nil {
		t.Fatal(err)
	}
	if state.DeploymentMode == "" {
		enginePath := filepath.Join(os.Getenv("PATH"), engine)
		script, err := os.ReadFile(enginePath)
		if err != nil {
			t.Fatal(err)
		}
		updated := strings.ReplaceAll(string(script), directory, target)
		if err := os.WriteFile(enginePath, []byte(updated), 0700); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("TMPDIR", root)
	t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", "")
	return target
}

// Without a Compute Driver selection, down follows the recorded default state
// directory: a fresh shell must stop the Kubernetes stack it recorded.
func TestDownFollowsRecordedStateWithoutComputeSelection(t *testing.T) {
	for _, mode := range []string{"k3d", ""} {
		t.Run("mode="+mode, func(t *testing.T) {
			directory, log, sentinel := downVolumeFixture(t, "docker", mode, "success")
			directory = moveFixtureToDefaultStateDirectory(t, directory, "docker")
			t.Setenv("DOWN_VOLUME", "")
			for _, key := range []string{"OCC_DEVELOPMENT_COMPUTE_DRIVER", "OCC_DEVELOPMENT_CONTROL_PLANE", "OCC_DEVELOPMENT_SANDBOX_DRIVER"} {
				t.Setenv(key, "")
			}
			var output bytes.Buffer
			if err := Down(context.Background(), Options{Repository: filepath.Dir(directory), Out: &output}); err != nil {
				t.Fatalf("Down: %v", err)
			}
			if output.String() != "Stopped Kubernetes development stack occ-dev-recorded.\n" {
				t.Errorf("unexpected output: %q", output.String())
			}
			if _, err := os.Stat(directory); !os.IsNotExist(err) {
				t.Errorf("state remains: %v", err)
			}
			calls, err := os.ReadFile(log)
			if err != nil {
				t.Fatal(err)
			}
			if !strings.Contains(string(calls), "cluster delete occ-dev-recorded") {
				t.Errorf("recorded cluster not deleted: %s", calls)
			}
			if data, err := os.ReadFile(sentinel); err != nil || string(data) != "keep" {
				t.Fatalf("unrelated fixture changed: %q, %v", data, err)
			}
		})
	}
}

func TestDownRefusesRecordedStateOfAnotherCheckout(t *testing.T) {
	t.Run("default state directory", func(t *testing.T) {
		checkOtherCheckoutRefused(t, "k3d", true)
	})
	t.Run("explicit state directory", func(t *testing.T) {
		checkOtherCheckoutRefused(t, "", false)
	})
}

func checkOtherCheckoutRefused(t *testing.T, mode string, useDefault bool) {
	t.Helper()
	directory, log, sentinel := downVolumeFixture(t, "docker", mode, "success")
	if useDefault {
		directory = moveFixtureToDefaultStateDirectory(t, directory, "docker")
	}
	for _, key := range []string{"OCC_DEVELOPMENT_COMPUTE_DRIVER", "OCC_DEVELOPMENT_CONTROL_PLANE", "OCC_DEVELOPMENT_SANDBOX_DRIVER"} {
		t.Setenv(key, "")
	}
	recorded := filepath.Dir(directory)
	other := t.TempDir()
	var output bytes.Buffer
	err := Down(context.Background(), Options{Repository: other, Out: &output})
	if err == nil {
		t.Fatal("Down stopped another checkout's stack")
	}
	for _, want := range []string{
		"development state directory " + directory + " records the Kubernetes development stack occ-dev-recorded of checkout " + recorded,
		"not this checkout " + other,
		"occ dev down stopped nothing",
		"run occ dev down from " + recorded,
		"select OCC_DEVELOPMENT_COMPUTE_DRIVER=kubernetes",
	} {
		if !strings.Contains(err.Error(), want) {
			t.Errorf("error %q does not contain %q", err, want)
		}
	}
	if output.Len() != 0 {
		t.Errorf("unexpected output: %q", output.String())
	}
	if _, err := readState(directory); err != nil {
		t.Errorf("recorded state changed: %v", err)
	}
	if calls, err := os.ReadFile(log); err == nil && len(calls) != 0 {
		t.Errorf("down ran commands: %s", calls)
	}
	if data, err := os.ReadFile(sentinel); err != nil || string(data) != "keep" {
		t.Fatalf("unrelated fixture changed: %q, %v", data, err)
	}

	// A symlinked path to the recorded checkout is the same checkout.
	link := filepath.Join(other, "link")
	if err := os.Symlink(recorded, link); err != nil {
		t.Fatal(err)
	}
	output.Reset()
	if err := Down(context.Background(), Options{Repository: link, Out: &output}); err != nil {
		t.Fatalf("Down through a symlinked checkout: %v", err)
	}
	if output.String() != "Stopped Kubernetes development stack occ-dev-recorded.\n" {
		t.Errorf("unexpected output: %q", output.String())
	}
}

// An explicit Kubernetes selection keeps stopping the recorded stack from any
// checkout.
func TestDownExplicitKubernetesStopsAnotherCheckoutsStack(t *testing.T) {
	directory, log, _ := downVolumeFixture(t, "docker", "k3d", "success")
	t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", "kubernetes")
	t.Setenv("OCC_DEVELOPMENT_CONTROL_PLANE", "")
	t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", "")
	var output bytes.Buffer
	if err := Down(context.Background(), Options{Repository: t.TempDir(), Out: &output}); err != nil {
		t.Fatalf("Down: %v", err)
	}
	if output.String() != "Stopped Kubernetes development stack occ-dev-recorded.\n" {
		t.Errorf("unexpected output: %q", output.String())
	}
	if _, err := os.Stat(directory); !os.IsNotExist(err) {
		t.Errorf("state remains: %v", err)
	}
	if calls, err := os.ReadFile(log); err != nil || !strings.Contains(string(calls), "cluster delete occ-dev-recorded") {
		t.Errorf("recorded cluster not deleted: %s, %v", calls, err)
	}
}

// A state directory that exists but cannot be read as development state must
// stop down with an error naming it, not fall back to the Docker stack.
func TestDownRefusesUnusableRecordedState(t *testing.T) {
	for name, damage := range map[string]func(t *testing.T, directory string){
		"invalid state": func(t *testing.T, directory string) {
			if err := os.WriteFile(filepath.Join(directory, "state.json"), []byte("{"), 0600); err != nil {
				t.Fatal(err)
			}
		},
		"missing marker": func(t *testing.T, directory string) {
			if err := os.Remove(filepath.Join(directory, ".openclaw-development")); err != nil {
				t.Fatal(err)
			}
		},
		"shared directory": func(t *testing.T, directory string) {
			if err := os.Chmod(directory, 0755); err != nil {
				t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			directory, log, _ := downVolumeFixture(t, "docker", "k3d", "success")
			directory = moveFixtureToDefaultStateDirectory(t, directory, "docker")
			for _, key := range []string{"OCC_DEVELOPMENT_COMPUTE_DRIVER", "OCC_DEVELOPMENT_CONTROL_PLANE", "OCC_DEVELOPMENT_SANDBOX_DRIVER"} {
				t.Setenv(key, "")
			}
			damage(t, directory)
			var output bytes.Buffer
			err := Down(context.Background(), Options{Repository: filepath.Dir(directory), Out: &output})
			if err == nil || !strings.Contains(err.Error(), "development state directory "+directory+" exists but is not usable") || !strings.Contains(err.Error(), "occ dev down stopped nothing") {
				t.Fatalf("want an error naming %s, got %v", directory, err)
			}
			if output.Len() != 0 {
				t.Errorf("unexpected output: %q", output.String())
			}
			if _, err := os.Stat(directory); err != nil {
				t.Errorf("state directory changed: %v", err)
			}
			if calls, err := os.ReadFile(log); err == nil && len(calls) != 0 {
				t.Errorf("down ran commands: %s", calls)
			}
		})
	}
}

// Re-running occ dev down --volumes with OCC_DEVELOPMENT_STATE_DIRECTORY after
// the state directory is gone must never fall back to tearing down a Docker
// Compose stack.
func TestDownExplicitStateDirectoryNeverFallsBackToDocker(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	absent := filepath.Join(root, "gone-k8s-state")
	commands := fakeProfileCommands(t, map[string]string{
		"docker": `*) exit 99 ;;`,
		"podman": `*) exit 99 ;;`,
		"k3d":    `*) exit 99 ;;`,
	})
	for _, key := range []string{"OCC_DEVELOPMENT_COMPUTE_DRIVER", "OCC_DEVELOPMENT_CONTROL_PLANE", "OCC_DEVELOPMENT_SANDBOX_DRIVER"} {
		t.Setenv(key, "")
	}
	t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", absent)
	var output bytes.Buffer
	err = Down(context.Background(), Options{Repository: root, Volumes: true, Out: &output})
	if err == nil || !strings.Contains(err.Error(), "no recorded Kubernetes development state in "+absent) {
		t.Fatalf("Down error = %v, want missing Kubernetes state in %s", err, absent)
	}
	if output.Len() != 0 {
		t.Errorf("unexpected output: %q", output.String())
	}
	if got := commands(); len(got) != 0 {
		t.Errorf("Down ran commands despite absent explicit state directory: %v", got)
	}
}

// An invalid OCC_DEVELOPMENT_CONTROL_PLANE must be rejected before stopping
// any stack.
func TestDownRejectsUnsupportedControlPlane(t *testing.T) {
	for _, compute := range []string{"", "docker", "kubernetes"} {
		t.Run("compute="+compute, func(t *testing.T) {
			directory, log, sentinel := downVolumeFixture(t, "docker", "k3d", "success")
			t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", compute)
			t.Setenv("OCC_DEVELOPMENT_CONTROL_PLANE", "bogus")
			t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", "")
			var output bytes.Buffer
			err := Down(context.Background(), Options{Repository: filepath.Dir(directory), Out: &output})
			if err == nil || !strings.Contains(err.Error(), "OCC_DEVELOPMENT_CONTROL_PLANE must be compose or kubernetes") {
				t.Fatalf("Down error = %v, want control-plane refusal", err)
			}
			if output.Len() != 0 {
				t.Errorf("unexpected output: %q", output.String())
			}
			if _, err := readState(directory); err != nil {
				t.Errorf("recorded state changed: %v", err)
			}
			if calls, err := os.ReadFile(log); err == nil && len(calls) != 0 {
				t.Errorf("Down ran commands: %s", calls)
			}
			if data, err := os.ReadFile(sentinel); err != nil || string(data) != "keep" {
				t.Fatalf("unrelated fixture changed: %q, %v", data, err)
			}
		})
	}
}

func TestRecordedStateDirectory(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	absent := filepath.Join(root, "absent")
	if path, present, err := recordedStateDirectory(absent); err != nil || present || path != absent {
		t.Fatalf("absent directory = %q, %v, %v", path, present, err)
	}
	if path, present, err := recordedStateDirectory(root + "/"); err != nil || !present || path != root {
		t.Fatalf("present directory = %q, %v, %v", path, present, err)
	}
	if _, _, err := recordedStateDirectory("relative"); err == nil || !strings.Contains(err.Error(), "state directory must be absolute") {
		t.Fatalf("relative directory error = %v", err)
	}
	file := filepath.Join(root, "file")
	if err := os.WriteFile(file, nil, 0600); err != nil {
		t.Fatal(err)
	}
	// A path that cannot be inspected is not an absence.
	if _, present, err := recordedStateDirectory(filepath.Join(file, "state")); err == nil || present || !strings.Contains(err.Error(), filepath.Join(file, "state")) {
		t.Fatalf("uninspectable directory = %v, %v", present, err)
	}
}
