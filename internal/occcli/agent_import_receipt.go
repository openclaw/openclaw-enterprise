package occcli

import (
	"crypto/hmac"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"regexp"
	"slices"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
)

type gatewayApplyBody struct {
	Kind            string   `json:"kind"`
	RequestID       string   `json:"requestId"`
	PreviewID       string   `json:"previewId"`
	InventoryDigest string   `json:"inventoryDigest"`
	OptionIDs       []string `json:"optionIds"`
	Development     bool     `json:"development"`
}
type gatewayReceiptPayload struct {
	Origin       string           `json:"origin"`
	Installation string           `json:"installationId"`
	Namespace    string           `json:"namespaceId"`
	Actor        string           `json:"actorId"`
	Request      gatewayApplyBody `json:"request"`
}
type gatewayReceipt struct {
	gatewayReceiptPayload
	Tag string `json:"binding"`
}

var safeWorkID = regexp.MustCompile("^agent-provisioning:[a-f0-9]{32}$")

const maxGatewayReceipt = 256 << 10

func saveGatewayReceipt(path string, r gatewayReceipt) error {
	data, err := json.Marshal(r)
	if err != nil || len(data) > maxGatewayReceipt {
		return errors.New("cannot encode complete Gateway receipt")
	}
	file, parent, err := openGatewayReceipt(path, true)
	if err != nil {
		return err
	}
	defer parent.Close()
	defer file.Close()
	if _, err = file.Write(data); err != nil || file.Chmod(0400) != nil || file.Sync() != nil || file.Close() != nil || parent.Sync() != nil {
		return errors.New("could not sync private receipt; no provisioning request sent")
	}
	return nil
}

func readGatewayReceipt(path string) (gatewayReceipt, error) {
	var r gatewayReceipt
	file, parent, err := openGatewayReceipt(path, false)
	if err != nil {
		return r, err
	}
	defer parent.Close()
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, maxGatewayReceipt+1))
	if err != nil || len(data) > maxGatewayReceipt || json.Unmarshal(data, &r, json.RejectUnknownMembers(true)) != nil {
		return r, errors.New("invalid private Gateway receipt")
	}
	// Fail closed on missing fields, null substitutes and duplicate names, even
	// where the Go zero value (especially development=false) would be equivalent.
	full, e := json.Marshal(r)
	a, b := jsontext.Value(full), jsontext.Value(data)
	if e != nil || a.Canonicalize() != nil || b.Canonicalize() != nil || string(a) != string(b) {
		return r, errors.New("incomplete private Gateway receipt")
	}
	return r, nil
}

func (app *application) sendGatewayReceipt(client *occclient.Client, origin, ns string, r gatewayReceipt) error {
	payload, e := json.Marshal(r.gatewayReceiptPayload)
	if e != nil || origin != r.Origin || ns != r.Namespace || !occclient.IsTypedID(r.Installation, "ins_") || !validImportSourceName(r.Actor) || !hmac.Equal([]byte(r.Tag), []byte(client.GatewayImportReceiptTag(payload))) {
		return errors.New("receipt does not match the destination, authenticating service key or saved request")
	}
	b := r.Request
	if b.Kind != "gatewayImport" || !occclient.IsTypedID(b.RequestID, "req_") || !validImportID(b.PreviewID) || !importDigest.MatchString(b.InventoryDigest) || b.OptionIDs == nil || len(b.OptionIDs) > maxWorkspaceEntries {
		return errors.New("invalid saved Gateway import request")
	}
	seen := map[string]bool{}
	for _, id := range b.OptionIDs {
		if seen[id] || !validImportID(id) {
			return errors.New("invalid saved Gateway import options")
		}
		seen[id] = true
	}
	body, err := json.Marshal(b)
	if err != nil {
		return err
	}
	result, err := client.ApplyGatewayImport(ns, body)
	if err != nil {
		return fmt.Errorf("%w; keep the receipt; use --resume with the same destination and service key, not a new --apply", gatewayRequestError(err))
	}
	var reply struct {
		Provisioning struct {
			RequestID string `json:"requestId"`
			WorkID    string `json:"workId"`
			Status    string `json:"status"`
		} `json:"provisioning"`
	}
	if json.Unmarshal(result, &reply) != nil || reply.Provisioning.RequestID != b.RequestID || !safeWorkID.MatchString(reply.Provisioning.WorkID) || !slices.Contains([]string{"queued", "running", "succeeded", "failed"}, reply.Provisioning.Status) {
		return errors.New("no matching provisioning handle in OCC response; keep and resume the same receipt")
	}
	return app.printItems(map[string]any{"requestId": b.RequestID, "workId": reply.Provisioning.WorkID, "status": reply.Provisioning.Status}, false, []column{{title: "REQUEST", key: "requestId"}, {title: "WORK", key: "workId"}, {title: "STATUS", key: "status"}})
}
