//go:build stockbackup

package occcli

import (
	"context"
	"errors"
	"flag"
	"os"
	"path/filepath"
	"testing"
)

var stockBackup = flag.String("stock-backup", "", "absolute path to a full stock SQLite backup for snapshot integration")

func TestImportSnapshotStockCancellation(t *testing.T) {
	if !filepath.IsAbs(*stockBackup) {
		t.Fatal("supply an absolute -stock-backup path and the stock verifier on PATH")
	}
	scratch := t.TempDir()
	for _, key := range []string{"TMPDIR", "TMP", "TEMP"} {
		t.Setenv(key, scratch)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	inspected := false
	version, err := withImportSnapshot(ctx, *stockBackup, nil, func(string, gatewayArchiveHeader, []byte) error {
		// Only a successful stock verification reaches the production callback.
		inspected = true
		cancel()
		return nil
	})
	if !inspected {
		t.Fatal("stock verification did not reach inspection")
	}
	if entries, readErr := os.ReadDir(scratch); readErr != nil || len(entries) != 0 {
		t.Fatal("verified snapshot staging was not cleaned up")
	}
	if err == nil {
		t.Fatal("verified snapshot returned success after callback cancellation")
	}
	if !errors.Is(err, context.Canceled) || version != "" {
		t.Fatal("expected cancellation without a successful snapshot result")
	}
}
