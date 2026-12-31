package occcli

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json/jsontext"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"os"
	"os/signal"
	"regexp"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
	"github.com/spf13/cobra"
	"golang.org/x/term"
	"golang.org/x/text/unicode/norm"
)

type gatewayRemoteImport struct {
	apply, receipt, resume string
	development            bool
}

func (o *gatewayRemoteImport) flags(cmd *cobra.Command) {
	f := cmd.Flags()
	f.StringVar(&o.apply, "apply", "", "Fetch this owned preview and choose workspace options")
	f.StringVar(&o.receipt, "receipt", "", "New private receipt for --apply; never overwritten")
	f.StringVar(&o.resume, "resume", "", "Resend the exact request in a saved private receipt")
	f.BoolVar(&o.development, "development", false, "Explicitly select development provisioning during --apply")
}

var opaqueImportID = regexp.MustCompile("^[A-Za-z0-9._:-]{1,128}$")
var importDigest = regexp.MustCompile("^[a-f0-9]{64}$")
var importTargetModel = regexp.MustCompile("^openai/[A-Za-z0-9][A-Za-z0-9._-]*$")

func validImportID(id string) bool { return opaqueImportID.MatchString(id) && id != "." && id != ".." }
func validImportTarget(t occclient.GatewayImportTarget) bool {
	return validImportSourceName(t.Name) && len(t.Model) <= 200 && importTargetModel.MatchString(t.Model) && occclient.IsTypedID(t.SourceID, "cs_")
}

type importOption struct {
	ID          string `json:"optionId"`
	Action      string `json:"action"`
	Destination string `json:"destination,omitempty"`
}
type importFile struct {
	Path    string         `json:"path"`
	Size    int64          `json:"size"`
	Digest  string         `json:"sha256"`
	Options []importOption `json:"options"`
}
type importDecision struct {
	Field    string `json:"field"`
	Decision string `json:"decision"`
	Reason   string `json:"reason"`
	Remedy   string `json:"remedy"`
}
type importSourceReview struct {
	Version          int               `json:"version"`
	Digest           string            `json:"sha256"`
	ExcludedMetadata *int64            `json:"excludedMetadata"`
	ExcludedRows     map[string]*int64 `json:"excludedRows"`
}

func (r importSourceReview) valid() bool {
	const maxCount = 1<<53 - 1
	valid := func(n *int64) bool { return n != nil && *n >= 0 && *n <= maxCount }
	if r.Version != 1 || !importDigest.MatchString(r.Digest) || !valid(r.ExcludedMetadata) || !valid(r.ExcludedRows["agent"]) || !valid(r.ExcludedRows["shared"]) {
		return false
	}
	for role, count := range r.ExcludedRows {
		if !slices.Contains([]string{"agent", "shared", "client", "daemon", "quarantine"}, role) || !valid(count) {
			return false
		}
	}
	return true
}

type importPreview struct {
	occclient.GatewayImportTarget
	ID           string             `json:"previewId"`
	Installation string             `json:"installationId"`
	Namespace    string             `json:"namespaceId"`
	Actor        string             `json:"actorId"`
	Expires      time.Time          `json:"expiresAt"`
	Image        string             `json:"imageDigest"`
	Archive      string             `json:"archiveDigest"`
	Digest       string             `json:"inventoryDigest"`
	Inventory    []importFile       `json:"inventory"`
	SourceReview importSourceReview `json:"sourceReview"`
	Report       []importDecision   `json:"report"`
}

// OCC checks relative NFC paths, including files whose only option is omit.
func validImportReviewPath(name string) bool {
	return name != "." && fs.ValidPath(name) && utf8.RuneCountInString(name) <= 1024 &&
		!strings.ContainsAny(name, "\\:") &&
		!strings.ContainsFunc(name, func(r rune) bool { return unicode.IsControl(r) || unicode.Is(unicode.Cf, r) }) &&
		importPathIsNFC(name)
}

