package occcli

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
	"github.com/spf13/cobra"
	"golang.org/x/term"
)

func (app *application) applyGatewayImport(cmd *cobra.Command, client *occclient.Client, origin, ns string, o gatewayRemoteImport, archive string) error {
	raw, err := client.GetGatewayImportPreview(ns, o.apply)
	if err != nil {
		return gatewayOperationError(importReadRequest, ns, err)
	}
	p, err := parseImportPreview(raw, ns)
	if err != nil {
		return err
	}
	if p.ID != o.apply {
		return errors.New("OCC did not return the requested preview")
	}
	expired := errors.New("Gateway import preview expired; no request sent")
	ctx, cancel := context.WithDeadlineCause(cmd.Context(), p.Expires, expired)
	defer cancel()
	var ids []string
	err = withImportTerminal(ctx, cmd, func(tty *term.Terminal) error {
		var e error
		ids, e = reviewImportChoices(ctx, tty, p, origin, archive, o.development, app.parsedTimeout)
		return e
	})
	if err != nil {
		return err
	}
	var uuid [16]byte
	rand.Read(uuid[:])
	uuid[6] = uuid[6]&0x0f | 0x40
	uuid[8] = uuid[8]&0x3f | 0x80
	requestID := fmt.Sprintf("req_%x-%x-%x-%x-%x", uuid[:4], uuid[4:6], uuid[6:8], uuid[8:10], uuid[10:])
	r := gatewayReceipt{gatewayReceiptPayload: gatewayReceiptPayload{Origin: origin, Installation: p.Installation, Namespace: ns, Actor: p.Actor, Request: gatewayApplyBody{"gatewayImport", requestID, p.ID, p.Digest, ids, o.development}}}
	payload, err := json.Marshal(r.gatewayReceiptPayload)
	if err != nil {
		return err
	}
	r.Tag = client.GatewayImportReceiptTag(payload)
	reviewValid := func() error {
		if cause := context.Cause(ctx); cause != nil {
			return cause
		}
		if !p.Expires.After(time.Now()) {
			return expired
		}
		return nil
	}
	if err := saveGatewayReceipt(o.receipt, r, reviewValid); err != nil {
		return err
	}
	// Receipt sync can outlast the review. The POST uses command cancellation
	// and a fresh client HTTP timeout; OCC owns admission at request time.
	return app.sendGatewayReceipt(client.WithContext(cmd.Context()), origin, ns, r)
}

// The operator sees paths and instruction bytes only on the terminal, never in
// command output, diagnostics, or the durable receipt.
func reviewImportChoices(ctx context.Context, tty *term.Terminal, p *importPreview, origin, archive string, development bool, preparationTimeout time.Duration) ([]string, error) {
	say := func(format string, args ...any) error { _, err := fmt.Fprintf(tty, format, args...); return err }
	if err := say("Review %s at %q, Installation %s, Namespace %s, actor %s. Agent %s, model %s, Source %s. Image %s, backup %s.\n", p.ID, origin, p.Installation, p.Namespace, strconv.QuoteToASCII(p.Actor), strconv.QuoteToASCII(p.Name), p.Model, p.SourceID, p.Image, p.Archive); err != nil {
		return nil, err
	}
	for _, d := range p.Report {
		if err := say("Setting %s: %s. %s %s\n", d.Field, d.Decision, d.Reason, d.Remedy); err != nil {
			return nil, err
		}
	}
	if err := say("History review SHA-256 %s: omit %d session metadata fields.\n", p.SourceReview.Digest, *p.SourceReview.ExcludedMetadata); err != nil {
		return nil, err
	}
	for _, role := range []string{"agent", "shared", "client", "daemon", "quarantine"} {
		if n := p.SourceReview.ExcludedRows[role]; n != nil {
			if err := say("Source store %s: omit %d rows. No sign-ins or grants are restored.\n", role, *n); err != nil {
				return nil, err
			}
		}
	}
	ids := make([]string, 0, len(p.Inventory))
	choices := make([]importOption, 0, len(p.Inventory))
	instructions := map[string]importFile{}
	destinations := reviewArchiveIndex{entries: map[string]reviewEntry{}}
	for i, f := range p.Inventory {
		// A file with no permitted transfer is not an invitation to print its private name.
		label := "excluded file"
		if _, ok := classifyWorkspaceFile(f.Path); ok {
			label = strconv.QuoteToASCII(f.Path)
		}
		if err := say("File %d: %s (%d bytes), SHA-256 %s\n", i+1, label, f.Size, f.Digest); err != nil {
			return nil, err
		}
		omit := 0
		for j, opt := range f.Options {
			if opt.Action == "omit" {
				omit = j
			}
			if err := say("  %d: %s %s [option %s]\n", j+1, opt.Action, strconv.QuoteToASCII(opt.Destination), opt.ID); err != nil {
				return nil, err
			}
		}
		tty.SetPrompt("Choose option number (Enter omits): ")
		line, err := tty.ReadLine()
		if err != nil {
			return nil, errors.New("workspace selection canceled")
		}
		j := omit
		if line != "" {
			n, err := strconv.Atoi(line)
			if err != nil || n < 1 || n > len(f.Options) {
				return nil, errors.New("invalid workspace option; no request sent")
			}
			j = n - 1
		}
		option := f.Options[j]
		if option.Action == "activate" {
			if archive == "" {
				return nil, errors.New("activation requires --archive FILE for local digest and instruction review")
			}
			instructions[f.Path] = f
		}
		if option.Action != "omit" {
			if err := destinations.reserve(option.Destination); err != nil {
				return nil, errors.New("selected destinations conflict")
			}
		}
		choices = append(choices, option)
		ids = append(ids, option.ID)
	}
	var contents map[string][]byte
	if len(instructions) > 0 {
		var err error
		prep, endPrep := context.WithTimeout(ctx, preparationTimeout)
		contents, err = verifiedImportInstructions(prep, archive, p.Archive, instructions)
		endPrep()
		if err != nil {
			return nil, err
		}
	}
	if err := confirmImportChoices(ctx, tty, p, choices, contents, development); err != nil {
		return nil, err
	}
	return ids, nil
}

