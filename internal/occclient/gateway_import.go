package occclient

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httptrace"
	"net/textproto"
	"sync"
)

// GatewayImportTarget names exactly the metadata admitted alongside the gzip stream.
type GatewayImportTarget struct {
	Name     string `json:"name"`
	Model    string `json:"model"`
	SourceID string `json:"sourceId"`
}

func (c *Client) CreateGatewayImportPreview(ns string, target GatewayImportTarget, archive io.Reader, size int64) (jsontext.Value, error) {
	b, err := json.Marshal(target)
	if err != nil || base64.RawURLEncoding.EncodedLen(len(b)) > 4096 {
		return nil, errors.New("invalid Gateway import metadata")
	}
	return c.gatewayImportHTTP(http.MethodPost, []string{"namespaces", ns, "agents", "import-preview"}, archive, size, "application/gzip", base64.RawURLEncoding.EncodeToString(b), 201)
}

func (c *Client) GetGatewayImportPreview(ns, id string) (jsontext.Value, error) {
	return c.gatewayImportHTTP(http.MethodGet, []string{"namespaces", ns, "agents", "import-preview", id}, nil, 0, "", "", 200)
}

func (c *Client) ApplyGatewayImport(ns string, body jsontext.Value) (jsontext.Value, error) {
	return c.gatewayImportHTTP(http.MethodPost, []string{"namespaces", ns, "agents", "provision"}, bytes.NewReader(body), int64(len(body)), "application/json", "", 202)
}

// A service key is issued to one principal in one Installation. The owner GET
// supplies those identities. Bind them and the whole request to the key actually
// loaded by this client, not optional, mutable key-file display metadata.
func (c *Client) GatewayImportReceiptTag(payload []byte) string {
	h := hmac.New(sha256.New, []byte(c.serviceKey.key))
	h.Write([]byte("occ:gateway-import-receipt:v1\x00"))
	h.Write(payload)
	return hex.EncodeToString(h.Sum(nil))
}

// Delay even the first file read. Expect: 100-continue flushes headers but
// intermediaries can acknowledge it, and transports can time out waiting.
// Neither is evidence that OCC granted access and Compute reserved staging.
type reservedArchive struct {
	ctx            context.Context
	archive        io.Reader
	ready, stopped chan struct{}
	stop           sync.Once
}

func (r *reservedArchive) Read(p []byte) (int, error) {
	select {
	case <-r.ctx.Done():
		return 0, r.ctx.Err()
	case <-r.stopped:
		return 0, io.ErrClosedPipe
	case <-r.ready:
		return r.archive.Read(p)
	}
}
func (r *reservedArchive) Close() error { r.stop.Do(func() { close(r.stopped) }); return nil }

func previewSizeRefusal(header http.Header, body []byte) errorMessage {
	var reply struct {
		Error struct {
			errorMessage
			Details jsontext.Value `json:"details"`
		} `json:"error"`
		Meta struct {
			RequestID string `json:"requestId"`
		} `json:"meta"`
	}
	media, _, err := mime.ParseMediaType(header.Get("Content-Type"))
	if len(header.Values("Content-Type")) != 1 || err != nil || media != "application/json" ||
		json.Unmarshal(body, &reply, json.RejectUnknownMembers(true)) != nil || !IsTypedID(reply.Meta.RequestID, "req_") {
		return errorMessage{}
	}
	if details := reply.Error.Details; len(details) != 0 && (details.Compact() != nil || string(details) != "[]") {
		return errorMessage{}
	}
	return reply.Error.errorMessage
}

func (c *Client) gatewayImportHTTP(method string, path []string, body io.Reader, size int64, media, metadata string, want int) (jsontext.Value, error) {
	u, err := resourceURL(c.baseURL, path)
	if err != nil {
		return nil, err
	}
	ctx := c.ctx
	var gate *reservedArchive
	if metadata != "" {
		if c.http.Timeout > 0 {
			timed, cancel := context.WithTimeout(ctx, c.http.Timeout)
			defer cancel()
			ctx = timed
		}
		gate = &reservedArchive{ctx: ctx, archive: body, ready: make(chan struct{}), stopped: make(chan struct{})}
		defer gate.Close()
		accept := sync.OnceFunc(func() { close(gate.ready) })
		ctx = httptrace.WithClientTrace(ctx, &httptrace.ClientTrace{Got1xxResponse: func(code int, h textproto.MIMEHeader) error {
			if code == http.StatusEarlyHints && len(h.Values("x-occ-import-ready")) == 1 && h.Get("x-occ-import-ready") == "reserved" {
				accept()
			}
			return nil
		}})
		body = gate
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), body)
	if err != nil {
		return nil, errors.New("cannot prepare Gateway import request")
	}
	req.ContentLength = size
	req.Header.Set("x-api-key", c.serviceKey.key)
	if media != "" {
		req.Header.Set("Content-Type", media)
	}
	if metadata != "" {
		req.Header.Set("x-occ-import-metadata", metadata)
		req.Header.Set("Expect", "100-continue")
		req.Close = true
	}
	res, err := c.http.Do(req)
	if gate != nil {
		gate.Close()
	} // A final reply may precede admission.
	if err != nil {
		return nil, errors.New("no confirmed OCC response; check the destination and connection")
	}
	defer res.Body.Close()
	// Inventory may contain 1024 rows with up to eight 1024-byte destinations per row.
	const limit = 16 << 20
	b, err := io.ReadAll(io.LimitReader(res.Body, limit+1))
	if err != nil || len(b) > limit {
		return nil, errors.New("incomplete or oversized Gateway import response")
	}
	if metadata != "" && res.StatusCode == http.StatusRequestEntityTooLarge {
		return nil, c.responseError(res.StatusCode, res.Header, previewSizeRefusal(res.Header, b), nil)
	}
	if res.StatusCode != want {
		if res.StatusCode < 200 || res.StatusCode >= 300 {
			return nil, c.apiError(res.StatusCode, res.Header, b)
		}
		return nil, fmt.Errorf("unexpected Gateway import response (HTTP %d)", res.StatusCode)
	}
	var env struct {
		Data jsontext.Value `json:"data"`
		Meta struct {
			RequestID string `json:"requestId"`
		} `json:"meta"`
	}
	if json.Unmarshal(b, &env, json.RejectUnknownMembers(true)) != nil || len(env.Data) == 0 || !IsTypedID(env.Meta.RequestID, "req_") {
		return nil, errors.New("invalid Gateway import response envelope")
	}
	return env.Data, nil
}
