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
	return r.prepareBootstrapMounts(ctx, directory, append([]string{"compose"}, opts.ComposeArgs...))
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

func (r *runner) prepareBootstrapMounts(ctx context.Context, directory string, prefix []string) error {
	return r.prepareServiceMounts(ctx, directory, prefix, "bootstrap", []string{"mount-admin-password", "mount-admin-service-key"})
}

func (r *runner) prepareServiceMounts(ctx context.Context, directory string, prefix []string, service string, files []string) error {
	// Inspect the actual container, including Compose user overrides, before any reader starts.
	if err := r.run(ctx, r.engine, append(append([]string{}, prefix...), "up", "--no-start", "--build", "--no-deps", service)...); err != nil {
		return err
	}
	args := append(append([]string{}, prefix...), "ps")
	if r.engine == "docker" {
		args = append(args, "--all")
	}
	args = append(args, "--quiet", service)
	id, err := r.output(ctx, r.engine, args...)
	if err != nil {
		return err
	}
	if len(strings.Fields(string(id))) != 1 {
		return fmt.Errorf("expected one %s container for credential ownership", service)
	}
	data, err := r.output(ctx, r.engine, "inspect", "--format", `{"image":{{json .Image}},"user":{{json .Config.User}}}`, string(id))
	if err != nil {
		return err
	}
	var container struct {
		Image string `json:"image"`
		User  string `json:"user"`
	}
	if err := json.Unmarshal(data, &container); err != nil || container.Image == "" {
		return fmt.Errorf("could not resolve %s reader image", service)
	}
	args = []string{"run", "--rm", "--network", "none", "--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"}
	if container.User != "" {
		args = append(args, "--user", container.User)
	}
	args = append(args, "--entrypoint", "node", container.Image, "-p", "JSON.stringify([process.getuid(),process.getgid()])")
	data, err = r.output(ctx, r.engine, args...)
	if err != nil {
		return err
	}
	var owner []int
	if err := json.Unmarshal(data, &owner); err != nil || len(owner) != 2 || owner[0] <= 0 || owner[1] < 0 {
		return fmt.Errorf("%s must use a non-root credential reader", service)
	}
	// Only disposable mount copies change owner. Host recovery inputs remain private and readable.
	return r.assignComposeFileOwner(ctx, &developmentState{directory: filepath.Clean(directory)}, container.Image, [2]int{owner[0], owner[1]}, files)
}
