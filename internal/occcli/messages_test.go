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
	notices := runOCCWithDroppedReply(t, path, "--namespace", testNamespaceID, "agent", "deploy", testAgentID)
	assertOrdinaryDeployRecovery(t, notices)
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
		{502, failure, 67 * time.Second, "Could not read the deployment response (HTTP 502).", true},
		{408, failure, 0, "Could not read the deployment response (HTTP 408).", true},
		{202, revision, 67 * time.Second, "Could not read the deployment response (HTTP 202).", true},
	} {
		name := http.StatusText(test.status)
		if test.badChecksum {
			name += " with invalid gzip checksum"
		}
		t.Run(name, func(t *testing.T) {
			body := []byte(test.body)
			if test.badChecksum {
				body = gzipWithBadChecksum(t, body)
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

func gzipWithBadChecksum(t *testing.T, body []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	compressed := gzip.NewWriter(&buf)
	if _, err := compressed.Write(body); err != nil {
		t.Fatal(err)
	}
	if err := compressed.Close(); err != nil {
		t.Fatal(err)
	}
	// The reader can return the entire JSON document before rejecting the checksum.
	data := buf.Bytes()
	data[len(data)-8] ^= 1
	return data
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
	notices := runOCCWithDroppedReply(t, "/namespaces", "namespace", "create", name, "--existing-namespace", existing)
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

func TestNamespaceCreateHTTPFailure(t *testing.T) {
	const unknown = "The operation outcome is unknown. Do not retry automatically; inspect current state before a deliberate new action."
	for _, status := range []int{http.StatusRequestTimeout, http.StatusServiceUnavailable, http.StatusTooManyRequests} {
		t.Run(http.StatusText(status), func(t *testing.T) {
			var calls atomic.Int32
			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.Method != http.MethodPost || r.URL.RequestURI() != "/namespaces" {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.RequestURI())
				}
				w.Header().Set("Retry-After", "7")
				w.WriteHeader(status)
				if status == http.StatusServiceUnavailable {
					_, _ = io.WriteString(w, `{"error":{"code":"DEPENDENCY_UNAVAILABLE","message":"`+unknown+`"}}`)
				}
			})
			out, notices, err := runOCCAgainst(t, handler, "--ca-bundle=", "namespace", "create", "team-support")
			if calls.Load() != 1 || out != "" {
				t.Fatalf("requests = %d, stdout = %q, want one POST and no output", calls.Load(), out)
			}
			assertMutationDelay(t, err, status)
			if status == http.StatusServiceUnavailable && !strings.Contains(err.Error(), "DEPENDENCY_UNAVAILABLE: "+unknown) {
				t.Errorf("lost OCC's original diagnostic: %v", err)
			}
			if status == http.StatusTooManyRequests {
				if notices != "" {
					t.Errorf("unexpected recovery notice on rate limit: %q", notices)
				}
			} else if !strings.Contains(notices, "Do not resend") || !strings.Contains(notices, "occ namespace list") || !strings.Contains(notices, "occ namespace get ID") {
				t.Errorf("missing Namespace recovery guidance: %q", notices)
			}
		})
	}
	testUnreadableCreation(t, "/namespaces", http.StatusCreated, []string{"namespace", "create", "team-support"},
		"Do not resend", "occ namespace list", "occ namespace get ID")
}

func testUnreadableCreation(t *testing.T, path string, successStatus int, args []string, guidance ...string) {
	t.Helper()
	const id = "req_11111111-1111-4111-8111-111111111111"
	type badResponse struct {
		name   string
		status int
		body   string
	}
	invalid := []badResponse{
		{"invalid JSON", successStatus, `{"data":{`},
		{"empty receipt", successStatus, `{"data":{},"meta":{"requestId":"test"}}`},
	}
	if path == "/namespaces" {
		const namespace = `{"id":"` + testNamespaceID + `","name":"team-support","status":"provisioning","createdAt":"2026-10-30T00:00:00.000Z"`
		const meta = `,"meta":{"requestId":"test"}}`
		invalid = append(invalid,
			badResponse{"null receipt", successStatus, `{"data":null` + meta},
			badResponse{"invalid ID", successStatus, `{"data":{"id":"untrusted-value","name":"team-support"}` + meta},
			badResponse{"wrong name", successStatus, `{"data":{"id":"` + testNamespaceID + `","name":"untrusted-value"}` + meta},
			badResponse{"wrong placement", successStatus, `{"data":` + namespace + `,"existingNamespace":"untrusted-value"}` + meta},
			badResponse{"null placement", successStatus, `{"data":` + namespace + `,"existingNamespace":null}` + meta},
			badResponse{"accepted but not created", http.StatusAccepted, `{"data":` + namespace + `}` + meta},
		)
	}
	for _, test := range invalid {
		t.Run(test.name, func(t *testing.T) {
			status, body := test.status, test.body
			var calls atomic.Int32
			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.Method != http.MethodPost || r.URL.RequestURI() != path {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.RequestURI())
				}
				w.Header().Set("Retry-After", "7")
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(status)
				_, _ = io.WriteString(w, body)
			})
			out, notices, err := runOCCAgainst(t, handler, append([]string{"--ca-bundle="}, args...)...)
			assertMutationDelay(t, err, status)
			if calls.Load() != 1 || out != "" || !strings.Contains(err.Error(), fmt.Sprintf("HTTP %d", status)) || strings.Contains(err.Error()+notices, "untrusted-value") {
				t.Fatalf("unexpected result: %d requests, %q, %q, %v", calls.Load(), out, notices, err)
			}
			for _, want := range guidance {
				if !strings.Contains(notices, want) {
					t.Errorf("missing %q in recovery guidance: %q", want, notices)
				}
			}
		})
	}
	for _, test := range []struct {
		name   string
		status int
		cause  error
		detail string
	}{
		{"truncated success", successStatus, io.ErrUnexpectedEOF, ": unexpected EOF"},
		{"success with invalid gzip checksum", successStatus, gzip.ErrChecksum, ": gzip: invalid checksum"},
		{"truncated 408", http.StatusRequestTimeout, io.ErrUnexpectedEOF, ": unexpected EOF"},
		{"truncated 503", http.StatusServiceUnavailable, io.ErrUnexpectedEOF, ": unexpected EOF"},
		{"503 with invalid gzip checksum", http.StatusServiceUnavailable, gzip.ErrChecksum, ": gzip: invalid checksum"},
		{"503 with invalid gzip header", http.StatusServiceUnavailable, gzip.ErrHeader, ": gzip: invalid header"},
	} {
		t.Run(test.name, func(t *testing.T) {
			// Even valid JSON is not a usable diagnostic if the body read fails.
			body := []byte(`{"error":{"code":"DEPENDENCY_UNAVAILABLE","message":"untrusted-value"},"meta":{"requestId":"` + id + `"}}`)
			if test.status == successStatus {
				body = []byte(`{"data":{`)
			}
			if test.cause == gzip.ErrChecksum {
				body = gzipWithBadChecksum(t, body)
			}
			var calls atomic.Int32
			handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				if r.Method != http.MethodPost || r.URL.RequestURI() != path {
					t.Errorf("unexpected request: %s %s", r.Method, r.URL.RequestURI())
				}
				w.Header().Set("Retry-After", "7")
				w.Header().Set("X-Request-ID", id)
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				if test.cause == gzip.ErrChecksum || test.cause == gzip.ErrHeader {
					w.Header().Set("Content-Encoding", "gzip")
				} else {
					w.Header().Set("Content-Length", "512")
				}
				w.WriteHeader(test.status)
				_, _ = w.Write(body)
			})
			out, notices, err := runOCCAgainst(t, handler, append([]string{"--ca-bundle="}, args...)...)
			if calls.Load() != 1 || out != "" {
				t.Fatalf("requests = %d, stdout = %q, want one POST and no output", calls.Load(), out)
			}
			assertMutationDelay(t, err, test.status)
			want := fmt.Sprintf("Could not read the OCC response (HTTP %d)%s.\nThe server reported a Retry-After delay of 7s.", test.status, test.detail)
			if got := err.Error(); got != want {
				t.Errorf("diagnostic = %q, want %q", got, want)
			}
			var unconfirmed *occclient.UnconfirmedMutationError
			if !errors.Is(err, test.cause) || !errors.As(err, &unconfirmed) || unconfirmed.RequestID != "" {
				t.Errorf("want an unconfirmed result wrapping %v without an audit ID, got %v", test.cause, err)
			}
			if strings.Contains(notices+err.Error(), "untrusted-value") || strings.Contains(notices, id) {
				t.Errorf("used an unreadable response: %q, %v", notices, err)
			}
			for _, want := range guidance {
				if !strings.Contains(notices, want) {
					t.Errorf("missing %q in recovery guidance: %q", want, notices)
				}
			}
		})
	}
}