// x/text's whole-string check also enforces Stream-Safe Text Format; OCC's
// NFC permits more than 30 consecutive nonstarters. Check canonical ordering
// and unblocked composition without normalizing or inserting a joiner.
func importPathIsNFC(name string) bool {
	if norm.NFC.IsNormalString(name) {
		return true
	}
	var starter string
	var previous uint8
	for name != "" {
		_, n := utf8.DecodeRuneInString(name)
		char := name[:n]
		name = name[n:]
		class := norm.NFC.PropertiesString(char).CCC()
		if !norm.NFC.IsNormalString(char) || (class != 0 && previous > class) {
			return false
		}
		if (previous == 0 || previous < class) && !norm.NFC.IsNormalString(starter+char) {
			return false
		}
		if class == 0 {
			starter = char
		}
		previous = class
	}
	return true
}

func parseImportPreview(data jsontext.Value, ns string) (*importPreview, error) {
	refused := errors.New("OCC returned an expired, mismatched or unsafe Gateway import preview")
	var p importPreview
	if json.Unmarshal(data, &p, json.RejectUnknownMembers(true)) != nil || !validImportTarget(p.GatewayImportTarget) {
		return nil, refused
	}
	if !validImportID(p.ID) || !p.Expires.After(time.Now()) || p.Namespace != ns ||
		!occclient.IsTypedID(p.Installation, "ins_") || !validImportSourceName(p.Actor) {
		return nil, refused
	}
	image, ok := strings.CutPrefix(p.Image, "sha256:")
	if !ok || !importDigest.MatchString(image) || !importDigest.MatchString(p.Archive) || !importDigest.MatchString(p.Digest) {
		return nil, refused
	}
	if !p.SourceReview.valid() || p.Report == nil || len(p.Report) > 32 || p.Inventory == nil || len(p.Inventory) > maxWorkspaceEntries {
		return nil, refused
	}
	// Match OCC's sorted-key JSON digest. Hash the typed inventory: omitting required
	// fields (including a zero size) must not silently produce the server's digest.
	b, e := json.Marshal(p.Inventory)
	canonical := jsontext.Value(b)
	if e != nil || canonical.Canonicalize() != nil || fmt.Sprintf("%x", sha256.Sum256(canonical)) != p.Digest {
		return nil, refused
	}
	var wire struct {
		Inventory jsontext.Value `json:"inventory"`
	}
	if json.Unmarshal(data, &wire) != nil || wire.Inventory.Canonicalize() != nil || string(wire.Inventory) != string(canonical) {
		return nil, refused
	}
	guidance := map[string][2]string{
		"kept":     {"Supported destination setting.", "Review before Apply."},
		"replaced": {"Controlled by the destination.", "Confirm destination settings before Apply."},
		"omitted":  {"Not transferred by Gateway import.", "Configure separately if needed."},
	}
	for _, row := range p.Report {
		want, ok := guidance[row.Decision]
		if !ok || row.Reason != want[0] || row.Remedy != want[1] || !slices.Contains([]string{"model", "thinkingDefault", "verboseDefault", "gateway.bind", "gateway.auth", "channels", "credentials", "plugins", "workspace", "other"}, row.Field) {
			return nil, refused
		}
	}
	seen, paths := map[string]bool{}, map[string]bool{}
	for _, file := range p.Inventory {
		if !validImportReviewPath(file.Path) || !importDigest.MatchString(file.Digest) || file.Size < 0 || file.Size > (1<<53)-1 || len(file.Options) < 1 || len(file.Options) > 8 || paths[strings.ToLower(file.Path)] {
			return nil, refused
		}
		paths[strings.ToLower(file.Path)] = true
		omit := 0
		for _, o := range file.Options {
			if !validImportID(o.ID) || seen[o.ID] {
				return nil, refused
			}
			seen[o.ID] = true
			switch o.Action {
			case "omit":
				if o.Destination != "" {
					return nil, refused
				}
				omit++
			case "copy", "activate":
				c, ok := classifyWorkspaceFile(file.Path)
				if !ok || file.Size > c.limit || !validImportReviewPath(o.Destination) {
					return nil, refused
				}
				if o.Action == "activate" && (c.destination != "" || o.Destination != file.Path) {
					return nil, refused
				}
				if o.Action == "copy" {
					rel, inert := strings.CutPrefix(o.Destination, "imported/")
					dest, ok := classifyWorkspaceFile("docs/" + rel)
					if c.destination == "" || !inert || !ok || dest.destination != o.Destination {
						return nil, refused
					}
				}
			default:
				return nil, refused
			}
		}
		if omit != 1 {
			return nil, refused
		}
	}
	return &p, nil
}

