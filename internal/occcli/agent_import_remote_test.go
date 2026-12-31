//go:build linux || darwin

package occcli

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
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

const importTestReq = "req_11111111-1111-4111-8111-111111111111"
const importTestIns = "ins_11111111-1111-4111-8111-111111111111"

func TestGatewayImportReplayProtectsRequestAndDestination(t *testing.T) {
	var calls atomic.Int32
	digest := strings.Repeat("b", 64)
	request := gatewayApplyBody{"gatewayImport", importTestReq, "preview:1", digest, []string{"choice:1"}, false}
	body, _ := json.Marshal(request)
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/namespaces/"+testNamespaceID+"/agents/provision" {
			t.Error("replay reread or changed destination")
			w.WriteHeader(400)
			return
		}
		calls.Add(1)
		got, _ := io.ReadAll(r.Body)
		if !bytes.Equal(got, body) {
			t.Error("replay changed confirmed request")
		}
		w.WriteHeader(202)
		fmt.Fprintf(w, `{"data":{"provisioning":{"requestId":%q,"workId":"agent-provisioning:00000000000000000000000000000000","status":"queued","private":"do not project"}},"meta":{"requestId":%q}}`, importTestReq, importTestReq)
	}))
	defer s.Close()
	key := writeKeyFile(t, `{"data":{"key":"fixture-key"}}`)
	other := writeKeyFile(t, `{"data":{"key":"another-fixture-key"}}`)
	client, e := occclient.New(occclient.Config{URL: s.URL, ServiceKeyFile: key, Timeout: time.Second})
	if e != nil {
		t.Fatal(e)
	}
	r := gatewayReceipt{gatewayReceiptPayload: gatewayReceiptPayload{s.URL, importTestIns, testNamespaceID, "fixture actor", request}}
	b, _ := json.Marshal(r.gatewayReceiptPayload)
	r.Tag = client.GatewayImportReceiptTag(b)
	dir, e := filepath.EvalSymlinks(t.TempDir())
	if e != nil {
		t.Fatal(e)
	}
	path := filepath.Join(dir, "confirmation.json")
	if err := saveGatewayReceipt(path, r, func() error { return nil }); err != nil {
		t.Fatal(err)
	}
	original, _ := os.ReadFile(path)
	if err := saveGatewayReceipt(path, r, func() error { return nil }); err == nil {
		t.Fatal("overwrote immutable receipt")
	}
	run := func(key, ns, url string) error {
		var out, errOut bytes.Buffer
		cmd := New(&out, &errOut)
		cmd.SetArgs([]string{"agent", "import", "--resume", path, "--url", url, "--namespace", ns, "--service-key-file", key, "-o", "json"})
		err := cmd.Execute()
		if strings.Contains(out.String()+errOut.String(), "do not project") {
			t.Error("returned private response field")
		}
		return err
	}
	if err := run(key, testNamespaceID, s.URL); err != nil {
		t.Fatal(err)
	}
	if err := run(other, testNamespaceID, s.URL); err == nil {
		t.Fatal("accepted changed key")
	}
	if err := run(key, "ns_22222222-2222-4222-8222-222222222222", s.URL); err == nil {
		t.Fatal("accepted changed Namespace")
	}
	if err := run(key, testNamespaceID, "https://example.test"); err == nil {
		t.Fatal("accepted changed origin")
	}
	for _, bad := range []string{strings.Replace(string(original), `"development":false`, `"development":true`, 1), strings.Replace(string(original), `,"development":false`, "", 1), strings.Replace(string(original), `"optionIds":`, `"archive":"/redacted","optionIds":`, 1), strings.Replace(string(original), `choice:1`, `choice:2`, 1)} {
		if err := os.Chmod(path, 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(bad), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chmod(path, 0400); err != nil {
			t.Fatal(err)
		}
		if err := run(key, testNamespaceID, s.URL); err == nil {
			t.Fatal("accepted modified receipt")
		}
	}
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	if err := run(key, testNamespaceID, s.URL); err == nil {
		t.Fatal("accepted readable receipt")
	}
	if calls.Load() != 1 {
		t.Fatalf("expected one POST, got %d", calls.Load())
	}
}

