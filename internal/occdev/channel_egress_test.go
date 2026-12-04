//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

type fakeChannelEgressConfig struct {
	NodesJSON            string   `json:"nodesJSON"`
	NodesExit            int      `json:"nodesExit"`
	ServiceCIDRsJSON     string   `json:"serviceCIDRsJSON"`
	ServiceCIDRsExit     int      `json:"serviceCIDRsExit"`
	DeploymentImage      string   `json:"deploymentImage"`
	ConfigMapYAML        string   `json:"configMapYAML"`
	OmitConfigMapKey     bool     `json:"omitConfigMapKey"`
	MissingGatewayClass  bool     `json:"missingGatewayClass"`
	ControllerName       string   `json:"controllerName"`
	NamespaceUID         string   `json:"namespaceUID"`
	PolicyUID            string   `json:"policyUID"`
	PodNames             []string `json:"podNames"`
	PortForwardExit      bool     `json:"portForwardExit"`
	ProbeStatus          int      `json:"probeStatus"`
	ProbeBody            string   `json:"probeBody"`
	ProbeRedirect        bool     `json:"probeRedirect"`
	ProbeTransientMisses int      `json:"probeTransientMisses"`
	FailPodsDeleteWait   bool     `json:"failPodsDeleteWait"`
	FailPolicyDelete     bool     `json:"failPolicyDelete"`
	FailDeploymentGet    bool     `json:"failDeploymentGet"`
	FailStderrSecret     string   `json:"failStderrSecret"`
	FailStdoutSecret     string   `json:"failStdoutSecret"`
	CancelMarkerFile     string   `json:"cancelMarkerFile"`
}

type fakeChannelEgressCall struct {
	Args       []string `json:"args"`
	Stdin      string   `json:"stdin,omitempty"`
	DeleteBody string   `json:"deleteBody,omitempty"`
}

func defaultFakeChannelEgressConfig() fakeChannelEgressConfig {
	return fakeChannelEgressConfig{
		NodesJSON:        `{"items":[{"spec":{"podCIDRs":["10.42.0.0/24"]},"status":{"addresses":[{"type":"InternalIP","address":"172.30.42.3"}]}}]}`,
		ServiceCIDRsJSON: `{"items":[{"spec":{"cidrs":["10.43.0.0/16"]}}]}`,
		DeploymentImage:  "envoyproxy/gateway:" + channelEgressEnvoyVersion,
		ConfigMapYAML:    "extensionApis:\n  enableEnvoyPatchPolicy: true\n",
		ControllerName:   channelEgressControllerName,
		NamespaceUID:     "ns-uid-1111",
		PolicyUID:        "np-uid-2222",
		PodNames:         []string{"envoy-probe-0"},
	}
}

func channelEgressFakeKubectlCase(t *testing.T, cfg fakeChannelEgressConfig) (string, func() []fakeChannelEgressCall, string) {
	t.Helper()
	dir := t.TempDir()
	data, err := json.Marshal(cfg)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "config.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
	testBinary, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	shellCase := fmt.Sprintf(`"--kubeconfig "*)
  OCC_TEST_CHANNEL_EGRESS_HELPER=1 OCC_TEST_CHANNEL_EGRESS_STATE=%s exec %s -test.run='^TestChannelEgressFakeKubectlHelper$' -- "$@" ;;`,
		shellQuote(dir), shellQuote(testBinary))
	readCalls := func() []fakeChannelEgressCall {
		t.Helper()
		file, err := os.Open(filepath.Join(dir, "calls.jsonl"))
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		var calls []fakeChannelEgressCall
		scanner := bufio.NewScanner(file)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for scanner.Scan() {
			var entry fakeChannelEgressCall
			if err := json.Unmarshal(scanner.Bytes(), &entry); err != nil {
				t.Fatal(err)
			}
			calls = append(calls, entry)
		}
		if err := scanner.Err(); err != nil {
			t.Fatal(err)
		}
		return calls
	}
	return shellCase, readCalls, dir
}

func installFakeChannelEgressKubectl(t *testing.T, cfg fakeChannelEgressConfig) (func() []fakeChannelEgressCall, string) {
	t.Helper()
	shellCase, readCalls, dir := channelEgressFakeKubectlCase(t, cfg)
	t.Setenv("PATH", t.TempDir())
	fakeProfileCommands(t, map[string]string{
		"kubectl": shellCase,
	})
	return readCalls, dir
}

// TestChannelEgressFakeKubectlHelper runs only when re-executed by fake kubectl scripts.
func TestChannelEgressFakeKubectlHelper(t *testing.T) {
	if os.Getenv("OCC_TEST_CHANNEL_EGRESS_HELPER") != "1" {
		return
	}
	os.Exit(runFakeChannelEgressKubectl())
}

