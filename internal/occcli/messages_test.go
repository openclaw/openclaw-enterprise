package occcli

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
)

// Messages occ writes itself name a plain cause and a next step instead of
// transport, parser or flag-library text (findings D740, D743, D745, D746).

func TestRejectedServiceKeyNamesTheKeyFileNotHeaderAdvice(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(writer http.ResponseWriter, _ *http.Request) {
		writer.Header().Set("content-type", "application/json")
		writer.WriteHeader(http.StatusUnauthorized)
		_, _ = writer.Write([]byte(`{"error":{"code":"UNAUTHENTICATED","message":"A valid session cookie or service API key is required: the credential sent is missing, invalid, expired, or revoked. Send service API keys in the x-api-key header; Authorization bearer tokens are not accepted."}}`))
	}))
	defer server.Close()
	keyFile := writeKeyFile(t, `{"data":{"key":"revoked-key-value"}}`)
	_, _, err := runHelp(t, "--url", server.URL, "--service-key-file", keyFile, "installation", "get")
	want := "OCC rejected the service key in " + keyFile + ": it is invalid, expired or revoked. Ask an Installation administrator for a new key."
	if err == nil || err.Error() != want {
		t.Fatalf("error = %v, want %q", err, want)
	}
	if strings.Contains(err.Error(), "revoked-key-value") {
		t.Fatal("the error must never print the key")
	}
}

func TestServiceKeyFileErrorsNameTheReason(t *testing.T) {
	const advice = ` Use a JSON file containing data.key, such as a prepared bootstrap key file or the response from "occ service-key create".`
	for _, test := range []struct {
		contents string
		reason   string
	}{
		{`{"data":{}}`, "has no data.key."},
		{`{"data":{"key":""}}`, "has no data.key."},
		{`{"data":{"key":"   "}}`, "has an empty data.key."},
		{`{"data":{"key":"abc\ndef"}}`, "has a data.key split over lines."},
		{`{"data":{"key":42}}`, "has no usable data.key (it must be a JSON string)."},
		{`{"data":{"key":"abc`, "is not JSON."},
		{`not json`, "is not JSON."},
	} {
		keyFile := writeKeyFile(t, test.contents)
		_, _, err := runHelp(t, "--url", "http://127.0.0.1:9", "--service-key-file", keyFile, "installation", "get")
		if want := "service-key file " + keyFile + " " + test.reason + advice; err == nil || err.Error() != want {
			t.Errorf("%q: error = %v, want %q", test.contents, err, want)
		}
	}
	missing := filepath.Join(t.TempDir(), "missing.json")
	_, _, err := runHelp(t, "--url", "http://127.0.0.1:9", "--service-key-file", missing, "installation", "get")
	if want := "service-key file " + missing + " does not exist. Set OCC_SERVICE_KEY_FILE (or --service-key-file) to the key file you were issued."; err == nil || err.Error() != want {
		t.Errorf("missing file: error = %v, want %q", err, want)
	}
	// A directory cannot be read as a file; the cause stays, without the path twice.
	directory := t.TempDir()
	_, _, err = runHelp(t, "--url", "http://127.0.0.1:9", "--service-key-file", directory, "installation", "get")
	if want := "failed to read service-key file " + directory + ": is a directory"; err == nil || err.Error() != want {
		t.Errorf("directory: error = %v, want %q", err, want)
	}
}

func TestUntrustedEndpointCertificateNamesTheCABundleSetting(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer server.Close()
	keyFile := writeKeyFile(t, `{"data":{"key":"test-key"}}`)
	_, notices, err := runHelp(t, "--url", server.URL, "--service-key-file", keyFile, "--ca-bundle=", "--namespace", testNamespaceID, "agent", "deploy", testAgentID)
	if strings.Contains(notices, "agent revisions") {
		t.Errorf("TLS rejected the connection before deployment, got recovery advice %q", notices)
	}
	if want := "the OCC endpoint's certificate is not trusted. Set OCC_CA_BUNDLE (or --ca-bundle) to your Installation's CA bundle."; err == nil || err.Error() != want {
		t.Fatalf("error = %v, want %q", err, want)
	}
	// A bundle that does not sign the endpoint names the bundle it used.
	// (httptest servers share one certificate, so the bundle holds a new one.)
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "other CA"}, NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign}
	otherCA, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	bundle := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(bundle, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: otherCA}), 0o600); err != nil {
		t.Fatal(err)
	}
	_, _, err = runHelp(t, "--url", server.URL, "--service-key-file", keyFile, "--ca-bundle", bundle, "installation", "get")
	if want := "the OCC endpoint's certificate is not trusted by the CA bundle " + bundle + ". Set OCC_CA_BUNDLE (or --ca-bundle) to your Installation's CA bundle."; err == nil || err.Error() != want {
		t.Fatalf("error = %v, want %q", err, want)
	}
	// A trusted certificate for another name says so and keeps the cause.
	trusted := filepath.Join(t.TempDir(), "server.pem")
	if err := os.WriteFile(trusted, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	localhost := strings.Replace(server.URL, "127.0.0.1", "localhost", 1)
	_, notices, err = runHelp(t, "--url", localhost, "--service-key-file", keyFile, "--ca-bundle", trusted, "--namespace", testNamespaceID, "agent", "deploy", testAgentID)
	if strings.Contains(notices, "agent revisions") {
		t.Errorf("TLS rejected the connection before deployment, got recovery advice %q", notices)
	}
	if err == nil || !strings.HasPrefix(err.Error(), "OCC operation failed: the OCC endpoint's certificate is not valid for localhost; check OCC_URL: ") {
		t.Fatalf("hostname mismatch error = %v", err)
	}
}

