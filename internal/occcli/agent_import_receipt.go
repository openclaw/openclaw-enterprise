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
	"strings"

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

func saveGatewayReceipt(path string, r gatewayReceipt, ready func() error) error {
	data, err := json.Marshal(r)
	if err != nil || len(data) > maxGatewayReceipt {
		return errors.New("cannot encode complete Gateway receipt")
	}
	return publishGatewayReceipt(path, data, ready)
}

func readGatewayReceipt(path string) (gatewayReceipt, error) {
	var r gatewayReceipt
	file, parent, err := openGatewayReceipt(path)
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
	if e != nil || origin != r.Origin || ns != r.Namespace || !occclient.IsTypedID(ns, "ns_") || !occclient.IsTypedID(r.Installation, "ins_") || !validImportSourceName(r.Actor) || !hmac.Equal([]byte(r.Tag), []byte(client.GatewayImportReceiptTag(payload))) {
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
		return fmt.Errorf("%w; keep the original receipt", gatewayOperationError(importApplyRequest, ns, err))
	}
	var reply struct {
		Provisioning gatewayWorkHandle `json:"provisioning"`
	}
	if json.Unmarshal(result, &reply) != nil {
		return errors.New("no matching provisioning handle in OCC response; keep and resume the same receipt")
	}
	h := reply.Provisioning
	if err := h.check(ns, b.RequestID); err != nil {
		return err
	}
	fields := map[string]any{"requestId": b.RequestID, "workId": h.WorkID, "status": h.Status}
	columns := []column{{title: "REQUEST", key: "requestId"}, {title: "WORK", key: "workId"}, {title: "STATUS", key: "status"}}
	if err := app.printConfirmedGatewayImport(fields, columns); err != nil {
		return fmt.Errorf("could not write confirmed provisioning work %s to stdout; keep the original receipt. %s", h.WorkID, h.statusLookup(ns))
	}
	return nil
}

// Project only receipt-bound identity and recorded state, never a response URL,
// error, or progress message. The status route independently checks the initiator.
type gatewayWorkHandle struct {
	RequestID string `json:"requestId"`
	WorkID    string `json:"workId"`
	Status    string `json:"status"`
}

func (h gatewayWorkHandle) check(ns, request string) error {
	if !occclient.IsTypedID(ns, "ns_") || !occclient.IsTypedID(request, "req_") || h.RequestID != request || !safeWorkID.MatchString(h.WorkID) || !slices.Contains([]string{"queued", "running", "succeeded", "failed"}, h.Status) {
		return errors.New("no matching provisioning handle in OCC response; keep and resume the same receipt")
	}
	if h.Status == "failed" {
		return fmt.Errorf("Gateway import provisioning failed; keep the receipt. %s; replay does not restart failed work", h.statusLookup(ns))
	}
	return nil
}

// Only use the validated Namespace and work ID, never a server-supplied URL.
func (h gatewayWorkHandle) statusLookup(ns string) string {
	return fmt.Sprintf("As the initiating actor, inspect GET /namespaces/%s/agents/provision/%s on the original OCC origin", ns, strings.Replace(h.WorkID, ":", "%3A", 1))
}
