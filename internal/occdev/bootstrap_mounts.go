package occdev

import (
	"context"
	"encoding/json/v2"
	"fmt"
	"path/filepath"
	"strings"
)

// PrepareBootstrapMounts is the Docker Compute launcher's private-file preparation step.
func PrepareBootstrapMounts(ctx context.Context, opts Options, directory string) error {
	r, err := mountPreparationRunner(opts)
	if err != nil {
		return err
	}
	return r.prepareServiceMounts(ctx, directory, append([]string{"compose"}, opts.ComposeArgs...), "bootstrap", bootstrapMountFiles)
}

// PrepareBrowserTLSMounts assigns ownership on disposable browser-proxy TLS mount copies
// so the persistent host-owned certificate directory keeps its private ownership checks intact.
func PrepareBrowserTLSMounts(ctx context.Context, opts Options, directory string) error {
	r, err := mountPreparationRunner(opts)
	if err != nil {
		return err
	}
	return r.prepareServiceMounts(ctx, directory, append([]string{"compose"}, opts.ComposeArgs...), "browser-proxy", []string{"mount-browser-tls.crt", "mount-browser-tls.key"})
}

func mountPreparationRunner(opts Options) (*runner, error) {
	r := newRunner(opts)
	// The parent launcher has already selected its engine and connection.
	r.engine = r.env["OCC_DEVELOPMENT_CONTAINER_ENGINE"]
	if r.engine != "docker" && r.engine != "podman" {
		return nil, fmt.Errorf("bootstrap mount preparation requires the selected docker or podman engine")
	}
	return r, nil
}

var bootstrapMountFiles = []string{"mount-admin-password", "mount-admin-service-key"}

func (r *runner) prepareBootstrapMounts(ctx context.Context, state *developmentState) error {
	// The Kubernetes launcher builds outside its readiness budget and must
	// drain the Compose provider before rollback can remove credential inputs.
	if err := r.compose(ctx, state, "build", "bootstrap"); err != nil {
		return err
	}
	if err := r.compose(ctx, state, "up", "--no-start", "--no-build", "--no-deps", "bootstrap"); err != nil {
		return err
	}
	// The direct engine lookup needs its own startup deadline and the same
	// process-group cleanup as the Compose command that created the container.
	lookup, cancel, err := r.composeContext(ctx)
	if err != nil {
		return err
	}
	ids, err := r.invokeComposeCommand(lookup, nil, true, r.composeServiceIDArgs(state, "bootstrap")...)
	cancel()
	if err != nil {
		return fmt.Errorf("look up bootstrap container: %w", err)
	}
	matches := strings.Fields(string(ids))
	if len(matches) != 1 {
		return fmt.Errorf("expected one bootstrap container for credential ownership")
	}
	return r.assignServiceMounts(ctx, state.directory, "bootstrap", matches[0], bootstrapMountFiles)
}

func (r *runner) prepareServiceMounts(ctx context.Context, directory string, prefix []string, service string, files []string) error {
	// Build outside readiness deadlines and drain the selected provider before
	// rollback can remove resources or private mount copies.
	if _, err := r.invokeComposeCommand(ctx, prefix, false, "build", service); err != nil {
		return err
	}
	// Inspect the actual container, including Compose user overrides, before any reader starts.
	if _, err := r.invokeComposeCommand(ctx, prefix, false, "up", "--no-start", "--no-build", "--no-deps", service); err != nil {
		return err
	}
	id, err := r.composeServiceContainerID(ctx, prefix, service)
	if err != nil {
		return err
	}
	return r.assignServiceMounts(ctx, directory, service, id, files)
}

func (r *runner) assignServiceMounts(ctx context.Context, directory, service, id string, files []string) error {
	image, owner, err := r.inspectContainerReader(ctx, service, id, "credential")
	if err != nil {
		return err
	}
	// Only disposable mount copies change owner. Host recovery inputs remain private and readable.
	return r.assignComposeFileOwner(ctx, &developmentState{directory: filepath.Clean(directory)}, image, owner, files)
}

