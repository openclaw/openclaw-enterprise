package occdev

import (
	"encoding/json/v2"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
)

const stateMarker = "openclaw-enterprise-development-v3\n"

var clusterName = regexp.MustCompile(`^occ-dev-[a-z0-9][a-z0-9-]*$`)
var projectName = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]*$`)
var namespaceName = regexp.MustCompile(`^[a-z0-9](?:[-a-z0-9]*[a-z0-9])?$`)

// validateClusterName names the rejected OCC_DEVELOPMENT_KUBERNETES_CLUSTER
// value and the rule it broke, so an operator can pick a valid name.
func validateClusterName(name string) error {
	// k3d v5.8.3 CheckName limits new names; keep the saved-state predicate unchanged.
	if clusterName.MatchString(name) && len(name) <= 32 && !strings.HasSuffix(name, "-") {
		return nil
	}
	return fmt.Errorf("invalid OCC_DEVELOPMENT_KUBERNETES_CLUSTER %q: the name must start with occ-dev-, use only lowercase letters, digits, and hyphens (%s), end with a lowercase letter or digit, and be at most 32 characters", name, clusterName)
}

type developmentState struct {
	Version                     int    `json:"version"`
	Repository                  string `json:"repository"`
	ComputeDriver               string `json:"computeDriver"`
	SandboxDriver               string `json:"sandboxDriver"`
	DeploymentMode              string `json:"deploymentMode,omitempty"`
	PlatformNamespace           string `json:"platformNamespace,omitempty"`
	APIPort                     int    `json:"apiPort,omitzero"`
	BrowserPort                 int    `json:"browserPort,omitzero"`
	BrowserOrigin               string `json:"browserOrigin,omitempty"`
	NativeAdminDomain           string `json:"nativeAdminDomain,omitempty"`
	ContainerEngine             string `json:"containerEngine"`
	ComposeProject              string `json:"composeProject"`
	Cluster                     string `json:"cluster"`
	DockerHost                  string `json:"dockerHost"`
	KeyPath                     string `json:"keyPath"`
	InstallationID              string `json:"installationId,omitempty"`
	KeyOwned                    bool   `json:"keyOwned"`
	SignIn                      string `json:"signIn,omitempty"`
	ProtectedEgress             bool   `json:"protectedEgress,omitempty"`
	DatabaseName                string `json:"databaseName,omitempty"`
	OpenShellHostGatewayIP      string `json:"openShellHostGatewayIP,omitempty"`
	SandboxNetworkPolicies      []any  `json:"sandboxNetworkPolicies,omitempty"`
	SandboxNetworkPolicyCeiling []any  `json:"sandboxNetworkPolicyCeiling,omitempty"`

	// A nil list inherits recommendations. An explicit empty list disables them.
	SandboxNetworkPolicyDefaults networkPolicyDefaults `json:"sandboxNetworkPolicyDefaults,omitzero"`

	// ImageRegistryContainer and ImageRegistryNetwork record a development
	// image registry attached to the cluster network, from just before the
	// connect until the disconnect, so occ dev down can detach it after a start
	// killed before its own detach ran.
	ImageRegistryContainer string             `json:"imageRegistryContainer,omitempty"`
	ImageRegistryNetwork   string             `json:"imageRegistryNetwork,omitempty"`
	OpenShellImageTag      *openShellImageTag `json:"openShellImageTag,omitempty"`
	directory              string
	pulledChartPath        string
	clusterExclusions      []string // Discovered from the new cluster, never restored from disk.
	gatewayManifestBase64  string   // Selected node manifest, never restored from a previous cluster.
	// openShellExternal replaces the pinned in-cluster gateway with an operator's
	// external gateway; it is transient and re-read from the environment on each start.
	openShellExternal *externalOpenShell
}

type networkPolicyDefaults []string

func (defaults *networkPolicyDefaults) UnmarshalJSON(data []byte) error {
	var names []string
	if err := json.Unmarshal(data, &names); err != nil {
		return err
	}
	if names == nil || slices.Contains(names, "") {
		return errors.New("sandboxNetworkPolicyDefaults must be a list of names")
	}
	*defaults = names
	return nil
}

func (s *developmentState) composeCommand() []string {
	// The saved model contains resolved paths and needs no project-directory
	// override, which podman-compose does not implement.
	return []string{"compose", "--project-name", s.ComposeProject, "-f", filepath.Join(s.directory, "compose.yaml")}
}
func exclusiveWrite(path string, data []byte, mode os.FileMode) (result error) {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, mode)
	if err != nil {
		return err
	}
	// OpenFile transferred ownership only after exclusive creation succeeded.
	// A partial output must not block the caller's next startup attempt.
	defer func() {
		if result != nil {
			if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
				result = errors.Join(result, fmt.Errorf("remove failed exclusive output: %w", err))
			}
		}
	}()
	if err := file.Chmod(mode); err != nil {
		file.Close()
		return err
	}
	_, writeErr := file.Write(data)
	closeErr := file.Close()
	if writeErr != nil {
		return writeErr
	}
	return closeErr
}
func stateDirectory(raw, repository string, existing bool) (string, error) {
	path, err := stateDirectoryPathFor(raw, repository)
	if err != nil {
		return "", err
	}
	if !existing {
		if strings.ContainsRune(path, os.PathListSeparator) {
			return "", fmt.Errorf("state directory must not contain %q (breaks KUBECONFIG path splitting): %s", os.PathListSeparator, path)
		}
		if strings.ContainsRune(path, '@') {
			return "", fmt.Errorf("state directory must not contain %q (breaks k3d volume node filters): %s", '@', path)
		}
	}
	home, _ := os.UserHomeDir()
	if path == "/" || path == "/tmp" || path == filepath.Clean(os.TempDir()) || (repository != "" && path == repository) || path == home {
		return "", fmt.Errorf("refusing unsafe state directory: %s", path)
	}
	if raw == "" && repository == "" && !existing {
		if err := validateAbsentStateParent(filepath.Dir(path)); err != nil {
			return "", err
		}
	} else {
		parent, err := filepath.EvalSymlinks(filepath.Dir(path))
		if err != nil {
			return "", err
		}
		if parent != filepath.Dir(path) {
			return "", fmt.Errorf("state directory must have a canonical parent without symlinks")
		}
		if repository == "" {
			if err := checkExistingStateAncestors(parent); err != nil {
				return "", err
			}
		}
	}
	if existing {
		if err := privateOwned(path, true); err != nil {
			return "", err
		}
	} else {
		if _, err := os.Lstat(path); !os.IsNotExist(err) {
			return "", fmt.Errorf("state directory already exists: %s; run occ dev down first", path)
		}
	}
	return path, nil
}

// stateDirectoryPathFor returns the selected state directory, or the default
// state path for checkout (system temp dir) or standalone mode (XDG state dir),
// without creating or checking what is there.
func stateDirectoryPathFor(raw, repository string) (string, error) {
	if raw == "" {
		if repository == "" {
			return standaloneStateDirectoryPath()
		}
		// System temporary directories may contain aliases, such as /var on macOS.
		// Resolve the helper-selected default once; explicit paths remain canonical.
		temporary, err := filepath.EvalSymlinks(os.TempDir())
		if err != nil {
			return "", err
		}
		raw = filepath.Join(temporary, "openclaw-development")
	}
	if !filepath.IsAbs(raw) {
		return "", fmt.Errorf("state directory must be absolute")
	}
	return filepath.Clean(raw), nil
}

func standaloneStateDirectoryPath() (string, error) {
	if xdg := os.Getenv("XDG_STATE_HOME"); xdg != "" {
		if !filepath.IsAbs(xdg) {
			return "", fmt.Errorf("state directory must be absolute")
		}
		resolved, err := evalExistingAncestor(xdg)
		if err != nil {
			return "", err
		}
		return filepath.Join(resolved, "openclaw-enterprise", "dev"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("resolve home directory for standalone state directory: %w", err)
	}
	if !filepath.IsAbs(home) {
		return "", fmt.Errorf("state directory must be absolute")
	}
	resolved, err := evalExistingAncestor(home)
	if err != nil {
		return "", err
	}
	return filepath.Join(resolved, ".local", "state", "openclaw-enterprise", "dev"), nil
}

func evalExistingAncestor(dir string) (string, error) {
	clean := filepath.Clean(dir)
	var missing []string
	current := clean
	for {
		_, err := os.Lstat(current)
		if err == nil {
			resolved, err := filepath.EvalSymlinks(current)
			if err != nil {
				return "", err
			}
			for i := len(missing) - 1; i >= 0; i-- {
				resolved = filepath.Join(resolved, missing[i])
			}
			return resolved, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", err
		}
		parent := filepath.Dir(current)
		if parent == current {
			return clean, nil
		}
		missing = append(missing, filepath.Base(current))
		current = parent
	}
}

func checkExistingStateAncestors(dir string) error {
	current := filepath.Clean(dir)
	for {
		info, err := os.Lstat(current)
		if err != nil {
			return err
		}
		if info.Mode()&os.ModeSymlink != 0 {
			return fmt.Errorf("state directory must have a canonical parent without symlinks")
		}
		if !info.IsDir() {
			return fmt.Errorf("state directory parent is not a directory: %s", current)
		}
		if err := checkStateAncestorMode(current, info); err != nil {
			return err
		}
		parent := filepath.Dir(current)
		if parent == current {
			return nil
		}
		current = parent
	}
}

func inspectDeepestExistingAncestor(clean string) (string, []string, error) {
	if !filepath.IsAbs(clean) {
		return "", nil, fmt.Errorf("state directory must be absolute")
	}
	var missing []string
	current := clean
	for {
		info, err := os.Lstat(current)
		if err == nil {
			if info.Mode()&os.ModeSymlink != 0 {
				return "", nil, fmt.Errorf("state directory must have a canonical parent without symlinks")
			}
			if !info.IsDir() {
				return "", nil, fmt.Errorf("state directory parent is not a directory: %s", current)
			}
			resolved, err := filepath.EvalSymlinks(current)
			if err != nil {
				return "", nil, err
			}
			if resolved != current {
				return "", nil, fmt.Errorf("state directory must have a canonical parent without symlinks")
			}
			if err := checkExistingStateAncestors(current); err != nil {
				return "", nil, err
			}
			return current, missing, nil
		}
		if !errors.Is(err, os.ErrNotExist) {
			return "", nil, err
		}
		parent := filepath.Dir(current)
		if parent == current {
			return "", nil, err
		}
		missing = append(missing, filepath.Base(current))
		current = parent
	}
}

func validateAbsentStateParent(dir string) error {
	clean := filepath.Clean(dir)
	existing, _, err := inspectDeepestExistingAncestor(clean)
	if err != nil {
		return err
	}
	if existing == clean {
		return privateOwned(clean, true)
	}
	return nil
}

func ensureStandaloneStateParent(parent string) error {
	clean := filepath.Clean(parent)
	current, missing, err := inspectDeepestExistingAncestor(clean)
	if err != nil {
		return err
	}
	for i := len(missing) - 1; i >= 0; i-- {
		current = filepath.Join(current, missing[i])
		if err := os.Mkdir(current, 0o700); err != nil {
			if !errors.Is(err, os.ErrExist) {
				return err
			}
			if err := ownedStateDir(current); err != nil {
				return err
			}
		}
	}
	resolved, err := filepath.EvalSymlinks(clean)
	if err != nil {
		return err
	}
	if resolved != clean {
		return fmt.Errorf("state directory must have a canonical parent without symlinks")
	}
	return privateOwned(clean, true)
}

// recordedStateDirectory reports whether the selected development state
// directory exists. Only a definite absence reports false; any other failure
// to inspect it is an error that names the directory.
func recordedStateDirectory(raw string) (string, bool, error) {
	return recordedStateDirectoryFor(raw, "")
}

func recordedStateDirectoryFor(raw, repository string) (string, bool, error) {
	path, err := stateDirectoryPathFor(raw, repository)
	if err != nil {
		return "", false, err
	}
	if _, err := os.Lstat(path); os.IsNotExist(err) {
		return path, false, nil
	} else if err != nil {
		return path, false, fmt.Errorf("cannot inspect development state directory %s: %w", path, err)
	}
	return path, true, nil
}
func validateKeyOutput(path string) error {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return fmt.Errorf("key output must be an absent absolute canonical path")
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		return fmt.Errorf("key output already exists: %s", path)
	}
	parent, err := filepath.EvalSymlinks(filepath.Dir(path))
	if err != nil {
		return err
	}
	if parent != filepath.Dir(path) {
		return fmt.Errorf("key output parent must not contain symlinks")
	}
	return privateOwned(parent, true)
}

// rewriteState replaces state.json with the current state. The new file is
// renamed over the old one, so an interrupted write keeps the previous record.
func rewriteState(s *developmentState) (result error) {
	data, err := json.Marshal(s)
	if err != nil {
		return err
	}
	file, err := os.CreateTemp(s.directory, ".state-*.json")
	if err != nil {
		return err
	}
	defer func() {
		if result != nil {
			os.Remove(file.Name())
		}
	}()
	// CreateTemp applies umask; recovery must still read the replacement.
	if err := file.Chmod(0600); err != nil {
		return errors.Join(err, file.Close())
	}
	_, writeErr := file.Write(data)
	closeErr := file.Close()
	if err := errors.Join(writeErr, closeErr); err != nil {
		return err
	}
	return os.Rename(file.Name(), filepath.Join(s.directory, "state.json"))
}
func readState(directory string) (*developmentState, error) {
	for _, name := range []string{".openclaw-development", "state.json"} {
		if err := privateOwned(filepath.Join(directory, name), false); err != nil {
			return nil, err
		}
	}
	marker, err := os.ReadFile(filepath.Join(directory, ".openclaw-development"))
	if err != nil || string(marker) != stateMarker {
		return nil, fmt.Errorf("state directory has no valid development marker")
	}
	data, err := os.ReadFile(filepath.Join(directory, "state.json"))
	if err != nil {
		return nil, err
	}
	var state developmentState
	if err := json.Unmarshal(data, &state, json.RejectUnknownMembers(true)); err != nil {
		return nil, fmt.Errorf("invalid development state: %w", err)
	}
	if state.Version != 3 || state.ComputeDriver != "kubernetes" || (state.SandboxDriver != "none" && state.SandboxDriver != "openshell") || (state.ContainerEngine != "docker" && state.ContainerEngine != "podman") || !clusterName.MatchString(state.Cluster) || !strings.HasPrefix(state.DockerHost, "unix:///") || !filepath.IsAbs(state.KeyPath) {
		return nil, fmt.Errorf("unsupported development state")
	}
	switch state.DeploymentMode {
	case "":
		if !filepath.IsAbs(state.Repository) || !projectName.MatchString(state.ComposeProject) {
			return nil, fmt.Errorf("unsupported development state")
		}
		if err := privateOwned(filepath.Join(directory, "compose.yaml"), false); err != nil {
			return nil, err
		}
	case "k3d":
		if (state.Repository != "" && !filepath.IsAbs(state.Repository)) || state.ComposeProject != "" || !namespaceName.MatchString(state.PlatformNamespace) || state.APIPort < 1 || state.APIPort > 65535 || state.BrowserPort < 0 || state.BrowserPort > 65535 {
			return nil, fmt.Errorf("unsupported development state")
		}
	default:
		return nil, fmt.Errorf("unsupported development state")
	}
	switch state.SignIn {
	case "":
	case developmentSignInKeycloak:
		// Only the routing-enabled Kubernetes-only profile publishes Keycloak.
		if state.DeploymentMode != "k3d" || state.SandboxDriver != "none" || state.BrowserPort == 0 {
			return nil, fmt.Errorf("unsupported development state")
		}
	default:
		return nil, fmt.Errorf("unsupported development state")
	}
	if (state.ImageRegistryContainer != "" || state.ImageRegistryNetwork != "") &&
		(!registryContainerName.MatchString(state.ImageRegistryContainer) || state.ImageRegistryNetwork != developmentImageRegistryNetwork(&state)) {
		return nil, fmt.Errorf("unsupported development state")
	}
	if !validOpenShellImageTag(state.OpenShellImageTag, state.Cluster) {
		return nil, fmt.Errorf("unsupported OpenShell image custody")
	}
	if state.KeyOwned && state.KeyPath != filepath.Join(directory, "initial-admin-service-key.json") {
		return nil, fmt.Errorf("helper-owned key must be inside the state directory")
	}
	state.directory = directory
	return &state, nil
}