// Option selection alone authorizes neither activation nor provisioning.
func confirmImportChoices(ctx context.Context, tty *term.Terminal, p *importPreview, choices []importOption, contents map[string][]byte, development bool) error {
	for i, f := range p.Inventory {
		if choices[i].Action == "activate" {
			if _, err := fmt.Fprintf(tty, "Review archived instruction %s (SHA-256 %s). Quoted lines are untrusted data.\n", strconv.QuoteToASCII(f.Path), f.Digest); err != nil {
				return err
			}
			for _, line := range strings.Split(string(contents[f.Path]), "\n") {
				if _, err := fmt.Fprintf(tty, "  | %s\n", strconv.QuoteToASCII(line)); err != nil {
					return err
				}
			}
			if err := confirmImport(ctx, tty, "ACTIVATE", "approve this file and digest"); err != nil {
				return err
			}
		}
	}
	if _, err := fmt.Fprintf(tty, "Final choices for inventory %s; development=%t. Channels and archived credentials will not be restored.\n", p.Digest, development); err != nil {
		return err
	}
	for i, o := range choices {
		label := "excluded file"
		if _, ok := classifyWorkspaceFile(p.Inventory[i].Path); ok {
			label = strconv.QuoteToASCII(p.Inventory[i].Path)
		}
		if _, err := fmt.Fprintf(tty, "  File %d %s SHA-256 %s: %s %s [option %s]\n", i+1, label, p.Inventory[i].Digest, o.Action, strconv.QuoteToASCII(o.Destination), o.ID); err != nil {
			return err
		}
	}
	return confirmImport(ctx, tty, "APPLY", "accept these choices and omissions")
}

func verifiedImportInstructions(ctx context.Context, archive, digest string, selected map[string]importFile) (map[string][]byte, error) {
	index := reviewArchiveIndex{entries: map[string]reviewEntry{}}
	out := map[string][]byte{}
	_, err := inspectImportSnapshot(ctx, archive, &index, true, func(staged string, header gatewayArchiveHeader, manifest []byte) error {
		file, err := os.Open(staged)
		if err != nil {
			return errors.New("cannot open verified local backup")
		}
		hash, err := gatewayFileDigest(ctx, file)
		file.Close()
		if err != nil || hash != digest {
			return errors.New("local backup does not match the OCC archive digest")
		}
		var m workspaceManifest
		if json.Unmarshal(manifest, &m) != nil {
			return errWorkspaceLayout
		}
		config, resolvedIncludes, err := readGatewayConfig(ctx, staged, header, manifest, true)
		if err != nil {
			return err
		}
		if err := index.checkLayout(m, resolvedIncludes); err != nil {
			return err
		}
		if err := checkWorkspaceConfig(config, m); err != nil {
			return err
		}
		root := m.payload(m.Paths.Workspaces[0]) + "/"
		return scanGatewayMembers(ctx, staged, func(h *tar.Header, r io.Reader) error {
			name, owned := strings.CutPrefix(h.Name, root)
			row, needed := selected[name]
			if !owned || !needed {
				return nil
			}
			c, ok := classifyWorkspaceFile(name)
			if !ok || c.disposition != "bootstrap-omitted" || h.Typeflag != tar.TypeReg || h.Linkname != "" || h.Mode&07111 != 0 || h.Size > maxBootstrapBytes || h.Size != row.Size {
				return errors.New("local instruction metadata does not match the verified inventory")
			}
			b, e := io.ReadAll(io.LimitReader(r, maxBootstrapBytes+1))
			if e != nil || int64(len(b)) != row.Size || !utf8.Valid(b) || bytes.IndexByte(b, 0) >= 0 || hasWorkspaceControls(b) || fmt.Sprintf("%x", sha256.Sum256(b)) != row.Digest {
				return errors.New("local instruction bytes do not match the verified inventory")
			}
			out[name] = b
			return nil
		})
	})
	if err != nil {
		return nil, err
	}
	if len(out) != len(selected) {
		return nil, errors.New("local backup is missing an approved instruction")
	}
	return out, nil
}
