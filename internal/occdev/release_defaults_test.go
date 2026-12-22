package occdev

import (
	"strings"
	"testing"
)

func setReleaseDefaults(t *testing.T, controller, runtime, chartVersion string) {
	t.Helper()
	prevController := ReleaseControllerImage
	prevRuntime := ReleaseRuntimeImage
	prevChartVersion := ReleaseChartVersion
	ReleaseControllerImage = controller
	ReleaseRuntimeImage = runtime
	ReleaseChartVersion = chartVersion
	t.Cleanup(func() {
		ReleaseControllerImage = prevController
		ReleaseRuntimeImage = prevRuntime
		ReleaseChartVersion = prevChartVersion
	})
}

func TestReleaseDefaultsEmptyInDevBuild(t *testing.T) {
	if controller, runtime, ok := ReleaseImages(); ok || controller != "" || runtime != "" {
		t.Fatalf("ReleaseImages() = (%q, %q, %v), want empty false", controller, runtime, ok)
	}
	if repo, version, ok := ReleaseChartRef(); ok || repo != "" || version != "" {
		t.Fatalf("ReleaseChartRef() = (%q, %q, %v), want empty false", repo, version, ok)
	}
}

func TestReleaseImages(t *testing.T) {
	const controllerRepository = "ghcr.io/openclaw/release-lab/controller"
	const runtimeRepository = "ghcr.io/openclaw/runtime.test_v2"
	validDigestA := "sha256:" + strings.Repeat("a", 64)
	validDigestB := "sha256:" + strings.Repeat("0123456789abcdef", 4)
	validController := controllerRepository + "@" + validDigestA
	validRuntime := runtimeRepository + "@" + validDigestB

	cases := []struct {
		name       string
		controller string
		runtime    string
		wantOK     bool
	}{
		{
			name:   "both empty",
			wantOK: false,
		},
		{
			name:       "valid GHCR release refs",
			controller: validController,
			runtime:    validRuntime,
			wantOK:     true,
		},
		{
			name:       "valid registry with port",
			controller: "localhost:5000/openclaw/openclaw-enterprise-controller@" + validDigestA,
			runtime:    "registry.example.internal:8443/team/runtime@" + validDigestB,
			wantOK:     true,
		},
		{
			name:       "partial controller only",
			controller: validController,
			runtime:    "",
			wantOK:     false,
		},
		{
			name:       "partial runtime only",
			controller: "",
			runtime:    validRuntime,
			wantOK:     false,
		},
		{
			name:       "missing digest",
			controller: controllerRepository,
			runtime:    validRuntime,
			wantOK:     false,
		},
		{
			name:       "tag instead of digest",
			controller: controllerRepository + ":0.1.0",
			runtime:    validRuntime,
			wantOK:     false,
		},
		{
			name:       "tag and digest rejected",
			controller: controllerRepository + ":0.1.0@" + validDigestA,
			runtime:    validRuntime,
			wantOK:     false,
		},
		{
			name:       "scheme prefix rejected",
			controller: "oci://" + validController,
			runtime:    validRuntime,
			wantOK:     false,
		},
		{
			name:       "bare digest without repo rejected",
			controller: "@" + validDigestA,
			runtime:    validRuntime,
			wantOK:     false,
		},
		{
			name:       "uppercase hex rejected",
			controller: controllerRepository + "@sha256:" + strings.Repeat("A", 64),
			runtime:    validRuntime,
			wantOK:     false,
		},
		{
			name:       "short digest rejected",
			controller: validController,
			runtime:    runtimeRepository + "@sha256:" + strings.Repeat("b", 63),
			wantOK:     false,
		},
		{
			name:       "long digest rejected",
			controller: validController,
			runtime:    runtimeRepository + "@sha256:" + strings.Repeat("b", 65),
			wantOK:     false,
		},
		{
			name:       "wrong digest algorithm rejected",
			controller: validController,
			runtime:    runtimeRepository + "@sha512:" + strings.Repeat("b", 64),
			wantOK:     false,
		},
		{
			name:       "uppercase repo rejected",
			controller: "ghcr.io/OpenClaw/openclaw-enterprise-controller@" + validDigestA,
			runtime:    validRuntime,
			wantOK:     false,
		},
		{
			name:       "trailing newline rejected",
			controller: validController,
			runtime:    validRuntime + "\n",
			wantOK:     false,
		},
		{
			name:       "extra at-sign rejected",
			controller: validController + "@extra",
			runtime:    validRuntime,
			wantOK:     false,
		},
		{
			name:       "overlong repo rejected",
			controller: "ghcr.io/openclaw/" + strings.Repeat("a", 250) + "@" + validDigestA,
			runtime:    validRuntime,
			wantOK:     false,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			setReleaseDefaults(t, tc.controller, tc.runtime, "")
			controller, runtime, ok := ReleaseImages()
			if ok != tc.wantOK {
				t.Fatalf("ReleaseImages() ok = %v, want %v (controller=%q, runtime=%q)", ok, tc.wantOK, controller, runtime)
			}
			if tc.wantOK {
				if controller != tc.controller || runtime != tc.runtime {
					t.Fatalf("ReleaseImages() = (%q, %q), want (%q, %q)", controller, runtime, tc.controller, tc.runtime)
				}
			} else if controller != "" || runtime != "" {
				t.Fatalf("ReleaseImages() returned non-empty values on ok=false: (%q, %q)", controller, runtime)
			}
		})
	}
}

func TestReleaseChartRef(t *testing.T) {
	cases := []struct {
		name    string
		version string
		wantOK  bool
	}{
		{name: "empty", version: "", wantOK: false},
		{name: "zero semver", version: "0.0.0", wantOK: true},
		{name: "standard semver", version: "0.1.0", wantOK: true},
		{name: "multi-digit semver", version: "12.34.567", wantOK: true},
		{name: "leading v rejected", version: "v0.1.0", wantOK: false},
		{name: "leading zero major rejected", version: "01.2.3", wantOK: false},
		{name: "leading zero minor rejected", version: "1.02.3", wantOK: false},
		{name: "leading zero patch rejected", version: "1.2.03", wantOK: false},
		{name: "two segments rejected", version: "0.1", wantOK: false},
		{name: "four segments rejected", version: "0.1.0.1", wantOK: false},
		{name: "prerelease rejected", version: "0.1.0-rc.1", wantOK: false},
		{name: "build metadata rejected", version: "0.1.0+build.1", wantOK: false},
		{name: "trailing newline rejected", version: "0.1.0\n", wantOK: false},
		{name: "whitespace rejected", version: " 0.1.0 ", wantOK: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			setReleaseDefaults(t, "", "", tc.version)
			repo, version, ok := ReleaseChartRef()
			if ok != tc.wantOK {
				t.Fatalf("ReleaseChartRef() ok = %v, want %v (repo=%q, version=%q)", ok, tc.wantOK, repo, version)
			}
			if tc.wantOK {
				if repo != ReleaseChartRepository || version != tc.version {
					t.Fatalf("ReleaseChartRef() = (%q, %q), want (%q, %q)", repo, version, ReleaseChartRepository, tc.version)
				}
			} else if repo != "" || version != "" {
				t.Fatalf("ReleaseChartRef() returned non-empty values on ok=false: (%q, %q)", repo, version)
			}
		})
	}
}