func TestGatewayImportPrivateFileBoundaries(t *testing.T) {
	d, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	dest := filepath.Join(d, "existing")
	if err := os.WriteFile(dest, []byte("preserve"), 0600); err != nil {
		t.Fatal(err)
	}
	alias := filepath.Join(d, "alias")
	if err := os.Symlink(dest, alias); err != nil {
		t.Fatal(err)
	}
	linkdir := filepath.Join(d, "linkdir")
	if err := os.Symlink(d, linkdir); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{alias, filepath.Join(linkdir, "existing")} {
		if f, err := openImportArchive(p, true); err == nil {
			f.Close()
			t.Fatal("archive followed link")
		}
		if _, err := readGatewayReceipt(p); err == nil {
			t.Fatal("read receipt alias")
		}
		if err := saveGatewayReceipt(p, gatewayReceipt{}, func() error { return nil }); err == nil {
			t.Fatal("wrote receipt alias")
		}
	}
	b, _ := os.ReadFile(dest)
	if string(b) != "preserve" {
		t.Fatal("existing data changed")
	}
}

func TestGatewayImportTransportDoesNotFollowRedirects(t *testing.T) {
	var forwarded atomic.Bool
	redirect := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { forwarded.Store(true) }))
	defer redirect.Close()
	target := occclient.GatewayImportTarget{Name: "Café", Model: "openai/gpt-5.1", SourceID: "cs_11111111-1111-4111-8111-111111111111"}
	archive := []byte{0x1f, 0x8b, 0x08, 0x00}
	initial := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/namespaces/"+testNamespaceID+"/agents/import-preview" || r.Header.Get("Content-Type") != "application/gzip" || r.ContentLength != int64(len(archive)) {
			t.Error("invalid upload wire shape")
		}
		wire, _ := json.Marshal(target)
		if r.Header.Get("x-occ-import-metadata") != base64.RawURLEncoding.EncodeToString(wire) {
			t.Error("incorrect target metadata")
		}
		w.Header().Set("x-occ-import-ready", "reserved")
		w.WriteHeader(http.StatusEarlyHints)
		w.Header().Del("x-occ-import-ready")
		data, _ := io.ReadAll(r.Body)
		if !bytes.Equal(data, archive) {
			t.Error("unexpected upload body")
		}
		http.Redirect(w, r, redirect.URL+"/private-marker", http.StatusTemporaryRedirect)
	}))
	defer initial.Close()
	c, err := occclient.New(occclient.Config{URL: initial.URL, ServiceKeyFile: writeKeyFile(t, `{"data":{"key":"fixture"}}`), Timeout: time.Second})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.WithContext(context.Background()).CreateGatewayImportPreview(testNamespaceID, target, bytes.NewReader(archive), int64(len(archive)))
	if err == nil || forwarded.Load() || strings.Contains(gatewayOperationError(importPreviewRequest, testNamespaceID, err).Error(), "private-marker") {
		t.Fatal("upload redirected or location disclosed")
	}
}

