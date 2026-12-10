package occdev

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"go.yaml.in/yaml/v3"
)

func TestDockerBrowserEnvironmentCleansUpDirectoryOnTLSWriteFailure(t *testing.T) {
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	repository := t.TempDir()
	console, agents, _ := developmentBrowserHosts("occ-docker-test", "")
	directory := filepath.Join(temporary, "occ-docker-test")

	sentinel := errors.New("simulated TLS generation failure")
	err := ensureDockerBrowserTLS(directory, console, agents, func(dir, _, _ string, _ []string) error {
		// Simulate a partial write before failing on a subsequent artifact.
		if writeErr := exclusiveWrite(filepath.Join(dir, "browser-ca.crt"), []byte("partial"), 0600); writeErr != nil {
			t.Fatal(writeErr)
		}
		return sentinel
	})
	if !errors.Is(err, sentinel) {
		t.Fatalf("err = %v, want %v", err, sentinel)
	}
	if _, statErr := os.Lstat(directory); !errors.Is(statErr, os.ErrNotExist) {
		t.Fatalf("incomplete browser TLS directory was not removed: %v", statErr)
	}

	// A subsequent attempt must succeed rather than wedging on os.IsExist with missing files.
	if err := ensureDockerBrowserTLS(directory, console, agents, writeDevelopmentTLS); err != nil {
		t.Fatalf("retry after cleanup failed: %v", err)
	}
	for _, name := range []string{"browser-ca.crt", "browser-tls.crt", "browser-tls.key"} {
		info, err := os.Stat(filepath.Join(directory, name))
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatalf("%s missing or not private after retry: info=%v err=%v", name, info, err)
		}
	}

	// Verify DockerBrowserEnvironment creates and reuses the checkout's directory cleanly.
	first, err := DockerBrowserEnvironment(repository, true)
	if err != nil {
		t.Fatalf("DockerBrowserEnvironment first call: %v", err)
	}
	second, err := DockerBrowserEnvironment(repository, true)
	if err != nil {
		t.Fatalf("DockerBrowserEnvironment second call: %v", err)
	}
	if first["OCC_DEVELOPMENT_BROWSER_TLS_CERT"] != second["OCC_DEVELOPMENT_BROWSER_TLS_CERT"] {
		t.Fatalf("certificate path changed across calls: %q vs %q", first["OCC_DEVELOPMENT_BROWSER_TLS_CERT"], second["OCC_DEVELOPMENT_BROWSER_TLS_CERT"])
	}
}

func TestDockerBrowserEnvironmentPreservesPreexistingDirectory(t *testing.T) {
	temporary := t.TempDir()
	directory := filepath.Join(temporary, "occ-docker-existing")
	if err := os.Mkdir(directory, 0700); err != nil {
		t.Fatal(err)
	}
	console, agents, _ := developmentBrowserHosts("occ-docker-existing", "")
	if err := ensureDockerBrowserTLS(directory, console, agents, writeDevelopmentTLS); err == nil {
		t.Fatal("expected error for pre-existing directory missing TLS files")
	}
	if _, err := os.Lstat(directory); err != nil {
		t.Fatalf("pre-existing directory was unexpectedly removed: %v", err)
	}
}

func TestDockerBrowserEnvironmentDomainRefusedOnlyOnCreate(t *testing.T) {
	temporary := t.TempDir()
	t.Setenv("TMPDIR", temporary)
	t.Setenv("OCC_DEVELOPMENT_BROWSER_DOMAIN", "oce.localtest.me")
	repository := t.TempDir()

	if _, err := DockerBrowserEnvironment(repository, true); err == nil || !strings.Contains(err.Error(), "OCC_DEVELOPMENT_BROWSER_DOMAIN") {
		t.Fatalf("DockerBrowserEnvironment(create=true) = %v, want OCC_DEVELOPMENT_BROWSER_DOMAIN refusal", err)
	}
	// Teardown passes create=false and must ignore an exported domain so a running Docker stack can still stop.
	env, err := DockerBrowserEnvironment(repository, false)
	if err != nil {
		t.Fatalf("DockerBrowserEnvironment(create=false) failed with exported domain: %v", err)
	}
	if !strings.HasSuffix(env["OCC_DEVELOPMENT_AGENT_NATIVE_ADMIN_DOMAIN"], ".oce.localhost") {
		t.Fatalf("unexpected Docker agent domain %q", env["OCC_DEVELOPMENT_AGENT_NATIVE_ADMIN_DOMAIN"])
	}
}

