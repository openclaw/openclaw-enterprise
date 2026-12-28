package occcli

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
	"github.com/spf13/cobra"
	"golang.org/x/term"
)

func validImportSourceName(name string) bool {
	// Match the OCC Name schema, including JavaScript's boundary whitespace.
	return name != "" && utf8.ValidString(name) && utf8.RuneCountInString(name) <= 200 &&
		strings.TrimFunc(name, serviceKeyWhitespace) == name && !strings.ContainsFunc(name, unicode.IsControl) &&
		!strings.ContainsAny(name, "\u2028\u2029")
}

func checkImportOrigin(raw string) error {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Hostname() == "" || (u.Path != "" && u.Path != "/") || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("select the OCC origin, without credentials, path, query or fragment")
	}
	if u.Scheme != "https" && !(u.Scheme == "http" && net.ParseIP(u.Hostname()).IsLoopback()) {
		return errors.New("credential enrollment needs HTTPS or an explicit loopback IP for local development")
	}
	return nil
}

func preflightImportEnrollment(client *occclient.Client, namespace, receipt string) error {
	if _, err := os.Lstat(receipt); !errors.Is(err, os.ErrNotExist) {
		return errors.New("enrollment receipt already exists or cannot be checked; do not retry until the original attempt is reconciled")
	}
	// This read requires create authority on the exact Source collection.
	// Discard its metadata: no Template chooses a destination or provider.
	_, err := client.ListUsableConnectionTemplates(namespace)
	return err
}

func (app *application) importOpenAISource(ctx context.Context, cmd *cobra.Command, client *occclient.Client, capabilities map[string]any, archive, namespace, name, id, receipt string) error {
	presets, _ := capabilities["modelCredentialSourcePresets"].([]any)
	if capabilities["dedicatedModelDelivery"] != "proxy" || !slices.Contains(presets, any("openai")) {
		return errors.New("the Installation must advertise Dedicated Proxy model delivery and the OpenAI Source preset")
	}
	if name != "" {
		sources, err := client.ListCredentialSources(namespace)
		if err != nil {
			return err
		}
		items, ok := sources.([]any)
		if !ok {
			return errors.New("OCC did not return a Source inventory")
		}
		for _, item := range items {
			source, _ := item.(map[string]any)
			if source["name"] == name {
				return errors.New("a readable Source already has this name; check it with occ credential-source get and pass its ID with --openai-source, not --enroll-openai")
			}
		}
	}
	version, _, err := verifyImportSnapshot(ctx, archive, false)
	if err != nil {
		return err
	}

	if name == "" {
		record, err := client.GetCredentialSource(namespace, id)
		if err != nil {
			return err
		}
		if observed, ok := readyImportOpenAISource(record, namespace); !ok || observed != id {
			return errors.New("select a ready static Source with the built-in OpenAI preset in this Namespace")
		}
	} else {
		id, err = app.enrollImportOpenAI(cmd, client, namespace, name, receipt)
		if err != nil {
			return err
		}
	}
	fields := map[string]any{
		"namespaceId": namespace, "credentialSourceId": id, "created": name != "",
		"backupRuntimeVersion": version, "archiveVerified": true, "versionMatch": "unchecked", "imported": false,
	}
	if err := app.printItems(fields, false, []column{
		{title: "NAMESPACE", key: "namespaceId"}, {title: "SOURCE ID", key: "credentialSourceId"},
		{title: "CREATED", key: "created"}, {title: "IMPORTED", key: "imported"},
	}); err != nil {
		if name != "" {
			return fmt.Errorf("OCC created Source %s but the report could not be written; do not repeat enrollment", id)
		}
		return err
	}
	return nil
}

func readyImportOpenAISource(value any, namespace string) (string, bool) {
	source, _ := value.(map[string]any)
	id, _ := source["id"].(string)
	config, _ := source["config"].(map[string]any)
	return id, occclient.IsTypedID(id, "cs_") && source["namespaceId"] == namespace &&
		source["type"] == "static" && source["state"] == "ready" && source["connectionTemplateId"] == nil &&
		len(config) == 1 && config["provider_preset"] == "openai"
}