func TestGatewayImportPreviewUploadLimit(t *testing.T) {
	const (
		refusal = `"code":"PAYLOAD_TOO_LARGE","message":"The request body exceeds the permitted size."`
		meta    = `,"meta":{"requestId":"` + importTestReq + `"}`
		valid   = `{"error":{` + refusal + `}` + meta + `}`
		remedy  = "OCC refused Gateway import preview (HTTP 413); check the destination's configured upload limit with the Installation operator; keep the full verified backup intact"
	)
	key := writeKeyFile(t, `{"data":{"key":"fixture-key"}}`)
	for _, tc := range []struct {
		name, body, media string
		status            int
		recognized        bool
	}{
		{"public refusal", valid, "application/json; charset=utf-8", 413, true},
		{"empty details", `{"error":{` + refusal + `,"details":[ ]}` + meta + `}`, "application/json", 413, true},
		{"wrong status", valid, "application/json", 400, false},
		{"wrong code", strings.Replace(valid, "PAYLOAD_TOO_LARGE", "private-marker", 1), "application/json", 413, false},
		{"message suffix", strings.Replace(valid, "size.", "size. private-marker", 1), "application/json", 413, false},
		{"private detail", `{"error":{` + refusal + `,"details":[{"message":"private-marker"}]}` + meta + `}`, "application/json", 413, false},
		{"null details", `{"error":{` + refusal + `,"details":null}` + meta + `}`, "application/json", 413, false},
		{"extra error member", `{"error":{` + refusal + `,"reason":"private-marker"}` + meta + `}`, "application/json", 413, false},
		{"extra envelope member", strings.Replace(valid, meta, `,"data":"private-marker"`+meta, 1), "application/json", 413, false},
		{"duplicate code", `{"error":{"code":"private-marker",` + refusal + `}` + meta + `}`, "application/json", 413, false},
		{"missing metadata", `{"error":{` + refusal + `}}`, "application/json", 413, false},
		{"invalid request ID", strings.Replace(valid, importTestReq, "private-marker", 1), "application/json", 413, false},
		{"non-JSON media", valid, "text/plain", 413, false},
		{"proxy error", "<html>private-marker</html>", "text/html", 413, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", tc.media)
				w.Header().Set("Location", "/private-marker")
				w.WriteHeader(tc.status)
				fmt.Fprint(w, tc.body)
			}))
			defer server.Close()
			client, err := occclient.New(occclient.Config{URL: server.URL, ServiceKeyFile: key, Timeout: 5 * time.Second})
			if err != nil {
				t.Fatal(err)
			}
			archive := strings.NewReader("archive")
			_, err = client.CreateGatewayImportPreview(testNamespaceID, occclient.GatewayImportTarget{Name: "fixture", Model: "openai/test", SourceID: "cs_11111111-1111-4111-8111-111111111111"}, archive, archive.Size())
			if err == nil {
				t.Fatal("expected preview refusal")
			}
			want := fmt.Sprintf("Gateway import preview not confirmed (HTTP %d); check the OCC origin, connection and protected staging with the operator", tc.status)
			if tc.recognized {
				want = remedy
			}
			if got := gatewayOperationError(importPreviewRequest, testNamespaceID, err).Error(); got != want {
				t.Errorf("unexpected diagnostic: %q", got)
			}
		})
	}
}

func TestGatewayImportPreviewRefusesChangedInventory(t *testing.T) {
	inv := jsontext.Value(`[{"path":"USER.md","options":[{"optionId":"one","action":"omit"},{"optionId":"two","action":"activate","destination":"USER.md"}],"size":3,"sha256":"` + strings.Repeat("a", 64) + `"}]`)
	if err := inv.Canonicalize(); err != nil {
		t.Fatal(err)
	}
	value := map[string]any{"name": "Agent", "model": "openai/test", "sourceId": "cs_11111111-1111-4111-8111-111111111111", "previewId": "review", "installationId": importTestIns, "namespaceId": testNamespaceID, "actorId": "fixture actor", "expiresAt": time.Now().Add(time.Hour).Format(time.RFC3339Nano), "imageDigest": "sha256:" + strings.Repeat("b", 64), "archiveDigest": strings.Repeat("c", 64), "inventoryDigest": fmt.Sprintf("%x", sha256.Sum256(inv)), "report": []any{}, "inventory": inv, "sourceReview": map[string]any{"version": 1, "sha256": strings.Repeat("d", 64), "excludedMetadata": 3, "excludedRows": map[string]int{"agent": 0, "shared": 1, "client": 2}}}
	raw, _ := json.Marshal(value)
	if _, err := parseImportPreview(raw, testNamespaceID); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{strings.Replace(string(raw), "USER.md", "SOUL.md", 1), strings.Replace(string(raw), `"excludedMetadata":3`, `"excludedMetadata":null`, 1), strings.Replace(string(raw), `"agent":0`, `"agent":-1`, 1), strings.Replace(string(raw), `"client":2`, `"unknown":2`, 1), strings.Replace(string(raw), `"sourceReview":`, `"unrecognized":`, 1), strings.Replace(string(raw), `"size":3`, `"size":null`, 1), strings.Replace(string(raw), `"action":"omit"`, `"action":"copy"`, 1), strings.Replace(string(raw), value["expiresAt"].(string), "2000-01-01T00:00:00Z", 1)} {
		if _, err := parseImportPreview(jsontext.Value(bad), testNamespaceID); err == nil {
			t.Fatal("accepted changed inventory or expiry")
		}
	}
}

