//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"bytes"
	"context"
	"crypto/sha256"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"
)

const (
	testControllerRepository = "ghcr.io/openclaw/openclaw-enterprise-controller"
	testRuntimeRepository    = "ghcr.io/openclaw/openclaw-enterprise-runtime"
)

type stubAncestorInfo struct {
	mode fs.FileMode
	sys  any
}

func (s stubAncestorInfo) Name() string       { return "ancestor" }
func (s stubAncestorInfo) Size() int64        { return 0 }
func (s stubAncestorInfo) Mode() fs.FileMode  { return s.mode }
func (s stubAncestorInfo) ModTime() time.Time { return time.Time{} }
func (s stubAncestorInfo) IsDir() bool        { return s.mode.IsDir() }
func (s stubAncestorInfo) Sys() any           { return s.sys }

func stubBuildRevision(t *testing.T, revision string, modified bool, present bool) {
	t.Helper()
	prev := readBuildInfo
	readBuildInfo = func() (*debug.BuildInfo, bool) {
		if !present {
			return nil, false
		}
		settings := []debug.BuildSetting{{Key: "vcs.revision", Value: revision}}
		if modified {
			settings = append(settings, debug.BuildSetting{Key: "vcs.modified", Value: "true"})
		} else {
			settings = append(settings, debug.BuildSetting{Key: "vcs.modified", Value: "false"})
		}
		return &debug.BuildInfo{Settings: settings}, true
	}
	t.Cleanup(func() { readBuildInfo = prev })
}

func clearStandaloneDevEnv(t *testing.T) {
	t.Helper()
	for _, key := range []string{
		"OCC_DEVELOPMENT_COMPUTE_DRIVER",
		"OCC_DEVELOPMENT_CONTROL_PLANE",
		"OCC_DEVELOPMENT_SANDBOX_DRIVER",
		"OCC_DEVELOPMENT_STATE_DIRECTORY",
		"OCC_DEVELOPMENT_CONTROLLER_IMAGE",
		"OCC_KUBERNETES_RUNTIME_IMAGE",
		"OCC_DEVELOPMENT_POSTGRES_IMAGE",
		"OCC_DEVELOPMENT_CHART_REF",
		"OCC_DEVELOPMENT_CHART_VERSION",
		"OCC_DEVELOPMENT_CHANNEL_EGRESS",
		"OCC_DEVELOPMENT_SIGN_IN",
		"OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE",
		"OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY",
		"OCC_DEVELOPMENT_REPOSITORY_IMAGE",
		"OCC_DEVELOPMENT_PREPARED_GIT_PROVIDER_ORIGIN",
		"OCC_DEVELOPMENT_PREPARED_GIT_HOST_IP",
		"OCC_DEVELOPMENT_IMAGE_REGISTRY_CONTAINER",
		"OCC_DEVELOPMENT_PROTECTED_EGRESS",
		"OCC_DEVELOPMENT_CONTAINER_ENGINE",
		"OCC_DEVELOPMENT_KUBERNETES_CLUSTER",
		"OCC_DEVELOPMENT_KUBERNETES_NAMESPACE",
		"OCC_DEVELOPMENT_KUBERNETES_API_PORT",
		"OCC_DEVELOPMENT_BROWSER_PORT",
		"OCC_DEVELOPMENT_BROWSER_DOMAIN",
		"OPENCLAW_DEV_PORT",
		"DOCKER_CONTEXT",
	} {
		t.Setenv(key, "")
	}
}

func TestStandaloneUpfrontRefusalsBeforeCreatingStateDir(t *testing.T) {
	digestA := "sha256:" + strings.Repeat("a", 64)
	digestB := "sha256:" + strings.Repeat("b", 64)
	validCtrl := testControllerRepository + "@" + digestA
	validRT := testRuntimeRepository + "@" + digestB

	cases := []struct {
		name    string
		ctrl    string
		rt      string
		ver     string
		env     map[string]string
		opts    Options
		wantErr []string
	}{
		{
			name:    "unstamped without image env vars",
			wantErr: []string{"OCC_DEVELOPMENT_CONTROLLER_IMAGE", "OCC_KUBERNETES_RUNTIME_IMAGE"},
		},
		{
			name:    "only controller image env var",
			env:     map[string]string{"OCC_DEVELOPMENT_CONTROLLER_IMAGE": validCtrl},
			wantErr: []string{"selected together"},
		},
		{
			name: "non-digest image env var",
			env: map[string]string{
				"OCC_DEVELOPMENT_CONTROLLER_IMAGE": testControllerRepository + ":latest",
				"OCC_KUBERNETES_RUNTIME_IMAGE":     validRT,
			},
			wantErr: []string{"immutable sha256 digest"},
		},
		{
			name: "leading-dash image env var",
			env: map[string]string{
				"OCC_DEVELOPMENT_CONTROLLER_IMAGE": "-evil@" + digestA,
				"OCC_KUBERNETES_RUNTIME_IMAGE":     validRT,
			},
			wantErr: []string{"immutable sha256 digest"},
		},
		{
			name:    "unstamped chart without OCC_DEVELOPMENT_CHART_REF",
			ctrl:    validCtrl,
			rt:      validRT,
			wantErr: []string{"OCC_DEVELOPMENT_CHART_REF"},
		},
		{
			name:    "invalid chart ref starting with dash",
			ctrl:    validCtrl,
			rt:      validRT,
			ver:     "1.2.3",
			env:     map[string]string{"OCC_DEVELOPMENT_CHART_REF": "--evil"},
			wantErr: []string{"invalid OCC_DEVELOPMENT_CHART_REF"},
		},
		{
			name:    "invalid chart ref with whitespace",
			ctrl:    validCtrl,
			rt:      validRT,
			ver:     "1.2.3",
			env:     map[string]string{"OCC_DEVELOPMENT_CHART_REF": "oci://ghcr.io/openclaw/chart bad"},
			wantErr: []string{"invalid OCC_DEVELOPMENT_CHART_REF"},
		},
		{
			name:    "invalid chart ref with newline",
			ctrl:    validCtrl,
			rt:      validRT,
			ver:     "1.2.3",
			env:     map[string]string{"OCC_DEVELOPMENT_CHART_REF": "oci://ghcr.io/openclaw/chart\n--evil"},
			wantErr: []string{"invalid OCC_DEVELOPMENT_CHART_REF"},
		},
		{
			name:    "invalid chart version v-prefix",
			ctrl:    validCtrl,
			rt:      validRT,
			ver:     "1.2.3",
			env:     map[string]string{"OCC_DEVELOPMENT_CHART_VERSION": "v1.2.3"},
			wantErr: []string{"invalid OCC_DEVELOPMENT_CHART_VERSION"},
		},
		{
			name:    "invalid chart version prerelease",
			ctrl:    validCtrl,
			rt:      validRT,
			ver:     "1.2.3",
			env:     map[string]string{"OCC_DEVELOPMENT_CHART_VERSION": "1.2.3-rc.1"},
			wantErr: []string{"invalid OCC_DEVELOPMENT_CHART_VERSION"},
		},
		{
			name:    "compose control plane refused standalone",
			env:     map[string]string{"OCC_DEVELOPMENT_CONTROL_PLANE": "compose"},
			wantErr: []string{"OCC_DEVELOPMENT_CONTROL_PLANE=compose", "source checkout"},
		},
		{
			name:    "keycloak sign-in refused standalone",
			env:     map[string]string{"OCC_DEVELOPMENT_SIGN_IN": "keycloak"},
			wantErr: []string{"OCC_DEVELOPMENT_SIGN_IN=keycloak", "source checkout"},
		},
		{
			name:    "repository input directory refused standalone",
			env:     map[string]string{"OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY": "/tmp/repo-input"},
			wantErr: []string{"OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY", "source checkout"},
		},
		{
			name:    "sandbox policy file refused standalone (sandbox=none)",
			opts:    Options{SandboxNetworkPolicyFile: "/tmp/policy.yaml"},
			wantErr: []string{"--sandbox-network-policy-file", "source checkout"},
		},
		{
			name:    "sandbox policy file refused standalone (sandbox=openshell)",
			env:     map[string]string{"OCC_DEVELOPMENT_SANDBOX_DRIVER": "openshell"},
			opts:    Options{SandboxNetworkPolicyFile: "/tmp/policy.yaml"},
			wantErr: []string{"--sandbox-network-policy-file", "source checkout"},
		},
		{
			name:    "sandbox policy ceiling file refused standalone (sandbox=openshell)",
			env:     map[string]string{"OCC_DEVELOPMENT_SANDBOX_DRIVER": "openshell"},
			opts:    Options{SandboxNetworkPolicyCeilingFile: "/tmp/ceiling.yaml"},
			wantErr: []string{"--sandbox-network-policy-ceiling-file", "source checkout"},
		},
		{
			name:    "invalid codex verification mode refused standalone",
			env:     map[string]string{"OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE": "invalid-mode"},
			wantErr: []string{"invalid OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE"},
		},
		{
			name:    "explicit danger-full-access still refused standalone for sandbox=openshell",
			env:     map[string]string{"OCC_DEVELOPMENT_SANDBOX_DRIVER": "openshell", "OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE": "danger-full-access"},
			wantErr: []string{"requires Sandbox Driver none"},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			clearStandaloneDevEnv(t)
			setReleaseDefaults(t, tc.ctrl, tc.rt, tc.ver)
			xdg := t.TempDir()
			t.Setenv("XDG_STATE_HOME", xdg)
			t.Setenv("PATH", t.TempDir())
			for k, v := range tc.env {
				t.Setenv(k, v)
			}
			opts := tc.opts
			var out, errOut bytes.Buffer
			opts.Out, opts.Err = &out, &errOut
			err := Up(context.Background(), opts)
			if err == nil {
				t.Fatal("expected refusal error, got nil")
			}
			for _, sub := range tc.wantErr {
				if !strings.Contains(err.Error(), sub) {
					t.Errorf("error %q does not contain %q", err.Error(), sub)
				}
			}
			parent := filepath.Join(xdg, "openclaw-enterprise")
			if _, statErr := os.Lstat(parent); !os.IsNotExist(statErr) {
				t.Fatalf("state directory parent %s was created on upfront refusal", parent)
			}
		})
	}

	t.Run("checkout rejects OCC_DEVELOPMENT_CHART_VERSION without OCC_DEVELOPMENT_CHART_REF", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		t.Setenv("OCC_DEVELOPMENT_CHART_VERSION", "1.2.3")
		r := newRunner(Options{Repository: t.TempDir()})
		if _, err := r.resolveDevelopmentChart(); err == nil || !strings.Contains(err.Error(), "OCC_DEVELOPMENT_CHART_REF") {
			t.Fatalf("resolveDevelopmentChart() error = %v, want OCC_DEVELOPMENT_CHART_REF refusal", err)
		}
	})

	t.Run("standalone down rejects OCC_DEVELOPMENT_COMPUTE_DRIVER=docker", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", "docker")
		err := Down(context.Background(), Options{Repository: ""})
		if err == nil || !strings.Contains(err.Error(), "source checkout") {
			t.Fatalf("Down(docker, standalone) error = %v, want source checkout refusal", err)
		}
	})
}