func runFakeChannelEgressKubectl() int {
	stateDir := os.Getenv("OCC_TEST_CHANNEL_EGRESS_STATE")
	cfgData, err := os.ReadFile(filepath.Join(stateDir, "config.json"))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 91
	}
	var cfg fakeChannelEgressConfig
	if err := json.Unmarshal(cfgData, &cfg); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 92
	}
	sep := slices.Index(os.Args, "--")
	if sep < 0 {
		fmt.Fprintln(os.Stderr, "missing -- separator")
		return 93
	}
	args := os.Args[sep+1:]
	var stdinBytes []byte
	if slices.Contains(args, "-") {
		stdinBytes, _ = io.ReadAll(os.Stdin)
	}
	var deleteBody string
	if slices.Contains(args, "delete") && slices.Contains(args, "--raw") {
		if idx := slices.Index(args, "-f"); idx >= 0 && idx+1 < len(args) {
			if body, readErr := os.ReadFile(args[idx+1]); readErr == nil {
				deleteBody = string(body)
			}
		}
	}
	if err := appendFakeKubectlCall(stateDir, fakeChannelEgressCall{
		Args:       args,
		Stdin:      string(stdinBytes),
		DeleteBody: deleteBody,
	}); err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 94
	}

	// Strip leading global flags: --kubeconfig <path> --context <ctx> --request-timeout=30s
	rest := args
	for len(rest) > 0 {
		switch {
		case rest[0] == "--kubeconfig" || rest[0] == "--context":
			if len(rest) < 2 {
				return 95
			}
			rest = rest[2:]
		case strings.HasPrefix(rest[0], "--request-timeout="):
			rest = rest[1:]
		default:
			goto parsed
		}
	}
parsed:
	if len(rest) >= 2 && rest[0] == "-n" {
		rest = rest[2:]
	}
	if len(rest) == 0 {
		return 96
	}
	switch rest[0] {
	case "get":
		if len(rest) < 2 {
			return 96
		}
		switch rest[1] {
		case "nodes":
			if cfg.NodesExit != 0 {
				return cfg.NodesExit
			}
			fmt.Print(cfg.NodesJSON)
			return 0
		case "servicecidrs":
			if cfg.ServiceCIDRsExit != 0 {
				return cfg.ServiceCIDRsExit
			}
			fmt.Print(cfg.ServiceCIDRsJSON)
			return 0
		case "namespace":
			fmt.Print(`{"metadata":{"name":"envoy-gateway-system"}}`)
			return 0
		case "deployment":
			if cfg.FailDeploymentGet {
				if cfg.FailStdoutSecret != "" {
					fmt.Fprint(os.Stdout, cfg.FailStdoutSecret)
				}
				if cfg.FailStderrSecret != "" {
					fmt.Fprint(os.Stderr, cfg.FailStderrSecret)
				}
				return 1
			}
			payload, _ := json.Marshal(map[string]any{
				"spec": map[string]any{
					"template": map[string]any{
						"spec": map[string]any{
							"containers": []any{map[string]string{"image": cfg.DeploymentImage}},
						},
					},
				},
			})
			os.Stdout.Write(payload)
			return 0
		case "configmap":
			data := map[string]string{}
			if !cfg.OmitConfigMapKey {
				data["envoy-gateway.yaml"] = cfg.ConfigMapYAML
			}
			payload, _ := json.Marshal(map[string]any{"data": data})
			os.Stdout.Write(payload)
			return 0
		case "gatewayclass":
			if cfg.MissingGatewayClass {
				return 0
			}
			payload, _ := json.Marshal(map[string]any{
				"spec": map[string]string{"controllerName": cfg.ControllerName},
			})
			os.Stdout.Write(payload)
			return 0
		case "pods":
			items := make([]any, 0, len(cfg.PodNames))
			for _, name := range cfg.PodNames {
				items = append(items, map[string]any{"metadata": map[string]string{"name": name}})
			}
			payload, _ := json.Marshal(map[string]any{"items": items})
			os.Stdout.Write(payload)
			return 0
		}
	case "wait":
		if len(rest) >= 2 && rest[1] == "pods" && slices.Contains(rest, "--for=delete") && cfg.FailPodsDeleteWait {
			return 1
		}
		return 0
	case "rollout":
		return 0
	case "create":
		if len(rest) >= 3 && rest[1] == "namespace" {
			payload, _ := json.Marshal(map[string]any{"metadata": map[string]string{"uid": cfg.NamespaceUID}})
			os.Stdout.Write(payload)
			return 0
		}
		if slices.Contains(rest, "-o") && slices.Contains(rest, "json") {
			payload, _ := json.Marshal(map[string]any{"metadata": map[string]string{"uid": cfg.PolicyUID}})
			os.Stdout.Write(payload)
			return 0
		}
		if marker := extractProbeMarker(stdinBytes); marker != "" {
			_ = os.WriteFile(filepath.Join(stateDir, "marker.txt"), []byte(marker), 0o600)
		}
		return 0
	case "delete":
		if slices.Contains(rest, "--raw") && len(rest) >= 3 && strings.Contains(rest[2], "/networkpolicies/") && cfg.FailPolicyDelete {
			return 1
		}
		return 0
	case "port-forward":
		if cfg.PortForwardExit {
			return 1
		}
		if len(rest) < 3 {
			return 96
		}
		localPort, _, ok := strings.Cut(rest[2], ":")
		if !ok {
			return 96
		}
		markerBytes, _ := os.ReadFile(filepath.Join(stateDir, "marker.txt"))
		marker := string(markerBytes)
		ln, err := net.Listen("tcp", "127.0.0.1:"+localPort)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			return 98
		}
		defer ln.Close()
		_ = os.WriteFile(filepath.Join(stateDir, "pf.pid"), []byte(strconv.Itoa(os.Getpid())), 0o600)
		attempts := 0
		server := &http.Server{
			Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				attempts++
				if cfg.CancelMarkerFile != "" {
					_ = os.WriteFile(cfg.CancelMarkerFile, []byte("hit"), 0o600)
				}
				if cfg.ProbeRedirect {
					if r.URL.Path == "/" {
						http.Redirect(w, r, "/target", http.StatusFound)
						return
					}
					w.WriteHeader(http.StatusOK)
					_, _ = w.Write([]byte(marker))
					return
				}
				if attempts <= cfg.ProbeTransientMisses {
					w.WriteHeader(http.StatusNotFound)
					return
				}
				status := cfg.ProbeStatus
				if status == 0 {
					status = http.StatusOK
				}
				w.WriteHeader(status)
				if cfg.ProbeBody != "" {
					_, _ = w.Write([]byte(cfg.ProbeBody))
					return
				}
				_, _ = w.Write([]byte(marker))
			}),
		}
		_ = server.Serve(ln)
		return 0
	}
	fmt.Fprintf(os.Stderr, "unexpected kubectl args: %v\n", args)
	return 97
}