func TestLogsSinceNamesTheAcceptedUnits(t *testing.T) {
	_, _, err := runHelp(t, "agent", "logs", testAgentID, "--source", "gateway", "--since", "3d")
	if want := `invalid argument "3d" for "--since" flag: use h, m or s, for example 12h or 90m; at most 24h`; err == nil || err.Error() != want {
		t.Fatalf("error = %v, want %q", err, want)
	}
}

func TestMissingCommandsPointAtWhatOCCOffers(t *testing.T) {
	for _, name := range []string{"OCC_URL", "OCC_SERVICE_KEY_FILE", "OCC_CA_BUNDLE", "OCC_TIMEOUT_SECONDS", "OCC_NAMESPACE"} {
		t.Setenv(name, "")
	}
	const signIn = "occ has no sign-in command: it uses a service key file. Set OCC_SERVICE_KEY_FILE to the key an Installation administrator issued you."
	for _, test := range []struct {
		args []string
		want string
	}{
		{[]string{"login"}, `unknown command "login" for "occ". ` + signIn},
		{[]string{"auth", "login"}, `unknown command "auth" for "occ". ` + signIn},
		{[]string{"device-login"}, `unknown command "device-login" for "occ". ` + signIn},
		{[]string{"whoami"}, `unknown command "whoami" for "occ". ` + signIn},
		{[]string{"configuration", "list"}, `unknown command "list" for "occ configuration". occ has no configuration list; the CONFIGURATION column of "occ agent list" shows each Agent's Configuration ID.`},
		// A one-letter typo of a subcommand gets a suggestion (finding D765).
		{[]string{"agent", "lst"}, `unknown command "lst" for "occ agent"; did you mean "occ agent list"?`},
		{[]string{"agent", "gat"}, `unknown command "gat" for "occ agent"; did you mean "occ agent get"?`},
		// A prefix suggests only one unambiguous command, and only from two characters.
		{[]string{"agent", "up"}, `unknown command "up" for "occ agent"; did you mean "occ agent update"?`},
		{[]string{"agent", "revi"}, `unknown command "revi" for "occ agent"`},
		{[]string{"agent", "de"}, `unknown command "de" for "occ agent"`},
		{[]string{"agent", "u"}, `unknown command "u" for "occ agent"`},
		{[]string{"agent", ""}, `unknown command "" for "occ agent"`},
		// Anything else keeps cobra's text: "lst" is two edits from "get".
		{[]string{"configuration", "lst"}, `unknown command "lst" for "occ configuration"`},
	} {
		out, _, err := runHelp(t, test.args...)
		if err == nil || err.Error() != test.want {
			t.Errorf("occ %v error = %v, want %q", test.args, err, test.want)
		}
		if out != "" {
			t.Errorf("occ %v stdout = %q, want nothing", test.args, out)
		}
	}
}

func TestEmptyListsSayTheyAreFilteredByReadAccess(t *testing.T) {
	namespacePath := "GET /namespaces/" + testNamespaceID
	agentPath := namespacePath + "/agents/" + testAgentID
	for _, test := range []struct {
		args      []string
		responses map[string]string
		want      string
	}{
		{[]string{"agent", "list"}, map[string]string{namespacePath + "/agents": `[]`}, "No Agents you can read.\n"},
		{[]string{"service-account", "list"}, map[string]string{namespacePath + "/service-accounts": `[]`}, "No ServiceAccounts you can read.\n"},
		{
			[]string{"agent", "revisions", testAgentID},
			map[string]string{agentPath: `{"id":"` + testAgentID + `"}`, agentPath + "/revisions": `[]`},
			"No revisions you can read. Revisions need AgentRevision read; ask an Installation administrator.\n",
		},
	} {
		out, _, err := runOCC(t, test.responses, append([]string{"--namespace", testNamespaceID}, test.args...)...)
		if err != nil || out != test.want {
			t.Errorf("occ %v = %q, %v; want %q", test.args, out, err, test.want)
		}
	}
	// Structured output stays an empty array.
	out, _, err := runOCC(t, map[string]string{"GET /namespaces/" + testNamespaceID + "/agents": `[]`}, "--namespace", testNamespaceID, "agent", "list", "-o", "json")
	if err != nil || strings.TrimSpace(out) != "[]" {
		t.Errorf("agent list -o json = %q, %v", out, err)
	}
}