func TestStandaloneImageRevisionAndAutoPull(t *testing.T) {
	revMatch := strings.Repeat("1", 40)
	revOther := strings.Repeat("9", 40)
	ctrl := testControllerRepository + "@sha256:" + strings.Repeat("c", 64)
	rt := testRuntimeRepository + "@sha256:" + strings.Repeat("d", 64)

	t.Run("stamped defaults pull on inspect miss and accept matching vcs.revision", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		setReleaseDefaults(t, ctrl, rt, "1.2.3")
		stubBuildRevision(t, revMatch, false, true)
		pulledDir := t.TempDir()
		commands := fakeProfileCommands(t, map[string]string{
			"docker": `"image inspect --format {{.Id}} ` + ctrl + `") [ -f ` + shellQuote(filepath.Join(pulledDir, "ctrl")) + ` ] && echo sha256:1111 || exit 1 ;;
"image inspect --format {{.Id}} ` + rt + `") [ -f ` + shellQuote(filepath.Join(pulledDir, "rt")) + ` ] && echo sha256:2222 || exit 1 ;;
"pull ` + ctrl + `") : > ` + shellQuote(filepath.Join(pulledDir, "ctrl")) + ` ;;
"pull ` + rt + `") : > ` + shellQuote(filepath.Join(pulledDir, "rt")) + ` ;;
"image inspect --format {{ index .Config.Labels \"org.opencontainers.image.revision\" }} "*) echo ` + revMatch + ` ;;`,
		})
		var out bytes.Buffer
		r := newRunner(Options{Repository: "", Out: &out})
		r.engine = "docker"
		images, err := r.resolveDevelopmentImages()
		if err != nil {
			t.Fatal(err)
		}
		if err := r.validateStandaloneDevelopmentImages(context.Background(), images); err != nil {
			t.Fatalf("validateStandaloneDevelopmentImages failed: %v", err)
		}
		for _, want := range []string{"Pulling controller image " + ctrl + "...", "Pulling runtime image " + rt + "..."} {
			if !strings.Contains(out.String(), want) {
				t.Errorf("stdout %q missing %q", out.String(), want)
			}
		}
		// Calling ensureStandaloneDevelopmentImage again sees cache hit (no second pull).
		if err := r.ensureStandaloneDevelopmentImage(context.Background(), "controller", ctrl); err != nil {
			t.Fatal(err)
		}
		pullCount := 0
		for _, line := range commands() {
			if line == "docker pull "+ctrl {
				pullCount++
			}
		}
		if pullCount != 1 {
			t.Fatalf("controller pulled %d times, want 1", pullCount)
		}
	})

	t.Run("stamped defaults fail closed on revision mismatch", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		setReleaseDefaults(t, ctrl, rt, "1.2.3")
		stubBuildRevision(t, revMatch, false, true)
		fakeProfileCommands(t, map[string]string{
			"docker": `"image inspect --format {{.Id}} "*) echo sha256:1111 ;;
"image inspect --format {{ index .Config.Labels \"org.opencontainers.image.revision\" }} ` + ctrl + `") echo ` + revMatch + ` ;;
"image inspect --format {{ index .Config.Labels \"org.opencontainers.image.revision\" }} ` + rt + `") echo ` + revOther + ` ;;`,
		})
		r := newRunner(Options{Repository: ""})
		r.engine = "docker"
		images, err := r.resolveDevelopmentImages()
		if err != nil {
			t.Fatal(err)
		}
		err = r.validateStandaloneDevelopmentImages(context.Background(), images)
		if err == nil || !strings.Contains(err.Error(), "does not match occ build revision "+revMatch) {
			t.Fatalf("error = %v, want revision mismatch", err)
		}
	})

	t.Run("stamped defaults fail closed on missing revision label", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		setReleaseDefaults(t, ctrl, rt, "1.2.3")
		stubBuildRevision(t, revMatch, false, true)
		fakeProfileCommands(t, map[string]string{
			"docker": `"image inspect --format {{.Id}} "*) echo sha256:1111 ;;
"image inspect --format {{ index .Config.Labels \"org.opencontainers.image.revision\" }} "*) echo "" ;;`,
		})
		r := newRunner(Options{Repository: ""})
		r.engine = "docker"
		images, err := r.resolveDevelopmentImages()
		if err != nil {
			t.Fatal(err)
		}
		if err := r.validateStandaloneDevelopmentImages(context.Background(), images); err == nil || !strings.Contains(err.Error(), "does not match occ build revision") {
			t.Fatalf("error = %v, want revision mismatch for empty label", err)
		}
	})

	t.Run("dirty vcs.modified skips embedded revision check", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		setReleaseDefaults(t, ctrl, rt, "1.2.3")
		stubBuildRevision(t, revMatch, true, true)
		fakeProfileCommands(t, map[string]string{
			"docker": `"image inspect --format {{.Id}} "*) echo sha256:1111 ;;`,
		})
		r := newRunner(Options{Repository: ""})
		r.engine = "docker"
		images, err := r.resolveDevelopmentImages()
		if err != nil {
			t.Fatal(err)
		}
		if err := r.validateStandaloneDevelopmentImages(context.Background(), images); err != nil {
			t.Fatalf("unexpected error with modified vcs: %v", err)
		}
	})

	t.Run("explicit digest override in standalone skips git and embedded revision", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		setReleaseDefaults(t, "", "", "")
		stubBuildRevision(t, revMatch, false, true)
		overrideCtrl := "ghcr.io/custom/controller@sha256:" + strings.Repeat("e", 64)
		overrideRT := "ghcr.io/custom/runtime@sha256:" + strings.Repeat("f", 64)
		t.Setenv("OCC_DEVELOPMENT_CONTROLLER_IMAGE", overrideCtrl)
		t.Setenv("OCC_KUBERNETES_RUNTIME_IMAGE", overrideRT)
		binDir := t.TempDir()
		dockerScript := "#!/bin/sh\ncase \"$*\" in\n\"image inspect --format {{.Id}} \"*) exit 1 ;;\n\"pull \"*) exit 0 ;;\n*) echo \"unexpected: docker $*\" >&2; exit 97 ;;\nesac\n"
		if err := os.WriteFile(filepath.Join(binDir, "docker"), []byte(dockerScript), 0o755); err != nil {
			t.Fatal(err)
		}
		// Ensure git is not on PATH at all.
		t.Setenv("PATH", binDir)
		var out bytes.Buffer
		r := newRunner(Options{Repository: "", Out: &out})
		r.engine = "docker"
		images, err := r.resolveDevelopmentImages()
		if err != nil {
			t.Fatal(err)
		}
		if !images.explicitOverride || images.releaseDefaults {
			t.Fatalf("unexpected selection flags: %+v", images)
		}
		if err := r.validateStandaloneDevelopmentImages(context.Background(), images); err != nil {
			t.Fatalf("explicit override failed without git: %v", err)
		}
	})
}