func TestPodmanComposeOverrideStaysScopedToBaseServices(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "compose.podman.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	var config struct {
		Services map[string]struct {
			Image string `yaml:"image"`
		} `yaml:"services"`
	}
	if err := yaml.Unmarshal(data, &config); err != nil {
		t.Fatal(err)
	}
	const want = "${COMPOSE_PROJECT_NAME:-openclaw-enterprise-development}-application"
	for _, service := range []string{"migrate", "controller", "bootstrap", "worker"} {
		if got := config.Services[service].Image; got != want {
			t.Fatalf("compose.podman.yaml service %s image = %q, want %q", service, got, want)
		}
	}
	if _, exists := config.Services["browser-proxy"]; exists {
		t.Fatal("compose.podman.yaml must not define browser-proxy without compose.native-admin.yaml")
	}
}

func TestBootstrapPrepareBrowserTLSMounts(t *testing.T) {
	repository := t.TempDir()
	directory := privateBootstrapDirectory(t)
	logPath := filepath.Join(repository, "docker.log")
	t.Setenv("OCC_DEVELOPMENT_CONTAINER_ENGINE", "docker")
	t.Setenv("FAKE_DOCKER_LOG", logPath)
	fakeEngine(t, "docker", `
"compose -f compose.yaml -f compose.native-admin.yaml build browser-proxy") printf '%s\n' "$*" >>"$FAKE_DOCKER_LOG" ;;
"compose -f compose.yaml -f compose.native-admin.yaml up --no-start --no-build --no-deps browser-proxy") printf '%s\n' "$*" >>"$FAKE_DOCKER_LOG" ;;
"compose -f compose.yaml -f compose.native-admin.yaml ps --all --quiet browser-proxy") printf '%s\n' "$*" >>"$FAKE_DOCKER_LOG"; echo "browser-proxy-id" ;;
inspect*) printf '%s\n' "$*" >>"$FAKE_DOCKER_LOG"; echo '{"image":"proxy-image:dev","user":"1000:1000"}' ;;
*"process.getuid"*) printf '%s\n' "$*" >>"$FAKE_DOCKER_LOG"; echo "[1000,1000]" ;;
*CHOWN*) printf '%s\n' "$*" >>"$FAKE_DOCKER_LOG" ;;
`)
	if err := PrepareBrowserTLSMounts(context.Background(), Options{
		Repository:  repository,
		ComposeArgs: []string{"-f", "compose.yaml", "-f", "compose.native-admin.yaml"},
	}, directory); err != nil {
		t.Fatalf("PrepareBrowserTLSMounts: %v", err)
	}
	logData, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	logged := string(logData)
	for _, want := range []string{
		"compose -f compose.yaml -f compose.native-admin.yaml build browser-proxy",
		"compose -f compose.yaml -f compose.native-admin.yaml up --no-start --no-build --no-deps browser-proxy",
		"compose -f compose.yaml -f compose.native-admin.yaml ps --all --quiet browser-proxy",
		filepath.Join(directory, "mount-browser-tls.crt") + ":/routing/mount-browser-tls.crt:rw,z",
		filepath.Join(directory, "mount-browser-tls.key") + ":/routing/mount-browser-tls.key:rw,z",
		"1000 1000 mount-browser-tls.crt mount-browser-tls.key",
	} {
		if !strings.Contains(logged, want) {
			t.Fatalf("expected %q in docker log:\n%s", want, logged)
		}
	}
}