func TestDeployNamesANewRevisionTheDeployerCannotRead(t *testing.T) {
	agentPath := "/namespaces/" + testNamespaceID + "/agents/" + testAgentID
	const configurationID = "cfg_77777777-7777-4777-8777-777777777777"
	revision := `{"id":"` + testRevision1ID + `","revision":2,"namespaceId":"` + testNamespaceID + `","agentId":"` + testAgentID + `","configurationId":"` + configurationID + `"}`
	notice := "notice: you cannot read new revision " + testRevision1ID + ", so deployment-status and logs cannot show its outcome. Ask an Installation administrator for AgentRevision read on it.\n"
	for _, test := range []struct {
		name   string
		status string
		want   string
	}{
		{"unreadable", `raw:403 {"error":{"code":"FORBIDDEN","message":"Not authorized: this needs AgentRevision read on AgentRevision ` + testRevision1ID + `."}}`, notice},
		{"readable", `{"id":"` + testRevision1ID + `","status":"pending"}`, ""},
	} {
		out, errOut, requested, err := runOCCWithNotices(t, map[string]string{
			"POST " + agentPath + "/deploy":                        revision,
			"GET " + agentPath + "/deployments/" + testRevision1ID: test.status,
		}, "--namespace", testNamespaceID, "agent", "deploy", testAgentID, "-o", "json")
		if err != nil || !strings.Contains(out, testRevision1ID) || !strings.Contains(out, configurationID) {
			t.Fatalf("%s: deploy = %q, %v", test.name, out, err)
		}
		if errOut != test.want {
			t.Errorf("%s: stderr = %q, want %q", test.name, errOut, test.want)
		}
		if want := []string{"POST " + agentPath + "/deploy", "GET " + agentPath + "/deployments/" + testRevision1ID}; !slices.Equal(requested, want) {
			t.Errorf("%s: requests = %v, want %v", test.name, requested, want)
		}
	}
}

func TestOrdinaryDeployLostResponseAdvisesCheckingRevisions(t *testing.T) {
	path := "/namespaces/" + testNamespaceID + "/agents/" + testAgentID + "/deploy"
	for _, proto := range []string{"HTTP/1.1", "HTTP/2.0"} {
		t.Run(proto, func(t *testing.T) {
			notices := runOCCWithDroppedReply(t, proto, path, "--namespace", testNamespaceID, "agent", "deploy", testAgentID)
			assertOrdinaryDeployRecovery(t, notices)
		})
	}
}

func assertOrdinaryDeployRecovery(t *testing.T, notices string) {
	t.Helper()
	prefix := "occ --namespace " + testNamespaceID + " agent "
	if !strings.Contains(notices, prefix+"revisions "+testAgentID) ||
		!strings.Contains(notices, prefix+"deployment-status "+testAgentID+" REVISION_ID") ||
		strings.Contains(notices, "recover-first-deployment") {
		t.Errorf("stderr = %q, want guidance to check the Agent's revisions", notices)
	}
}

func TestOrdinaryDeployHTTPFailure(t *testing.T) {
	const path = "/namespaces/" + testNamespaceID + "/agents/" + testAgentID + "/deploy"
	const unknown = "The operation outcome is unknown. Do not retry automatically; inspect current state before a deliberate new action."
	const revision = `{"data":{"id":"` + testRevision1ID + `","namespaceId":"` + testNamespaceID + `","agentId":"` + testAgentID + `"},"meta":{"requestId":"untrusted-value"}}`
	const failure = `{"error":{"code":"FORBIDDEN","message":"untrusted-value"}}`
	for _, test := range []struct {
		status      int
		body        string
		delay       time.Duration
		want        string
		badChecksum bool
	}{
		{408, "", 0, "HTTP 408", false},
		{502, "Bad Gateway", 67 * time.Second, "HTTP 502", false},
		{503, `{"error":{"code":"DEPENDENCY_UNAVAILABLE","message":"` + unknown + `"}}`, 67 * time.Second, "HTTP 503): DEPENDENCY_UNAVAILABLE: " + unknown, false},
		{429, `{"error":{"code":"RATE_LIMITED","message":"Too many requests."}}`, 67 * time.Second, "HTTP 429): RATE_LIMITED: Too many requests.", false},
		{502, failure, 67 * time.Second, "HTTP 502", true},
		{408, failure, 0, "HTTP 408", true},
		{202, revision, 67 * time.Second, "HTTP 202", true},
	} {
		name := http.StatusText(test.status)
		if test.badChecksum {
			name += " with invalid gzip checksum"
		}
		t.Run(name, func(t *testing.T) {
			body := []byte(test.body)
			if test.badChecksum {
				var buf bytes.Buffer
				compressed := gzip.NewWriter(&buf)
				if _, err := compressed.Write(body); err != nil {
					t.Fatal(err)
				}
				if err := compressed.Close(); err != nil {
					t.Fatal(err)
				}
				// The reader can return the entire JSON document before rejecting the checksum.
				body = buf.Bytes()
				body[len(body)-8] ^= 1
			}
			var calls atomic.Int32
			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.Method != http.MethodPost || r.URL.RequestURI() != path {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.RequestURI())
				}
				if test.delay > 0 {
					w.Header().Set("Retry-After", "67")
				}
				if test.badChecksum {
					w.Header().Set("Content-Encoding", "gzip")
				}
				w.WriteHeader(test.status)
				_, _ = w.Write(body)
			})
			out, notices, err := runOCCAgainst(t, handler, "--ca-bundle=", "--namespace", testNamespaceID, "agent", "deploy", testAgentID, "-o", "json")
			var apiErr *occclient.APIError
			if !errors.As(err, &apiErr) || apiErr.Status != test.status || apiErr.RetryAfter != test.delay || !strings.Contains(err.Error(), test.want) {
				t.Fatalf("error = %v, want %q with delay %v", err, test.want, test.delay)
			}
			if test.badChecksum && (!errors.Is(err, gzip.ErrChecksum) || apiErr.Code != "" || strings.Contains(notices+err.Error(), "untrusted-value")) {
				t.Errorf("want checksum failure without response data: %q, %v", notices, err)
			}
			if out != "" || calls.Load() != 1 {
				t.Fatalf("stdout = %q, requests = %d, want no output and one POST", out, calls.Load())
			}
			if test.status == http.StatusTooManyRequests {
				if notices != "" || err.Error() != apiErr.Error() || !strings.Contains(err.Error(), "Retry after 67s.") {
					t.Errorf("rate limit lost its usual guidance: %q, %v", notices, err)
				}
				return
			}
			assertOrdinaryDeployRecovery(t, notices)
			diagnostic := notices + err.Error()
			if !strings.Contains(notices, "Do not retry") || strings.Contains(diagnostic, "Retry after ") {
				t.Errorf("want guidance against retrying the deploy: %q", diagnostic)
			}
			if strings.Contains(diagnostic, "Retry-After delay of 67s") != (test.delay > 0) {
				t.Errorf("want only the reported delay, without a retry instruction: %q", diagnostic)
			}
		})
	}
}