func TestCheckoutChartOverridePullsOCIChartOnceAndReusesArchive(t *testing.T) {
	t.Run("pinned OCI chart version pulled once for show values and multiple upgrades", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		const ref = "oci://ghcr.io/example/openclaw-enterprise"
		t.Setenv("OCC_DEVELOPMENT_CHART_REF", ref)
		t.Setenv("OCC_DEVELOPMENT_CHART_VERSION", "2.4.6")
		dir, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		chartDir := filepath.Join(dir, "chart")
		archive := filepath.Join(chartDir, "openclaw-enterprise-2.4.6.tgz")
		commands := fakeProfileCommands(t, map[string]string{
			"helm": `"pull ` + ref + ` --version 2.4.6 --destination ` + chartDir + `") : > ` + shellQuote(archive) + ` ;;
"show values ` + archive + `") printf 'channelEgress:\n  gatewayName: gw\n' ;;
"upgrade --install openclaw-enterprise ` + archive + ` "*) ;;
"upgrade openclaw-enterprise ` + archive + ` "*) ;;`,
		})
		r := newRunner(Options{Repository: dir})
		state := &developmentState{Cluster: "occ-dev-test", PlatformNamespace: "oce-system", directory: dir}
		data, err := r.readDevelopmentChartValues(context.Background(), state)
		if err != nil || !strings.Contains(string(data), "gatewayName: gw") {
			t.Fatalf("readDevelopmentChartValues() = %q, %v", data, err)
		}
		if state.pulledChartPath != archive {
			t.Fatalf("pulledChartPath = %q, want %q", state.pulledChartPath, archive)
		}
		if err := r.helmUpgrade(context.Background(), state, filepath.Join(dir, "values.json"), 1, "--install"); err != nil {
			t.Fatalf("first helmUpgrade failed: %v", err)
		}
		if err := r.helmUpgrade(context.Background(), state, filepath.Join(dir, "values.json"), 1); err != nil {
			t.Fatalf("second helmUpgrade failed: %v", err)
		}
		lines := commands()
		pullCount := 0
		for _, line := range lines {
			if strings.HasPrefix(line, "helm pull ") {
				pullCount++
			}
			if strings.HasPrefix(line, "helm show values oci://") || strings.Contains(line, "helm upgrade") && strings.Contains(line, "oci://") {
				t.Fatalf("helm resolved remote OCI ref directly instead of pulled archive: %s", line)
			}
		}
		if pullCount != 1 {
			t.Fatalf("helm pull ran %d times, want 1:\n%s", pullCount, strings.Join(lines, "\n"))
		}
	})

	t.Run("unpinned OCI chart pulls once without version and never resolves oci twice", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		const ref = "oci://ghcr.io/example/openclaw-enterprise"
		t.Setenv("OCC_DEVELOPMENT_CHART_REF", ref)
		dir, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		chartDir := filepath.Join(dir, "chart")
		archive := filepath.Join(chartDir, "openclaw-enterprise-3.0.0.tgz")
		commands := fakeProfileCommands(t, map[string]string{
			"helm": `"pull ` + ref + ` --destination ` + chartDir + `") : > ` + shellQuote(archive) + ` ;;
"show values ` + archive + `") printf 'channelEgress:\n  gatewayName: gw\n' ;;
"upgrade --install openclaw-enterprise ` + archive + ` "*) ;;`,
		})
		r := newRunner(Options{Repository: dir})
		state := &developmentState{Cluster: "occ-dev-test", PlatformNamespace: "oce-system", directory: dir}
		if _, err := r.readDevelopmentChartValues(context.Background(), state); err != nil {
			t.Fatalf("readDevelopmentChartValues() failed: %v", err)
		}
		if err := r.helmUpgrade(context.Background(), state, filepath.Join(dir, "values.json"), 1, "--install"); err != nil {
			t.Fatalf("helmUpgrade() failed: %v", err)
		}
		lines := commands()
		pullCount := 0
		for _, line := range lines {
			if strings.HasPrefix(line, "helm pull ") {
				pullCount++
				if strings.Contains(line, "--version") {
					t.Fatalf("unexpected --version on unpinned pull: %s", line)
				}
			}
			if (strings.HasPrefix(line, "helm show values ") || strings.HasPrefix(line, "helm upgrade ")) && strings.Contains(line, "oci://") {
				t.Fatalf("unexpected direct OCI invocation: %s", line)
			}
		}
		if pullCount != 1 {
			t.Fatalf("helm pull ran %d times, want 1:\n%s", pullCount, strings.Join(lines, "\n"))
		}
	})

	t.Run("rejects empty, multiple, or symlinked pulled archives and cleans chart dir", func(t *testing.T) {
		const ref = "oci://ghcr.io/example/openclaw-enterprise"
		for _, tc := range []struct {
			name    string
			action  func(chartDir, outside string) string
			wantErr string
		}{
			{
				name:    "no archive",
				action:  func(_, _ string) string { return ":" },
				wantErr: "expected exactly 1 pulled OCI Helm chart archive",
			},
			{
				name: "two archives",
				action: func(chartDir, _ string) string {
					return ": > " + shellQuote(filepath.Join(chartDir, "a.tgz")) + "; : > " + shellQuote(filepath.Join(chartDir, "b.tgz"))
				},
				wantErr: "expected exactly 1 pulled OCI Helm chart archive",
			},
			{
				name: "symlink archive",
				action: func(chartDir, outside string) string {
					return "/bin/ln -s " + shellQuote(outside) + " " + shellQuote(filepath.Join(chartDir, "evil.tgz"))
				},
				wantErr: "unexpected symlink",
			},
		} {
			t.Run(tc.name, func(t *testing.T) {
				clearStandaloneDevEnv(t)
				t.Setenv("OCC_DEVELOPMENT_CHART_REF", ref)
				dir, err := filepath.EvalSymlinks(t.TempDir())
				if err != nil {
					t.Fatal(err)
				}
				outside := filepath.Join(dir, "outside.tgz")
				if err := os.WriteFile(outside, nil, 0o600); err != nil {
					t.Fatal(err)
				}
				chartDir := filepath.Join(dir, "chart")
				fakeProfileCommands(t, map[string]string{
					"helm": `"pull ` + ref + ` --destination ` + chartDir + `") ` + tc.action(chartDir, outside) + ` ;;`,
				})
				r := newRunner(Options{})
				state := &developmentState{directory: dir}
				if _, err := r.prepareDevelopmentChart(context.Background(), state); err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("prepareDevelopmentChart() error = %v, want %q", err, tc.wantErr)
				}
				if _, statErr := os.Lstat(chartDir); !os.IsNotExist(statErr) {
					t.Fatalf("failed prepareDevelopmentChart left %s behind", chartDir)
				}
			})
		}
	})
}

func TestStandaloneStateAndSameCheckout(t *testing.T) {
	cwd, err := os.Getwd()
	if err != nil {
		t.Fatal(err)
	}
	if !sameCheckout("", "") {
		t.Fatal("sameCheckout(\"\", \"\") = false, want true")
	}
	for _, pair := range [][2]string{
		{"", cwd},
		{cwd, ""},
		{"", "."},
		{".", ""},
		{"", "/some/checkout"},
		{"/some/checkout", ""},
	} {
		if sameCheckout(pair[0], pair[1]) {
			t.Errorf("sameCheckout(%q, %q) = true, want false", pair[0], pair[1])
		}
	}

	writeStateDir := func(t *testing.T, state developmentState, withCompose bool) string {
		t.Helper()
		dir := t.TempDir()
		if err := os.Chmod(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		state.Version = 3
		state.ComputeDriver = "kubernetes"
		state.SandboxDriver = "none"
		state.ContainerEngine = "docker"
		state.Cluster = "occ-dev-state"
		state.DockerHost = "unix:///var/run/docker.sock"
		state.KeyPath = filepath.Join(dir, "key.json")
		data, err := json.Marshal(state)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, ".openclaw-development"), []byte(stateMarker), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "state.json"), data, 0o600); err != nil {
			t.Fatal(err)
		}
		if withCompose {
			if err := os.WriteFile(filepath.Join(dir, "compose.yaml"), []byte("services: {}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		return dir
	}

	t.Run("k3d accepts empty repository", func(t *testing.T) {
		dir := writeStateDir(t, developmentState{
			Repository:        "",
			DeploymentMode:    "k3d",
			PlatformNamespace: "oce-system",
			APIPort:           3000,
			BrowserPort:       8443,
		}, false)
		got, err := readState(dir)
		if err != nil {
			t.Fatalf("readState failed: %v", err)
		}
		if got.Repository != "" {
			t.Fatalf("got Repository = %q, want empty", got.Repository)
		}
	})

	t.Run("k3d rejects relative repository", func(t *testing.T) {
		dir := writeStateDir(t, developmentState{
			Repository:        "relative/checkout",
			DeploymentMode:    "k3d",
			PlatformNamespace: "oce-system",
			APIPort:           3000,
		}, false)
		if _, err := readState(dir); err == nil {
			t.Fatal("expected error for relative k3d repository")
		}
	})

	t.Run("compose rejects empty repository", func(t *testing.T) {
		dir := writeStateDir(t, developmentState{
			Repository:     "",
			DeploymentMode: "",
			ComposeProject: "openclaw-dev",
		}, true)
		if _, err := readState(dir); err == nil {
			t.Fatal("expected error for empty compose repository")
		}
	})

	t.Run("cross-mode standalone vs checkout check and down refuse cleanly", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		checkoutRepo := t.TempDir()
		checkoutStateDir := writeStateDir(t, developmentState{
			Repository:        checkoutRepo,
			DeploymentMode:    "k3d",
			PlatformNamespace: "oce-system",
			APIPort:           3000,
		}, false)
		t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", checkoutStateDir)
		if err := Check(context.Background(), Options{Repository: ""}); err == nil || !strings.Contains(err.Error(), "not a standalone stack") || !strings.Contains(err.Error(), checkoutRepo) {
			t.Fatalf("standalone Check on checkout state = %v", err)
		}
		if err := Down(context.Background(), Options{Repository: ""}); err == nil || !strings.Contains(err.Error(), "not a standalone stack") || !strings.Contains(err.Error(), checkoutRepo) {
			t.Fatalf("standalone Down on checkout state = %v", err)
		}

		standaloneStateDir := writeStateDir(t, developmentState{
			Repository:        "",
			DeploymentMode:    "k3d",
			PlatformNamespace: "oce-system",
			APIPort:           3000,
		}, false)
		t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", standaloneStateDir)
		if err := Check(context.Background(), Options{Repository: checkoutRepo}); err == nil || !strings.Contains(err.Error(), "standalone stack") {
			t.Fatalf("checkout Check on standalone state = %v", err)
		}
		if err := Down(context.Background(), Options{Repository: checkoutRepo}); err == nil || !strings.Contains(err.Error(), "standalone Kubernetes development stack") {
			t.Fatalf("checkout Down on standalone state = %v", err)
		}
	})

	t.Run("default standalone state directory respects XDG_STATE_HOME and HOME", func(t *testing.T) {
		root, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		xdg := filepath.Join(root, "xdg-state")
		t.Setenv("XDG_STATE_HOME", xdg)
		got, err := stateDirectory("", "", false)
		want := filepath.Join(xdg, "openclaw-enterprise", "dev")
		if err != nil || got != want {
			t.Fatalf("stateDirectory(\"\", \"\", false) = %q, %v; want %q", got, err, want)
		}
		// Must not have created xdg or openclaw-enterprise during path validation.
		if _, statErr := os.Lstat(xdg); !os.IsNotExist(statErr) {
			t.Fatalf("stateDirectory eagerly created %s", xdg)
		}

		// Relative XDG_STATE_HOME rejected.
		t.Setenv("XDG_STATE_HOME", "relative/state")
		if _, err := stateDirectory("", "", false); err == nil || !strings.Contains(err.Error(), "must be absolute") {
			t.Fatalf("relative XDG_STATE_HOME error = %v", err)
		}

		// Path list separator and '@' in XDG_STATE_HOME rejected.
		t.Setenv("XDG_STATE_HOME", filepath.Join(root, "bad"+string(os.PathListSeparator)+"xdg"))
		if _, err := stateDirectory("", "", false); err == nil || !strings.Contains(err.Error(), "KUBECONFIG") {
			t.Fatalf("colon XDG_STATE_HOME error = %v", err)
		}
		t.Setenv("XDG_STATE_HOME", filepath.Join(root, "bad@xdg"))
		if _, err := stateDirectory("", "", false); err == nil || !strings.Contains(err.Error(), "k3d volume") {
			t.Fatalf("@ XDG_STATE_HOME error = %v", err)
		}

		// Symlinked openclaw-enterprise parent rejected.
		realTarget := filepath.Join(root, "real")
		symXDG := filepath.Join(root, "sym-xdg")
		for _, d := range []string{realTarget, symXDG} {
			if err := os.Mkdir(d, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Symlink(realTarget, filepath.Join(symXDG, "openclaw-enterprise")); err != nil {
			t.Fatal(err)
		}
		t.Setenv("XDG_STATE_HOME", symXDG)
		if _, err := stateDirectory("", "", false); err == nil || !strings.Contains(err.Error(), "without symlinks") {
			t.Fatalf("symlink parent error = %v", err)
		}

		// Empty XDG_STATE_HOME falls back to $HOME/.local/state/openclaw-enterprise/dev.
		home := filepath.Join(root, "home")
		if err := os.Mkdir(home, 0o700); err != nil {
			t.Fatal(err)
		}
		t.Setenv("XDG_STATE_HOME", "")
		t.Setenv("HOME", home)
		got, err = stateDirectory("", "", false)
		want = filepath.Join(home, ".local", "state", "openclaw-enterprise", "dev")
		if err != nil || got != want {
			t.Fatalf("HOME fallback stateDirectory = %q, %v; want %q", got, err, want)
		}
	})
}

func TestDevelopmentOCCCommandAndCleanupHints(t *testing.T) {
	if got := developmentOCCCommand(""); got != "occ" {
		t.Fatalf("developmentOCCCommand(\"\") = %q, want \"occ\"", got)
	}
	if got := developmentOCCCommand("/tmp/repo"); got != filepath.Join("/tmp/repo", "bin", "occ") {
		t.Fatalf("developmentOCCCommand(\"/tmp/repo\") = %q", got)
	}
	standaloneHint := kubernetesDownCommand("/tmp/state", "none", "")
	if strings.Contains(standaloneHint, "bin/occ") || !strings.Contains(standaloneHint, "'occ' dev down") {
		t.Fatalf("standalone kubernetesDownCommand = %q", standaloneHint)
	}
	checkoutHint := kubernetesDownCommand("/tmp/state", "openshell", "/tmp/repo")
	if !strings.Contains(checkoutHint, "'/tmp/repo/bin/occ' dev down") {
		t.Fatalf("checkout kubernetesDownCommand = %q", checkoutHint)
	}

	// Verify Down retry hint on k3dDeleteSetupError does not expand "" via filepath.Abs.
	clearStandaloneDevEnv(t)
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(root, "state")
	if err := os.Mkdir(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	state := developmentState{
		Version:           3,
		Repository:        "",
		ComputeDriver:     "kubernetes",
		SandboxDriver:     "none",
		DeploymentMode:    "k3d",
		PlatformNamespace: "oce-system",
		APIPort:           3000,
		ContainerEngine:   "docker",
		Cluster:           "occ-dev-hint",
		DockerHost:        "unix:///var/run/docker.sock",
		KeyPath:           filepath.Join(dir, "key.json"),
	}
	data, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, ".openclaw-development"), []byte(stateMarker), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "state.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	fakeProfileCommands(t, map[string]string{
		"k3d": `"cluster list -o json") echo '[{"name":"occ-dev-hint"}]' ;;`,
	})
	t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", dir)
	t.Setenv("TMPDIR", filepath.Join(root, "bad"+string(os.PathListSeparator)+"tmp"))
	err = Down(context.Background(), Options{Repository: ""})
	if err == nil {
		t.Fatal("expected k3dDeleteSetupError")
	}
	if strings.Contains(err.Error(), "bin/occ") || !strings.Contains(err.Error(), "'occ' dev down") {
		t.Fatalf("Down retry hint leaked bin/occ: %v", err)
	}
}

