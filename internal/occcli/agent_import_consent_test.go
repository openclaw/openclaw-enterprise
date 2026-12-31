package occcli

import (
	"context"
	"crypto/sha256"
	"fmt"
	"regexp"
	"strings"
	"testing"

	"golang.org/x/term"
)

// Reply only after the real terminal renders each review. This boundary tests
// confirmation, not archive verification, OCC admission, or receipt storage.
type importReviewTerminal struct {
	strings.Builder
	reply func(display string) string
}

func (r *importReviewTerminal) Read(p []byte) (int, error) {
	display := r.String()
	r.Reset()
	return copy(p, r.reply(display)+"\r"), nil
}

func TestGatewayImportConfirmsEachActivationAndFinalChoices(t *testing.T) {
	contents := map[string][]byte{"USER.md": []byte("First line.\nSecond line."), "SOUL.md": []byte("Another instruction.")}
	p := &importPreview{Digest: strings.Repeat("f", 64)}
	var choices []importOption
	for _, path := range []string{"USER.md", "SOUL.md"} {
		content := contents[path]
		option := importOption{ID: "activate-" + path, Action: "activate", Destination: path}
		choices = append(choices, option)
		p.Inventory = append(p.Inventory, importFile{Path: path, Size: int64(len(content)), Digest: fmt.Sprintf("%x", sha256.Sum256(content)), Options: []importOption{{ID: "omit-" + path, Action: "omit"}, option}})
	}
	prompt := regexp.MustCompile(`Type ((ACTIVATE|APPLY) ([0-9a-f]{16})) to [^\r\n]+: $`)
	for _, tc := range []struct {
		name  string
		reads int
	}{
		{"wrong-first", 1},
		{"blank-second", 2},
		{"wrong-final", 3},
		{"cancel-command", 3},
		{"approve", 3},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			reads := 0
			codes := map[string]bool{}
			terminal := &importReviewTerminal{reply: func(display string) string {
				reads++
				if reads > tc.reads {
					t.Fatal("prompted again after a decision")
				}
				m := prompt.FindStringSubmatch(display)
				if m == nil || codes[m[3]] {
					t.Fatal("missing fresh typed confirmation")
				}
				codes[m[3]] = true
				if reads <= len(p.Inventory) {
					f := p.Inventory[reads-1]
					if m[2] != "ACTIVATE" || !strings.Contains(display, fmt.Sprintf("%q (SHA-256 %s)", f.Path, f.Digest)) {
						t.Fatal("activation did not identify the current file and digest")
					}
					for _, line := range strings.Split(string(contents[f.Path]), "\n") {
						if !strings.Contains(display, fmt.Sprintf("  | %q\r\n", line)) {
							t.Fatal("activation preceded full instruction review")
						}
					}
				} else {
					if m[2] != "APPLY" || !strings.Contains(display, "Final choices for inventory "+p.Digest+"; development=true.") {
						t.Fatal("missing final review")
					}
					for i, f := range p.Inventory {
						if !strings.Contains(display, fmt.Sprintf("%q SHA-256 %s: activate %q [option %s]", f.Path, f.Digest, f.Path, choices[i].ID)) {
							t.Fatal("final review omitted a selected option")
						}
					}
				}
				if reads == tc.reads {
					switch tc.name {
					case "wrong-first", "wrong-final":
						return m[2] // Explicit intent without this prompt's code.
					case "blank-second":
						return ""
					case "cancel-command":
						cancel() // The exact answer is no longer sufficient.
					}
				}
				return m[1]
			}}
			err := confirmImportChoices(ctx, term.NewTerminal(terminal, ""), p, choices, contents, true)
			if reads != tc.reads || (err == nil) != (tc.name == "approve") {
				t.Fatalf("unexpected consent outcome after %d prompts: %v", reads, err)
			}
		})
	}
}