func TestOrdinaryDeployAuditLookup(t *testing.T) {
	const id = "req_11111111-1111-4111-8111-111111111111"
	const other = "req_22222222-2222-4222-8222-222222222222"
	const contentType = "application/json; charset=utf-8"
	const message = "A required platform dependency is unavailable."
	const problem = `"error":{"code":"DEPENDENCY_UNAVAILABLE","message":"` + message + `"}`
	const field = `"requestId":"` + id + `"`
	const body = `{` + problem + `,"meta":{` + field + `}}`
	for _, test := range []struct {
		name        string
		status      int
		contentType string
		ids         []string
		body        string
		wantHint    bool
	}{
		{"matching reply", 503, contentType, []string{id}, body, true},
		{"no header", 503, contentType, nil, body, false},
		{"no metadata", 503, contentType, []string{id}, `{` + problem + `}`, false},
		{"different request", 503, contentType, []string{other}, body, false},
		{"duplicate header", 503, contentType, []string{id, id}, body, false},
		{"conflicting trailer", 503, contentType, []string{id}, body, false},
		{"duplicate member", 503, contentType, []string{id}, `{` + problem + `,"meta":{` + field + `,"request\u0049d":"` + id + `"}}`, false},
		{"invalid ID", 503, contentType, []string{"private-value"}, strings.Replace(body, id, "private-value", 1), false},
		{"message at limit", 503, contentType, []string{id}, strings.Replace(body, message, strings.Repeat("é", 256), 1), true},
		{"oversized message", 503, contentType, []string{id}, strings.Replace(body, message, strings.Repeat("a", 257), 1), false},
		{"control in message", 503, contentType, []string{id}, strings.Replace(body, message, `line\nbreak`, 1), false},
		{"unexpected metadata", 503, contentType, []string{id}, strings.Replace(body, field, field+`,"extra":"private-value"`, 1), false},
		{"conflicting success", 503, contentType, []string{id}, `{"data":{},` + body[1:], false},
		{"unexpected details", 503, contentType, []string{id}, strings.Replace(body, problem, problem[:len(problem)-1]+`,"details":null}`, 1), false},
		{"truncated", 503, contentType, []string{id}, body[:len(body)-1], false},
		{"gateway page", 503, "text/html", []string{id}, body, false},
		{"other error", 503, contentType, []string{id}, strings.Replace(body, "DEPENDENCY_UNAVAILABLE", "NOT_IMPLEMENTED", 1), false},
		{"other status", 502, contentType, []string{id}, body, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			var calls atomic.Int32
			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.Method != http.MethodPost || r.URL.RequestURI() != "/namespaces/"+testNamespaceID+"/agents/"+testAgentID+"/deploy" {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.RequestURI())
				}
				w.Header().Set("Content-Type", test.contentType)
				for _, value := range test.ids {
					w.Header().Add("X-Request-ID", value)
				}
				w.WriteHeader(test.status)
				_, _ = io.WriteString(w, test.body)
				if test.name == "conflicting trailer" {
					w.(http.Flusher).Flush()
					w.Header().Set(http.TrailerPrefix+"X-Request-ID", other)
				}
			})
			out, notices, err := runOCCAgainst(t, handler, "--ca-bundle=", "--namespace", testNamespaceID, "agent", "deploy", testAgentID, "-o", "json")
			if err == nil || out != "" || calls.Load() != 1 {
				t.Fatalf("stdout = %q, error = %v, requests = %d", out, err, calls.Load())
			}
			assertOrdinaryDeployRecovery(t, notices)
			if strings.Contains(notices, "audit lookup hint") != test.wantHint ||
				strings.Contains(notices, id) != test.wantHint ||
				strings.Contains(notices, other) || strings.Contains(notices+err.Error(), "private-value") {
				t.Errorf("unexpected lookup guidance: %q, %v", notices, err)
			}
		})
	}
}