func appendFakeKubectlCall(stateDir string, call fakeChannelEgressCall) error {
	line, err := json.Marshal(call)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(filepath.Join(stateDir, "calls.jsonl"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = file.Write(append(line, '\n'))
	return err
}

func extractProbeMarker(listJSON []byte) string {
	var list struct {
		Items []struct {
			Kind string `json:"kind"`
			Spec struct {
				JSONPatches []struct {
					Operation struct {
						Value struct {
							Filters []struct {
								TypedConfig struct {
									RouteConfig struct {
										VirtualHosts []struct {
											Routes []struct {
												DirectResponse struct {
													Body struct {
														InlineString string `json:"inline_string"`
													} `json:"body"`
												} `json:"direct_response"`
											} `json:"routes"`
										} `json:"virtual_hosts"`
									} `json:"route_config"`
								} `json:"typed_config"`
							} `json:"filters"`
						} `json:"value"`
					} `json:"operation"`
				} `json:"jsonPatches"`
			} `json:"spec"`
		} `json:"items"`
	}
	if err := json.Unmarshal(listJSON, &list); err != nil {
		return ""
	}
	for _, item := range list.Items {
		if item.Kind != "EnvoyPatchPolicy" {
			continue
		}
		for _, patch := range item.Spec.JSONPatches {
			for _, filter := range patch.Operation.Value.Filters {
				for _, host := range filter.TypedConfig.RouteConfig.VirtualHosts {
					for _, route := range host.Routes {
						if route.DirectResponse.Body.InlineString != "" {
							return route.DirectResponse.Body.InlineString
						}
					}
				}
			}
		}
	}
	return ""
}

func channelEgressTestState(t *testing.T) *developmentState {
	t.Helper()
	dir := t.TempDir()
	return &developmentState{
		Cluster:           "occ-dev-egress",
		PlatformNamespace: "oce-system",
		directory:         dir,
	}
}

func validChannelEgressValues() map[string]any {
	return map[string]any{
		"channelEgress": map[string]any{
			"enabled":       true,
			"excludedCidrs": []string{"10.42.0.0/24", "10.43.0.0/16", "172.30.42.3/32"},
		},
	}
}

func TestVerifyDevelopmentChannelEgressDisabledSkipsKubectl(t *testing.T) {
	readCalls, _ := installFakeChannelEgressKubectl(t, defaultFakeChannelEgressConfig())
	var out, errBuf bytes.Buffer
	r := newRunner(Options{Repository: t.TempDir(), Out: &out, Err: &errBuf})
	values := map[string]any{"channelEgress": map[string]any{"enabled": false}}
	if err := r.verifyDevelopmentChannelEgress(context.Background(), channelEgressTestState(t), "oce-system", values, 5*time.Second); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if calls := readCalls(); len(calls) != 0 {
		t.Fatalf("expected zero kubectl calls when disabled, got %d", len(calls))
	}
	if !strings.Contains(out.String(), "Channels disabled") {
		t.Fatalf("expected disabled message on stdout, got %q", out.String())
	}
}

func TestVerifyDevelopmentChannelEgressValidationErrors(t *testing.T) {
	for _, tc := range []struct {
		name   string
		values map[string]any
		want   string
	}{
		{name: "nil values", values: nil, want: "use explicit rendered channel settings"},
		{name: "missing channelEgress", values: map[string]any{}, want: "use explicit rendered channel settings"},
		{name: "non-map channelEgress", values: map[string]any{"channelEgress": "yes"}, want: "use explicit rendered channel settings"},
		{name: "missing enabled", values: map[string]any{"channelEgress": map[string]any{"excludedCidrs": []string{"10.42.0.0/16"}}}, want: "use explicit rendered channel settings"},
		{name: "string enabled", values: map[string]any{"channelEgress": map[string]any{"enabled": "true", "excludedCidrs": []string{"10.42.0.0/16"}}}, want: "use explicit rendered channel settings"},
		{name: "missing excludedCidrs", values: map[string]any{"channelEgress": map[string]any{"enabled": true}}, want: "supply explicit complete Pod, Service and node exclusions"},
		{name: "empty []string excludedCidrs", values: map[string]any{"channelEgress": map[string]any{"enabled": true, "excludedCidrs": []string{}}}, want: "supply explicit complete Pod, Service and node exclusions"},
		{name: "empty []any excludedCidrs", values: map[string]any{"channelEgress": map[string]any{"enabled": true, "excludedCidrs": []any{}}}, want: "supply explicit complete Pod, Service and node exclusions"},
		{name: "non-string excludedCidrs entry", values: map[string]any{"channelEgress": map[string]any{"enabled": true, "excludedCidrs": []any{123}}}, want: "supply explicit complete Pod, Service and node exclusions"},
		{name: "non-canonical CIDR", values: map[string]any{"channelEgress": map[string]any{"enabled": true, "excludedCidrs": []string{"10.42.0.1/24"}}}, want: "canonical CIDR"},
		{name: "bare IP exclusion", values: map[string]any{"channelEgress": map[string]any{"enabled": true, "excludedCidrs": []string{"10.42.0.1"}}}, want: "canonical CIDR"},
		{name: "invalid envoyNamespace", values: map[string]any{"channelEgress": map[string]any{"enabled": true, "envoyNamespace": "../escape", "excludedCidrs": []string{"10.42.0.0/16"}}}, want: "use explicit rendered channel settings"},
		{name: "empty envoyNamespace", values: map[string]any{"channelEgress": map[string]any{"enabled": true, "envoyNamespace": "", "excludedCidrs": []string{"10.42.0.0/16"}}}, want: "use explicit rendered channel settings"},
		{name: "invalid gatewayClassName", values: map[string]any{"channelEgress": map[string]any{"enabled": true, "gatewayClassName": "-flag", "excludedCidrs": []string{"10.42.0.0/16"}}}, want: "use explicit rendered channel settings"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			readCalls, _ := installFakeChannelEgressKubectl(t, defaultFakeChannelEgressConfig())
			r := newRunner(Options{Repository: t.TempDir()})
			err := r.verifyDevelopmentChannelEgress(context.Background(), channelEgressTestState(t), "oce-system", tc.values, 5*time.Second)
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("got %v, want substring %q", err, tc.want)
			}
			if calls := readCalls(); len(calls) != 0 {
				t.Fatalf("expected zero kubectl calls for validation error, got %d", len(calls))
			}
		})
	}
}

