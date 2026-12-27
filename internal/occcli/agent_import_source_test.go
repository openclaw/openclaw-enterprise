package occcli

import (
	"errors"
	"net/http"
	"os"
	"strings"
	"testing"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
)

// These are responses, not requests. A named collection denial precedes
// custody. Any ambiguity must preserve the original attempt for reconciliation.
func TestGatewayImportSourceReceipt(t *testing.T) {
	const ns = "ns_11111111-1111-4111-8111-111111111111"
	const missing = "Not authorized: this needs CredentialSource create in Namespace " + ns + ". Review this permission with whoever manages IAM."
	const restricted = "Not authorized: a Restriction in Namespace " + ns + " denies CredentialSource create, even for Installation administrators. Check your access and the applicable IAM Restriction."
	denial := func(message string) error {
		return &occclient.APIError{Status: http.StatusForbidden, Code: "FORBIDDEN", Message: message}
	}
	for _, tc := range []struct {
		name   string
		err    error
		denied bool
	}{
		{"missing grant", denial(missing), true},
		{"restriction", denial(restricted), true},
		{"other namespace", denial(strings.Replace(missing, ns, "ns_22222222-2222-4222-8222-222222222222", 1)), false},
		{"generic forbidden", denial("Not authorized."), false},
		{"unconfirmed", errors.New("private transport diagnostic"), false},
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
			if tc.denied {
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
