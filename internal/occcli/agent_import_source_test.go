package occcli

import (
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
)

// Without a service key, supported operations stop at the client boundary. Windows
// enrollment must refuse earlier, without prompting or reserving the receipt path.
func TestGatewayImportEnrollmentPlatform(t *testing.T) {
	t.Setenv("OCC_SERVICE_KEY_FILE", "")
	dir := t.TempDir()
	receipt := filepath.Join(dir, "attempt.jsonl")
	check := func(args ...string) string {
		t.Helper()
		var out, diagnostic strings.Builder
		cmd := New(&out, &diagnostic)
		cmd.SetArgs(append([]string{"--url", "https://example.test", "--namespace", testNamespaceID,
			"agent", "import", "--archive", filepath.Join(dir, "backup.tar.gz")}, args...))
		err := cmd.Execute()
		if err == nil || out.Len() != 0 || diagnostic.Len() != 0 {
			t.Fatal("expected a refusal without a prompt or output")
		}
		if _, err := os.Lstat(receipt); !errors.Is(err, os.ErrNotExist) {
			t.Fatal("the attempt receipt must remain available")
		}
		return err.Error()
	}
	const missingKey = "pass --service-key-file"
	want := missingKey
	if runtime.GOOS == "windows" {
		want = "--enroll-openai is unavailable on Windows"
	}
	if got := check("--enroll-openai", "Gateway model", "--enrollment-receipt", receipt); !strings.Contains(got, want) {
		t.Fatalf("fresh enrollment: expected %q, got %q", want, got)
	}
	if got := check("--openai-source", "cs_11111111-1111-4111-8111-111111111111"); !strings.Contains(got, missingKey) {
		t.Fatalf("existing Source: expected the client check, got %q", got)
	}
}

// These are responses, not requests. A named collection denial precedes
// custody. Any ambiguity must preserve the original attempt for reconciliation.
func TestGatewayImportSourceReceipt(t *testing.T) {
	const ns = "ns_11111111-1111-4111-8111-111111111111"
	const missing = "Not authorized: this needs CredentialSource create in Namespace " + ns + ". Review this permission with whoever manages IAM."
	const restricted = "Not authorized: a Restriction in Namespace " + ns + " denies CredentialSource create, even for Installation administrators. Check your access and the applicable IAM Restriction."
	denial := func(message string) error {
		return &occclient.APIError{Status: http.StatusForbidden, Code: "FORBIDDEN", Message: message}
	}
	const denied = "denied"
	const unknown = ""
	const admission = "A valid session cookie or service API key is required: the credential sent is missing, invalid, expired, or revoked. Sign in again, or use a current service API key."
	for _, tc := range []struct {
		name    string
		err     error
		outcome string
	}{
		{"missing grant", denial(missing), denied},
		{"restriction", denial(restricted), denied},
		{"service key", &occclient.APIError{Status: http.StatusUnauthorized, Code: "UNAUTHENTICATED", Message: admission}, "unauthenticated"},
		{"upstream unauthorized", &occclient.APIError{Status: http.StatusUnauthorized, Code: "UNAUTHENTICATED", Message: "Authentication was not accepted."}, unknown},
		{"proxy unauthorized", &occclient.APIError{Status: http.StatusUnauthorized}, unknown},
		{"other namespace", denial(strings.Replace(missing, ns, "ns_22222222-2222-4222-8222-222222222222", 1)), unknown},
		{"generic forbidden", denial("Not authorized."), unknown},
		{"unconfirmed", errors.New("private transport diagnostic"), unknown},
	} {
		t.Run(tc.name, func(t *testing.T) {
			receipt, err := os.CreateTemp(t.TempDir(), "attempt-*")
			if err != nil {
				t.Fatal(err)
			}
			defer receipt.Close()
			const attempt = `{"event":"attempt","origin":"https://example.test","namespaceId":"` + ns + `","name":"model","provider":"openai"}` + "\n"
			if _, err := receipt.WriteString(attempt); err != nil {
				t.Fatal(err)
			}
			id, result := finishImportEnrollment(receipt, ns, "model", nil, tc.err)
			want, remedy := attempt, "reconcile custody"
			switch tc.outcome {
			case "unauthenticated":
				want += `{"event":"unauthenticated"}` + "\n"
				remedy = "ask an Installation administrator for a new service key"
			case denied:
				want += `{"event":"denied","permission":"credential_source:create"}` + "\n"
				remedy = "ask your IAM administrator"
			}
			if id != "" || result == nil || !strings.Contains(result.Error(), remedy) || strings.Contains(result.Error(), tc.err.Error()) {
				t.Fatalf("expected a redacted remedy containing %q, got %v", remedy, result)
			}
			if got, err := os.ReadFile(receipt.Name()); err != nil || string(got) != want {
				t.Fatalf("receipt did not preserve the attempt and its confirmed outcome: %v", err)
			}
		})
	}
}
