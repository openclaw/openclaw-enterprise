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

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
	"github.com/spf13/cobra"
)

func (app *application) agentImportCommand() *cobra.Command {
	var archive, sourceName, sourceID, receipt, versionRequest string
	var check, reviewWorkspace, checkVersion bool
	var preview gatewaySettingsPreview
	cmd := &cobra.Command{
		Use:   "import --archive FILE (--check | --check-target-version | --review-workspace | --preview-settings | --enroll-openai NAME | --openai-source ID)",
		Short: "Check a Gateway backup, review workspace files, preview settings or prepare a model Source",
		Long:  "Use --check for backup prerequisites, --review-workspace for a private local file inventory, or --preview-settings to validate an unsaved draft with OCC. Use --openai-source to check a Source, or --enroll-openai with --enrollment-receipt to send a fresh project key to TokenService. No mode uploads the archive, restores sign-ins or creates an Agent.",
		Args:  cobra.NoArgs,
		RunE: func(cmd *cobra.Command, _ []string) error {
			// TODO: Add the confirmed upload path when Compute supports initial Gateway state.
			if !check && !checkVersion && !reviewWorkspace && !preview.enabled && sourceName == "" && sourceID == "" {
				return errors.New("select --check, --check-target-version, --review-workspace, --preview-settings, --enroll-openai NAME or --openai-source ID")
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
					return errors.New("--enroll-openai needs a Source name of at most 200 characters without controls, line breaks or surrounding whitespace")
				}
			}
			if cmd.Flags().Changed("version-request-id") && !checkVersion {
				return errors.New("--version-request-id requires --check-target-version")
			}
			if checkVersion {
				return app.checkGatewayTargetVersion(cmd, archive, versionRequest)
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
			if sourceName != "" {
				if err := preflightImportEnrollment(client, namespace, receipt); err != nil {
					return err
				}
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
			if !check {
				return app.importOpenAISource(ctx, cmd, client, capabilities, archive, namespace, sourceName, sourceID, receipt)
			}
			version, err := withImportSnapshot(ctx, archive, nil, nil)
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
	cmd.Flags().BoolVar(&checkVersion, "check-target-version", false, "Queue an isolated target package check; sends only the verified backup version and a request ID")
	cmd.Flags().StringVar(&versionRequest, "version-request-id", "", "Retain this request ID to recover a lost reply from the same destination")
	_ = cmd.MarkFlagRequired("archive")
	cmd.Flags().BoolVar(&reviewWorkspace, "review-workspace", false, "Review local workspace metadata without selecting or copying any files")
	preview.flags(cmd)
	cmd.Flags().StringVar(&sourceName, "enroll-openai", "", "Create a named static Source with a fresh OpenAI project key from a hidden terminal prompt")
	cmd.Flags().StringVar(&sourceID, "openai-source", "", "Check one existing static OpenAI Source by ID without a write")
	cmd.Flags().StringVar(&receipt, "enrollment-receipt", "", "New local attempt receipt for fresh enrollment; never overwritten or reused")
	cmd.MarkFlagsMutuallyExclusive("check", "check-target-version", "review-workspace", "preview-settings", "enroll-openai", "openai-source")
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