func promptFreshOpenAIKey(cmd *cobra.Command, origin, namespace, name string) (key string, err error) {
	input, ok := cmd.InOrStdin().(*os.File)
	output, outputOK := cmd.ErrOrStderr().(*os.File)
	if !ok || !outputOK || !term.IsTerminal(int(input.Fd())) || !term.IsTerminal(int(output.Fd())) {
		return "", errors.New("enter a fresh key in an interactive terminal; files, pipes and environment variables are not accepted")
	}
	// Disable terminal echo before showing the prompt. Do not restore terminal
	// settings until both key entry and the separate confirmation are finished.
	state, err := term.MakeRaw(int(input.Fd()))
	if err != nil {
		return "", errors.New("cannot disable terminal echo")
	}
	defer func() {
		if term.Restore(int(input.Fd()), state) != nil {
			key, err = "", errors.New("cannot restore terminal settings; no credential sent")
		}
	}()
	reader, err := importTerminalReader(cmd.Context(), input)
	if err != nil {
		return "", errors.New("cannot prepare cancellable terminal input; no credential sent")
	}
	if _, err := fmt.Fprintf(output, "Transfer one fresh OpenAI project key to TokenService at %s, Namespace %s, Source %q. No archive credential is sent. The key is not sent until you type the one-time confirmation.\r\nEnter the key, or press Enter to cancel: ", origin, namespace, name); err != nil {
		return "", errors.New("cannot display enrollment prompt; no credential sent")
	}
	defer fmt.Fprint(output, "\r\n")
	return readConfirmedImportKey(cmd.Context(), reader, output)
}

func readConfirmedImportKey(ctx context.Context, reader io.Reader, output io.Writer) (string, error) {
	var key [8192]byte
	defer clear(key[:])
	invalidKey := errors.New("enter one complete project key without control characters, under 4096 characters and at most 8192 bytes; no credential sent")
	n, err := readImportLine(ctx, reader, key[:], invalidKey)
	if err != nil {
		return "", err
	}
	value := key[:n]
	if !utf8.Valid(value) || utf8.RuneCount(value) >= 4096 ||
		len(bytes.TrimFunc(value, serviceKeyWhitespace)) == 0 || bytes.ContainsFunc(value, unicode.IsControl) {
		return "", invalidKey
	}

	// Key entry alone never authorizes transfer. Ask once for a response that
	// could not have been prepared from the key or a previous enrollment.
	var nonce [8]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return "", errors.New("cannot generate enrollment confirmation; no credential sent")
	}
	expected := fmt.Sprintf("ENROLL %x", nonce)
	if _, err := fmt.Fprintf(output, "\r\nType %s to confirm: ", expected); err != nil {
		return "", errors.New("cannot display enrollment confirmation; no credential sent")
	}
	reply := make([]byte, len(expected))
	defer clear(reply)
	unconfirmed := errors.New("enrollment not confirmed; no credential sent")
	n, err = readImportLine(ctx, reader, reply, unconfirmed)
	if err != nil {
		return "", err
	}
	if string(reply[:n]) != expected {
		return "", unconfirmed
	}
	return string(value), nil
}

// Raw mode delivers Enter as CR, and delivers editing keys literally. Consume
// oversized or invalid lines through Enter with echo still disabled.
func readImportLine(ctx context.Context, reader io.Reader, dst []byte, invalidInput error) (int, error) {
	var chunk [512]byte
	defer clear(chunk[:])
	size, invalid := 0, false
	canceled := errors.New("enrollment canceled; no credential sent")
	for ctx.Err() == nil {
		n, err := reader.Read(chunk[:])
		if err != nil || ctx.Err() != nil {
			return 0, canceled
		}
		for i, b := range chunk[:n] {
			switch b {
			case 0x03, 0x04: // Ctrl-C and Ctrl-D
				return 0, canceled
			case '\r':
				// Never discard trailing input and let a later line replace it.
				if invalid || i != n-1 {
					return 0, invalidInput
				}
				if size == 0 {
					return 0, canceled
				}
				return size, nil
			default:
				if size == len(dst) || b < 0x20 || b == 0x7f {
					invalid = true
				} else if !invalid {
					dst[size] = b
					size++
				}
			}
		}
	}
	return 0, canceled
}

