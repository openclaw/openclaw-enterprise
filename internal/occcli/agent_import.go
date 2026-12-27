package occcli

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
	"github.com/spf13/cobra"
)

func (app *application) agentImportCommand() *cobra.Command {
	var archive, sourceName, sourceID, receipt string
	var check bool
	var preview gatewaySettingsPreview
	cmd := &cobra.Command{
		Use:   "import --archive FILE (--check | --preview-settings | --enroll-openai NAME | --openai-source ID)",
		Short: "Check a Gateway backup, preview Agent settings or prepare a model Credential Source",
		Long:  "Use --check for a local report or --preview-settings to validate an unsaved draft with OCC. Use --openai-source to check a Source, or --enroll-openai with --enrollment-receipt to send a fresh project key to TokenService. No mode uploads the archive, restores sign-ins or creates an Agent.",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			// TODO: Add the confirmed upload path when Compute supports initial Gateway state.
			if !check && !preview.enabled && sourceName == "" && sourceID == "" {
				return errors.New("select --check, --preview-settings, --enroll-openai NAME or --openai-source ID")
			}
			if !preview.enabled && cmd.Flags().Changed("source-id") {
				return errors.New("--source-id requires --preview-settings")
			}
			if (sourceName != "") != cmd.Flags().Changed("enrollment-receipt") || (sourceName != "" && receipt == "") {
				return errors.New("--enroll-openai requires a new --enrollment-receipt FILE; no other mode writes a receipt")
			}
			if sourceName != "" || sourceID != "" {
				if !cmd.Flags().Changed("namespace") || !cmd.Flags().Changed("url") {
					return errors.New("select the credential destination explicitly with --url and --namespace")
				}
				if err := checkImportOrigin(app.url); err != nil {
					return err
				}
				if sourceID != "" && !occclient.IsTypedID(sourceID, "cs_") {
					return errors.New("--openai-source must name a Credential Source ID")
				}
				if sourceName != "" && !validImportSourceName(sourceName) {
					return errors.New("--enroll-openai needs a Source name of at most 200 characters without controls or surrounding whitespace")
				}
			}
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			if sourceName != "" {
				if err := preflightImportEnrollment(client, namespace, receipt); err != nil {
					return err
				}
			}
			target, err := client.GetNamespace(namespace)
			if err != nil {
				return err
			}
			ns, _ := target.(map[string]any)
			if ns["id"] != namespace || ns["status"] != "ready" {
				return errors.New("the selected Namespace must be ready; inspect it with occ namespace get")
			}
			installation, err := client.GetInstallation()
			if err != nil {
				return err
			}
			data, _ := installation.(map[string]any)
			capabilities, _ := data["capabilities"].(map[string]any)
			for _, name := range []string{"openclaw", "agentProvisioning"} {
				capability, _ := capabilities[name].(map[string]any)
				modes, _ := capability["executionModes"].([]any)
				if !slices.Contains(modes, any("dedicated")) {
					return errors.New("the Installation does not advertise Dedicated OpenClaw provisioning; check the Sandbox and Compute Drivers")
				}
			}
			if preview.enabled {
				return app.previewGatewaySettings(cmd, preview, client, namespace, archive)
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), app.parsedTimeout)
			defer cancel()
			if !check {
				return app.importOpenAISource(ctx, cmd, client, capabilities, archive, namespace, sourceName, sourceID, receipt)
			}
			version, err := verifyLocalGatewayBackup(ctx, archive)
			if err != nil {
				return err
			}
			return app.printItems(map[string]any{
				"namespaceId": namespace, "backupRuntimeVersion": version, "archiveVerified": true,
				"dedicatedOpenClaw": true, "versionMatch": "unchecked", "imported": false,
			}, false, []column{
				{title: "NAMESPACE", key: "namespaceId"}, {title: "BACKUP VERSION", key: "backupRuntimeVersion"},
				{title: "VERIFIED", key: "archiveVerified"}, {title: "DEDICATED OPENCLAW", key: "dedicatedOpenClaw"},
				{title: "VERSION MATCH", key: "versionMatch"}, {title: "IMPORTED", key: "imported"},
			})
		},
	}
	cmd.Flags().StringVar(&archive, "archive", "", "Local OpenClaw backup archive")
	cmd.Flags().BoolVar(&check, "check", false, "Verify locally and check target prerequisites only")
	_ = cmd.MarkFlagRequired("archive")
	preview.flags(cmd)
	cmd.Flags().StringVar(&sourceName, "enroll-openai", "", "Create a named static Source with a fresh OpenAI project key from a hidden terminal prompt")
	cmd.Flags().StringVar(&sourceID, "openai-source", "", "Check one existing static OpenAI Source by ID without a write")
	cmd.Flags().StringVar(&receipt, "enrollment-receipt", "", "New local attempt receipt for fresh enrollment; never overwritten or reused")
	cmd.MarkFlagsMutuallyExclusive("check", "preview-settings", "enroll-openai", "openai-source")
	return cmd
}

