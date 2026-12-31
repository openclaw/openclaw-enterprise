//go:build linux || darwin

package occcli

import (
	"bytes"
	"crypto/rand"
	"encoding/json/v2"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
)

func TestGatewayImportReceiptRefusalRemedies(t *testing.T) {
	const (
		ns          = "ns_11111111-1111-4111-8111-111111111111"
		requestID   = "req_22222222-2222-4222-8222-222222222222"
		responseID  = "req_33333333-3333-4333-8333-333333333333"
		previewID   = "preview:1"
		conflict    = "RESOURCE_CONFLICT"
		unavailable = "The confirmed Gateway import preview is unavailable. Obtain a new preview and submit it with a new request ID."
		selection   = "Compute refused this Gateway import selection. Reopen the current preview and submit the choices it offers."
		inventory   = "No current confirmed Gateway import matches this request."
		duplicate   = "An Agent with this name already exists in this Namespace. Choose a different name."
		fingerprint = "The Agent provisioning request ID has a different plan."
		private     = "private-diagnostic-marker"
	)

	// First Apply and --resume submit the same sealed request. Exercise the latter
	// from disk through the real CLI and HTTP decoder. No response accepts work.
	for _, tc := range []struct {
		name                 string
		status               int // zero drops the response after the POST arrives
		code, message        string
		details, previewRead bool
		want, forbid         []string
	}{
		{name: "unavailable", status: 409, code: conflict, message: unavailable, want: []string{"fresh preview", "new request ID", "new receipt"}},
		{name: "live choices", status: 409, code: conflict, message: selection, want: []string{"reopen the same current preview", "choices it offers", "new receipt", "do not replay"}, forbid: []string{"fresh preview"}},
		{name: "wrong inventory", status: 409, code: conflict, message: inventory, want: []string{"do not reuse the mismatched digest or edit the receipt", "initiating identity", "current preview and its inventory"}, forbid: []string{"fresh preview", "new receipt"}},
		{name: "different plan", status: 409, code: conflict, message: fingerprint, want: []string{"reconcile the original provisioning request", "do not start another Apply"}, forbid: []string{"fresh preview", "new receipt"}},
		{name: "duplicate Agent name", status: 409, code: conflict, message: duplicate, want: []string{"unused Agent name", "fresh preview", "keep the original receipt"}, forbid: []string{"use --resume", "outcome not confirmed"}},
		{name: "duplicate name with private suffix", status: 409, code: conflict, message: duplicate + private},
		{name: "duplicate name with detail", status: 409, code: conflict, message: duplicate, details: true},
		{name: "duplicate name on preview read", status: 409, code: conflict, message: duplicate, previewRead: true, want: []string{"owned Gateway preview not confirmed", "no provisioning request sent"}, forbid: []string{"unused Agent name", "fresh preview"}},
		{name: "near match", status: 409, code: conflict, message: selection + private},
		{name: "wrong status", status: 503, code: conflict, message: unavailable},
		{name: "wrong code", status: 409, code: "INVALID_REQUEST", message: unavailable},
		{name: "unexpected detail", status: 409, code: conflict, message: unavailable, details: true},
		{name: "wrong operation", status: 409, code: conflict, message: unavailable, previewRead: true, want: []string{"owned Gateway preview not confirmed", "no provisioning request sent"}, forbid: []string{"new receipt", "new request ID"}},
		{name: "upload limit on receipt replay", status: 413, code: "PAYLOAD_TOO_LARGE", message: "The request body exceeds the permitted size.", want: []string{"provisioning outcome not confirmed (HTTP 413)", "use --resume with the original receipt"}, forbid: []string{"upload limit", "backup intact"}},
		{name: "upload limit on preview read", status: 413, code: "PAYLOAD_TOO_LARGE", message: "The request body exceeds the permitted size.", previewRead: true, want: []string{"owned Gateway preview not confirmed (HTTP 413)", "no provisioning request sent"}, forbid: []string{"upload limit", "backup intact"}},
		{name: "lost response"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var calls atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				method, path := http.MethodPost, "/namespaces/"+ns+"/agents/provision"
				if tc.previewRead {
					method, path = http.MethodGet, "/namespaces/"+ns+"/agents/import-preview/"+previewID
				}
				if r.Method != method || r.URL.Path != path {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.Path)
				}
				if tc.status == 0 {
					panic(http.ErrAbortHandler)
				}
				details := ""
				if tc.details {
					details = `,"details":[{"path":"/importPreview","code":"INVALID_VALUE","message":"` + private + `"}]`
				}
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				w.WriteHeader(tc.status)
				fmt.Fprintf(w, `{"error":{"code":%q,"message":%q%s},"meta":{"requestId":%q}}`, tc.code, tc.message, details, responseID)
			}))
			defer server.Close()

			dir, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			key := filepath.Join(dir, "key.json")
			keyMaterial := rand.Text()
			if err := os.WriteFile(key, []byte(fmt.Sprintf(`{"data":{"key":%q}}`, keyMaterial)), 0600); err != nil {
				t.Fatal(err)
			}
			client, err := occclient.New(occclient.Config{URL: server.URL, ServiceKeyFile: key, Timeout: 5 * time.Second})
			if err != nil {
				t.Fatal(err)
			}
			receipt := gatewayReceipt{gatewayReceiptPayload: gatewayReceiptPayload{
				Origin: server.URL, Installation: "ins_11111111-1111-4111-8111-111111111111", Namespace: ns, Actor: "fixture actor",
				Request: gatewayApplyBody{Kind: "gatewayImport", RequestID: requestID, PreviewID: previewID, InventoryDigest: strings.Repeat("b", 64), OptionIDs: []string{"choice:1"}},
			}}
			payload, err := json.Marshal(receipt.gatewayReceiptPayload)
			if err != nil {
				t.Fatal(err)
			}
			receipt.Tag = client.GatewayImportReceiptTag(payload)
			path := filepath.Join(dir, "receipt.json")
			if err := saveGatewayReceipt(path, receipt, func() error { return nil }); err != nil {
				t.Fatal(err)
			}

			before, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var output bytes.Buffer
			cmd := New(&output, &output)
			args := []string{"agent", "import", "--url", server.URL, "--namespace", ns, "--service-key-file", key}
			if tc.previewRead {
				args = append(args, "--apply", previewID, "--receipt", filepath.Join(dir, "unused.json"))
			} else {
				args = append(args, "--resume", path)
			}
			cmd.SetArgs(args)
			err = cmd.Execute()
			if err == nil || calls.Load() != 1 {
				t.Fatalf("expected a refusal after one request; calls=%d", calls.Load())
			}
			after, e := os.ReadFile(path)
			if e != nil || !bytes.Equal(before, after) {
				t.Fatal("refusal changed the original receipt")
			}
			want, forbid := tc.want, tc.forbid
			if want == nil {
				want = []string{"provisioning outcome not confirmed", "use --resume with the original receipt"}
				forbid = []string{"fresh preview", "new request ID", "new receipt"}
			}
			for _, s := range want {
				if !strings.Contains(err.Error(), s) {
					t.Errorf("refusal lacks expected advice: %q", s)
				}
			}
			for _, s := range append(forbid, private, keyMaterial, key, path) {
				if strings.Contains(err.Error(), s) || strings.Contains(output.String(), s) {
					t.Error("diagnostic disclosed a private value or gave inappropriate recovery advice")
				}
			}
		})
	}
}
