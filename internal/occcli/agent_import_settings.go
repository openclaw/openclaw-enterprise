package occcli

import (
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"slices"
	"strings"

	"github.com/openclaw/openclaw-enterprise/internal/occclient"
	"github.com/spf13/cobra"
)

// Never use an archived provider endpoint or a model string taken from untrusted
// input as the destination for a managed credential. The operator chooses both
// the model and the Source. OCC checks the binding against the selected Drivers.
var importModel = regexp.MustCompile(`^openai/[a-zA-Z0-9][a-zA-Z0-9._:-]*$`)

type gatewaySettingsPreview struct {
	enabled  bool
	name     string
	model    string
	sourceID string
}

func (options *gatewaySettingsPreview) flags(cmd *cobra.Command) {
	cmd.Flags().BoolVar(&options.enabled, "preview-settings", false, "Send only the proposed Agent settings to OCC for validation, without saving them")
	cmd.Flags().StringVar(&options.name, "name", "", "Proposed Agent name for settings preview")
	cmd.Flags().StringVar(&options.model, "model", "", "Destination OpenAI model, including the openai/ prefix")
	cmd.Flags().StringVar(&options.sourceID, "source-id", "", "Check Source readiness and operate access, not model compatibility")
	cmd.MarkFlagsRequiredTogether("preview-settings", "name", "model")
}

func (app *application) previewGatewaySettings(cmd *cobra.Command, options gatewaySettingsPreview, client *occclient.Client, namespace, archive string) error {
	if !importModel.MatchString(options.model) {
		return errors.New("choose a native OpenAI model with --model openai/MODEL")
	}
	if strings.TrimSpace(options.name) == "" {
		return errors.New("--name must identify the proposed Agent")
	}
	if cmd.Flags().Changed("source-id") {
		if err := credentialSourceIDArg.check(options.sourceID, namespace); err != nil {
			return err
		}
	}
	ctx, cancel := context.WithTimeout(cmd.Context(), app.parsedTimeout)
	defer cancel()
	var config map[string]any
	_, err := withImportSnapshot(ctx, archive, nil, func(staged string, manifest importManifest) error {
		var err error
		config, err = readImportConfig(ctx, staged, manifest, previewSettingsConfig)
		return err
	})
	if err != nil {
		return err
	}
	values, decisions, err := projectGatewaySettings(config, options.model)
	if err != nil {
		return err
	}
	proposed := map[string]any{
		"name": options.name, "executionMode": "dedicated",
		"configuration": map[string]any{"kind": "agent", "values": values, "secretBindings": map[string]any{}},
	}
	if options.sourceID != "" {
		proposed["harnessAuth"] = map[string]string{"method": "credential_source", "sourceId": options.sourceID}
	}
	body, err := json.Marshal(proposed)
	if err != nil {
		return errors.New("cannot encode the proposed Agent settings")
	}
	if err := client.ValidateAgentCreate(namespace, body); err != nil {
		// OCC deliberately gives a missing resource and a hidden one the same
		// response. Explain the prerequisite without asserting which one failed.
		var refusal *occclient.APIError
		if options.sourceID != "" && errors.As(err, &refusal) && refusal.Status == http.StatusNotFound && refusal.Code == "NOT_FOUND" {
			return fmt.Errorf("%w; preview with --source-id requires a ready TokenService Source in the selected Namespace that you can operate; check the Namespace, ID and access", err)
		}
		return err
	}
	if app.output == "table" {
		if options.sourceID != "" {
			decisions = append(decisions, map[string]any{"path": "harnessAuth.sourceId", "disposition": "checked", "reason": "Source readiness and operate access only; model compatibility was not checked."})
		}
		return app.printItems(decisions, true, []column{
			{title: "SETTING", key: "path"}, {title: "DISPOSITION", key: "disposition"}, {title: "REASON AND NEXT STEP", key: "reason"},
		})
	}
	return app.printStructured(map[string]any{
		"namespaceId": namespace, "settings": decisions, "draftValidated": true, "sourceAccessChecked": options.sourceID != "", "imported": false,
	})
}