func TestOrdinaryDeployRejectsUnconfirmedRevision(t *testing.T) {
	post := "POST /namespaces/" + testNamespaceID + "/agents/" + testAgentID + "/deploy"
	const id = `"id":"` + testRevision1ID + `"`
	const namespace = `"namespaceId":"` + testNamespaceID + `"`
	const agent = `"agentId":"` + testAgentID + `"`
	for _, test := range []struct {
		name string
		data string
	}{
		{"malformed", `{"private":"untrusted-value"`},
		{"null", `null`},
		{"missing revision", `{` + namespace + `,` + agent + `}`},
		{"invalid revision", `{"id":"rev_untrusted-value",` + namespace + `,` + agent + `}`},
		{"missing Namespace", `{` + id + `,` + agent + `}`},
		{"different Namespace", `{` + id + `,"namespaceId":"ns_66666666-6666-4666-8666-666666666666",` + agent + `}`},
		{"missing Agent", `{` + id + `,` + namespace + `}`},
		{"different Agent", `{` + id + `,` + namespace + `,"agentId":"agt_66666666-6666-4666-8666-666666666666"}`},
	} {
		t.Run(test.name, func(t *testing.T) {
			out, notices, requests, err := runOCCWithNotices(t, map[string]string{
				post: `raw:202 {"data":` + test.data + `,"meta":{"requestId":"untrusted-value"}}`,
			}, "--namespace", testNamespaceID, "agent", "deploy", testAgentID, "-o", "json")
			if err == nil || out != "" || !slices.Equal(requests, []string{post}) {
				t.Fatalf("error = %v, stdout = %q, requests = %v; want failure after one POST with no output", err, out, requests)
			}
			if strings.Contains(notices+err.Error(), "untrusted-value") {
				t.Fatal("invalid deployment response leaked")
			}
			assertOrdinaryDeployRecovery(t, notices)
		})
	}
}

func TestNamespaceCreateLostResponseAdvisesCheckingNamespaces(t *testing.T) {
	const name = "team-support"
	const existing = "adopted-support"
	for _, proto := range []string{"HTTP/1.1", "HTTP/2.0"} {
		t.Run(proto, func(t *testing.T) {
			notices := runOCCWithDroppedReply(t, proto, "/namespaces", "namespace", "create", name, "--existing-namespace", existing)
			assertNamespaceCreateRecovery(t, notices, name, existing)
		})
	}
}

func assertNamespaceCreateRecovery(t *testing.T, notices, name, existing string) {
	t.Helper()
	for _, want := range []string{
		"Namespace creation outcome is unconfirmed",
		"Do not resend",
		"same connection options",
		"occ namespace list",
		"occ namespace get ID",
		"request may still commit",
		"permissions may hide the Namespace",
		"check the audit log",
	} {
		if !strings.Contains(notices, want) {
			t.Errorf("stderr = %q, want %q", notices, want)
		}
	}
	if strings.Contains(notices, name) || strings.Contains(notices, existing) {
		t.Error("the recovery notice echoed a create argument")
	}
}

func runOCCWithDroppedReply(t *testing.T, proto, path string, args ...string) string {
	t.Helper()
	var calls atomic.Int32
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost || r.URL.RequestURI() != path {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.RequestURI())
			http.NotFound(w, r)
			return
		}
		// Prove receipt, not a commit. Abort before headers on either protocol.
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			t.Error(err)
			return
		}
		calls.Add(1)
		panic(http.ErrAbortHandler)
	})
	out, notices, err := runOCCOverTLS(t, proto, handler, args...)
	var requestErr *url.Error
	if !errors.As(err, &requestErr) || requestErr.Err == nil || calls.Load() != 1 || out != "" {
		t.Fatalf("error = %v, requests = %d, stdout = %q; want the transport error, one POST, and no output", err, calls.Load(), out)
	}
	if err.Error() != "OCC operation failed: "+requestErr.Error() || (proto == "HTTP/1.1" && !errors.Is(err, io.EOF)) {
		t.Errorf("lost original transport failure: %v", err)
	}
	if strings.Contains(notices+err.Error(), "test-key") {
		t.Error("the failure exposed the service key")
	}
	return notices
}

func runOCCOverTLS(t *testing.T, proto string, handler http.Handler, args ...string) (string, string, error) {
	t.Helper()
	server := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Proto != proto {
			t.Errorf("negotiated %s, want %s", r.Proto, proto)
		}
		handler.ServeHTTP(w, r)
	}))
	server.EnableHTTP2 = proto == "HTTP/2.0"
	server.StartTLS()
	defer server.Close()
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: server.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	keyFile := writeKeyFile(t, `{"data":{"key":"test-key"}}`)
	options := []string{"--url", server.URL, "--service-key-file", keyFile, "--ca-bundle", ca, "--output", "json"}
	return runOCCWithArgs(append(options, args...)...)
}