func (app *application) enrollImportOpenAI(cmd *cobra.Command, client *occclient.Client, namespace, name, receipt string) (string, error) {
	key, err := promptFreshOpenAIKey(cmd, app.url, namespace, name)
	if err != nil {
		return "", err
	}
	body, err := json.Marshal(map[string]any{
		"name": name, "type": "static", "config": map[string]string{"provider_preset": "openai"}, "secret": key,
	})
	if err != nil {
		return "", errors.New("could not prepare Source registration")
	}
	defer clear(body)
	if err := cmd.Context().Err(); err != nil {
		return "", err
	}
	// Fence the one POST before dispatch. A lost reply or a crash must not
	// turn another invocation with this receipt into a second custody attempt.
	attempt, err := os.OpenFile(receipt, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return "", errors.New("cannot create a new enrollment receipt; no credential sent")
	}
	defer attempt.Close()
	recordBytes, err := json.Marshal(map[string]string{
		"event": "attempt", "origin": app.url, "namespaceId": namespace, "name": name, "provider": "openai",
	})
	if err != nil {
		return "", errors.New("cannot prepare enrollment receipt; no credential sent")
	}
	// A synced file alone can lose its new directory entry on power loss.
	if _, err := attempt.Write(append(recordBytes, '\n')); err != nil || attempt.Sync() != nil || syncBootstrapDirectory(filepath.Dir(receipt)) != nil {
		return "", errors.New("cannot save the enrollment receipt; no credential sent")
	}
	record, err := client.CreateCredentialSource(namespace, body)
	return finishImportEnrollment(attempt, namespace, name, record, err)
}

// Record only the confirmed outcome of the single registration request.
func finishImportEnrollment(attempt *os.File, namespace, name string, record any, err error) (string, error) {
	// The owner can take custody before OCC finishes recording the operation.
	// Never relay the response body or interpret a conflict as a safe retry.
	unknown := errors.New("Source enrollment was not confirmed. Do not repeat the POST. Inspect occ credential-source list in this Namespace; if the Source is absent, have the TokenService operator reconcile custody first")
	if err != nil {
		if event, remedy := importSourceRefusal(err, namespace); event != "" {
			if _, writeErr := io.WriteString(attempt, event+"\n"); writeErr != nil || attempt.Sync() != nil {
				return "", errors.New(remedy + ". The receipt could not be completed")
			}
			return "", errors.New(remedy)
		}
		return "", unknown
	}
	id, ok := readyImportOpenAISource(record, namespace)
	source, _ := record.(map[string]any)
	if !ok || source["name"] != name {
		return "", unknown
	}
	if _, err := fmt.Fprintf(attempt, "{\"event\":\"confirmed\",\"credentialSourceId\":\"%s\"}\n", id); err != nil || attempt.Sync() != nil {
		return "", fmt.Errorf("OCC created Source %s but the receipt could not be completed; do not repeat enrollment", id)
	}
	return id, nil
}

// Only recognize OCC's admission refusal and the two collection denials
// that precede TokenService custody. A proxy 401 is not an OCC decision.
func importSourceRefusal(err error, namespace string) (event, remedy string) {
	var denied *occclient.APIError
	if !errors.As(err, &denied) || len(denied.Details) != 0 {
		return "", ""
	}
	if denied.Status == http.StatusUnauthorized && denied.Code == "UNAUTHENTICATED" &&
		denied.Message == "A valid session cookie or service API key is required: the credential sent is missing, invalid, expired, or revoked. Sign in again, or use a current service API key." {
		return `{"event":"unauthenticated"}`,
			"OCC rejected the service key before TokenService custody. Keep the receipt and ask an Installation administrator for a new service key"
	}
	if denied.Status == http.StatusForbidden && denied.Code == "FORBIDDEN" {
		switch denied.Message {
		case "Not authorized: this needs CredentialSource create in Namespace " + namespace + ". Review this permission with whoever manages IAM.",
			"Not authorized: a Restriction in Namespace " + namespace + " denies CredentialSource create, even for Installation administrators. Check your access and the applicable IAM Restriction.":
			return `{"event":"denied","permission":"credential_source:create"}`,
				"OCC denied CredentialSource create before TokenService custody. Keep the receipt and ask your IAM administrator to review Source create access in this Namespace"
		}
	}
	return "", ""
}
