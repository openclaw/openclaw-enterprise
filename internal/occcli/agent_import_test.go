package occcli

import (
	"crypto/rand"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// Exercise the real command's diagnostics against Installation wire shapes,
// not a live Sandbox. Every refusal must precede access to the absent archive.
func TestGatewayImportExplainsDedicatedRefusals(t *testing.T) {
	const namespace = "ns_11111111-1111-4111-8111-111111111111"
	const generic = "check the Sandbox and Compute Drivers"
	key := writeKeyFile(t, fmt.Sprintf(`{"data":{"key":%q}}`, rand.Text()))
	for _, tc := range []struct{ name, openclaw, want string }{
		{"settings", `{"executionModes":[],"settingRefusals":{"dedicated":"Strands Box requires dedicated Codex."}}`, "Strands Box requires dedicated Codex. Select a compatible Installation"},
		{"outage", `{"executionModes":[],"sandboxDriverUnavailable":true}`, "restore the Sandbox"},
		{"unsupported", `{"executionModes":[]}`, generic},
		{"nonprinting", `{"executionModes":[],"settingRefusals":{"dedicated":"hidden-control\u001b[2J"}}`, generic},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mux := http.NewServeMux()
			mux.HandleFunc("GET /namespaces/"+namespace, func(w http.ResponseWriter, _ *http.Request) {
				fmt.Fprintf(w, `{"data":{"id":%q,"status":"ready"},"meta":{"requestId":"req_11111111-1111-4111-8111-111111111111"}}`, namespace)
			})
			mux.HandleFunc("GET /installation", func(w http.ResponseWriter, _ *http.Request) {
				fmt.Fprintf(w, `{"data":{"capabilities":{"openclaw":%s}},"meta":{"requestId":"req_22222222-2222-4222-8222-222222222222"}}`, tc.openclaw)
			})
			server := httptest.NewServer(mux)
			defer server.Close()
			var out, diagnostic strings.Builder
			cmd := New(&out, &diagnostic)
			cmd.SetArgs([]string{"--url", server.URL, "--service-key-file", key, "--namespace", namespace, "agent", "import", "--check", "--archive", filepath.Join(t.TempDir(), "absent.tar.gz")})
			err := cmd.Execute()
			if err == nil || !strings.Contains(err.Error(), tc.want) || strings.Contains(err.Error()+diagnostic.String(), "hidden-control") || out.Len() != 0 {
				t.Fatalf("expected %q without archive access or stdout, got %v", tc.want, err)
			}
		})
	}
}

// The same scoped key needs different advice at the two read boundaries.
// Use a missing verifier to distinguish local rejection from a verifier failure.
func TestGatewayImportCheckPreflight(t *testing.T) {
	const mismatch = "This service key works only in Namespace " + testNamespaceID + "; this request is outside it. Ask an Installation administrator to run it."
	key := writeKeyFile(t, fmt.Sprintf(`{"data":{"key":%q,"namespaceId":%q}}`, rand.Text(), testNamespaceID))
	other := "ns_22222222-2222-4222-8222-222222222222"
	archive := filepath.Join(t.TempDir(), "private-backup.tar.gz")
	if err := os.WriteFile(archive, []byte{0x1f, 0x8b}, 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", t.TempDir())
	for _, tc := range []struct{ name, namespace, want string }{
		{"namespace", other, "hint: pass --namespace " + testNamespaceID},
		{"grant", other, `hint: "occ namespace get" needs Namespace read;`},
		{"installation", testNamespaceID, "needs an Installation-scoped key; no --namespace value helps"},
		{"archive", testNamespaceID, "local archive check failed"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			mux := http.NewServeMux()
			denial := mismatch
			if tc.name == "grant" {
				denial = "The exact platform operation was not authorized."
			}
			refuse := func(w http.ResponseWriter, _ *http.Request) {
				w.WriteHeader(http.StatusForbidden)
				fmt.Fprintf(w, `{"error":{"code":"FORBIDDEN","message":%q},"meta":{"requestId":"req_11111111-1111-4111-8111-111111111111"}}`, denial)
			}
			mux.HandleFunc("GET /namespaces/"+other, refuse)
			mux.HandleFunc("GET /namespaces/"+testNamespaceID, func(w http.ResponseWriter, _ *http.Request) {
				fmt.Fprintf(w, `{"data":{"id":%q,"status":"ready"},"meta":{"requestId":"req_22222222-2222-4222-8222-222222222222"}}`, testNamespaceID)
			})
			selectedKey := key
			if tc.name == "archive" || tc.name == "grant" {
				selectedKey = writeKeyFile(t, fmt.Sprintf(`{"data":{"key":%q}}`, rand.Text()))
				mux.HandleFunc("GET /installation", func(w http.ResponseWriter, _ *http.Request) {
					fmt.Fprint(w, `{"data":{"capabilities":{"openclaw":{"executionModes":["dedicated"]},"agentProvisioning":{"executionModes":["dedicated"]}}},"meta":{"requestId":"req_33333333-3333-4333-8333-333333333333"}}`)
				})
			} else {
				mux.HandleFunc("GET /installation", refuse)
			}
			server := httptest.NewServer(mux)
			defer server.Close()
			var out, diagnostic strings.Builder
			cmd := New(&out, &diagnostic)
			cmd.SetArgs([]string{"--url", server.URL, "--service-key-file", selectedKey, "--namespace", tc.namespace, "agent", "import", "--check", "--archive", archive})
			err := cmd.Execute()
			if err == nil || !strings.Contains(err.Error(), tc.want) || strings.Count(err.Error(), "hint:") > 1 || strings.Contains(err.Error(), archive) || out.Len() != 0 {
				t.Fatalf("expected %q without another remedy or archive details, got %v", tc.want, err)
			}
		})
	}
}