// Observe the transport on the wire, not merely whether the handler consumed
// the body. Neither an automatic 100 nor an unrelated 103 unlocks the file.
func TestGatewayImportArchiveWaitsForReservation(t *testing.T) {
	for _, tc := range []struct {
		name                 string
		autoContinue, accept bool
	}{
		{"auto-continue-refused", true, false}, {"elapsed-continue-timeout-refused", false, false}, {"reserved", true, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const contents = "synthetic archive bytes"
			checked := make(chan bool, 1)
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				ok := false
				defer func() { checked <- ok }()
				conn, rw, err := http.NewResponseController(w).Hijack()
				if err != nil {
					return
				}
				defer conn.Close()
				if r.Header.Get("Expect") != "100-continue" {
					return
				}
				delay := 200 * time.Millisecond
				if tc.autoContinue {
					if _, err = rw.WriteString("HTTP/1.1 100 Continue\r\n\r\n"); err != nil {
						return
					}
				} else {
					delay = 1500 * time.Millisecond // longer than Go's stock 1s ExpectContinueTimeout
				}
				if _, err = rw.WriteString("HTTP/1.1 103 Early Hints\r\nX-Occ-Import-Ready: not-reserved\r\n\r\n"); err != nil || rw.Flush() != nil {
					return
				}
				conn.SetReadDeadline(time.Now().Add(delay))
				if _, err = rw.Peek(1); !errors.Is(err, os.ErrDeadlineExceeded) {
					return
				}
				if tc.accept {
					conn.SetReadDeadline(time.Now().Add(4 * time.Second))
					if _, err = rw.WriteString("HTTP/1.1 103 Early Hints\r\nX-Occ-Import-Ready: reserved\r\n\r\n"); err != nil || rw.Flush() != nil {
						return
					}
					data := make([]byte, len(contents))
					if _, err = io.ReadFull(rw.Reader, data); err != nil || string(data) != contents {
						return
					}
				}
				_, err = rw.WriteString("HTTP/1.1 409 Conflict\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
				ok = err == nil && rw.Flush() == nil
			}))
			defer srv.Close()
			c, err := occclient.New(occclient.Config{URL: srv.URL, ServiceKeyFile: writeKeyFile(t, `{"data":{"key":"fixture"}}`), Timeout: 5 * time.Second})
			if err != nil {
				t.Fatal(err)
			}
			_, err = c.CreateGatewayImportPreview(testNamespaceID, occclient.GatewayImportTarget{Name: "example", Model: "openai/example", SourceID: "cs_11111111-1111-4111-8111-111111111111"}, strings.NewReader(contents), int64(len(contents)))
			if err == nil {
				t.Fatal("unexpected terminal success")
			}
			select {
			case ok := <-checked:
				if !ok {
					t.Fatal("archive was sent early or not delivered after reservation")
				}
			case <-time.After(5 * time.Second):
				t.Fatal("preview transport failed to finish")
			}
		})
	}
}