func TestVerifyDevelopmentChannelEgressPrerequisiteChecks(t *testing.T) {
	for _, tc := range []struct {
		name      string
		mutate    func(*fakeChannelEgressConfig)
		values    func() map[string]any
		wantErr   string
		wantWarn  string
		noSecrets bool
	}{
		{
			name: "omitted pod CIDR rejected",
			values: func() map[string]any {
				return map[string]any{"channelEgress": map[string]any{"enabled": true, "excludedCidrs": []any{"10.43.0.0/16", "172.30.42.3/32"}}}
			},
			wantErr: "channel exclusions omit a discovered Pod, Service or node range",
		},
		{
			name: "omitted external node IP rejected",
			mutate: func(c *fakeChannelEgressConfig) {
				c.NodesJSON = `{"items":[{"spec":{"podCIDRs":["10.42.0.0/24"]},"status":{"addresses":[{"type":"InternalIP","address":"172.30.42.3"},{"type":"ExternalIP","address":"198.51.100.7"}]}}]}`
			},
			wantErr: "channel exclusions omit a discovered Pod, Service or node range",
		},
		{
			name: "omitted service CIDR rejected",
			values: func() map[string]any {
				return map[string]any{"channelEgress": map[string]any{"enabled": true, "excludedCidrs": []string{"10.42.0.0/24", "172.30.42.3/32"}}}
			},
			wantErr: "channel exclusions omit a discovered Pod, Service or node range",
		},
		{
			name: "incomplete discovery warns and proceeds",
			mutate: func(c *fakeChannelEgressConfig) {
				c.ServiceCIDRsExit = 1
			},
			wantWarn: "Cluster range discovery is incomplete",
		},
		{
			name: "docker.io qualified image accepted",
			mutate: func(c *fakeChannelEgressConfig) {
				c.DeploymentImage = "docker.io/envoyproxy/gateway:" + channelEgressEnvoyVersion
			},
		},
		{
			name: "wrong Envoy image version rejected",
			mutate: func(c *fakeChannelEgressConfig) {
				c.DeploymentImage = "envoyproxy/gateway:v1.6.6"
			},
			wantErr: "Envoy controller must use the qualified " + channelEgressEnvoyVersion + " image",
		},
		{
			name: "double docker.io prefix rejected",
			mutate: func(c *fakeChannelEgressConfig) {
				c.DeploymentImage = "docker.io/docker.io/envoyproxy/gateway:" + channelEgressEnvoyVersion
			},
			wantErr: "Envoy controller must use the qualified " + channelEgressEnvoyVersion + " image",
		},
		{
			name: "enableEnvoyPatchPolicy false rejected",
			mutate: func(c *fakeChannelEgressConfig) {
				c.ConfigMapYAML = "extensionApis:\n  enableEnvoyPatchPolicy: false\n"
			},
			wantErr: "EnvoyPatchPolicy is disabled",
		},
		{
			name: "enableEnvoyPatchPolicy string true rejected",
			mutate: func(c *fakeChannelEgressConfig) {
				c.ConfigMapYAML = "extensionApis:\n  enableEnvoyPatchPolicy: \"true\"\n"
			},
			wantErr: "EnvoyPatchPolicy is disabled",
		},
		{
			name: "missing envoy-gateway.yaml key rejected",
			mutate: func(c *fakeChannelEgressConfig) {
				c.OmitConfigMapKey = true
			},
			wantErr: "missing envoy-gateway.yaml",
		},
		{
			name: "invalid YAML in ConfigMap rejected",
			mutate: func(c *fakeChannelEgressConfig) {
				c.ConfigMapYAML = "extensionApis: [unclosed"
			},
			wantErr: "invalid YAML",
		},
		{
			name: "multi-document YAML in ConfigMap rejected",
			mutate: func(c *fakeChannelEgressConfig) {
				c.ConfigMapYAML = "extensionApis:\n  enableEnvoyPatchPolicy: true\n---\nextra: 1\n"
			},
			wantErr: "invalid YAML",
		},
		{
			name: "JSON-encoded ConfigMap accepted",
			mutate: func(c *fakeChannelEgressConfig) {
				c.ConfigMapYAML = `{"extensionApis":{"enableEnvoyPatchPolicy":true}}`
			},
		},
		{
			name: "missing GatewayClass rejected",
			mutate: func(c *fakeChannelEgressConfig) {
				c.MissingGatewayClass = true
			},
			wantErr: "create the selected GatewayClass before checking",
		},
		{
			name: "foreign GatewayClass controller rejected",
			mutate: func(c *fakeChannelEgressConfig) {
				c.ControllerName = "example.com/other-controller"
			},
			wantErr: "GatewayClass belongs to another controller",
		},
		{
			name: "kubectl failure does not leak secrets",
			mutate: func(c *fakeChannelEgressConfig) {
				c.FailDeploymentGet = true
				c.FailStdoutSecret = "SECRET-STDOUT-TOKEN"
				c.FailStderrSecret = "SECRET-STDERR-TOKEN"
			},
			wantErr:   "kubectl failed; inspect selected Envoy resources",
			noSecrets: true,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := defaultFakeChannelEgressConfig()
			if tc.mutate != nil {
				tc.mutate(&cfg)
			}
			installFakeChannelEgressKubectl(t, cfg)
			state := channelEgressTestState(t)
			if tc.noSecrets {
				state.Cluster = "occ-dev-secret-ctx"
				state.directory = filepath.Join(t.TempDir(), "secret-kube-dir")
			}
			values := validChannelEgressValues()
			if tc.values != nil {
				values = tc.values()
			}
			var out, errBuf bytes.Buffer
			r := newRunner(Options{Repository: t.TempDir(), Out: &out, Err: &errBuf})
			err := r.verifyDevelopmentChannelEgress(context.Background(), state, "oce-system", values, 5*time.Second)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("got %v, want substring %q", err, tc.wantErr)
				}
			} else if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if tc.wantWarn != "" && !strings.Contains(errBuf.String(), tc.wantWarn) {
				t.Fatalf("stderr = %q, want warning %q", errBuf.String(), tc.wantWarn)
			}
			if tc.noSecrets {
				combined := err.Error() + out.String() + errBuf.String()
				for _, secret := range []string{"SECRET-STDOUT-TOKEN", "SECRET-STDERR-TOKEN", "secret-ctx", "secret-kube-dir"} {
					if strings.Contains(combined, secret) {
						t.Fatalf("error output leaked secret %q: %s", secret, combined)
					}
				}
			}
		})
	}
}

