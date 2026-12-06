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
	NetworkPolicies     []any
	AllowPublicGitReads *bool
}

func (s *developmentState) setSandboxNetworkPolicy(policy *sandboxNetworkPolicy) {
	if policy != nil {
		s.SandboxNetworkPolicies = policy.NetworkPolicies
		s.AllowPublicGitReads = policy.AllowPublicGitReads
	}
}

// loadSandboxNetworkPolicies snapshots the file and asks the selected Driver to
// validate the effective configuration before any development resources exist.
func (r *runner) loadSandboxNetworkPolicies(ctx context.Context, sandboxDriver string) (*sandboxNetworkPolicy, error) {
	if r.opts.SandboxNetworkPolicyFile == "" {
		return nil, nil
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
		NetworkPolicies     []any     `yaml:"networkPolicies"`
		AllowPublicGitReads yaml.Node `yaml:"allowPublicGitReads"`
	}
	decoder := yaml.NewDecoder(bytes.NewReader(data))
	decoder.KnownFields(true)
	if err := decoder.Decode(&document); err != nil {
		return nil, fmt.Errorf("invalid Sandbox network policy file: %w", err)
	}
	if decoder.Decode(new(any)) != io.EOF || document.NetworkPolicies == nil {
		return nil, fmt.Errorf("Sandbox network policy file requires one document with a networkPolicies list")
	}
	policy := &sandboxNetworkPolicy{NetworkPolicies: document.NetworkPolicies}
	// Omission inherits the Driver default. Reject null instead of silently opting in.
	if value := document.AllowPublicGitReads; value.Kind != 0 {
		if value.ShortTag() != "!!bool" || value.Decode(&policy.AllowPublicGitReads) != nil {
			return nil, fmt.Errorf("allowPublicGitReads must be true or false")
		}
	}
	state := &developmentState{}
	state.setSandboxNetworkPolicy(policy)
	configuration := openShellInstallationConfiguration(state, nil, nil)["configuration"]
	input, err := json.Marshal(configuration)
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