func TestStandaloneUpCheckDownLifecycleWithoutCheckoutOrDevTools(t *testing.T) {
	for _, tc := range []struct {
		name          string
		browserDomain string
	}{
		{"default domain", ""},
		{"custom browser domain", "oce.localtest.me"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			runStandaloneUpCheckDownLifecycle(t, tc.browserDomain)
		})
	}
}

func runStandaloneUpCheckDownLifecycle(t *testing.T, browserDomain string) {
	clearStandaloneDevEnv(t)

	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	emptyWorkDir := filepath.Join(root, "empty")
	if err := os.Mkdir(emptyWorkDir, 0o700); err != nil {
		t.Fatal(err)
	}
	t.Chdir(emptyWorkDir)

	const (
		cluster      = "occ-dev-standalone"
		namespace    = "oce-system"
		installID    = "inst-standalone-1"
		namespaceID  = "ns-standalone-1"
		buildRev     = "0123456789abcdef0123456789abcdef01234567"
		chartVersion = "1.2.3"
	)
	ctrlDigest := "sha256:" + strings.Repeat("a", 64)
	rtDigest := "sha256:" + strings.Repeat("b", 64)
	ctrlImage := testControllerRepository + "@" + ctrlDigest
	rtImage := testRuntimeRepository + "@" + rtDigest
	setReleaseDefaults(t, ctrlImage, rtImage, chartVersion)
	stubBuildRevision(t, buildRev, false, true)

	// Serve a local Envoy Gateway manifest instead of fetching GitHub releases,
	// keeping checksum validation, GatewayClass setup, Go-minted gateway TLS,
	// pod CIDR discovery, channel egress discovery, and routing verification live.
	envoyManifest := []byte("apiVersion: v1\nkind: Namespace\nmetadata:\n  name: envoy-gateway-system\n")
	envoyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write(envoyManifest)
	}))
	defer envoyServer.Close()
	prevControllers := developmentRoutingControllers
	developmentRoutingControllers = []struct {
		name   string
		url    string
		sha256 string
	}{
		{
			name:   "envoy-gateway",
			url:    envoyServer.URL + "/install.yaml",
			sha256: fmt.Sprintf("%x", sha256.Sum256(envoyManifest)),
		},
	}
	t.Cleanup(func() { developmentRoutingControllers = prevControllers })

	// Stub the local OCC API endpoint on an ephemeral loopback port.
	apiServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch req.URL.Path {
		case "/api/auth/session":
			_, _ = w.Write([]byte(`{"authenticated":false}`))
		case "/installation":
			_, _ = fmt.Fprintf(w, `{"data":{"id":%q},"meta":{"requestId":"r1"}}`, installID)
		case "/namespaces/" + namespaceID:
			_, _ = fmt.Fprintf(w, `{"data":{"id":%q,"status":"ready"},"meta":{"requestId":"r2"}}`, namespaceID)
		default:
			http.NotFound(w, req)
		}
	}))
	defer apiServer.Close()
	_, apiPort, err := net.SplitHostPort(apiServer.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}

	xdgState := filepath.Join(root, "xdg-state")
	expectedStateDir := filepath.Join(xdgState, "openclaw-enterprise", "dev")
	markers := filepath.Join(root, "markers")
	if err := os.Mkdir(markers, 0o700); err != nil {
		t.Fatal(err)
	}
	cmdLog := filepath.Join(root, "commands.log")
	openedURLFile := filepath.Join(root, "opened-url.txt")
	clusterMarker := filepath.Join(markers, "cluster-exists")

	var imageCases strings.Builder
	var imageList strings.Builder
	for _, item := range []struct {
		key, ref, digest string
	}{
		{"ctrl", ctrlImage, ctrlDigest},
		{"rt", rtImage, rtDigest},
		{"pg", developmentPostgres, strings.Split(developmentPostgres, "@")[1]},
	} {
		sum := sha256.Sum256([]byte(item.ref))
		staging := fmt.Sprintf("openclaw-development/import-%x:%s", sum[:6], cluster)
		imported := "docker.io/" + strings.Split(staging, ":")[0] + "@" + item.digest
		pulled := filepath.Join(markers, "pulled-"+item.key)
		fmt.Fprintf(&imageCases,
			`"image inspect --format {{.Id}} %s") [ -f %s ] && echo %s || exit 1 ;;
"image inspect %s") [ -f %s ] && echo '[{"Id":"%s"}]' || exit 1 ;;
"pull %s") : > %s ;;
"image inspect --format {{ index .Config.Labels \"org.opencontainers.image.revision\" }} %s") echo %s ;;
"image inspect %s") exit 1 ;;
"tag %s %s") ;;
"image inspect --format {{json .RepoTags}} %s") echo '["%s"]' ;;
"image inspect --format {{.Os}}/{{.Architecture}} %s") echo linux/amd64 ;;
"buildx imagetools inspect --format {{json .}} %s") exit 1 ;;
"manifest inspect --verbose %s") exit 1 ;;
"image save --platform linux/amd64 --output "*%s) : ;;
"exec k3d-%s-server-0 ctr -n k8s.io images tag %s %s") ;;
"image rm %s") ;;
`,
			item.ref, shellQuote(pulled), item.digest,
			item.ref, shellQuote(pulled), item.digest,
			item.ref, shellQuote(pulled),
			item.ref, buildRev,
			staging,
			item.ref, staging,
			staging, staging,
			staging,
			item.ref,
			item.ref,
			staging,
			cluster, staging, imported,
			staging,
		)
		fmt.Fprintf(&imageList, "%s application/vnd.oci.image.manifest.v1+json %s\n", staging, item.digest)
	}

	kubeconfigYAML := fmt.Sprintf("apiVersion: v1\nkind: Config\ncurrent-context: k3d-%s\ncontexts:\n- name: k3d-%s\n  context:\n    cluster: k3d-%s\nclusters:\n- name: k3d-%s\n  cluster:\n    server: https://127.0.0.1:16443\n", cluster, cluster, cluster, cluster)

	// Build a minimal isolated PATH containing ONLY docker, k3d, kubectl, helm,
	// and the OS browser opener — explicitly NO git, node, python3, or yq.
	binDir := filepath.Join(root, "bin")
	if err := os.Mkdir(binDir, 0o700); err != nil {
		t.Fatal(err)
	}
	writeTool := func(name, script string) {
		body := "#!/bin/sh\nprintf '%s %s\\n' " + shellQuote(name) + " \"$*\" >> " + shellQuote(cmdLog) + "\n" + script + "\n"
		if err := os.WriteFile(filepath.Join(binDir, name), []byte(body), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	writeTool("docker", `case "$*" in
"version --format {{json .Server}}") echo '{"Platform":{"Name":"Docker Engine - Community"},"Components":[{"Name":"Engine"}]}' ;;
"info") echo ok ;;
"info --format "*) echo linux ;;
"ps --format "*) ;;
"network inspect k3d-`+cluster+`") echo '[{"IPAM":{"Config":[{"Subnet":"172.30.0.0/16"}]}}]' ;;
"exec k3d-`+cluster+`-server-0 nslookup "*) echo "Address: 1.1.1.1" ;;
"exec k3d-`+cluster+`-server-0 ip route get "*) echo "10.42.0.1 dev cni0 src 10.42.0.1 uid 0" ;;
"exec k3d-`+cluster+`-server-0 ctr -n k8s.io images list") printf '%s' `+shellQuote(imageList.String())+` ;;
"volume ls --filter label=k3d.cluster=`+cluster+` --format {{.Name}}") ;;
`+imageCases.String()+`
*) echo "unexpected docker: $*" >&2; exit 97 ;;
esac`)

	writeTool("k3d", `case "$*" in
"cluster list -o json")
	if [ -f `+shellQuote(clusterMarker)+` ]; then
		echo '[{"name":"`+cluster+`"}]'
	else
		echo '[]'
	fi ;;
"cluster create `+cluster+` "*) : > `+shellQuote(clusterMarker)+` ;;
"kubeconfig get `+cluster+`") printf '%s' `+shellQuote(kubeconfigYAML)+` ;;
"image import --mode direct "*) ;;
"cluster delete `+cluster+`") /bin/rm -f `+shellQuote(clusterMarker)+` ;;
*) echo "unexpected k3d: $*" >&2; exit 97 ;;
esac`)

	writeTool("kubectl", `case "$*" in
"--kubeconfig "*" --context k3d-`+cluster+` --request-timeout `+kubectlSeccompReqTimeout+` get nodes -o json")
	echo '{"items":[{"metadata":{"name":"k3d-`+cluster+`-server-0"}}]}' ;;
"--kubeconfig "*" --context k3d-`+cluster+` --request-timeout `+kubectlSeccompReqTimeout+` create namespace openclaw-dev-seccomp-"*) ;;
"--kubeconfig "*" --context k3d-`+cluster+` --request-timeout `+kubectlSeccompReqTimeout+` apply -f "*) ;;
"--kubeconfig "*" --context k3d-`+cluster+` --request-timeout `+kubectlSeccompReqTimeout+` get pod "*" --namespace openclaw-dev-seccomp-"*" -o json")
	echo '{"metadata":{"name":"codex-probe","uid":"12345678-1234-1234-1234-1234567890ab"},"spec":{"nodeName":"k3d-`+cluster+`-server-0","securityContext":{"runAsNonRoot":true,"runAsUser":1000,"runAsGroup":1000},"containers":[{"name":"probe","securityContext":{"allowPrivilegeEscalation":false,"readOnlyRootFilesystem":true,"capabilities":{"drop":["ALL"]}}}]},"status":{"containerStatuses":[{"name":"probe","ready":true,"containerID":"containerd://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb","imageID":"`+testRuntimeRepository+`@`+rtDigest+`"}]}}' ;;
"--kubeconfig "*" --context k3d-`+cluster+` --request-timeout `+kubectlSeccompReqTimeout+` exec "*" --namespace openclaw-dev-seccomp-"*)
	nonce=""
	for arg in "$@"; do nonce="$arg"; done
	printf 'OCE_SANDBOX_PROBE_V1:%s:START\nOCE_SANDBOX_PROBE_V1:%s:ENTERED\nOCE_SANDBOX_PROBE_V1:%s:END:DONE:0\n' "$nonce" "$nonce" "$nonce" >&2 ;;
"--kubeconfig "*" --context k3d-`+cluster+` --request-timeout `+kubectlSeccompReqTimeout+` delete namespace openclaw-dev-seccomp-"*) ;;
*" get --raw=/version") echo '{"gitVersion":"v1.36.4"}' ;;
"get crd "*) echo '{"status":{"conditions":[{"type":"Established","status":"True"}]}}' ;;
"get node k3d-`+cluster+`-server-0 -o json") echo '{"spec":{"podCIDR":"10.42.0.0/24","podCIDRs":["10.42.0.0/24"]}}' ;;
"get nodes -o json") echo '{"items":[{"spec":{"podCIDRs":["10.42.0.0/24"]},"status":{"addresses":[{"address":"172.30.0.2"}]}}]}' ;;
"get servicecidrs -o json") echo '{"items":[{"spec":{"cidrs":["10.43.0.0/16"]}}]}' ;;
"get namespace `+namespace+`") echo ok ;;
"create namespace "*) ;;
"create -f "*" -o json") echo '{"kind":"Namespace","metadata":{"name":"stub","namespace":"stub","uid":"uid-1"}}' ;;
"delete --raw "*) ;;
"apply "*) ;;
"wait "*) ;;
"-n "*" wait "*) ;;
"-n "*" rollout status "*) ;;
"-n `+namespace+` get pod postgres-0 -o jsonpath={.status.podIP}") echo "10.42.0.10" ;;
"-n default get endpoints kubernetes -o jsonpath={.subsets[0].addresses[0].ip}") echo "172.30.0.2" ;;
"-n default get endpoints kubernetes -o jsonpath={.subsets[0].ports[0].port}") echo "6443" ;;
"-n envoy-gateway-system get pods -l "*" -o json") echo '{"items":[{"status":{"podIP":"10.42.0.20"}}]}' ;;
"-n "*" get pod "*" -o json") echo '{"status":{"podIP":"10.42.0.30"}}' ;;
"-n "*" exec "*" -- node -e "*) ;;
"get namespaces --selector openclaw.dev/namespace -o json") echo '{"items":[{"metadata":{"name":"oce-ns-1","labels":{"openclaw.dev/namespace":"`+namespaceID+`"},"annotations":{"openclaw.dev/namespace-id":"`+namespaceID+`"}}}]}' ;;
"get namespaces -l openclaw.dev/gateway-namespace=`+namespaceID+` -o json") echo '{"items":[{"metadata":{"name":"oce-gw-1","annotations":{"openclaw.dev/namespace-id":"`+namespaceID+`"}}}]}' ;;
*) echo "unexpected kubectl: $*" >&2; exit 97 ;;
esac`)

	expectedChartDir := filepath.Join(expectedStateDir, "chart")
	pulledChartArchive := filepath.Join(expectedChartDir, "openclaw-enterprise-"+chartVersion+".tgz")
	writeTool("helm", `case "$*" in
"pull `+ReleaseChartRepository+` --version `+chartVersion+` --destination `+expectedChartDir+`")
	: > `+shellQuote(pulledChartArchive)+` ;;
"show values `+pulledChartArchive+`")
	printf 'channelEgress:\n  gatewayName: occ-channel-egress\n  envoyNamespace: envoy-gateway-system\n  serviceName: occ-channel-egress\n  listenerPortStart: 15000\n  listenerPortEnd: 15099\n  occListenerPort: 15100\n  inspectionPort: 15101\n' ;;
"upgrade --install openclaw-enterprise `+pulledChartArchive+` "*) ;;
*) echo "unexpected helm: $*" >&2; exit 97 ;;
esac`)

	openerName := "xdg-open"
	if runtime.GOOS == "darwin" {
		openerName = "open"
	}
	writeTool(openerName, `printf '%s' "$1" > `+shellQuote(openedURLFile))

	t.Setenv("PATH", binDir)
	for _, forbidden := range []string{"git", "node", "python3", "yq"} {
		if found, err := exec.LookPath(forbidden); err == nil {
			t.Fatalf("forbidden tool %s found on isolated PATH: %s", forbidden, found)
		}
	}
	t.Setenv("XDG_STATE_HOME", xdgState)
	t.Setenv("DOCKER_HOST", "unix:///var/run/docker.sock")
	t.Setenv("OCC_DEVELOPMENT_KUBERNETES_CLUSTER", cluster)
	t.Setenv("OCC_DEVELOPMENT_KUBERNETES_NAMESPACE", namespace)
	t.Setenv("OPENCLAW_DEV_PORT", apiPort)
	t.Setenv("OCC_DEVELOPMENT_BROWSER_PORT", "18443")
	t.Setenv("OCC_DEVELOPMENT_KUBERNETES_API_PORT", "16443")
	t.Setenv("OCC_DEVELOPMENT_CHANNEL_EGRESS", "1")
	t.Setenv("OCC_DEVELOPMENT_K3D_DNS_RESOLVER", "k3d")
	t.Setenv("OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS", "5")
	t.Setenv("DISPLAY", ":99")
	if browserDomain != "" {
		t.Setenv("OCC_DEVELOPMENT_BROWSER_DOMAIN", browserDomain)
		prevLookup := lookupBrowserDomainIP
		var lookedUp []string
		lookupBrowserDomainIP = func(_ context.Context, _ string, host string) ([]netip.Addr, error) {
			lookedUp = append(lookedUp, host)
			return []netip.Addr{netip.MustParseAddr("127.0.0.1"), netip.MustParseAddr("::1")}, nil
		}
		t.Cleanup(func() { lookupBrowserDomainIP = prevLookup })
		t.Cleanup(func() {
			wantConsole, wantAgents, _ := developmentBrowserHosts(cluster, browserDomain)
			if !slices.Equal(lookedUp, []string{wantConsole, "agent." + wantAgents}) {
				t.Errorf("browser domain lookups = %v, want [%s agent.%s]", lookedUp, wantConsole, wantAgents)
			}
		})
	}

	// 1. Standalone Up with --open.
	var upOut, upErr bytes.Buffer
	if err := Up(context.Background(), Options{Repository: "", OpenBrowser: true, Out: &upOut, Err: &upErr}); err != nil {
		t.Fatalf("standalone Up failed: %v\nstdout:\n%s\nstderr:\n%s", err, upOut.String(), upErr.String())
	}
	output := upOut.String()
	consoleHost, agentDomain, _ := developmentBrowserHosts(cluster, browserDomain)
	wantOrigin := developmentBrowserOrigin(consoleHost, 18443)
	wantConsoleURL := wantOrigin + "/console/"
	for _, want := range []string{
		"Pulling controller image " + ctrlImage + "...",
		"Pulling runtime image " + rtImage + "...",
		"Verifying the dedicated Codex sandbox on the owned k3d node...",
		"Browser console: " + wantConsoleURL,
		"Browser CA certificate: " + filepath.Join(expectedStateDir, "browser-ca.crt"),
		"OpenClaw Enterprise development stack is ready.",
		"Cleanup:",
		"'occ' dev down",
		"Next steps:",
		filepath.Join(expectedStateDir, "initial-admin-password"),
	} {
		if !strings.Contains(output, want) {
			t.Errorf("Up output missing %q:\n%s", want, output)
		}
	}
	if strings.Contains(output, "danger-full-access") {
		t.Errorf("default standalone Up output must not claim danger-full-access:\n%s", output)
	}
	if strings.Contains(output, "bin/occ") {
		t.Errorf("standalone Up output must not reference bin/occ:\n%s", output)
	}
	opened, err := os.ReadFile(openedURLFile)
	if err != nil || string(opened) != wantConsoleURL {
		t.Fatalf("browser opened = %q, %v; want %q", opened, err, wantConsoleURL)
	}
	logs, err := os.ReadFile(cmdLog)
	if err != nil {
		t.Fatal(err)
	}
	logText := string(logs)
	for _, wantLog := range []string{
		"create namespace openclaw-dev-seccomp-",
		"codex-sandbox-probe",
		"delete namespace openclaw-dev-seccomp-",
	} {
		if !strings.Contains(logText, wantLog) {
			t.Errorf("default standalone Up did not invoke in-process Go Codex seccomp preparer (%q missing):\n%s", wantLog, logText)
		}
	}
	assertNoScratchDirs(t, expectedStateDir)
	wantPull := "helm pull " + ReleaseChartRepository + " --version " + chartVersion + " --destination " + expectedChartDir
	if got := strings.Count(logText, wantPull); got != 1 {
		t.Errorf("helm pull count = %d, want 1:\n%s", got, logText)
	}
	if !strings.Contains(logText, "helm show values "+pulledChartArchive) {
		t.Errorf("missing pulled archive helm show values call:\n%s", logText)
	}
	if !strings.Contains(logText, "helm upgrade --install openclaw-enterprise "+pulledChartArchive) {
		t.Errorf("missing pulled archive helm upgrade call:\n%s", logText)
	}
	if strings.Contains(logText, "helm show values oci://") || strings.Contains(logText, "helm upgrade --install openclaw-enterprise oci://") {
		t.Errorf("helm unexpectedly resolved remote oci:// chart after pull:\n%s", logText)
	}
	state, err := readState(expectedStateDir)
	if err != nil {
		t.Fatalf("readState(%s) failed: %v", expectedStateDir, err)
	}
	if state.Repository != "" || state.DeploymentMode != "k3d" {
		t.Fatalf("recorded state = %+v, want empty repository and k3d mode", state)
	}
	if state.BrowserDomain != browserDomain || state.BrowserOrigin != wantOrigin || state.NativeAdminDomain != agentDomain {
		t.Fatalf("recorded browser state = (domain=%q, origin=%q, agentDomain=%q), want (%q, %q, %q)",
			state.BrowserDomain, state.BrowserOrigin, state.NativeAdminDomain, browserDomain, wantOrigin, agentDomain)
	}
	browserCAPEM, err := os.ReadFile(filepath.Join(expectedStateDir, "browser-ca.crt"))
	if err != nil {
		t.Fatal(err)
	}
	browserCA := parseDevelopmentCertificate(t, browserCAPEM)
	if !slices.Equal(browserCA.PermittedDNSDomains, []string{consoleHost, agentDomain}) {
		t.Fatalf("standalone browser CA constraints = %v, want [%s %s]", browserCA.PermittedDNSDomains, consoleHost, agentDomain)
	}
	browserLeafPEM, err := os.ReadFile(filepath.Join(expectedStateDir, "browser-tls.crt"))
	if err != nil {
		t.Fatal(err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(browserCA)
	if _, err := parseDevelopmentCertificate(t, browserLeafPEM).Verify(x509.VerifyOptions{Roots: roots, DNSName: consoleHost}); err != nil {
		t.Fatalf("standalone browser leaf did not verify for %q: %v", consoleHost, err)
	}
	values := readJSONFile(t, filepath.Join(expectedStateDir, "helm-values.json"))
	if auth, _ := values["auth"].(map[string]any); auth["baseUrl"] != wantOrigin {
		t.Fatalf("standalone helm auth.baseUrl = %#v, want %q", auth["baseUrl"], wantOrigin)
	}
	if nativeAdmin, _ := values["agentNativeAdmin"].(map[string]any); nativeAdmin["domain"] != agentDomain {
		t.Fatalf("standalone helm agentNativeAdmin.domain = %#v, want %q", nativeAdmin["domain"], agentDomain)
	}

	// 2. Standalone Check succeeds on recorded standalone state.
	var checkOut, checkErr bytes.Buffer
	if err := Check(context.Background(), Options{Repository: "", Out: &checkOut, Err: &checkErr}); err != nil {
		t.Fatalf("standalone Check failed: %v", err)
	}
	if !strings.Contains(checkOut.String(), "No OpenShell provisioning dependency is configured") {
		t.Fatalf("unexpected Check output: %q", checkOut.String())
	}

	// 3. Standalone Down with default XDG state directory tears down cluster and state dir.
	var downOut, downErr bytes.Buffer
	if err := Down(context.Background(), Options{Repository: "", Out: &downOut, Err: &downErr}); err != nil {
		t.Fatalf("standalone Down failed: %v", err)
	}
	if !strings.Contains(downOut.String(), "Stopped Kubernetes development stack "+cluster+".") {
		t.Fatalf("unexpected Down output: %q", downOut.String())
	}
	if _, err := os.Lstat(expectedStateDir); !os.IsNotExist(err) {
		t.Fatalf("state directory %s still exists after Down", expectedStateDir)
	}
	if _, err := os.Lstat(clusterMarker); !os.IsNotExist(err) {
		t.Fatalf("cluster marker still exists after Down")
	}

	// 4. Re-running standalone Down with no recorded state targets Kubernetes, not Docker Compose.
	err = Down(context.Background(), Options{Repository: "", Out: &bytes.Buffer{}, Err: &bytes.Buffer{}})
	if err == nil || !strings.Contains(err.Error(), "no recorded Kubernetes development state in "+expectedStateDir) {
		t.Fatalf("second standalone Down = %v, want missing Kubernetes state error", err)
	}
}

func TestStandaloneStateParentHardening(t *testing.T) {
	root, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(root, 0o755); err != nil {
		t.Fatal(err)
	}

	writeMinimalStandaloneState := func(t *testing.T, dir string) {
		t.Helper()
		if err := os.MkdirAll(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		state := developmentState{
			Version:           3,
			Repository:        "",
			ComputeDriver:     "kubernetes",
			SandboxDriver:     "none",
			DeploymentMode:    "k3d",
			PlatformNamespace: "oce-system",
			APIPort:           3000,
			ContainerEngine:   "docker",
			Cluster:           "occ-dev-ancestor",
			DockerHost:        "unix:///var/run/docker.sock",
			KeyPath:           filepath.Join(dir, "key.json"),
		}
		data, err := json.Marshal(state)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, ".openclaw-development"), []byte(stateMarker), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, "state.json"), data, 0o600); err != nil {
			t.Fatal(err)
		}
	}

	t.Run("rejects pre-existing non-private openclaw-enterprise parent", func(t *testing.T) {
		for _, mode := range []os.FileMode{0o777, 0o755} {
			xdg := filepath.Join(root, fmt.Sprintf("xdg-%o", mode))
			parent := filepath.Join(xdg, "openclaw-enterprise")
			if err := os.MkdirAll(parent, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(xdg, 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(parent, mode); err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = os.Chmod(parent, 0o700) })
			t.Setenv("XDG_STATE_HOME", xdg)
			if _, err := stateDirectory("", "", false); err == nil {
				t.Errorf("mode %o: stateDirectory accepted non-private parent", mode)
			}
			if err := ensureStandaloneStateParent(parent); err == nil {
				t.Errorf("mode %o: ensureStandaloneStateParent accepted non-private parent", mode)
			}
		}
	})

	t.Run("never traverses symlinked parent during ensureStandaloneStateParent", func(t *testing.T) {
		target := filepath.Join(root, "symlink-target")
		base := filepath.Join(root, "symlink-base")
		for _, d := range []string{target, base} {
			if err := os.Mkdir(d, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := os.Chmod(d, 0o700); err != nil {
				t.Fatal(err)
			}
		}
		link := filepath.Join(base, "state")
		if err := os.Symlink(target, link); err != nil {
			t.Fatal(err)
		}
		nested := filepath.Join(link, "openclaw-enterprise")
		if err := ensureStandaloneStateParent(nested); err == nil || !strings.Contains(err.Error(), "without symlinks") {
			t.Fatalf("ensureStandaloneStateParent(symlink) = %v, want symlink error", err)
		}
		if _, err := os.Lstat(filepath.Join(target, "openclaw-enterprise")); !os.IsNotExist(err) {
			t.Fatal("ensureStandaloneStateParent created directory through symlink")
		}
	})

	t.Run("rejects non-sticky group- and world-writable ancestors on Up, Check, and Down", func(t *testing.T) {
		for _, mode := range []os.FileMode{0o775, 0o770, 0o777} {
			t.Run(fmt.Sprintf("mode-%04o", mode), func(t *testing.T) {
				clearStandaloneDevEnv(t)
				anc := filepath.Join(root, fmt.Sprintf("writable-%04o", mode))
				if err := os.Mkdir(anc, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(anc, mode); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(anc, 0o700) })

				// Up / creation validation paths.
				xdg := filepath.Join(anc, "xdg")
				parent := filepath.Join(xdg, "openclaw-enterprise")
				t.Setenv("XDG_STATE_HOME", xdg)
				if _, err := stateDirectory("", "", false); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("stateDirectory(default, %04o) = %v, want sticky bit error", mode, err)
				}
				if _, err := stateDirectory(filepath.Join(anc, "explicit-dev"), "", false); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("stateDirectory(explicit, %04o) = %v, want sticky bit error", mode, err)
				}
				if err := validateAbsentStateParent(parent); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("validateAbsentStateParent(%04o) = %v, want sticky bit error", mode, err)
				}
				if err := ensureStandaloneStateParent(parent); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("ensureStandaloneStateParent(%04o) = %v, want sticky bit error", mode, err)
				}
				if err := ownedStateDir(anc); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("ownedStateDir(%04o) = %v, want sticky bit error", mode, err)
				}
				if _, err := os.Lstat(xdg); !os.IsNotExist(err) {
					t.Fatalf("ensureStandaloneStateParent created child under %04o ancestor", mode)
				}

				// Reopening recorded standalone state in Check and Down.
				if err := os.Chmod(anc, 0o755); err != nil {
					t.Fatal(err)
				}
				recordedDir := filepath.Join(parent, "dev")
				if err := os.MkdirAll(parent, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(xdg, 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(parent, 0o700); err != nil {
					t.Fatal(err)
				}
				writeMinimalStandaloneState(t, recordedDir)
				if err := os.Chmod(anc, mode); err != nil {
					t.Fatal(err)
				}

				// Default XDG standalone reopen.
				t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", "")
				if err := Check(context.Background(), Options{Repository: ""}); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("standalone Check(default, %04o) = %v, want sticky bit error", mode, err)
				}
				if err := Down(context.Background(), Options{Repository: ""}); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("standalone Down(default, %04o) = %v, want sticky bit error", mode, err)
				}
				// Explicit OCC_DEVELOPMENT_STATE_DIRECTORY standalone reopen.
				t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", recordedDir)
				if err := Check(context.Background(), Options{Repository: ""}); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("standalone Check(explicit, %04o) = %v, want sticky bit error", mode, err)
				}
				if err := Down(context.Background(), Options{Repository: ""}); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("standalone Down(explicit, %04o) = %v, want sticky bit error", mode, err)
				}
				// Checkout invocation targeting recorded standalone state (state.Repository == "").
				checkoutDir := filepath.Join(root, fmt.Sprintf("checkout-%04o", mode))
				if err := os.Mkdir(checkoutDir, 0o755); err != nil {
					t.Fatal(err)
				}
				t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", "kubernetes")
				if err := Check(context.Background(), Options{Repository: checkoutDir}); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("checkout Check(standalone state, %04o) = %v, want sticky bit error", mode, err)
				}
				if err := Down(context.Background(), Options{Repository: checkoutDir}); err == nil || !strings.Contains(err.Error(), "sticky") {
					t.Fatalf("checkout Down(standalone state, %04o) = %v, want sticky bit error", mode, err)
				}
				if _, err := os.Lstat(recordedDir); err != nil {
					t.Fatalf("Down unexpectedly removed state dir under %04o ancestor: %v", mode, err)
				}
			})
		}
	})

	t.Run("accepts user-owned 0755, 0700, and sticky 1777 ancestors on Up, Check, and Down", func(t *testing.T) {
		for _, tc := range []struct {
			name string
			mode os.FileMode
		}{
			{"0755", 0o755},
			{"0700", 0o700},
			{"1777", os.ModeSticky | 0o777},
		} {
			t.Run(tc.name, func(t *testing.T) {
				clearStandaloneDevEnv(t)
				anc := filepath.Join(root, "ok-"+tc.name)
				if err := os.Mkdir(anc, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.Chmod(anc, tc.mode); err != nil {
					t.Fatal(err)
				}
				t.Cleanup(func() { _ = os.Chmod(anc, 0o700) })

				xdg := filepath.Join(anc, "state")
				parent := filepath.Join(xdg, "openclaw-enterprise")
				t.Setenv("XDG_STATE_HOME", xdg)
				if _, err := stateDirectory("", "", false); err != nil {
					t.Fatalf("stateDirectory(%s) failed: %v", tc.name, err)
				}
				if err := validateAbsentStateParent(parent); err != nil {
					t.Fatalf("validateAbsentStateParent(%s) failed: %v", tc.name, err)
				}
				if err := ensureStandaloneStateParent(parent); err != nil {
					t.Fatalf("ensureStandaloneStateParent(%s) failed: %v", tc.name, err)
				}
				if err := privateOwned(parent, true); err != nil {
					t.Fatalf("created parent under %s is not privateOwned: %v", tc.name, err)
				}
				recordedDir := filepath.Join(parent, "dev")
				writeMinimalStandaloneState(t, recordedDir)
				if err := Check(context.Background(), Options{Repository: ""}); err != nil {
					t.Fatalf("standalone Check(%s) failed: %v", tc.name, err)
				}
				fakeProfileCommands(t, map[string]string{
					"k3d":    `"cluster list -o json") echo '[]' ;;`,
					"docker": `"volume ls --filter label=k3d.cluster=occ-dev-ancestor --format {{.Name}}") ;;`,
				})
				if err := Down(context.Background(), Options{Repository: ""}); err != nil {
					t.Fatalf("standalone Down(%s) failed: %v", tc.name, err)
				}
			})
		}
	})

	t.Run("enforces ancestor ownership by current euid or root", func(t *testing.T) {
		euid := uint32(os.Geteuid())
		untrustedUID := uint32(65534)
		if euid == untrustedUID {
			untrustedUID = 65533
		}
		for _, tc := range []struct {
			name    string
			info    os.FileInfo
			wantErr string
		}{
			{"current user 0700", stubAncestorInfo{mode: fs.ModeDir | 0o700, sys: &syscall.Stat_t{Uid: euid}}, ""},
			{"current user 0755", stubAncestorInfo{mode: fs.ModeDir | 0o755, sys: &syscall.Stat_t{Uid: euid}}, ""},
			{"root 0755", stubAncestorInfo{mode: fs.ModeDir | 0o755, sys: &syscall.Stat_t{Uid: 0}}, ""},
			{"root sticky 1777", stubAncestorInfo{mode: fs.ModeDir | fs.ModeSticky | 0o777, sys: &syscall.Stat_t{Uid: 0}}, ""},
			{"root group-writable 0775", stubAncestorInfo{mode: fs.ModeDir | 0o775, sys: &syscall.Stat_t{Uid: 0}}, "sticky"},
			{"untrusted owner 0700", stubAncestorInfo{mode: fs.ModeDir | 0o700, sys: &syscall.Stat_t{Uid: untrustedUID}}, "owned by the current user or root"},
			{"untrusted owner 0755", stubAncestorInfo{mode: fs.ModeDir | 0o755, sys: &syscall.Stat_t{Uid: untrustedUID}}, "owned by the current user or root"},
			{"missing Stat_t", stubAncestorInfo{mode: fs.ModeDir | 0o700, sys: nil}, "owned by the current user or root"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				err := checkStateAncestorMode("/fake/ancestor", tc.info)
				if tc.wantErr == "" && err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				if tc.wantErr != "" && (err == nil || !strings.Contains(err.Error(), tc.wantErr)) {
					t.Fatalf("error = %v, want substring %q", err, tc.wantErr)
				}
			})
		}
	})
}