func TestVerifyDevelopmentChannelEgressMissingKubectl(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	state := &developmentState{
		Cluster:   "occ-dev-secret-ctx",
		directory: filepath.Join(t.TempDir(), "secret-dir"),
	}
	r := newRunner(Options{Repository: t.TempDir()})
	err := r.verifyDevelopmentChannelEgress(context.Background(), state, "oce-system", validChannelEgressValues(), 5*time.Second)
	if err == nil || err.Error() != "kubectl is required on PATH" {
		t.Fatalf("got %v, want kubectl is required on PATH", err)
	}
}

func TestVerifyDevelopmentChannelEgressProbeHappyPathAndCleanup(t *testing.T) {
	cfg := defaultFakeChannelEgressConfig()
	cfg.ProbeTransientMisses = 1
	readCalls, helperDir := installFakeChannelEgressKubectl(t, cfg)
	state := channelEgressTestState(t)
	values := map[string]any{
		"channelEgress": map[string]any{
			"enabled":          true,
			"envoyNamespace":   "custom-envoy",
			"gatewayClassName": "custom-eg",
			"excludedCidrs":    []any{"10.42.0.0/16", "10.43.0.0/16", "172.30.42.0/24"},
		},
	}
	var out, errBuf bytes.Buffer
	r := newRunner(Options{Repository: t.TempDir(), Out: &out, Err: &errBuf})
	// Sub-second timeout clamps to 1s.
	if err := r.verifyDevelopmentChannelEgress(context.Background(), state, "oce-system", values, 500*time.Millisecond); err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !strings.Contains(out.String(), "actual patch delivery verified") {
		t.Fatalf("stdout = %q, want verification message", out.String())
	}

	calls := readCalls()
	wantPrefix := []string{
		"--kubeconfig", filepath.Join(state.directory, "kubeconfig"),
		"--context", "k3d-" + state.Cluster,
		"--request-timeout=30s",
	}
	var probeName string
	var crdsWaited []string
	var cleanupOrder []string
	var nsDeleteUID, policyDeleteUID string
	for _, call := range calls {
		if len(call.Args) < len(wantPrefix) || !slices.Equal(call.Args[:len(wantPrefix)], wantPrefix) {
			t.Fatalf("kubectl call missing pinned flags: %v", call.Args)
		}
		joined := strings.Join(call.Args[len(wantPrefix):], " ")
		if strings.HasPrefix(joined, "wait crd ") {
			fields := strings.Fields(joined)
			crdsWaited = append(crdsWaited, fields[2])
			if !strings.Contains(joined, "--timeout=1s") {
				t.Fatalf("expected sub-second timeout clamped to --timeout=1s, got %q", joined)
			}
		}
		if strings.HasPrefix(joined, "create namespace ") {
			probeName = strings.Fields(joined)[2]
		}
		if joined == "create -f - -o json" {
			var policy struct {
				Kind     string `json:"kind"`
				Metadata struct {
					Name      string `json:"name"`
					Namespace string `json:"namespace"`
				} `json:"metadata"`
				Spec struct {
					PodSelector struct {
						MatchLabels map[string]string `json:"matchLabels"`
					} `json:"podSelector"`
					PolicyTypes []string `json:"policyTypes"`
					Ingress     []any    `json:"ingress"`
					Egress      []any    `json:"egress"`
				} `json:"spec"`
			}
			if err := json.Unmarshal([]byte(call.Stdin), &policy); err != nil {
				t.Fatalf("invalid NetworkPolicy JSON: %v", err)
			}
			if policy.Kind != "NetworkPolicy" || policy.Metadata.Namespace != "custom-envoy" || policy.Metadata.Name != probeName {
				t.Fatalf("unexpected NetworkPolicy metadata: %+v", policy)
			}
			if !slices.Equal(policy.Spec.PolicyTypes, []string{"Ingress", "Egress"}) || len(policy.Spec.Ingress) != 0 || len(policy.Spec.Egress) != 2 {
				t.Fatalf("unexpected NetworkPolicy spec: %+v", policy.Spec)
			}
			if policy.Spec.PodSelector.MatchLabels["gateway.envoyproxy.io/owning-gateway-name"] != probeName ||
				policy.Spec.PodSelector.MatchLabels["gateway.envoyproxy.io/owning-gateway-namespace"] != probeName {
				t.Fatalf("unexpected NetworkPolicy selector: %+v", policy.Spec.PodSelector.MatchLabels)
			}
		}
		if joined == "create -f -" {
			var list struct {
				Items []struct {
					Kind string `json:"kind"`
				} `json:"items"`
			}
			if err := json.Unmarshal([]byte(call.Stdin), &list); err != nil {
				t.Fatalf("invalid probe list JSON: %v", err)
			}
			var kinds []string
			for _, item := range list.Items {
				kinds = append(kinds, item.Kind)
			}
			if !slices.Equal(kinds, []string{"EnvoyProxy", "Gateway", "EnvoyPatchPolicy"}) {
				t.Fatalf("unexpected probe resource kinds: %v", kinds)
			}
			if marker := extractProbeMarker([]byte(call.Stdin)); len(marker) != 32 {
				t.Fatalf("expected 32-char hex marker, got %q", marker)
			}
		}
		if strings.HasPrefix(joined, "delete --raw /api/v1/namespaces/"+probeName+" -f ") {
			cleanupOrder = append(cleanupOrder, "delete-ns")
			nsDeleteUID = parseDeleteOptionsUID(t, call.DeleteBody)
		}
		if strings.HasPrefix(joined, "-n custom-envoy wait pods -l ") && strings.Contains(joined, "--for=delete") {
			cleanupOrder = append(cleanupOrder, "wait-pods")
		}
		if strings.HasPrefix(joined, "delete --raw /apis/networking.k8s.io/v1/namespaces/custom-envoy/networkpolicies/"+probeName+" -f ") {
			cleanupOrder = append(cleanupOrder, "delete-np")
			policyDeleteUID = parseDeleteOptionsUID(t, call.DeleteBody)
		}
		if joined == "wait namespace "+probeName+" --for=delete --timeout=1s" {
			cleanupOrder = append(cleanupOrder, "wait-ns")
		}
	}
	if !slices.Equal(crdsWaited, channelEgressCRDs) {
		t.Fatalf("CRDs waited = %v, want %v", crdsWaited, channelEgressCRDs)
	}
	if !strings.HasPrefix(probeName, "oce-channel-probe-") || len(probeName) != len("oce-channel-probe-")+12 {
		t.Fatalf("unexpected probe namespace name: %q", probeName)
	}
	wantOrder := []string{"delete-ns", "wait-pods", "delete-np", "wait-ns"}
	if !slices.Equal(cleanupOrder, wantOrder) {
		t.Fatalf("cleanup order = %v, want %v", cleanupOrder, wantOrder)
	}
	if nsDeleteUID != cfg.NamespaceUID || policyDeleteUID != cfg.PolicyUID {
		t.Fatalf("delete UIDs = (%q, %q), want (%q, %q)", nsDeleteUID, policyDeleteUID, cfg.NamespaceUID, cfg.PolicyUID)
	}
	// Verify port-forward process was terminated and reaped.
	pidData, err := os.ReadFile(filepath.Join(helperDir, "pf.pid"))
	if err != nil {
		t.Fatalf("port-forward did not record pid: %v", err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(pidData)))
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Kill(pid, 0); err == nil {
		t.Fatalf("port-forward process %d is still alive after probe returned", pid)
	}
	if channelEgressWaitTimeout(30*time.Second) != 180*time.Second || channelEgressWaitTimeout(600*time.Second) != 630*time.Second {
		t.Fatalf("unexpected wait timeout scaling")
	}
}