func assertMutationDelay(t *testing.T, err error, status int) {
	t.Helper()
	var apiErr *occclient.APIError
	if !errors.As(err, &apiErr) || apiErr.Status != status || apiErr.RetryAfter != 7*time.Second {
		t.Fatalf("error = %v, want HTTP %d with the original delay", err, status)
	}
	if status == http.StatusTooManyRequests {
		if !strings.Contains(err.Error(), "Retry after 7s.") {
			t.Errorf("missing rate limit guidance: %v", err)
		}
	} else if !strings.Contains(err.Error(), "Retry-After delay of 7s") || strings.Contains(err.Error(), "Retry after ") {
		t.Errorf("want the delay without a retry instruction: %v", err)
	}
}

func runOCCWithDroppedReply(t *testing.T, path string, args ...string) string {
	t.Helper()
	var calls atomic.Int32
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		calls.Add(1)
		if r.Method != http.MethodPost || r.URL.RequestURI() != path {
			t.Errorf("unexpected request: %s %s", r.Method, r.URL.RequestURI())
			http.NotFound(w, r)
			return
		}
		// A server that received the request can commit it even if the reply is lost.
		if _, err := io.Copy(io.Discard, r.Body); err != nil {
			t.Error(err)
			return
		}
		connection, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			t.Error(err)
			return
		}
		_ = connection.Close()
	})
	out, notices, err := runOCCAgainst(t, handler, append([]string{"--ca-bundle=", "--output", "json"}, args...)...)
	if !errors.Is(err, io.EOF) || calls.Load() != 1 || out != "" {
		t.Fatalf("error = %v, requests = %d, stdout = %q; want the transport error, one POST, and no output", err, calls.Load(), out)
	}
	if strings.Contains(notices+err.Error(), "test-key") {
		t.Error("the failure exposed the service key")
	}
	return notices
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