func (app *application) remoteGatewayImport(cmd *cobra.Command, o gatewayRemoteImport, t gatewaySettingsPreview, archive string) error {
	f := cmd.Flags()
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" {
		return errors.New("protected Gateway transfer and receipts require Linux or macOS")
	}
	if !f.Changed("apply") && !f.Changed("resume") && !f.Changed("name") && !f.Changed("model") && !f.Changed("source-id") {
		return errors.New("select --check, --review-workspace, --preview-settings, Source preparation, a complete upload target, --apply or --resume")
	}
	if !f.Changed("url") || !f.Changed("namespace") {
		return errors.New("select the destination explicitly with --url and --namespace")
	}
	if err := checkImportOrigin(app.url); err != nil {
		return err
	}
	target := occclient.GatewayImportTarget{Name: t.name, Model: t.model, SourceID: t.sourceID}
	if !occclient.IsTypedID(app.namespace, "ns_") {
		return errors.New("select a typed Namespace ID")
	}
	ns, client, err := app.namespaceClient()
	if err != nil {
		return errors.New("cannot prepare the authenticated OCC client; check the service-key file, CA bundle and explicit destination")
	}
	origin := strings.TrimSuffix(app.url, "/")
	if f.Changed("resume") {
		for _, flag := range []string{"apply", "receipt", "archive", "name", "model", "source-id", "development"} {
			if f.Changed(flag) {
				return errors.New("--resume uses only the saved request; do not supply archive, selection or apply flags")
			}
		}
		receipt, err := readGatewayReceipt(o.resume)
		if err != nil {
			return err
		}
		return app.sendGatewayReceipt(client, origin, ns, receipt)
	}
	if f.Changed("apply") {
		if !validImportID(o.apply) || o.receipt == "" || f.Changed("name") || f.Changed("model") || f.Changed("source-id") {
			return errors.New("--apply needs a preview ID and a new --receipt FILE; do not replace its frozen target")
		}
		return app.applyGatewayImport(cmd, client, origin, ns, o, archive)
	}
	if archive == "" || !validImportTarget(target) || f.Changed("receipt") || f.Changed("development") {
		return errors.New("upload preview needs --archive FILE, --name NAME, --model openai/MODEL and --source-id ID; no receipt or deployment mode")
	}
	var preview *importPreview
	// Human review follows command cancellation. The client starts its HTTP
	// timeout only when we send the confirmed request.
	ctx := cmd.Context()
	prep, endPrep := context.WithTimeout(ctx, app.parsedTimeout)
	defer endPrep()
	index := reviewArchiveIndex{entries: map[string]reviewEntry{}}
	_, err = inspectImportSnapshot(prep, archive, &index, true, func(staged string, _ gatewayArchiveHeader, _ []byte) error {
		file, err := os.Open(staged)
		if err != nil {
			return errors.New("cannot open verified private backup")
		}
		defer file.Close()
		info, err := file.Stat()
		if err != nil {
			return errors.New("cannot inspect verified private backup")
		}
		digest, err := gatewayFileDigest(prep, file)
		if err != nil {
			return err
		}
		if _, err := file.Seek(0, io.SeekStart); err != nil {
			return errors.New("cannot rewind verified private backup")
		}
		if err := prep.Err(); err != nil {
			return err
		}
		endPrep() // No preparation deadline covers operator input or the POST.
		err = withImportTerminal(ctx, cmd, func(tty *term.Terminal) error {
			if _, err := fmt.Fprintf(tty, "Upload the complete verified backup (%d bytes, SHA-256 %s), including any archived secrets, to %q, Namespace %s, name %q, model %s, Source %s. No Agent will be created.\n", info.Size(), digest, origin, ns, target.Name, target.Model, target.SourceID); err != nil {
				return err
			}
			return confirmImport(ctx, tty, "UPLOAD", "transfer this backup")
		})
		if err != nil {
			return err
		}
		raw, err := client.WithContext(ctx).CreateGatewayImportPreview(ns, target, io.LimitReader(file, info.Size()), info.Size())
		if err != nil {
			return gatewayOperationError(importPreviewRequest, ns, err)
		}
		candidate, err := parseImportPreview(raw, ns)
		if err != nil {
			return err
		}
		if candidate.GatewayImportTarget != target || candidate.Archive != digest {
			return errors.New("OCC returned different target or archive evidence; do not apply this preview")
		}
		// Cleanup runs after the callback. Preserve only the fully matched reply.
		preview = candidate
		return nil
	})
	if preview == nil {
		return err
	}
	fields := map[string]any{"previewId": preview.ID, "expiresAt": preview.Expires, "inventoryDigest": preview.Digest, "workspaceFiles": len(preview.Inventory), "archiveDigest": preview.Archive, "imported": false}
	outputErr := app.printConfirmedGatewayImport(fields, []column{{title: "PREVIEW", key: "previewId"}, {title: "EXPIRES", key: "expiresAt"}, {title: "FILES", key: "workspaceFiles"}, {title: "IMPORTED", key: "imported"}})
	if err == nil && outputErr == nil {
		return nil
	}
	var failures []string
	if err != nil {
		// After confirmation the only remaining snapshot operation is local removal.
		failures = append(failures, "private backup cleanup failed; check the local temporary directory for the private backup copy.")
	}
	if outputErr != nil {
		failures = append(failures, "could not write the confirmed preview to stdout.")
	}
	return fmt.Errorf("%s Do not upload again. As the initiating identity, inspect the existing preview with GET /namespaces/%s/agents/import-preview/%s on the original OCC origin", strings.Join(failures, " "), ns, preview.ID)
}

