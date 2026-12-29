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
	if err := saveGatewayReceipt(path, r); err != nil {
		t.Fatal(err)
	}
	original, _ := os.ReadFile(path)
	if err := saveGatewayReceipt(path, r); err == nil {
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
		if f, err := openImportArchive(p); err == nil {
			f.Close()
			t.Fatal("archive followed link")
		}
		if _, err := readGatewayReceipt(p); err == nil {
			t.Fatal("read receipt alias")
		}
		if err := saveGatewayReceipt(p, gatewayReceipt{}); err == nil {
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
	if err == nil || forwarded.Load() || strings.Contains(gatewayRequestError(err).Error(), "private-marker") {
		t.Fatal("upload redirected or location disclosed")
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
