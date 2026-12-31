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
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"

	"github.com/spf13/cobra"
)

func (app *application) agentImportCommand() *cobra.Command {
	var archive string
	var check, reviewWorkspace bool
	var preview gatewaySettingsPreview
	cmd := &cobra.Command{
		Use:   "import --archive FILE (--review-workspace | --check | --preview-settings --name NAME --model openai/MODEL [--source-id ID])",
		Short: "Review local workspace files, check a Gateway backup or preview Agent settings",
		Long:  "Use --review-workspace for an offline file inventory, --check to verify target prerequisites, or --preview-settings to send the selected model, preferences, name and optional Source ID to OCC for unsaved Agent validation. No mode uploads the archive, compares image versions, restores state or creates an Agent.",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			// TODO: Add the confirmed upload path when Compute supports initial Gateway state.
			if !check && !preview.enabled && !reviewWorkspace {
				return errors.New("choose --check, --preview-settings or --review-workspace; this command cannot import or upload a backup")
			}
			if !preview.enabled && cmd.Flags().Changed("source-id") {
				return errors.New("--source-id requires --preview-settings")
			}
			if reviewWorkspace {
				ctx, cancel := context.WithTimeout(cmd.Context(), app.parsedTimeout)
				defer cancel()
				return app.reviewGatewayWorkspace(ctx, archive)
			}
			namespace, client, err := app.namespaceClient()
			if err != nil {
				return err
			}
			target, err := client.GetNamespace(namespace)
			if err != nil {
				return app.withRefusalHint(cmd, "namespace get", err)
			}
			ns, _ := target.(map[string]any)
			if ns["id"] != namespace || ns["status"] != "ready" {
				return errors.New("the selected Namespace must be ready; inspect it with occ namespace get")
			}
			var targetInfo any
			if preview.enabled {
				// The validator and capability read share the Namespace's Agent
				// create permission. Preview never needs Installation read access.
				targetInfo, err = client.GetNamespaceAgentCapabilities(namespace)
				if err != nil {
					return err
				}
			} else {
				targetInfo, err = client.GetInstallation()
				if err != nil {
					return app.withRefusalHint(cmd, "installation get", err)
				}
			}
			data, _ := targetInfo.(map[string]any)
			capabilities, _ := data["capabilities"].(map[string]any)
			openclaw, _ := capabilities["openclaw"].(map[string]any)
			if openclaw["sandboxDriverUnavailable"] == true {
				if preview.enabled {
					return errors.New("the selected Sandbox Driver is temporarily unavailable; ask the operator to restore the Sandbox and retry")
				}
				return errors.New("the selected Sandbox Driver is temporarily unavailable; restore the Sandbox, check occ installation get and retry")
			}
			for _, name := range []string{"openclaw", "agentProvisioning"} {
				capability, _ := capabilities[name].(map[string]any)
				modes, _ := capability["executionModes"].([]any)
				if !slices.Contains(modes, any("dedicated")) {
					if name == "openclaw" {
						refusals, _ := openclaw["settingRefusals"].(map[string]any)
						reason, _ := refusals["dedicated"].(string)
						// OCC supplies an operator-facing admission reason. Never render
						// terminal control sequences or multiline Driver diagnostics.
						if strings.TrimSpace(reason) != "" && strings.IndexFunc(reason, func(r rune) bool { return !unicode.IsPrint(r) }) < 0 {
							return fmt.Errorf("Dedicated OpenClaw refused: %s Select a compatible Installation", reason)
						}
					}
					return errors.New("the Installation does not advertise Dedicated OpenClaw provisioning; check the Sandbox and Compute Drivers")
				}
			}
			if preview.enabled {
				return app.previewGatewaySettings(cmd, preview, client, namespace, archive)
			}
			ctx, cancel := context.WithTimeout(cmd.Context(), app.parsedTimeout)
			defer cancel()
			version, _, err := verifyImportSnapshot(ctx, archive, false)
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
	cmd.Flags().BoolVar(&reviewWorkspace, "review-workspace", false, "List workspace file metadata locally, without connecting to OCC or selecting files")
	preview.flags(cmd)
	cmd.MarkFlagsMutuallyExclusive("preview-settings", "check", "review-workspace")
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