// A closed stdout pipe must return a write error while a confirmed import ID
// is being printed. Leave signal handling for other CLI output unchanged.
func (app *application) printConfirmedGatewayImport(fields map[string]any, columns []column) error {
	brokenPipe := make(chan os.Signal, 1)
	signal.Notify(brokenPipe, syscall.SIGPIPE)
	defer signal.Stop(brokenPipe)
	return app.printItems(fields, false, columns)
}

func gatewayFileDigest(ctx context.Context, file *os.File) (string, error) {
	stop := context.AfterFunc(ctx, func() { _ = file.Close() })
	defer stop()
	h := sha256.New()
	if _, err := io.Copy(h, file); err != nil {
		return "", errors.New("cannot hash verified backup")
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func withImportTerminal(ctx context.Context, cmd *cobra.Command, review func(*term.Terminal) error) (err error) {
	in, ok := cmd.InOrStdin().(*os.File)
	out, ok2 := cmd.ErrOrStderr().(*os.File)
	if !ok || !ok2 || !term.IsTerminal(int(in.Fd())) || !term.IsTerminal(int(out.Fd())) {
		return errors.New("Gateway import consent and review require a private interactive terminal")
	}
	state, err := term.MakeRaw(int(in.Fd()))
	if err != nil {
		return errors.New("cannot prepare private interactive terminal")
	}
	defer func() {
		if term.Restore(int(in.Fd()), state) != nil {
			err = errors.New("cannot restore interactive terminal")
		}
	}()
	reader, err := importTerminalReader(ctx, in)
	if err != nil {
		return errors.New("cannot prepare cancellable terminal input")
	}
	tty := term.NewTerminal(struct {
		io.Reader
		io.Writer
	}{reader, out}, "")
	err = review(tty)
	if cause := context.Cause(ctx); cause != nil {
		return cause
	}
	return err
}

// Call only after displaying the evidence for this action. Every confirmation,
// including a second file activation, needs a response unique to this prompt.
func confirmImport(ctx context.Context, tty *term.Terminal, action, purpose string) error {
	if err := context.Cause(ctx); err != nil {
		return err
	}
	var nonce [8]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return errors.New("cannot generate Gateway import confirmation")
	}
	want := fmt.Sprintf("%s %x", action, nonce)
	// Write the prompt explicitly: ReadLine does not report prompt write errors.
	tty.SetPrompt("")
	if _, err := fmt.Fprintf(tty, "Type %s to %s, or press Enter to cancel: ", want, purpose); err != nil {
		return errors.New("cannot display Gateway import confirmation")
	}
	s, err := tty.ReadLine()
	if cause := context.Cause(ctx); cause != nil {
		return cause
	}
	if err != nil || s != want {
		return errors.New("Gateway import canceled")
	}
	return nil
}