func TestMutationHTTPRepliesKeepTheirOutcome(t *testing.T) {
	const agent = "/namespaces/" + testNamespaceID + "/agents/" + testAgentID
	const deploy = "POST " + agent + "/deploy"
	const status = "GET " + agent + "/deployments/" + testRevision1ID
	const create = "POST /namespaces"
	const modelURL = "https://models.example.test/v1"
	const sourceID = "cs_44444444-4444-4444-8444-444444444444"
	const admittedAt = "2026-10-01T12:05:00.000Z"
	// Use raw replies even for the GET: fakeOCC's default envelope has no typed request ID.
	responses := map[string]string{
		deploy: fmt.Sprintf(`raw:202 {
			"data": {
				"id": %q, "namespaceId": %q, "agentId": %q, "revision": 1,
				"backendId": null, "development": false, "gatewayManagedMode": true, "platformDrivers": [],
				"configurationId": "cfg_55555555-5555-4555-8555-555555555555",
				"configurationKind": "agent", "configurationGeneration": 1,
				"configuration": {
					"gateway": {"mode": "local", "bind": "lan", "controlUi": {"enabled": false},
						"auth": {"password": {"source": "env", "provider": "default", "id": "OPENCLAW_GATEWAY_PASSWORD"}}},
					"agents": {"defaults": {
						"model": "openai/gpt-4.1", "models": {"openai/gpt-4.1": {"agentRuntime": {"id": "openclaw"}}},
						"workspace": "/sandbox/oce/workspace", "sandbox": {"mode": "off"}
					}, "entries": {"main": {"identity": {"name": "Support"}}}},
					"models": {"providers": {"openai": {"baseUrl": %q, "api": "openai-responses",
						"models": [{"id": "gpt-4.1", "name": "gpt-4.1"}]}}},
					"tools": {"exec": {"applyPatch": {"workspaceOnly": true}, "mode": "full", "strictInlineEval": false}},
					"logging": {"level": "info", "consoleLevel": "info", "consoleStyle": "json"},
					"diagnostics": {"otel": {"logs": false}}
				},
				"compute": {"id": "compute-kubernetes", "implementation": "kubernetes"}, "sandboxDriverId": "openshell-sandbox",
				"harness": {"id": "openclaw", "version": "1", "mode": "dedicated", "overrides": {},
					"configuration": {"modelProvider": {"protocol": "openai-responses", "baseUrl": %q, "supportsStandaloneWebSearch": false}}},
				"harnessAuth": {"method": "credential_source", "sourceId": %q},
				"credentialSources": [{"sourceId": %q}], "createdAt": %q
			},
			"meta": {"requestId": "req_66666666-6666-4666-8666-666666666666"}
		}`, testRevision1ID, testNamespaceID, testAgentID, modelURL, modelURL, sourceID, sourceID, admittedAt),
		status: fmt.Sprintf(`raw:200 {
			"data": {
				"deploymentId": %q, "namespaceId": %q, "agentId": %q, "status": "queued",
				"progress": {"lastAttempt": null, "nextAttemptAt": %q}, "cleanup": null, "error": null, "warnings": []
			},
			"meta": {"requestId": "req_77777777-7777-4777-8777-777777777777"}
		}`, testRevision1ID, testNamespaceID, testAgentID, admittedAt),
		create: fmt.Sprintf(`raw:201 {
			"data": {"id": %q, "name": "team-support", "status": "provisioning", "createdAt": "2026-10-01T12:00:00.000Z"},
			"meta": {"requestId": "req_88888888-8888-4888-8888-888888888888"}
		}`, testNamespaceID),
	}
	for _, test := range []struct {
		name     string
		args     []string
		requests []string
		id       string
	}{
		// Only a successful deploy checks read access to the returned revision.
		{"deploy", []string{"--namespace", testNamespaceID, "agent", "deploy", testAgentID}, []string{deploy, status}, testRevision1ID},
		{"create", []string{"namespace", "create", "team-support"}, []string{create}, testNamespaceID},
	} {
		for _, proto := range []string{"HTTP/1.1", "HTTP/2.0"} {
			t.Run(test.name+"/"+proto, func(t *testing.T) {
				run := func(server *fakeOCC, want []string) (string, string, error) {
					t.Helper()
					out, notices, err := runOCCOverTLS(t, proto, server, test.args...)
					server.mu.Lock()
					defer server.mu.Unlock()
					if !slices.Equal(server.requested, want) {
						t.Errorf("requests = %v, want %v", server.requested, want)
					}
					return out, notices, err
				}
				out, notices, err := run(&fakeOCC{responses: responses}, test.requests)
				if err != nil || notices != "" || !strings.Contains(out, test.id) {
					t.Errorf("success: error = %v, stdout = %q, stderr = %q", err, out, notices)
				}
				const refusal = `raw:403 {
					"error": {"code": "FORBIDDEN", "message": "The operation is not permitted."},
					"meta": {"requestId": "req_99999999-9999-4999-8999-999999999999"}
				}`
				refused := &fakeOCC{responses: map[string]string{test.requests[0]: refusal}}
				out, notices, err = run(refused, test.requests[:1])
				var apiErr *occclient.APIError
				if !errors.As(err, &apiErr) || apiErr.Status != http.StatusForbidden ||
					apiErr.Code != "FORBIDDEN" || apiErr.Message != "The operation is not permitted." ||
					out != "" || notices != "" {
					t.Errorf("refusal: error = %v, stdout = %q, stderr = %q", err, out, notices)
				}
			})
		}
	}
}