func TestBootstrapPrepareBrowserTLSMountsPodman(t *testing.T) {
	repository := t.TempDir()
	directory := privateBootstrapDirectory(t)
	logPath := filepath.Join(repository, "podman.log")
	t.Setenv("OCC_DEVELOPMENT_CONTAINER_ENGINE", "podman")
	// The standalone Docker Compute launcher pins this provider but controls its own Pod mode.
	t.Setenv("PODMAN_COMPOSE_PROVIDER", "podman-compose")
	t.Setenv("PODMAN_COMPOSE_IN_POD", "true")
	t.Setenv("FAKE_PODMAN_LOG", logPath)
	fakeEngine(t, "podman", `
"compose -f compose.yaml -f compose.podman.yaml -f compose.native-admin.yaml build browser-proxy") printf '%s\n' "$*" >>"$FAKE_PODMAN_LOG" ;;
"compose -f compose.yaml -f compose.podman.yaml -f compose.native-admin.yaml up --no-start --no-build --no-deps browser-proxy") printf '%s\n' "$*" >>"$FAKE_PODMAN_LOG" ;;
"compose -f compose.yaml -f compose.podman.yaml -f compose.native-admin.yaml ps --format json")
  printf '%s\n' "$*" >>"$FAKE_PODMAN_LOG"
  printf '%s\n' '[{"Id":"bootstrap-id","Labels":{"io.podman.compose.service":"bootstrap"}},{"Id":"browser-proxy-id","Labels":{"io.podman.compose.service":"browser-proxy"}}]'
  ;;
"inspect --format"*"browser-proxy-id") printf '%s\n' "$*" >>"$FAKE_PODMAN_LOG"; echo '{"image":"proxy-image:dev","user":"1000:1000"}' ;;
*"process.getuid"*) printf '%s\n' "$*" >>"$FAKE_PODMAN_LOG"; echo "[1000,1000]" ;;
*CHOWN*) printf '%s\n' "$*" >>"$FAKE_PODMAN_LOG" ;;
*) echo "unexpected podman invocation: $*" >&2; exit 2 ;;
`)
	if err := PrepareBrowserTLSMounts(context.Background(), Options{
		Repository:  repository,
		ComposeArgs: []string{"-f", "compose.yaml", "-f", "compose.podman.yaml", "-f", "compose.native-admin.yaml"},
	}, directory); err != nil {
		t.Fatalf("PrepareBrowserTLSMounts(podman): %v", err)
	}
	logData, err := os.ReadFile(logPath)
	if err != nil {
		t.Fatal(err)
	}
	logged := string(logData)
	for _, want := range []string{
		"compose -f compose.yaml -f compose.podman.yaml -f compose.native-admin.yaml build browser-proxy",
		"compose -f compose.yaml -f compose.podman.yaml -f compose.native-admin.yaml up --no-start --no-build --no-deps browser-proxy",
		"compose -f compose.yaml -f compose.podman.yaml -f compose.native-admin.yaml ps --format json",
		"browser-proxy-id",
		"1000 1000 mount-browser-tls.crt mount-browser-tls.key",
	} {
		if !strings.Contains(logged, want) {
			t.Fatalf("expected %q in podman log:\n%s", want, logged)
		}
	}
	if strings.Contains(logged, "--build") {
		t.Fatalf("unexpected --build in podman log:\n%s", logged)
	}

	// Duplicate matching containers must fail closed.
	fakeEngine(t, "podman", `
"compose -f compose.yaml build browser-proxy"|"compose -f compose.yaml up --no-start --no-build --no-deps browser-proxy") ;;
"compose -f compose.yaml ps --format json")
  printf '%s\n' '[{"Id":"p1","Labels":{"io.podman.compose.service":"browser-proxy"}},{"Id":"p2","Labels":{"io.podman.compose.service":"browser-proxy"}}]'
  ;;
*) echo "unexpected podman invocation: $*" >&2; exit 2 ;;
`)
	err = PrepareBrowserTLSMounts(context.Background(), Options{
		Repository:  repository,
		ComposeArgs: []string{"-f", "compose.yaml"},
	}, directory)
	if err == nil || !strings.Contains(err.Error(), "expected one browser-proxy container") {
		t.Fatalf("duplicate match err = %v, want expected one browser-proxy container", err)
	}
}