// A provider prefix alone does not disambiguate aliases or profile suffixes.
func TestGatewaySettingsModelReferences(t *testing.T) {
	for _, tc := range []struct{ name, primary, want string }{
		{"qualified alias", "openai/FAST", "unresolved"},
		{"profile", "openai/gpt-5.1@work", "unresolved"},
		{"literal", "openai/gpt-5.1", "kept"},
		{"different", "openai/gpt-5.2", "replaced"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			main := map[string]any{"model": tc.primary, "models": map[string]any{"openai/gpt-5.1": map[string]any{"alias": "fast"}}}
			config := map[string]any{"agents": map[string]any{"entries": map[string]any{"main": main}}}
			_, rows, err := projectGatewaySettings(config, "openai/gpt-5.1")
			if err != nil {
				t.Fatal(err)
			}
			for _, row := range rows {
				decision := row.(map[string]any)
				if decision["path"] == "agents.entries.main.model" {
					if decision["disposition"] != tc.want {
						t.Fatalf("expected %s, got %v", tc.want, decision["disposition"])
					}
					return
				}
			}
			t.Fatal("no primary model decision")
		})
	}
}

// Report both configured scopes even if the model keys differ. A report must
// not expose the private model catalog or identify the winning source policy.
func TestGatewaySettingsRoutingScopes(t *testing.T) {
	policy := func(model string) map[string]any {
		return map[string]any{"models": map[string]any{model: map[string]any{"agentRuntime": map[string]any{"id": "codex"}}}}
	}
	const global = "agents.defaults.models.*.agentRuntime.id"
	const local = "agents.entries.main.models.*.agentRuntime.id"
	for _, tc := range []struct {
		name           string
		defaults, main map[string]any
		want           string
	}{
		{"neutral", nil, nil, "agentRuntime.id"},
		{"defaults", policy("openai/private-default"), nil, global},
		{"main", nil, policy("openai/private-main"), local},
		{"both", policy("openai/private-default"), policy("openai/private-main"), global + "," + local},
	} {
		t.Run(tc.name, func(t *testing.T) {
			agents := map[string]any{}
			if tc.defaults != nil {
				agents["defaults"] = tc.defaults
			}
			if tc.main != nil {
				agents["entries"] = map[string]any{"Main": tc.main}
			}
			_, rows, err := projectGatewaySettings(map[string]any{"agents": agents}, "openai/gpt-5.1")
			if err != nil {
				t.Fatal(err)
			}
			var paths []string
			for _, row := range rows {
				decision := row.(map[string]any)
				if strings.Contains(fmt.Sprint(decision), "private-") || strings.Contains(fmt.Sprint(decision), "codex") {
					t.Fatal("archived model or runtime exposed in report")
				}
				if path := decision["path"].(string); strings.HasSuffix(path, "agentRuntime.id") {
					if decision["disposition"] != "replaced" {
						t.Fatal("source Harness routing must be replaced")
					}
					paths = append(paths, path)
				}
			}
			if got := strings.Join(paths, ","); got != tc.want {
				t.Fatalf("routing scope: got %q, want %q", got, tc.want)
			}
		})
	}
}