// Exercise the public producer and listener dispositions, not a simulated successful import.
func TestGatewayImportPreviewRefusalDiagnostics(t *testing.T) {
	const storage = "Gateway import requires durable preview storage."
	const managed = "Agent setting gatewayManagedMode is not supported by the selected Compute Driver."
	const protected = "Gateway import is unavailable. Ask the Installation operator to verify protected staging and restore support, then create a new preview."
	const transport = "This transport cannot deliver HTTP 103 Early Hints. Send the backup to the controller HTTP listener and wait for the reserved hint before uploading."
	const versions = "The backup and target OpenClaw package versions differ. Select a matching image or upgrade a separate source copy and create a new verified backup."

	detail := func(path, value string) occclient.ConfigurationErrorDetail {
		return occclient.ConfigurationErrorDetail{Code: "INVALID_VALUE", Path: path, Message: value}
	}
	conflict := func(message string, details ...occclient.ConfigurationErrorDetail) *occclient.APIError {
		return &occclient.APIError{Status: 409, Code: "RESOURCE_CONFLICT", Message: message, Details: details}
	}

	for _, tc := range []struct{ reason, message, action string }{
		{"unavailable", storage, "PostgreSQL-backed Installation"},
		{"unavailable", storage + " Use a PostgreSQL-backed Installation.", "PostgreSQL-backed Installation"},
		{"unavailable", managed, "select a Compute Driver that supports Gateway managed mode"},
		{"unavailable", managed + " Select a Compute Driver that supports Gateway managed mode.", "select a Compute Driver that supports Gateway managed mode"},
		{"unavailable", protected, "verify protected staging and restore support"},
		{"unavailable", "Protected Gateway import staging is unavailable.", "provide protected staging"},
		{"capacity", "The destination does not have the required protected capacity.", "restore protected capacity"},
		{"quota", "The backup exceeds a protected staging limit.", "staging limits"},
		{"expired", "The Gateway import preview is expired or unavailable.", "fresh preview"},
		{"expired", "No current Gateway import preview is available. Create a new preview for this destination before applying.", "fresh preview"},
		{"changed", "The selected destination or verified Gateway import changed. Create a new preview.", "verify the destination"},
		{"invalid_archive", "Compute could not verify the backup.", "openclaw backup verify"},
		{"unsupported_layout", "The backup layout is not supported for Gateway import.", "full SQLite backup"},
		{"incomplete_history", "Compute could not account for the complete session history.", "preserve"},
	} {
		api := conflict(tc.message, detail("/importPreview", tc.reason))
		got := gatewayOperationError(importPreviewRequest, testNamespaceID, api).Error()
		if !strings.HasPrefix(got, "OCC refused Gateway import: "+tc.reason+" (HTTP 409); ") || !strings.Contains(got, tc.action) {
			t.Errorf("%q: missing %q recovery: %s", tc.message, tc.action, got)
		}
	}

	unavailable := detail("/importPreview", "unavailable")
	mismatch := detail("/importPreview", "version_mismatch")
	source := detail("/sourceVersion", "2026.9.1-rc.3")
	target := detail("/targetVersion", "2026.9.2")
	api := conflict(versions, target, mismatch, source)
	got := gatewayOperationError(importReadRequest, testNamespaceID, api).Error()
	if !strings.Contains(got, "backup version 2026.9.1-rc.3 differs from target 2026.9.2") {
		t.Errorf("lost validated version guidance: %s", got)
	}

	listener := &occclient.APIError{Status: 400, Code: "INVALID_REQUEST", Message: transport}
	got = gatewayOperationError(importPreviewRequest, testNamespaceID, listener).Error()
	if !strings.Contains(got, "(HTTP 400); use the controller HTTP listener") || !strings.Contains(got, "reserved HTTP 103") {
		t.Errorf("missing listener guidance: %s", got)
	}

	// One matching string is not evidence for a prerequisite, version or transport diagnosis.
	const hidden = "private-detail"
	for _, tc := range []struct {
		op   importOperation
		api  *occclient.APIError
		want string
	}{
		{importPreviewRequest, conflict(storage+hidden, unavailable), "Gateway import preview not confirmed"},
		{importPreviewRequest, conflict(protected, detail("/importPreview", "capacity")), "Gateway import preview not confirmed"},
		{importPreviewRequest, conflict(managed, unavailable, unavailable), "Gateway import preview not confirmed"},
		{importPreviewRequest, conflict(storage, detail("/other", "unavailable")), "Gateway import preview not confirmed"},
		{importPreviewRequest, conflict(storage, occclient.ConfigurationErrorDetail{Path: "/importPreview", Code: "INVALID_REQUEST", Message: "unavailable"}), "Gateway import preview not confirmed"},
		{importPreviewRequest, &occclient.APIError{Status: 409, Code: "INVALID_REQUEST", Message: storage, Details: []occclient.ConfigurationErrorDetail{unavailable}}, "Gateway import preview not confirmed"},
		{importReadRequest, conflict(versions+hidden, mismatch, source, target), "owned Gateway preview not confirmed"},
		{importReadRequest, conflict(versions, mismatch, target, target), "owned Gateway preview not confirmed"},
		{importReadRequest, conflict(versions, mismatch, source, detail("/targetVersion", hidden)), "owned Gateway preview not confirmed"},
		{importPreviewRequest, &occclient.APIError{Status: 400, Code: "INVALID_REQUEST", Message: transport + hidden}, "Gateway import preview not confirmed"},
		{importPreviewRequest, &occclient.APIError{Status: 400, Code: "INVALID_REQUEST", Message: transport, Details: []occclient.ConfigurationErrorDetail{unavailable}}, "Gateway import preview not confirmed"},
		{importPreviewRequest, conflict(transport), "Gateway import preview not confirmed"},
		{importReadRequest, listener, "owned Gateway preview not confirmed"},
		{importApplyRequest, listener, "provisioning outcome not confirmed"},
		{importApplyRequest, conflict(storage, unavailable), "provisioning outcome not confirmed"},
	} {
		got := gatewayOperationError(tc.op, testNamespaceID, tc.api).Error()
		if !strings.HasPrefix(got, fmt.Sprintf("%s (HTTP %d);", tc.want, tc.api.Status)) || strings.Contains(got, hidden) {
			t.Errorf("%s: expected safe fallback for %+v: %s", tc.op, tc.api, got)
		}
	}
}