// The verifier can include private paths and archive-derived warnings. Only a
// release version can cross into OCC output, never the original JSON or stderr.
var backupRelease = regexp.MustCompile(`^v?[0-9]{4}[.][0-9]{1,2}[.][0-9]{1,2}(-[0-9]+|-(alpha|beta|rc)[.][0-9]+)?$`)

// Archive warnings can grow with the file count. Never buffer an unlimited
// report in the CLI even if the local verifier succeeds.
const maxBackupReportBytes = 1 << 20

type backupReport struct{ data bytes.Buffer }

func (r *backupReport) Write(p []byte) (int, error) {
	if len(p) > maxBackupReportBytes-r.data.Len() {
		return 0, io.ErrShortBuffer
	}
	return r.data.Write(p)
}

func verifyLocalGatewayBackup(ctx context.Context, archive string) (version string, err error) {
	path, err := filepath.Abs(archive)
	if err != nil || strings.TrimSpace(archive) == "" {
		return "", errors.New("--archive must name a local backup file")
	}
	if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
		return "", errors.New("--archive must name a regular file")
	}
	// Do not read the operator's live OpenClaw configuration or pass OCC credentials.
	home, err := os.MkdirTemp("", "occ-backup-check-*")
	if err != nil {
		return "", errors.New("cannot create a private directory for backup verification")
	}
	defer func() {
		if os.RemoveAll(home) != nil {
			version = ""
			err = errors.New("cannot remove private backup scratch; check the local temporary directory")
		}
	}()
	return verifyGatewayBackupIn(ctx, path, home)
}

func verifyGatewayBackupIn(ctx context.Context, path, home string) (string, error) {
	verifier := exec.CommandContext(ctx, "openclaw", "backup", "verify", path, "--json")
	verifier.Dir = home
	verifier.Env = []string{"PATH=" + os.Getenv("PATH"), "HOME=" + home, "OPENCLAW_HOME=" + home, "TMPDIR=" + home, "TMP=" + home, "TEMP=" + home}
	verifier.WaitDelay = 2 * time.Second
	var report backupReport
	verifier.Stdout = &report
	err := verifier.Run()
	if ctx.Err() != nil {
		return "", fmt.Errorf("backup verification: %w", ctx.Err())
	}
	if errors.Is(err, exec.ErrNotFound) {
		return "", errors.New("install the OpenClaw CLI to verify this backup")
	}
	if errors.Is(err, io.ErrShortBuffer) {
		return "", errors.New("backup verification report exceeds 1 MiB; inspect it locally with openclaw backup verify")
	}
	if err != nil {
		return "", errors.New("OpenClaw could not verify the backup; inspect it locally with openclaw backup verify")
	}
	var result struct {
		OK                      bool   `json:"ok"`
		RuntimeVersion          string `json:"runtimeVersion"`
		SQLiteInventoryVerified bool   `json:"sqliteInventoryVerified"`
		Profile                 string `json:"profile"`
		SymlinkCount            *int   `json:"symlinkCount"`
	}
	if err := json.Unmarshal(report.data.Bytes(), &result); err != nil || !result.OK {
		return "", errors.New("OpenClaw did not return a verified backup report")
	}
	if result.Profile != "" || !result.SQLiteInventoryVerified {
		return "", errors.New("use a full backup with a verified SQLite inventory, not a local-companion checkpoint")
	}
	if result.SymlinkCount == nil || *result.SymlinkCount != 0 {
		return "", errors.New("use a backup without symbolic links and a verifier that reports the link count")
	}
	if !backupRelease.MatchString(result.RuntimeVersion) {
		return "", errors.New("backup has no recognized OpenClaw release version; create a fresh backup with a released version")
	}
	return result.RuntimeVersion, nil
}