func TestStandaloneChartRefValidation(t *testing.T) {
	for _, validOCI := range []string{
		"oci://ghcr.io/openclaw/charts/openclaw-enterprise",
		"oci://localhost:5000/openclaw/chart",
		"oci://127.0.0.1:5000/openclaw/chart_1.2-rc",
		"oci://[::1]:5000/openclaw/chart",
		"oci://[::1]/openclaw/chart",
	} {
		t.Run("accept-oci/"+validOCI, func(t *testing.T) {
			clearStandaloneDevEnv(t)
			t.Setenv("OCC_DEVELOPMENT_CHART_REF", validOCI)
			t.Setenv("OCC_DEVELOPMENT_CHART_VERSION", "1.2.3")
			got, err := newRunner(Options{}).resolveDevelopmentChart()
			if err != nil || got.ref != validOCI || got.version != "1.2.3" || !got.remote {
				t.Fatalf("resolveDevelopmentChart(%q) = %+v, %v", validOCI, got, err)
			}
		})
	}

	for _, validLocal := range []string{"/abs/chart.tgz", "/abs/path/to/chart"} {
		t.Run("accept-local/"+validLocal, func(t *testing.T) {
			clearStandaloneDevEnv(t)
			t.Setenv("OCC_DEVELOPMENT_CHART_REF", validLocal)
			got, err := newRunner(Options{}).resolveDevelopmentChart()
			if err != nil || got.ref != validLocal || got.version != "" || !got.remote {
				t.Fatalf("resolveDevelopmentChart(%q) = %+v, %v", validLocal, got, err)
			}
			// Combining a local path with OCC_DEVELOPMENT_CHART_VERSION must fail.
			t.Setenv("OCC_DEVELOPMENT_CHART_VERSION", "1.2.3")
			if _, err := newRunner(Options{}).resolveDevelopmentChart(); err == nil || !strings.Contains(err.Error(), "cannot be combined with a local") {
				t.Fatalf("local chart + version error = %v", err)
			}
		})
	}

	syntheticUser := strings.Join([]string{"fixture", "user"}, "-")
	syntheticToken := strings.Join([]string{"synthetic", "redaction", "value"}, "-")
	httpsCredentialURL := (&url.URL{
		Scheme: "https",
		User:   url.UserPassword(syntheticUser, syntheticToken),
		Host:   "example.com",
		Path:   "/chart.tgz",
	}).String()
	ociCredentialURL := (&url.URL{
		Scheme: "oci",
		User:   url.UserPassword(syntheticUser, syntheticToken),
		Host:   "ghcr.io",
		Path:   "/openclaw/chart",
	}).String()

	for _, invalid := range []string{
		"./chart",
		"../chart",
		"deploy/helm/openclaw-enterprise",
		"openclaw/openclaw-enterprise",
		"/abs/../escape",
		"/abs/./chart",
		"/abs/chart/",
		"/abs//chart",
		"-/abs/chart",
		"--evil",
		"http://example.com/chart.tgz",
		httpsCredentialURL,
		"OCI://ghcr.io/openclaw/chart",
		"oci://",
		"oci://ghcr.io",
		"oci://ghcr.io/",
		ociCredentialURL,
		"oci://ghcr.io/openclaw/chart?foo=bar",
		"oci://ghcr.io/openclaw/chart?",
		"oci://ghcr.io/openclaw/chart#frag",
		"oci://ghcr.io/openclaw/chart#",
		`oci://ghcr.io/openclaw\chart`,
		"oci://ghcr.io/openclaw/../evil",
		"oci://ghcr.io/openclaw/./chart",
		"oci://ghcr.io/openclaw//chart",
		"oci://ghcr.io/openclaw/chart/",
		"oci://ghcr.io/OpenClaw/chart",
		"oci://ghcr.io/openclaw/chart:1.2.3",
		"oci://ghcr.io:0/openclaw/chart",
		"oci://ghcr.io:080/openclaw/chart",
		"oci://ghcr.io:+443/openclaw/chart",
		"oci://ghcr.io:70000/openclaw/chart",
		"oci://999.999.999.999/openclaw/chart",
		"oci://ghcr.io/openclaw/chart\x1b[31m",
	} {
		label := strings.ReplaceAll(strings.ReplaceAll(invalid, syntheticToken, "<redacted>"), syntheticUser, "<user>")
		t.Run("reject/"+label, func(t *testing.T) {
			clearStandaloneDevEnv(t)
			t.Setenv("OCC_DEVELOPMENT_CHART_REF", invalid)
			_, err := newRunner(Options{}).resolveDevelopmentChart()
			if err == nil || !strings.Contains(err.Error(), "invalid OCC_DEVELOPMENT_CHART_REF") {
				t.Fatalf("resolveDevelopmentChart(%q) error = %v, want invalid OCC_DEVELOPMENT_CHART_REF", label, err)
			}
			if strings.Contains(err.Error(), syntheticToken) || strings.Contains(err.Error(), syntheticUser) {
				t.Fatalf("resolveDevelopmentChart(%q) leaked credentials in error: %v", label, err)
			}
		})
	}
}

