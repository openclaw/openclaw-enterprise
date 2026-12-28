package occcli

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"github.com/openclaw/openclaw-enterprise/internal/occclient"
	"github.com/spf13/cobra"
	"io"
	"regexp"
	"time"
)

var gatewayVersionCheckID = regexp.MustCompile(`^ivc_[0-9a-f]{64}$`)

func gatewayVersionFailure(category string) error {
	var remedy string
	switch category {
	case "isolation":
		remedy = "Check that the inspection Pod is isolated by deny-all ingress and egress policies and can use a scheduling gate."
	case "image":
		remedy = "Check the platform-manifest image pin, matching manifest bytes and observed image identity. Do not use a multi-platform index."
	case "package":
		remedy = "Check that the runtime image contains a readable OpenClaw package with a supported release version."
	case "commissioning":
		remedy = "Gateway inspection requires independently verified admission commissioning by a security administrator. This release cannot verify that evidence; do not retry until a supported verifier is available."
	case "dependency":
		remedy = "Restore the unavailable authorization or admission dependency, then start a new check with a new request ID."
	case "authorization":
		remedy = "Check Namespace readiness and both Agent and Configuration create permissions."
	case "interrupted":
		remedy = "The previous inspection was interrupted. Start a new check with a new request ID."
	default:
		remedy = "Inspect the worker's version-check outcome and Job readiness before trying again."
	}
	return fmt.Errorf("the worker could not verify the target Gateway package. %s No archive was uploaded or imported", remedy)
}

func (app *application) checkGatewayTargetVersion(cmd *cobra.Command, archive, requestID string) error {
	if !cmd.Flags().Changed("namespace") || !cmd.Flags().Changed("url") {
		return errors.New("select the version-check destination explicitly with --url and --namespace")
	}
	if err := checkImportOrigin(app.url); err != nil {
		return err
	}
	generated := requestID == ""
	if generated {
		var id [16]byte
		if _, err := rand.Read(id[:]); err != nil {
			return errors.New("cannot generate version-check request ID")
		}
		id[6] = (id[6] & 15) | 64
		id[8] = (id[8] & 63) | 128
		requestID = fmt.Sprintf("req_%x-%x-%x-%x-%x", id[0:4], id[4:6], id[6:8], id[8:10], id[10:16])
	}
	if !occclient.IsTypedID(requestID, "req_") {
		return errors.New("--version-request-id must be an OCC request ID")
	}
	// Verification is entirely local. Do not send even metadata from an invalid archive.
	ctx, cancel := context.WithTimeout(cmd.Context(), app.parsedTimeout)
	defer cancel()
	version, err := withImportSnapshot(ctx, archive, nil, nil)
	if err != nil {
		return err
	}
	namespace, client, err := app.namespaceClient()
	if err != nil {
		return err
	}
	if err := writeGatewayVersionNotice(cmd.ErrOrStderr(), requestID, generated); err != nil {
		return err
	}
	client = client.WithContext(ctx)
	data, err := client.CheckGatewayImportVersion(namespace, requestID, version)
	if err != nil {
		return err
	}
	for {
		result, ok := data.(map[string]any)
		checkID, _ := result["checkId"].(string)
		status, _ := result["status"].(string)
		backup, _ := result["backupVersion"].(string)
		expiry, _ := result["expiresAt"].(string)
		expires, parseErr := time.Parse(time.RFC3339Nano, expiry)
		if !ok || !gatewayVersionCheckID.MatchString(checkID) || backup != version || parseErr != nil || !expires.After(time.Now()) {
			return errors.New("OCC returned an invalid or expired Gateway version check; start a new check")
		}
		switch status {
		case "completed":
			target, _ := result["targetVersion"].(string)
			matched, valid := result["versionMatch"].(bool)
			if len(target) > 64 || !backupRelease.MatchString(target) || !valid || matched != (target == version) {
				return errors.New("OCC returned an invalid Gateway package comparison")
			}
			if !matched {
				return fmt.Errorf("backup %s requires a matching runtime; target is %s. Select a matching image or upgrade a separate source copy and back it up again. No archive was uploaded or imported", version, target)
			}
			return app.printItems(map[string]any{"checkId": checkID, "requestId": requestID, "namespaceId": namespace, "backupRuntimeVersion": version, "targetRuntimeVersion": target, "versionMatch": true, "archiveVerified": true, "imported": false}, false, []column{
				{title: "CHECK", key: "checkId"}, {title: "BACKUP VERSION", key: "backupRuntimeVersion"}, {title: "TARGET VERSION", key: "targetRuntimeVersion"}, {title: "VERSION MATCH", key: "versionMatch"}, {title: "IMPORTED", key: "imported"},
			})
		case "failed":
			category, _ := result["failure"].(string)
			return gatewayVersionFailure(category)
		case "pending":
		default:
			return errors.New("OCC returned an unknown Gateway version check status")
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("version check wait ended; recover with --version-request-id %s: %w", requestID, ctx.Err())
		case <-time.After(time.Second):
		}
		data, err = client.GetGatewayImportVersion(namespace, checkID)
		if err != nil {
			return err
		}
	}
}

// A generated ID is the only recovery handle for an accepted POST whose reply
// is lost. Explicit IDs are already held by the caller; their notice is advisory.
func writeGatewayVersionNotice(out io.Writer, requestID string, generated bool) error {
	notice := fmt.Sprintf("Version check request: %s. To recover a lost reply, repeat with --version-request-id %s and the same destination and archive.\n", requestID, requestID)
	n, err := io.WriteString(out, notice)
	if generated && (err != nil || n != len(notice)) {
		return errors.New("could not write the complete recovery notice; no version check was requested. Use writable stderr or supply --version-request-id")
	}
	return nil
}
