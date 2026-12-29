package occcli

import (
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
)

type importOperation string

const (
	importPreviewRequest importOperation = "Gateway import preview"
	importReadRequest    importOperation = "Gateway import preview review"
	importApplyRequest   importOperation = "Gateway import provisioning"
	importAuthRequired                   = "A valid session cookie or service API key is required: the credential sent is missing, invalid, expired, or revoked. Sign in again, or use a current service API key."
)

// Only these fixed dispositions are public; a Driver's message is never a remedy.
var importPreviewRemedy = map[string]string{
	"unavailable":        "ask the Installation operator to provide protected staging before creating another preview.",
	"capacity":           "ask the Installation operator to restore protected capacity, then create a new preview.",
	"quota":              "check the protected upload and staging limits with the operator before submitting a full verified backup.",
	"expired":            "create a fresh preview with the intended Namespace and initiating identity, then review its choices again.",
	"changed":            "verify the destination, image and Source, then create and review a fresh preview.",
	"unsupported_layout": "use a supported standalone full SQLite backup; keep the original archive intact.",
	"invalid_archive":    "verify the original privately with openclaw backup verify, or create a new full backup with openclaw backup create --verify.",
	"incomplete_history": "keep the original backup; ask the operator which histories the destination can preserve before retrying.",
}

var importPackageVersion = regexp.MustCompile(`^\d{4}\.\d{1,2}\.\d{1,2}(?:-\d{1,6}|-(?:alpha|beta|rc)\.\d{1,6})?$`)

func importConflictRemedy(api *occclient.APIError) string {
	if len(api.Details) != 1 && len(api.Details) != 3 {
		return ""
	}
	fields := map[string]string{}
	for _, d := range api.Details {
		if _, dup := fields[d.Path]; dup || d.Code != "INVALID_VALUE" {
			return ""
		}
		fields[d.Path] = d.Message
	}
	reason := fields["/importPreview"]
	if len(fields) == 1 {
		if remedy, ok := importPreviewRemedy[reason]; ok {
			return "OCC refused Gateway import: " + reason + " (HTTP 409); " + remedy
		}
	}
	if len(fields) == 3 && reason == "version_mismatch" {
		source, target := fields["/sourceVersion"], fields["/targetVersion"]
		if source != target && importPackageVersion.MatchString(source) && importPackageVersion.MatchString(target) {
			return fmt.Sprintf("backup version %s differs from target %s; select a matching image or upgrade a separate source copy and create a new verified backup", source, target)
		}
	}
	return ""
}