func TestStandaloneDefenseInDepthHelpers(t *testing.T) {
	digest := "@sha256:" + strings.Repeat("a", 64)
	for _, bad := range []string{
		"ghcr.io/openclaw/ctrl\x1b[31m" + digest,
		"ghcr.io/openclaw/ctrl\x00" + digest,
		"ghcr.io/openclaw/ctrl\v" + digest,
		"ghcr.io/openclaw/ctrl\f" + digest,
		"ghcr.io/openclaw/ctrl\u00a0" + digest,
		"-ghcr.io/openclaw/ctrl" + digest,
	} {
		if validPinnedDevelopmentImage(bad) {
			t.Errorf("validPinnedDevelopmentImage(%q) = true, want false", bad)
		}
	}

	kcLine := developmentNextStepsLine("https://console.occ-dev-x.oce.localhost:8443/console/", "/tmp/state", true, developmentSignInKeycloak)
	if strings.Contains(kcLine, "initial-admin-password") || strings.Contains(kcLine, developmentAdministratorEmail) || !strings.Contains(kcLine, "Keycloak") {
		t.Fatalf("keycloak Next steps line = %q", kcLine)
	}
	localLine := developmentNextStepsLine("https://console.occ-dev-x.oce.localhost:8443/console/", "/tmp/state", true, "")
	if !strings.Contains(localLine, "initial-admin-password") || !strings.Contains(localLine, "browser-ca.crt") {
		t.Fatalf("local Next steps line = %q", localLine)
	}

	t.Run("ensureStandaloneDevelopmentImage skips pull message when context is canceled", func(t *testing.T) {
		commands := fakeProfileCommands(t, map[string]string{"docker": `"image inspect "*) exit 1 ;;`})
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		var out bytes.Buffer
		r := newRunner(Options{Out: &out})
		r.engine = "docker"
		err := r.ensureStandaloneDevelopmentImage(ctx, "controller", testControllerRepository+digest)
		if err == nil {
			t.Fatal("expected context canceled error")
		}
		if strings.Contains(out.String(), "Pulling") {
			t.Fatalf("printed Pulling on canceled context: %q", out.String())
		}
		for _, line := range commands() {
			if strings.HasPrefix(line, "docker pull") {
				t.Fatalf("invoked docker pull on canceled context: %s", line)
			}
		}
	})
}

