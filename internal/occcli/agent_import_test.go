package occcli

import (
	"crypto/rand"
	"fmt"
	"net/http"
	"net/http/httptest"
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
