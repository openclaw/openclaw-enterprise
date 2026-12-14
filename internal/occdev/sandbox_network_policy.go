package occdev

import (
	"bytes"
	"context"
	"encoding/json/v2"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"go.yaml.in/yaml/v3"
)

type sandboxNetworkPolicy struct {
	NetworkPolicies []any
	Defaults        networkPolicyDefaults
}

func (s *developmentState) setSandboxNetworkPolicy(policy *sandboxNetworkPolicy) {
	if policy != nil {
		s.SandboxNetworkPolicies = policy.NetworkPolicies
		s.SandboxNetworkPolicyDefaults = policy.Defaults
	}
}

func (s *developmentState) addSandboxNetworkPolicyDefaults(config map[string]any) {
	if s.SandboxNetworkPolicyDefaults != nil {
		config["sandboxNetworkPolicyDefaults"] = s.SandboxNetworkPolicyDefaults
	}
}

// loadSandboxNetworkPolicies snapshots the file and asks the selected Driver to
// validate the effective configuration before any development resources exist.
func (r *runner) loadSandboxNetworkPolicies(ctx context.Context, sandboxDriver string) (*sandboxNetworkPolicy, error) {
	if r.opts.SandboxNetworkPolicyFile == "" {
		return nil, nil
	}
	if r.opts.Repository == "" {
		return nil, fmt.Errorf("--sandbox-network-policy-file requires an OpenClaw Enterprise source checkout")
	}
	if sandboxDriver != "openshell" {
		return nil, fmt.Errorf("--sandbox-network-policy-file requires the OpenShell Sandbox Driver")
	}
	file, err := os.Open(r.opts.SandboxNetworkPolicyFile)
	if err != nil {
		return nil, fmt.Errorf("read Sandbox network policy file: %w", err)
	}
	defer file.Close()
	const limit = 1024 * 1024
	data, err := io.ReadAll(io.LimitReader(file, limit+1))
	if err != nil || len(data) > limit {
		return nil, fmt.Errorf("Sandbox network policy file must be readable and at most 1 MiB")
	}
	var document struct {
		NetworkPolicies yaml.Node `yaml:"networkPolicies"`
		Defaults        yaml.Node `yaml:"sandboxNetworkPolicyDefaults"`
	}
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	decoder.KnownFields(true)
	if err := decoder.Decode(&document); err != nil {
		return nil, fmt.Errorf("invalid Sandbox network policy file: %w", err)
	}
	if decoder.Decode(new(any)) != io.EOF || (document.NetworkPolicies.Kind == 0 && document.Defaults.Kind == 0) {
		return nil, fmt.Errorf("Sandbox network policy file requires one document with networkPolicies, sandboxNetworkPolicyDefaults, or both")
	}
	policy := &sandboxNetworkPolicy{}
	if rules := document.NetworkPolicies; rules.Kind != 0 {
		if err := rules.Decode(&policy.NetworkPolicies); err != nil {
			return nil, fmt.Errorf("invalid networkPolicies: %w", err)
		}
		if policy.NetworkPolicies == nil {
			return nil, fmt.Errorf("networkPolicies must be a list")
		}
	}
	// Decoding directly into []string can drop null entries or coerce other scalars.
	// Leave name, duplicate and compatibility checks to the Installation validator.
	if defaults := document.Defaults; defaults.Kind != 0 {
		if defaults.Kind != yaml.SequenceNode || defaults.ShortTag() != "!!seq" {
			return nil, fmt.Errorf("sandboxNetworkPolicyDefaults must be a list")
		}
		policy.Defaults = make([]string, len(defaults.Content))
		for i, name := range defaults.Content {
			if name.Kind != yaml.ScalarNode || name.ShortTag() != "!!str" {
				return nil, fmt.Errorf("sandboxNetworkPolicyDefaults[%d] must be a string", i)
			}
			policy.Defaults[i] = name.Value
		}
	}
	state := &developmentState{}
	state.setSandboxNetworkPolicy(policy)
	configuration := openShellInstallationConfiguration(state, nil)["configuration"]
	installation := map[string]any{"configuration": configuration}
	state.addSandboxNetworkPolicyDefaults(installation)
	input, err := json.Marshal(installation)
	if err != nil {
		return nil, fmt.Errorf("invalid Sandbox network policy values: %w", err)
	}
	command := r.command(ctx, "node", filepath.Join(r.opts.Repository, "scripts", "validate-sandbox-network-policy.ts"))
	command.Stdin = bytes.NewReader(input)
	output, err := command.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("Sandbox network policy validation failed: %s: %w", bytes.TrimSpace(output), err)
	}
	return policy, nil
}