// Match the pinned normalization-core/agent-id rules for an explicitly
// representable main entry. A valid ID keeps its trailing hyphen; only an
// invalid ID undergoes separator folding and edge-hyphen removal.
var validGatewayAgentID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`)
var gatewayIDSeparators = regexp.MustCompile(`[^a-z0-9_-]+`)

func gatewayMainEntry(agents map[string]any) (map[string]any, bool) {
	entries, ok := agents["entries"].(map[string]any)
	if (agents["entries"] != nil && !ok) || len(entries) > 1 {
		return nil, false
	}
	for key, value := range entries {
		trimmed := strings.TrimSpace(key)
		id := strings.ToLower(trimmed)
		if !validGatewayAgentID.MatchString(trimmed) {
			id = strings.Trim(gatewayIDSeparators.ReplaceAllString(id, "-"), "-")
		}
		entry, valid := value.(map[string]any)
		return entry, valid && id == "main"
	}
	return nil, true
}

// Alias resolution depends on the source catalog, plugins and profile.
// Compare literal OpenAI IDs only, including the possibility that the part
// after the provider prefix is itself a configured alias.
func literalImportModel(selected string, defaults, main map[string]any) bool {
	if !importModel.MatchString(selected) {
		return false
	}
	for _, scope := range []map[string]any{defaults, main} {
		models, _ := scope["models"].(map[string]any)
		for _, raw := range models {
			entry, _ := raw.(map[string]any)
			alias, _ := entry["alias"].(string)
			alias = strings.TrimSpace(alias)
			if strings.EqualFold(alias, selected) || strings.EqualFold(alias, strings.TrimPrefix(selected, "openai/")) {
				return false
			}
		}
	}
	return true
}

// Report only the scope, never archived model names or runtime IDs.
func hasGatewayRuntimePolicy(scope map[string]any) bool {
	models, _ := scope["models"].(map[string]any)
	for _, raw := range models {
		entry, _ := raw.(map[string]any)
		runtime, _ := entry["agentRuntime"].(map[string]any)
		if _, configured := runtime["id"]; configured {
			return true
		}
	}
	return false
}

// Copy only finite, nonsecret preferences into a new document. Unknown keys can
// themselves contain private data, so never interpolate them into diagnostics.
func projectGatewaySettings(config map[string]any, model string) (map[string]any, []any, error) {
	agents, _ := config["agents"].(map[string]any)
	if _, legacy := agents["list"]; legacy {
		return nil, nil, errors.New("settings preview requires agents.entries instead of legacy agents.list; normalize a copy of the source configuration, then create a new full verified backup")
	}
	defaults, _ := agents["defaults"].(map[string]any)
	main, ok := gatewayMainEntry(agents)
	if !ok {
		return nil, nil, errors.New("settings preview supports only the default Agent, main")
	}
	if runtime, _ := main["runtime"].(map[string]any); runtime["type"] == "acp" {
		return nil, nil, errors.New("settings preview does not support an ACP main Agent; select a backup with a native OpenClaw main Agent")
	}
	var decisions []any
	report := func(path, disposition, reason string) {
		decisions = append(decisions, map[string]any{"path": path, "disposition": disposition, "reason": reason})
	}
	// A main model with only fallbacks still inherits the default primary.
	primary := func(raw any, field string) string {
		if selection, ok := raw.(map[string]any); ok {
			if _, exists := selection["fallbacks"]; exists {
				report(field+".fallbacks", "omitted", "Review fallback models separately before deployment.")
			}
			raw = selection["primary"]
		}
		value, _ := raw.(string)
		return strings.TrimSpace(value)
	}
	modelPath := "agents.defaults.model"
	selected := primary(defaults["model"], modelPath)
	if override := primary(main["model"], "agents.entries.main.model"); override != "" {
		if selected != "" {
			report(modelPath, "replaced", "The main Agent overrides the default primary model.")
		}
		selected = override
		modelPath = "agents.entries.main.model"
	}
	switch {
	case selected != "" && !literalImportModel(selected, defaults, main):
		report(modelPath, "unresolved", "Check the source model reference locally. Preview uses the operator selection without resolving aliases or profiles.")
	case selected == model:
		report(modelPath, "kept", "The primary model matches the operator selection.")
	default:
		report(modelPath, "replaced", "Use the operator selection instead of an archived or missing primary model.")
	}
	// Distinguish configured scopes without resolving the source's winning policy.
	const routingReason = "The selected model uses the native OpenClaw Harness instead of source routing, even when the model ID is kept."
	defaultRouting := hasGatewayRuntimePolicy(defaults)
	mainRouting := hasGatewayRuntimePolicy(main)
	if defaultRouting {
		report("agents.defaults.models.*.agentRuntime.id", "replaced", routingReason)
	}
	if mainRouting {
		report("agents.entries.main.models.*.agentRuntime.id", "replaced", routingReason)
	}
	if !defaultRouting && !mainRouting {
		report("agentRuntime.id", "replaced", routingReason)
	}
	target := map[string]any{
		"model":  model,
		"models": map[string]any{model: map[string]any{"agentRuntime": map[string]string{"id": "openclaw"}}},
	}
	for _, rule := range []struct {
		key     string
		allowed []string
	}{
		{"thinkingDefault", []string{"off", "minimal", "low", "medium", "high", "xhigh", "adaptive", "max", "ultra", "persistent"}},
		{"verboseDefault", []string{"off", "on", "full"}},
	} {
		field := "agents.defaults." + rule.key
		raw, exists := defaults[rule.key]
		if override, provided := main[rule.key]; provided {
			if exists {
				report(field, "replaced", "The main Agent overrides this default.")
			}
			raw, exists = override, true
			field = "agents.entries.main." + rule.key
		}
		if !exists {
			continue
		}
		value, ok := raw.(string)
		if !ok || !slices.Contains(rule.allowed, value) {
			return nil, nil, errors.New("unsupported " + field + "; choose a supported preference before preview")
		}
		target[rule.key] = value
		report(field, "kept", "Supported native Agent preference.")
	}
	gateway, _ := config["gateway"].(map[string]any)
	for _, field := range []string{"auth", "bind", "mode", "port"} {
		if _, ok := gateway[field]; ok {
			report("gateway."+field, "replaced", "Use the destination Gateway's access and listener settings.")
		}
	}
	if _, ok := defaults["workspace"]; ok {
		report("agents.defaults.workspace", "replaced", "The Sandbox owns the workspace. Review files separately.")
	}
	if _, ok := main["workspace"]; ok {
		report("agents.entries.main.workspace", "replaced", "The Sandbox owns the workspace. Review files separately.")
	}
	if _, ok := main["agentDir"]; ok {
		report("agents.entries.main.agentDir", "replaced", "The destination Gateway manages Agent state. Do not reuse the source directory.")
	}
	for _, section := range []string{"auth", "channels", "env", "hooks", "models", "plugins", "secrets", "tools"} {
		if _, ok := config[section]; ok {
			report(section, "omitted", "Configure this section separately in OCE. Use Credential Sources for credentials.")
		}
	}
	report("*", "omitted", "Review other settings locally. Only the listed preferences and selected primary model carry over.")
	id := strings.TrimPrefix(model, "openai/")
	provider := map[string]any{
		"api": "openai-responses", "baseUrl": "https://api.openai.com/v1",
		"models": []map[string]string{{"id": id, "name": id}},
	}
	return map[string]any{
		"agents": map[string]any{"defaults": target},
		"models": map[string]any{"providers": map[string]any{"openai": provider}},
	}, decisions, nil
}