func TestLostMutationReplyWithWrappedNetworkError(t *testing.T) {
	for _, test := range []struct {
		op           string
		wroteHeaders bool
		want         bool
	}{
		{"remote error", true, true},
		{"remote error", false, false},
		{"dial", false, false},
		{"read", false, true},
		{"write", false, true},
	} {
		cause := &net.OpError{Op: test.op, Err: errors.New("transport stopped")}
		request := &url.Error{Op: "Post", URL: "http://localhost", Err: cause}
		err := fmt.Errorf("OCC operation failed: %w", request)
		if got := lostMutationReply(err, test.wroteHeaders); got != test.want {
			t.Errorf("op = %q, wroteHeaders = %t: lost reply = %t, want %t", test.op, test.wroteHeaders, got, test.want)
		}
	}
}

func TestUnsentMutationTransportErrorDoesNotSuggestRecovery(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("unexpected request")
	}))
	defer server.Close()
	// net/http rejects the header locally, but still returns a *url.Error.
	keyFile := writeKeyFile(t, `{"data":{"key":"invalid\u0001"}}`)
	for _, args := range [][]string{
		{"--namespace", testNamespaceID, "agent", "deploy", testAgentID},
		{"namespace", "create", "team-support"},
	} {
		options := []string{"--url", server.URL, "--service-key-file", keyFile, "--ca-bundle="}
		out, notices, err := runOCCWithArgs(append(options, args...)...)
		var requestErr *url.Error
		if !errors.As(err, &requestErr) || out != "" || notices != "" {
			t.Errorf("%v: error = %v, stdout = %q, stderr = %q; want only the local transport error", args, err, out, notices)
		}
	}
}

func TestOrdinaryDeployRefusalKeepsAPIError(t *testing.T) {
	post := "POST /namespaces/" + testNamespaceID + "/agents/" + testAgentID + "/deploy"
	assertMutationRefusalKeepsAPIError(t, post, "--namespace", testNamespaceID, "agent", "deploy", testAgentID)
}

func TestOrdinaryStopRefusalKeepsAPIError(t *testing.T) {
	assertMutationRefusalKeepsAPIError(t, stopRequest, "--namespace", testNamespaceID, "agent", "stop", testAgentID)
}

func TestNamespaceCreateRefusalKeepsAPIError(t *testing.T) {
	assertMutationRefusalKeepsAPIError(t, "POST /namespaces", "namespace", "create", "team-support")
}

func assertMutationRefusalKeepsAPIError(t *testing.T, post string, args ...string) {
	t.Helper()
	out, notices, requests, err := runOCCWithNotices(t, map[string]string{
		post: `raw:403 {"error":{"code":"FORBIDDEN","message":"The operation is not permitted."}}`,
	}, append([]string{"--ca-bundle="}, args...)...)
	var apiErr *occclient.APIError
	if !errors.As(err, &apiErr) || apiErr.Status != http.StatusForbidden || !slices.Equal(requests, []string{post}) {
		t.Fatalf("error = %v, requests = %v; want HTTP 403 from one %s", err, requests, post)
	}
	if out != "" || notices != "" {
		t.Errorf("stdout = %q, stderr = %q; a refusal should carry only the API error", out, notices)
	}
}

func TestLogsFollowSaysAccessChangedAfterARefusalMidFollow(t *testing.T) {
	recordSleeps(t)
	stub := &runtimeLogStub{t: t, activeID: "rev_00000000-0000-4000-8000-000000000001", pages: []func(http.ResponseWriter, url.Values){
		logPage("v1.first.sig", logLine(1, "info", "ready")),
		logError(http.StatusForbidden, "FORBIDDEN", nil),
	}}
	out, _, err := runLogsCommand(t, context.Background(), stub, "agent", "logs", "agt_00000000-0000-4000-8000-000000000001", "--source", "gateway", "--follow")
	want := "your access to Agent agt_00000000-0000-4000-8000-000000000001 changed while following its logs; log text now needs Agent read_logs (or Agent administer). Ask an Installation administrator if you still need it."
	if err == nil || err.Error() != want {
		t.Fatalf("error = %v, want %q", err, want)
	}
	if !strings.Contains(out, "ready") {
		t.Fatalf("stdout = %q, want the line read before the refusal", out)
	}
}

// Finding D765: argument-count refusals name the IDs the command takes and the
// next step instead of cobra's "accepts between 1 and 1 arg(s), received 2".
func TestArgumentCountRefusalsNameTheExpectedIDs(t *testing.T) {
	inNamespace := "occ --namespace " + testNamespaceID
	for _, test := range []struct {
		args []string
		want string
	}{
		{[]string{"agent", "runtime", testAgentID, testRevision1ID}, "occ agent runtime takes one Agent ID but got 2 arguments; pass the revision with --revision"},
		{[]string{"agent", "logs", testAgentID, testRevision1ID, "--source", "gateway"}, "occ agent logs takes one Agent ID but got 2 arguments; pass the revision with --revision"},
		{[]string{"agent", "get", testAgentID, testAgentID}, "occ agent get takes one Agent ID but got 2 arguments"},
		{[]string{"agent", "get"}, `occ agent get takes one Agent ID but got none; run "` + inNamespace + ` agent list" to find the Agent ID`},
		{[]string{"agent", "credential-withdrawal", "request", testAgentID}, `occ agent credential-withdrawal request takes an Agent ID and a credential source ID but got 1 argument; run "` + inNamespace + ` credential-source list" to find the credential source ID`},
		{[]string{"agent", "deployment-status", testAgentID, testRevision1ID, testRevision1ID}, "occ agent deployment-status takes an Agent ID and an optional deployment ID but got 3 arguments"},
		{[]string{"iam", "role", "get"}, "occ iam role get takes one Role ID but got none"},
	} {
		_, requested, err := runOCC(t, map[string]string{}, append([]string{"--namespace", testNamespaceID}, test.args...)...)
		if err == nil || err.Error() != test.want {
			t.Errorf("occ %v error = %v, want %q", test.args, err, test.want)
		}
		if len(requested) != 0 {
			t.Errorf("occ %v requests = %v, want none", test.args, requested)
		}
	}
}