func (r *runner) inspectContainerReader(ctx context.Context, service, id, role string) (string, [2]int, error) {
	data, err := r.output(ctx, r.engine, "inspect", "--format", `{"image":{{json .Image}},"user":{{json .Config.User}}}`, id)
	if err != nil {
		return "", [2]int{}, err
	}
	var container struct {
		Image string `json:"image"`
		User  string `json:"user"`
	}
	if err := json.Unmarshal(data, &container); err != nil || container.Image == "" {
		return "", [2]int{}, fmt.Errorf("could not resolve %s reader image", service)
	}
	args := []string{"run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"}
	if container.User != "" {
		args = append(args, "--user", container.User)
	}
	args = append(args, "--entrypoint", "node", container.Image, "-p", "JSON.stringify([process.getuid(),process.getgid()])")
	data, err = r.output(ctx, r.engine, args...)
	if err != nil {
		return "", [2]int{}, err
	}
	var owner []int
	if err := json.Unmarshal(data, &owner); err != nil || len(owner) != 2 || owner[0] <= 0 || owner[1] < 0 {
		return "", [2]int{}, fmt.Errorf("%s must use a non-root %s reader", service, role)
	}
	return container.Image, [2]int{owner[0], owner[1]}, nil
}

func (r *runner) composeServiceContainerID(ctx context.Context, prefix []string, service string) (string, error) {
	args := []string{"ps"}
	if r.engine == "docker" {
		args = append(args, "--all", "--quiet", service)
		out, err := r.invokeComposeCommand(ctx, prefix, true, args...)
		if err != nil {
			return "", err
		}
		fields := strings.Fields(string(out))
		if len(fields) != 1 {
			return "", fmt.Errorf("expected one %s container for credential ownership", service)
		}
		return fields[0], nil
	}
	// Standalone podman-compose does not accept positional service names on `ps`
	// and lists every container in the project; filter by service label from JSON.
	args = append(args, "--format", "json")
	out, err := r.invokeComposeCommand(ctx, prefix, true, args...)
	if err != nil {
		return "", err
	}
	records, err := parseComposePSJSON(out)
	if err != nil {
		return "", fmt.Errorf("could not parse Podman Compose container list: %w", err)
	}
	var matches []string
	for _, record := range records {
		if composePSRecordService(record) != service {
			continue
		}
		id := composePSRecordID(record)
		if id == "" {
			return "", fmt.Errorf("could not resolve %s container identifier", service)
		}
		matches = append(matches, id)
	}
	if len(matches) != 1 {
		return "", fmt.Errorf("expected one %s container for credential ownership", service)
	}
	return matches[0], nil
}

func parseComposePSJSON(raw []byte) ([]map[string]any, error) {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" {
		return nil, nil
	}
	var decoded any
	if err := json.Unmarshal([]byte(trimmed), &decoded); err == nil {
		switch value := decoded.(type) {
		case []any:
			records := make([]map[string]any, 0, len(value))
			for _, item := range value {
				entry, ok := item.(map[string]any)
				if !ok {
					return nil, fmt.Errorf("expected JSON object entry")
				}
				records = append(records, entry)
			}
			return records, nil
		case map[string]any:
			return []map[string]any{value}, nil
		default:
			return nil, fmt.Errorf("unexpected JSON root")
		}
	}
	var records []map[string]any
	for _, line := range strings.Split(trimmed, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var entry map[string]any
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			return nil, err
		}
		records = append(records, entry)
	}
	return records, nil
}

func composePSRecordService(record map[string]any) string {
	if value, ok := record["Service"].(string); ok && value != "" {
		return value
	}
	switch labels := record["Labels"].(type) {
	case map[string]any:
		for _, key := range []string{"io.podman.compose.service", "com.docker.compose.service"} {
			if value, ok := labels[key].(string); ok && value != "" {
				return value
			}
		}
	case string:
		for _, item := range strings.Split(labels, ",") {
			key, value, ok := strings.Cut(item, "=")
			if ok && (key == "io.podman.compose.service" || key == "com.docker.compose.service") && value != "" {
				return value
			}
		}
	}
	return ""
}

func composePSRecordID(record map[string]any) string {
	for _, key := range []string{"Id", "ID", "id"} {
		if value, ok := record[key].(string); ok && strings.TrimSpace(value) != "" {
			return strings.TrimSpace(value)
		}
	}
	return ""
}