func TestStandaloneCodexVerificationAndSeccompPreparer(t *testing.T) {
	t.Run("resolveCodexVerificationMode defaults to workspace-write and enforces sandbox driver", func(t *testing.T) {
		for _, tc := range []struct {
			name          string
			rawMode       string
			sandboxDriver string
			wantMode      string
			wantErr       string
		}{
			{name: "unset with sandbox none", rawMode: "", sandboxDriver: "none", wantMode: "workspace-write"},
			{name: "unset with sandbox openshell", rawMode: "", sandboxDriver: "openshell", wantMode: "workspace-write"},
			{name: "explicit workspace-write with sandbox none", rawMode: "workspace-write", sandboxDriver: "none", wantMode: "workspace-write"},
			{name: "explicit workspace-write with sandbox openshell", rawMode: "workspace-write", sandboxDriver: "openshell", wantMode: "workspace-write"},
			{name: "explicit danger-full-access with sandbox none", rawMode: "danger-full-access", sandboxDriver: "none", wantMode: "danger-full-access"},
			{name: "explicit danger-full-access refused with openshell", rawMode: "danger-full-access", sandboxDriver: "openshell", wantErr: "requires Sandbox Driver none"},
			{name: "invalid mode refused", rawMode: "other", sandboxDriver: "none", wantErr: "invalid OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE"},
		} {
			t.Run(tc.name, func(t *testing.T) {
				env := map[string]string{}
				if tc.rawMode != "" {
					env["OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE"] = tc.rawMode
				}
				got, err := resolveCodexVerificationMode(env, tc.sandboxDriver)
				if tc.wantErr != "" {
					if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
						t.Fatalf("resolveCodexVerificationMode(%q, %q) = %q, %v; want error containing %q", tc.rawMode, tc.sandboxDriver, got, err, tc.wantErr)
					}
					return
				}
				if err != nil || got != tc.wantMode {
					t.Fatalf("resolveCodexVerificationMode(%q, %q) = %q, %v; want %q, nil", tc.rawMode, tc.sandboxDriver, got, err, tc.wantMode)
				}
			})
		}
	})

	for _, tc := range []struct {
		name string
		mode string
	}{
		{name: "default unset mode runs Go seccomp preparer standalone", mode: ""},
		{name: "explicit workspace-write runs Go seccomp preparer standalone", mode: "workspace-write"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			clearStandaloneDevEnv(t)
			stateDir, _ := setupCodexSeccompState(t, map[string]any{"repository": ""})
			cmdLog := filepath.Join(t.TempDir(), "kubectl.log")
			tools := t.TempDir()
			kubectlScript := fmt.Sprintf(`#!/bin/sh
printf '%%s\n' "$*" >> %s
case "$*" in
"--kubeconfig "*" --context k3d-%s --request-timeout %s get nodes -o json")
	echo '{"items":[{"metadata":{"name":"%s"}}]}' ;;
"--kubeconfig "*" --context k3d-%s --request-timeout %s create namespace openclaw-dev-seccomp-"*) ;;
"--kubeconfig "*" --context k3d-%s --request-timeout %s apply -f "*) ;;
"--kubeconfig "*" --context k3d-%s --request-timeout %s get pod "*" --namespace openclaw-dev-seccomp-"*" -o json")
	printf '%%s\n' %s ;;
"--kubeconfig "*" --context k3d-%s --request-timeout %s exec "*" --namespace openclaw-dev-seccomp-"*)
	nonce=""
	for arg in "$@"; do nonce="$arg"; done
	printf 'OCE_SANDBOX_PROBE_V1:%%s:START\nOCE_SANDBOX_PROBE_V1:%%s:ENTERED\nOCE_SANDBOX_PROBE_V1:%%s:END:DONE:0\n' "$nonce" "$nonce" "$nonce" >&2 ;;
"--kubeconfig "*" --context k3d-%s --request-timeout %s delete namespace openclaw-dev-seccomp-"*) ;;
*) echo "unexpected kubectl: $*" >&2; exit 97 ;;
esac
`, shellQuote(cmdLog),
				testCodexCluster, kubectlSeccompReqTimeout, testCodexNode,
				testCodexCluster, kubectlSeccompReqTimeout,
				testCodexCluster, kubectlSeccompReqTimeout,
				testCodexCluster, kubectlSeccompReqTimeout, shellQuote(makeProbePodJSON("codex-probe", testCodexContainerID)),
				testCodexCluster, kubectlSeccompReqTimeout,
				testCodexCluster, kubectlSeccompReqTimeout)
			if err := os.WriteFile(filepath.Join(tools, "kubectl"), []byte(kubectlScript), 0o700); err != nil {
				t.Fatal(err)
			}
			t.Setenv("PATH", tools)
			t.Setenv("DOCKER_HOST", testCodexDockerHost)
			if tc.mode != "" {
				t.Setenv("OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE", tc.mode)
			}

			var out, errOut bytes.Buffer
			r := newRunner(Options{Repository: "", Out: &out, Err: &errOut})
			profile, err := r.prepareDevelopmentCodexSandbox(t.Context(), &developmentState{directory: stateDir}, testCodexImage, 5)
			if err != nil {
				t.Fatalf("prepareDevelopmentCodexSandbox failed: %v\nstdout: %s\nstderr: %s", err, out.String(), errOut.String())
			}
			if profile != "" {
				t.Fatalf("profile = %q, want empty (RuntimeDefault)", profile)
			}
			if !strings.Contains(out.String(), "Verifying the dedicated Codex sandbox on the owned k3d node...") {
				t.Fatalf("stdout missing verification notice: %q", out.String())
			}
			logged, err := os.ReadFile(cmdLog)
			if err != nil {
				t.Fatalf("read kubectl log: %v", err)
			}
			for _, want := range []string{"create namespace openclaw-dev-seccomp-", "codex-sandbox-probe", "delete namespace openclaw-dev-seccomp-"} {
				if !strings.Contains(string(logged), want) {
					t.Fatalf("kubectl log missing %q:\n%s", want, logged)
				}
			}
			assertNoScratchDirs(t, stateDir)
		})
	}

	t.Run("standalone preparer rejects checkout-owned state directory", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		stateDir, _ := setupCodexSeccompState(t, nil)
		t.Setenv("PATH", t.TempDir())
		t.Setenv("DOCKER_HOST", testCodexDockerHost)
		var out, errOut bytes.Buffer
		r := newRunner(Options{Repository: "", Out: &out, Err: &errOut})
		if _, err := r.prepareDevelopmentCodexSandbox(t.Context(), &developmentState{directory: stateDir}, testCodexImage, 5); err == nil || !strings.Contains(err.Error(), "Invalid or mismatched Kubernetes development ownership state") {
			t.Fatalf("prepareDevelopmentCodexSandbox(standalone on checkout state) = %v, want ownership mismatch", err)
		}
	})

	t.Run("explicit danger-full-access skips Go seccomp preparer standalone", func(t *testing.T) {
		clearStandaloneDevEnv(t)
		stateDir, _ := setupCodexSeccompState(t, map[string]any{"repository": ""})
		t.Setenv("PATH", t.TempDir())
		t.Setenv("DOCKER_HOST", testCodexDockerHost)
		t.Setenv("OCC_DEVELOPMENT_CODEX_VERIFICATION_MODE", "danger-full-access")

		var out, errOut bytes.Buffer
		r := newRunner(Options{Repository: "", Out: &out, Err: &errOut})
		profile, err := r.prepareDevelopmentCodexSandbox(t.Context(), &developmentState{directory: stateDir}, testCodexImage, 5)
		if err != nil {
			t.Fatalf("prepareDevelopmentCodexSandbox(danger-full-access) failed: %v", err)
		}
		if profile != "" {
			t.Fatalf("profile = %q, want empty", profile)
		}
		if !strings.Contains(out.String(), "Workspace-write sandbox proof is not applicable and was not performed: danger-full-access was explicitly selected.") {
			t.Fatalf("missing danger-full-access notice: %q", out.String())
		}
	})
}