func importAccessRemedy(op importOperation, ns string, api *occclient.APIError) string {
	if len(api.Details) != 0 {
		return ""
	}
	if api.Status == http.StatusUnauthorized && api.Code == "UNAUTHENTICATED" && api.Message == importAuthRequired {
		if op == importApplyRequest {
			return "the receipt is bound to the original service key; ask the operator to reconcile the saved request before any new Apply"
		}
		return "check the configured OCC origin and use a current service key for the initiating identity"
	}
	if api.Status == http.StatusNotFound && api.Code == "NOT_FOUND" && api.Message == "The requested platform resource was not found." {
		return "verify the destination Namespace, resource IDs and access with the initiating identity; this response does not distinguish a missing resource from an inaccessible one"
	}
	if api.Status != http.StatusForbidden || api.Code != "FORBIDDEN" {
		return ""
	}
	const scopeEnd = "; this request is outside it. Ask an Installation administrator to run it."
	if own, ok := strings.CutPrefix(api.Message, admittedNamespacePrefix); ok {
		id, end := strings.CutSuffix(own, scopeEnd)
		if end && occclient.IsTypedID(id, "ns_") && id != ns && (api.ServiceKeyNamespace == "" || api.ServiceKeyNamespace == id) {
			if op == importApplyRequest {
				return "do not retarget the receipt or substitute a key; ask the IAM administrator to review its original Namespace scope"
			}
			return "check --url and --namespace and use a key authorized for the intended Namespace"
		}
	}
	if api.Message == genericRefusal {
		if op == importApplyRequest {
			return "review provisioning access in the original Namespace with the IAM administrator; use the initiating identity for this receipt"
		}
		return "review Agent create, Configuration create and bound Credential Source operate access in the selected Namespace"
	}
	if op == importApplyRequest && api.Message == "Only the initiating actor can read provisioning status." {
		return "use the initiating identity to inspect this provisioning request"
	}
	if !occclient.IsTypedID(ns, "ns_") {
		return ""
	}
	for _, kind := range []string{"Agent", "Configuration"} {
		for _, where := range []string{"this Namespace", "Namespace " + ns} {
			if api.Message == "Not authorized: this needs "+kind+" create in "+where+". Review this permission with whoever manages IAM." {
				return "review " + kind + " create access in the intended Namespace with the IAM administrator"
			}
			if api.Message == "Not authorized: a Restriction in "+where+" denies "+kind+" create, even for Installation administrators. Check your access and the applicable IAM Restriction." {
				return "ask the IAM administrator to review the applicable Namespace Restriction on " + kind + " create"
			}
		}
	}
	grants := []struct{ kind, action, article, prefix string }{{"CredentialSource", "operate", "a", "cs_"}}
	if op == importApplyRequest {
		for _, v := range []struct{ kind, action, article, prefix string }{
			{"Agent", "read", "an", "agt_"}, {"Agent", "operate", "an", "agt_"}, {"Agent", "deploy", "an", "agt_"}, {"Configuration", "read", "a", "cfg_"}, {"Configuration", "update", "a", "cfg_"},
		} {
			grants = append(grants, v)
		}
	}
	for _, g := range grants {
		prefix := "Not authorized: this needs " + g.kind + " " + g.action + " on "
		target, ok := strings.CutPrefix(api.Message, prefix)
		if !ok {
			continue
		}
		t, end := strings.CutSuffix(target, ". Ask an Installation administrator to grant it.")
		id, named := strings.CutPrefix(t, g.kind+" ")
		if end && (t == g.article+" "+g.kind+" this request uses" || (named && occclient.IsTypedID(id, g.prefix))) {
			return "review " + g.kind + " " + g.action + " access for the bound resource in the intended Namespace"
		}
	}
	return ""
}

func gatewayOperationError(op importOperation, ns string, err error) error {
	var api *occclient.APIError
	status := ""
	if errors.As(err, &api) {
		if api.Status >= 100 && api.Status <= 599 {
			status = fmt.Sprintf(" (HTTP %d)", api.Status)
		}
		if advice := importAccessRemedy(op, ns, api); advice != "" {
			return fmt.Errorf("OCC denied %s (HTTP %d); %s", op, api.Status, advice)
		}
		if api.Status == http.StatusConflict && api.Code == "RESOURCE_CONFLICT" {
			if op != importApplyRequest {
				if msg := importConflictRemedy(api); msg != "" {
					return errors.New(msg)
				}
			}
			if len(api.Details) == 0 {
				if op == importApplyRequest {
					switch api.Message {
					case "The Agent provisioning request ID has a different plan.":
						return errors.New("OCC refused receipt replay (HTTP 409); reconcile the original provisioning request with the operator; do not start another Apply")
					case "No current confirmed Gateway import matches this request.", "The confirmed Gateway import changed or expired.", "Compute refused this Gateway import selection.":
						return errors.New("OCC refused the saved Gateway import selection (HTTP 409); check the original request before obtaining and reviewing a fresh preview")
					case "The selected Compute Driver no longer owns the Gateway import.", "Compute does not support Gateway import selection and receipt verification.":
						return errors.New("OCC refused Gateway import provisioning (HTTP 409); ask the Installation operator to check protected Compute support for this preview")
					}
				} else if api.Message == "Gateway import requires a ready static Source with the OpenAI provider preset." {
					return errors.New("OCC refused Gateway import (HTTP 409); select a ready static OpenAI preset Source in the destination Namespace")
				}
			}
		}
	}
	// A proxy error, lost response, or unrecognized diagnostic is not proof
	// of what OCC did. Never echo its message, details, Location or local paths.
	switch op {
	case importApplyRequest:
		return errors.New("provisioning outcome not confirmed" + status + "; use --resume with the original receipt, destination and service key, not a new --apply")
	case importReadRequest:
		return errors.New("owned Gateway preview not confirmed" + status + "; check the OCC origin, preview ID and initiating identity; no provisioning request sent")
	default:
		return errors.New("Gateway import preview not confirmed" + status + "; check the OCC origin, connection and protected staging with the operator")
	}
}