func TestGatewayImportRecoveryDiagnostics(t *testing.T) {
	const hidden = "private-detail"
	unconfirmed := []error{errors.New(hidden), &occclient.APIError{Status: 503, Code: "DEPENDENCY_UNAVAILABLE", Message: hidden},
		&occclient.APIError{Status: 403, Code: "FORBIDDEN", Message: genericRefusal + hidden},
		&occclient.APIError{Status: 401, Code: "UNAUTHENTICATED", Message: hidden, Location: "https://example.test/" + hidden}}
	for _, e := range unconfirmed {
		got := gatewayOperationError(importApplyRequest, testNamespaceID, e).Error()
		if !strings.Contains(got, "not confirmed") || !strings.Contains(got, "--resume") || strings.Contains(got, hidden) {
			t.Fatal("lost, redirected or unrecognized response misclassified")
		}
	}
	api := &occclient.APIError{Status: 401, Code: "UNAUTHENTICATED", Message: importAuthRequired}
	if !strings.Contains(gatewayOperationError(importApplyRequest, testNamespaceID, api).Error(), "bound to the original service key") {
		t.Fatal("replay suggested a new receipt identity")
	}
	if !strings.Contains(gatewayOperationError(importPreviewRequest, testNamespaceID, api).Error(), "current service key") {
		t.Fatal("preview lacks authentication remedy")
	}
	api.Status, api.Code, api.Message = 403, "FORBIDDEN", admittedNamespacePrefix+testNamespaceID+"; this request is outside it. Ask an Installation administrator to run it."
	other := "ns_22222222-2222-4222-8222-222222222222"
	if !strings.Contains(gatewayOperationError(importApplyRequest, other, api).Error(), "do not retarget") {
		t.Fatal("missing Namespace boundary")
	}
	api.Message += " " + hidden
	if !strings.Contains(gatewayOperationError(importApplyRequest, other, api).Error(), "not confirmed") {
		t.Fatal("accepted a near-match scope refusal")
	}
}

func TestGatewayImportCanceledPublicationLeavesNoReceipt(t *testing.T) {
	dir, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(dir, "confirmation.json")
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	err = saveGatewayReceipt(target, gatewayReceipt{}, func() error {
		if _, e := os.Lstat(target); e == nil {
			cancel()
		} else if !errors.Is(e, os.ErrNotExist) {
			return e
		}
		return ctx.Err()
	})
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("expected cancellation before handoff, got %v", err)
	}
	files, e := os.ReadDir(dir)
	if e != nil || len(files) != 0 {
		t.Fatal("canceled receipt publication left private state")
	}
	if e = saveGatewayReceipt(target, gatewayReceipt{}, func() error { return context.DeadlineExceeded }); !errors.Is(e, context.DeadlineExceeded) {
		t.Fatal("expired review published a receipt")
	}
	if _, e = os.Lstat(target); !errors.Is(e, os.ErrNotExist) {
		t.Fatal("expired review left a receipt")
	}
}

// Test display of typed work state. Only a real destination run qualifies
// the server's 202/replay behavior; no HTTP server supplies these inputs.
func TestGatewayImportFailedHandleGuidance(t *testing.T) {
	work := "agent-provisioning:" + strings.Repeat("1", 32)
	h := gatewayWorkHandle{RequestID: importTestReq, WorkID: work, Status: "failed"}
	err := h.check(testNamespaceID, importTestReq)
	path := "GET /namespaces/" + testNamespaceID + "/agents/provision/agent-provisioning%3A" + strings.Repeat("1", 32)
	if err == nil || !strings.Contains(err.Error(), path) || !strings.Contains(err.Error(), "keep the receipt") || strings.Contains(err.Error(), "not confirmed") {
		t.Fatal("accepted failed work did not identify its authorized status route")
	}
	for _, bad := range []gatewayWorkHandle{
		{importTestReq, work + "/wrong", "failed"},
		{"req_22222222-2222-4222-8222-222222222222", work, "failed"},
		{importTestReq, work, "unexpected"},
	} {
		if err := bad.check(testNamespaceID, importTestReq); err == nil || strings.Contains(err.Error(), "GET /") || !strings.Contains(err.Error(), "same receipt") {
			t.Fatal("unverified handle supplied a route or lost replay guidance")
		}
	}
}