// A ceiling authorizes future requests; it never becomes a default network grant.
func (r *runner) loadSandboxNetworkPolicyCeiling(ctx context.Context, sandboxDriver string) ([]any, error) {
	if r.opts.SandboxNetworkPolicyCeilingFile == "" {
		return nil, nil
	}
	if r.opts.Repository == "" {
		return nil, fmt.Errorf("--sandbox-network-policy-ceiling-file requires an OpenClaw Enterprise source checkout")
	}
	if sandboxDriver == "none" {
		return nil, fmt.Errorf("--sandbox-network-policy-ceiling-file requires a Sandbox Driver")
	}
	file, err := os.Open(r.opts.SandboxNetworkPolicyCeilingFile)
	if err != nil {
		return nil, fmt.Errorf("read Sandbox delegation ceiling: %w", err)
	}
	defer file.Close()
	data, err := io.ReadAll(io.LimitReader(file, 1024*1024+1))
	if err != nil || len(data) > 1024*1024 {
		return nil, fmt.Errorf("Sandbox delegation ceiling must be readable and at most 1 MiB")
	}
	var document struct {
		Grants []any `yaml:"grants"`
	}
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	decoder.KnownFields(true)
	if err := decoder.Decode(&document); err != nil {
		return nil, fmt.Errorf("invalid Sandbox delegation ceiling: %w", err)
	}
	if decoder.Decode(new(any)) != io.EOF || len(document.Grants) == 0 {
		return nil, fmt.Errorf("Sandbox delegation ceiling requires one document with a nonempty grants list")
	}
	input, err := json.Marshal(document.Grants)
	if err != nil {
		return nil, err
	}
	command := r.command(ctx, "node", filepath.Join(r.opts.Repository, "scripts", "validate-sandbox-network-policy.ts"), "--ceiling")
	command.Stdin = bytes.NewReader(input)
	output, err := command.CombinedOutput()
	if err != nil {
		return nil, fmt.Errorf("Sandbox delegation ceiling validation failed: %s: %w", bytes.TrimSpace(output), err)
	}
	return document.Grants, nil
}

// Normal Codex OAuth admission needs one approved executable for this cluster.
func (r *runner) setDefaultOpenShellModelCeiling(ctx context.Context, state *developmentState) error {
	if state.SandboxDriver != "openshell" || len(state.SandboxNetworkPolicyCeiling) != 0 {
		return nil
	}
	nodes, err := r.output(ctx, "kubectl", "get", "nodes", "-o", "json")
	if err != nil {
		return err
	}
	_, selected, err := agentSandboxControllerForNodes(nodes)
	if err != nil {
		return err
	}
	binary := openShellCodexBinaries()[0]
	if selected.platform == "linux/arm64" {
		binary = openShellCodexBinaries()[1]
	}
	for _, host := range []string{"api.openai.com", "auth.openai.com", "chatgpt.com"} {
		state.SandboxNetworkPolicyCeiling = append(state.SandboxNetworkPolicyCeiling, map[string]any{
			"id":     "first-agent-codex-" + strings.ReplaceAll(host, ".", "-"),
			"binary": binary,
			"host":   host,
			"ports":  []map[string]int{{"from": 443, "to": 443}},
		})
	}
	return nil
}