// A verified standalone roster can spell the main ID with different casing.
// Do not merge multiple entries or turn another valid ID into main.
func TestGatewaySettingsMainIdentity(t *testing.T) {
	for _, tc := range []struct {
		name     string
		ids      []string
		accepted bool
	}{
		{"canonical", []string{"main"}, true},
		{"mixed case", []string{"Main"}, true},
		{"padded", []string{" MAIN "}, true},
		{"valid trailing hyphen", []string{"main-"}, false},
		{"different agent", []string{"team"}, false},
		{"ambiguous", []string{"main", "Main"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			entries := map[string]any{}
			for _, id := range tc.ids {
				entries[id] = map[string]any{"verboseDefault": "off"}
			}
			config := map[string]any{"agents": map[string]any{"defaults": map[string]any{"verboseDefault": "full"}, "entries": entries}}
			values, _, err := projectGatewaySettings(config, "openai/gpt-5.1")
			if !tc.accepted {
				if err == nil || values != nil {
					t.Fatal("unsupported roster produced a draft")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			agents, _ := values["agents"].(map[string]any)
			defaults, _ := agents["defaults"].(map[string]any)
			if defaults["verboseDefault"] != "off" {
				t.Fatal("main override missing from draft")
			}
		})
	}
}

// Rendering a terminal result does not retry admission or echo a Driver's text.
func TestGatewayVersionTerminalRemedies(t *testing.T) {
	for _, tc := range []struct{ category, remedy string }{
		{"commissioning", "Gateway inspection requires independently verified admission commissioning by a security administrator. This release cannot verify that evidence; do not retry until a supported verifier is available."},
		{"dependency", "Restore the unavailable authorization or admission dependency, then start a new check with a new request ID."},
		{"authorization", "Check Namespace readiness and both Agent and Configuration create permissions."},
		{"unrecognized-detail", "Inspect the worker's version-check outcome and Job readiness before trying again."},
	} {
		want := "the worker could not verify the target Gateway package. " + tc.remedy + " No archive was uploaded or imported"
		if got := gatewayVersionFailure(tc.category).Error(); got != want {
			t.Errorf("unexpected terminal remedy for %q: %q", tc.category, got)
		}
	}
}

type truncatedNoticeWriter struct{}

func (truncatedNoticeWriter) Write(p []byte) (int, error) { return len(p) - 1, nil }

func TestGatewayVersionRecoveryNotice(t *testing.T) {
	const id = "req_11111111-1111-4111-8111-111111111111"
	const want = "Version check request: " + id + ". To recover a lost reply, repeat with --version-request-id " + id + " and the same destination and archive.\n"
	closed, err := os.CreateTemp(t.TempDir(), "notice")
	if err != nil {
		t.Fatal(err)
	}
	if err := closed.Close(); err != nil {
		t.Fatal(err)
	}
	for _, generated := range []bool{true, false} {
		var buf strings.Builder
		if err := writeGatewayVersionNotice(&buf, id, generated); err != nil || buf.String() != want {
			t.Fatal("complete recovery notice required")
		}
		for _, w := range []io.Writer{closed, truncatedNoticeWriter{}} {
			err := writeGatewayVersionNotice(w, id, generated)
			if generated && (err == nil || !strings.Contains(err.Error(), "no version check was requested")) {
				t.Fatal("generated ID without a complete recovery notice")
			}
			if !generated && err != nil {
				t.Fatal("operator already holds explicit replay ID")
			}
		}
	}
}

func TestGatewaySettingsRefusesLegacyRoster(t *testing.T) {
	config := map[string]any{"agents": map[string]any{"list": []any{map[string]any{"id": "main"}}}}
	values, decisions, err := projectGatewaySettings(config, "openai/gpt-5.1")
	if err == nil || values != nil || decisions != nil || err.Error() != "settings preview requires agents.entries instead of legacy agents.list; normalize a copy of the source configuration, then create a new full verified backup" {
		t.Fatal("legacy roster must stop projection with the supported format and recapture remedy")
	}
}