func TestVerifyDevelopmentChannelEgressProbeFailureCleansUpWithUIDs(t *testing.T) {
	for _, tc := range []struct {
		name             string
		mutate           func(*fakeChannelEgressConfig, string)
		cancelOnProbeHit bool
		wantErrs         []string
		wantPolicyDelete bool
	}{
		{
			name: "marker mismatch cleans up namespace and networkpolicy",
			mutate: func(c *fakeChannelEgressConfig, _ string) {
				c.ProbeBody = "wrong-marker"
			},
			wantErrs:         []string{"actual Envoy patch delivery probe timed out"},
			wantPolicyDelete: true,
		},
		{
			name: "redirect is not followed and cleans up",
			mutate: func(c *fakeChannelEgressConfig, _ string) {
				c.ProbeRedirect = true
			},
			wantErrs:         []string{"actual Envoy patch delivery probe timed out"},
			wantPolicyDelete: true,
		},
		{
			name: "multiple owned pods cleans up namespace and networkpolicy",
			mutate: func(c *fakeChannelEgressConfig, _ string) {
				c.PodNames = []string{"envoy-0", "envoy-1"}
			},
			wantErrs:         []string{"probe expected exactly one owned Envoy Pod"},
			wantPolicyDelete: true,
		},
		{
			name: "zero owned pods cleans up namespace and networkpolicy",
			mutate: func(c *fakeChannelEgressConfig, _ string) {
				c.PodNames = nil
			},
			wantErrs:         []string{"probe expected exactly one owned Envoy Pod"},
			wantPolicyDelete: true,
		},
		{
			name: "port-forward early exit cleans up namespace and networkpolicy",
			mutate: func(c *fakeChannelEgressConfig, _ string) {
				c.PortForwardExit = true
			},
			wantErrs:         []string{"probe port-forward stopped"},
			wantPolicyDelete: true,
		},
		{
			name: "canceled context still runs UID-conditioned cleanup",
			mutate: func(c *fakeChannelEgressConfig, markerFile string) {
				c.ProbeBody = "keep-polling"
				c.CancelMarkerFile = markerFile
			},
			cancelOnProbeHit: true,
			wantErrs:         []string{"context canceled"},
			wantPolicyDelete: true,
		},
		{
			name: "cleanup error joins with probe error",
			mutate: func(c *fakeChannelEgressConfig, _ string) {
				c.PodNames = []string{"envoy-0", "envoy-1"}
				c.FailPolicyDelete = true
			},
			wantErrs:         []string{"probe expected exactly one owned Envoy Pod", "delete channel probe networkpolicy"},
			wantPolicyDelete: true,
		},
		{
			name: "failed pod deletion wait retains networkpolicy",
			mutate: func(c *fakeChannelEgressConfig, _ string) {
				c.PodNames = []string{"envoy-0", "envoy-1"}
				c.FailPodsDeleteWait = true
			},
			wantErrs:         []string{"probe expected exactly one owned Envoy Pod", "wait for channel probe pods deletion"},
			wantPolicyDelete: false,
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := defaultFakeChannelEgressConfig()
			hitFile := filepath.Join(t.TempDir(), "probe-hit")
			tc.mutate(&cfg, hitFile)
			readCalls, _ := installFakeChannelEgressKubectl(t, cfg)
			ctx, cancel := context.WithCancel(context.Background())
			defer cancel()
			if tc.cancelOnProbeHit {
				go func() {
					deadline := time.Now().Add(5 * time.Second)
					for time.Now().Before(deadline) {
						if _, err := os.Stat(hitFile); err == nil {
							cancel()
							return
						}
						time.Sleep(10 * time.Millisecond)
					}
				}()
			}
			r := newRunner(Options{Repository: t.TempDir()})
			err := r.verifyDevelopmentChannelEgress(ctx, channelEgressTestState(t), "oce-system", validChannelEgressValues(), time.Second)
			if err == nil {
				t.Fatal("expected probe error")
			}
			for _, want := range tc.wantErrs {
				if !strings.Contains(err.Error(), want) {
					t.Fatalf("error %q missing %q", err, want)
				}
			}
			var sawNSDelete, sawPolicyDelete bool
			for _, call := range readCalls() {
				joined := strings.Join(call.Args, " ")
				if strings.Contains(joined, "delete --raw /api/v1/namespaces/oce-channel-probe-") {
					sawNSDelete = true
					if got := parseDeleteOptionsUID(t, call.DeleteBody); got != cfg.NamespaceUID {
						t.Fatalf("namespace delete UID = %q, want %q", got, cfg.NamespaceUID)
					}
				}
				if strings.Contains(joined, "delete --raw /apis/networking.k8s.io/v1/namespaces/envoy-gateway-system/networkpolicies/oce-channel-probe-") {
					sawPolicyDelete = true
					if got := parseDeleteOptionsUID(t, call.DeleteBody); got != cfg.PolicyUID {
						t.Fatalf("networkpolicy delete UID = %q, want %q", got, cfg.PolicyUID)
					}
				}
			}
			if !sawNSDelete {
				t.Fatal("expected UID-conditioned Namespace deletion during cleanup")
			}
			if sawPolicyDelete != tc.wantPolicyDelete {
				t.Fatalf("sawPolicyDelete = %t, want %t", sawPolicyDelete, tc.wantPolicyDelete)
			}
		})
	}
}

func parseDeleteOptionsUID(t *testing.T, raw string) string {
	t.Helper()
	var opts struct {
		APIVersion    string `json:"apiVersion"`
		Kind          string `json:"kind"`
		Preconditions struct {
			UID string `json:"uid"`
		} `json:"preconditions"`
	}
	if err := json.Unmarshal([]byte(raw), &opts); err != nil {
		t.Fatalf("invalid DeleteOptions JSON %q: %v", raw, err)
	}
	if opts.APIVersion != "v1" || opts.Kind != "DeleteOptions" {
		t.Fatalf("unexpected DeleteOptions header: %+v", opts)
	}
	return opts.Preconditions.UID
}