// Finding D765: an ID of the wrong kind is named as an ID, with the expected
// prefix, instead of being told that OCC does not accept names.
func TestWrongKindIDsNameTheExpectedPrefix(t *testing.T) {
	inNamespace := "occ --namespace " + testNamespaceID
	const configurationID = "cfg_77777777-7777-4777-8777-777777777777"
	const unknownKindID = "crs_77777777-7777-4777-8777-777777777777"
	for _, test := range []struct {
		args []string
		want string
	}{
		{[]string{"credential-source", "get", unknownKindID}, wrongKindIDRefusal(unknownKindID, "", "credential source", "cs_", inNamespace+" credential-source list")},
		{[]string{"agent", "get", configurationID}, wrongKindIDRefusal(configurationID, "a Configuration ID", "Agent", "agt_", inNamespace+" agent list")},
		{[]string{"agent", "deployment-status", testAgentID, testAgentID}, wrongKindIDRefusal(testAgentID, "an Agent ID", "deployment", "rev_", inNamespace+" agent revisions AGENT_ID")},
		// A name keeps the name refusal.
		{[]string{"agent", "get", "crs_agent"}, nameNotIDRefusal("crs_agent", "Agent", "agt_", inNamespace+" agent list")},
	} {
		_, requested, err := runOCC(t, map[string]string{}, append([]string{"--namespace", testNamespaceID}, test.args...)...)
		if err == nil || err.Error() != test.want {
			t.Errorf("occ %v error = %v, want %q", test.args, err, test.want)
		}
		if len(requested) != 0 {
			t.Errorf("occ %v requests = %v, want none", test.args, requested)
		}
	}
}

// Finding D765: a refused connection names the endpoint and the plain cause,
// not the Go request and dial text.
func TestUnreachableEndpointNamesTheURLAndTheCause(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	closed := server.URL
	server.Close()
	keyFile := writeKeyFile(t, `{"data":{"key":"test-key"}}`)
	for _, args := range [][]string{
		{"installation", "get"},
		{"namespace", "create", "team-support"},
		{"--namespace", testNamespaceID, "agent", "deploy", testAgentID},
		{"--namespace", testNamespaceID, "agent", "deploy-first", testAgentID, "--key", "review-1", "--configuration", "cfg_55555555-5555-4555-8555-555555555555", "--generation", "1"},
	} {
		_, notices, err := runHelp(t, append([]string{"--url", closed, "--service-key-file", keyFile}, args...)...)
		if want := "cannot connect to OCC at " + closed + " (connection refused). Check OCC_URL (or --url)."; err == nil || err.Error() != want {
			t.Fatalf("error = %v, want %q", err, want)
		}
		// The refused TCP connection cannot have delivered this attempt to OCC.
		if strings.Contains(notices, "unconfirmed") || strings.Contains(notices, "recover-first-deployment") || strings.Contains(notices, "agent revisions "+testAgentID) {
			t.Fatalf("unsent request reported as uncertain: %s", notices)
		}
	}
}

// Finding D765: with no Namespace selected, a Namespace-scoped key file offers
// the Namespace it records; the offer is local and sends no request.
func TestMissingNamespaceOffersTheKeyFileNamespace(t *testing.T) {
	t.Setenv("OCC_NAMESPACE", "")
	for _, test := range []struct {
		name, key, want string
	}{
		{"namespace key", `{"data":{"key":"test-key","namespaceId":"` + testNamespaceID + `"}}`, "set OCC_NAMESPACE or pass --namespace; this service key works only in Namespace " + testNamespaceID + ", so pass --namespace " + testNamespaceID},
		{"installation key", `{"data":{"key":"test-key","namespaceId":null}}`, "set OCC_NAMESPACE or pass --namespace"},
		// A value that is not a Namespace ID is never printed.
		{"edited key", `{"data":{"key":"test-key","namespaceId":"ns_\u001b[31m"}}`, "set OCC_NAMESPACE or pass --namespace"},
	} {
		fake := &fakeOCC{responses: map[string]string{}}
		server := httptest.NewServer(fake)
		_, _, err := runHelp(t, "--url", server.URL, "--service-key-file", writeKeyFile(t, test.key), "agent", "list")
		server.Close()
		if err == nil || err.Error() != test.want {
			t.Errorf("%s: error = %v, want %q", test.name, err, test.want)
		}
		if len(fake.requested) != 0 {
			t.Errorf("%s: requests = %v, want none", test.name, fake.requested)
		}
	}
}
