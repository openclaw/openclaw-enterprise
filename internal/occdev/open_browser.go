package occdev

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
)

var browserOpenTimeout = 5 * time.Second

var browserOpenerAllowedEnv = map[string]struct{}{
	"Apple_PubSub_Socket_Render": {},
	"BROWSER":                    {},
	"DBUS_SESSION_BUS_ADDRESS":   {},
	"DESKTOP_SESSION":            {},
	"DISPLAY":                    {},
	"GNOME_DESKTOP_SESSION_ID":   {},
	"HOME":                       {},
	"KDE_FULL_SESSION":           {},
	"LANG":                       {},
	"LOGNAME":                    {},
	"MOZ_ENABLE_WAYLAND":         {},
	"PATH":                       {},
	"QT_QPA_PLATFORM":            {},
	"SECURITYSESSIONID":          {},
	"SHELL":                      {},
	"SSH_CONNECTION":             {},
	"TERM":                       {},
	"TMPDIR":                     {},
	"USER":                       {},
	"WAYLAND_DISPLAY":            {},
	"WSL_DISTRO_NAME":            {},
	"WSL_INTEROP":                {},
	"XAUTHORITY":                 {},
	"XDG_CACHE_HOME":             {},
	"XDG_CONFIG_DIRS":            {},
	"XDG_CONFIG_HOME":            {},
	"XDG_CURRENT_DESKTOP":        {},
	"XDG_DATA_DIRS":              {},
	"XDG_RUNTIME_DIR":            {},
	"XDG_SESSION_DESKTOP":        {},
	"XDG_SESSION_TYPE":           {},
	"XDG_STATE_HOME":             {},
	"__CF_USER_TEXT_ENCODING":    {},
}

func browserOpenerEnv(env map[string]string) []string {
	keys := make([]string, 0, len(env))
	for key := range env {
		if _, ok := browserOpenerAllowedEnv[key]; ok || strings.HasPrefix(key, "LC_") {
			keys = append(keys, key)
		}
	}
	sort.Strings(keys)
	out := make([]string, 0, len(keys))
	for _, key := range keys {
		out = append(out, key+"="+env[key])
	}
	return out
}

func lookPathInBrowserEnv(name string, env map[string]string) (string, error) {
	pathValue, hasPath := env["PATH"]
	if !hasPath {
		return exec.LookPath(name)
	}
	for _, dir := range filepath.SplitList(pathValue) {
		if dir == "" {
			dir = "."
		}
		candidate := filepath.Join(dir, name)
		info, err := os.Stat(candidate)
		if err != nil || info.IsDir() || info.Mode()&0o111 == 0 {
			continue
		}
		return candidate, nil
	}
	return "", exec.ErrNotFound
}

func validateBrowserURL(rawURL string) (string, error) {
	if rawURL == "" || strings.IndexFunc(rawURL, func(r rune) bool { return unicode.IsSpace(r) || unicode.IsControl(r) }) >= 0 {
		return "", fmt.Errorf("invalid browser URL")
	}
	parsed, err := url.Parse(rawURL)
	if err != nil || (parsed.Scheme != "http" && parsed.Scheme != "https") || parsed.Hostname() == "" {
		return "", fmt.Errorf("browser URL must use http or https with a hostname")
	}
	if parsed.User != nil {
		return "", fmt.Errorf("browser URL must not contain userinfo")
	}
	if strings.HasSuffix(parsed.Host, ":") {
		return "", fmt.Errorf("browser URL must not have an empty port")
	}
	if port := parsed.Port(); port != "" {
		if strings.HasPrefix(port, "0") || strings.Trim(port, "0123456789") != "" {
			return "", fmt.Errorf("browser URL has an invalid port")
		}
		n, convErr := strconv.Atoi(port)
		if convErr != nil || n < 1 || n > 65535 {
			return "", fmt.Errorf("browser URL port must be between 1 and 65535")
		}
	}
	return parsed.String(), nil
}

// openBrowserURL attempts to launch rawURL in the user's browser on a best-effort
// basis. Failures write a warning to errOut and never fail startup.
func openBrowserURL(ctx context.Context, goos string, env map[string]string, rawURL string, out, errOut io.Writer) {
	if out == nil {
		out = io.Discard
	}
	if errOut == nil {
		errOut = io.Discard
	}
	target, err := validateBrowserURL(rawURL)
	if err != nil {
		fmt.Fprintf(errOut, "Warning: could not open browser: %v\n", err)
		return
	}
	var opener string
	switch goos {
	case "darwin":
		opener = "open"
	case "linux":
		if env["DISPLAY"] == "" && env["WAYLAND_DISPLAY"] == "" {
			fmt.Fprintf(out, "Headless session detected; open %s in your browser.\n", target)
			return
		}
		opener = "xdg-open"
	default:
		fmt.Fprintf(out, "Automatic browser launch is not supported on %s; open %s in your browser.\n", goos, target)
		return
	}
	if ctx.Err() != nil {
		return
	}
	binary, err := lookPathInBrowserEnv(opener, env)
	if err != nil {
		fmt.Fprintf(errOut, "Warning: could not open browser (%s not found on PATH); open %s manually.\n", opener, target)
		return
	}
	cmd := exec.Command(binary, target)
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	// Never pass launcher-internal secrets (OPENCLAW_DEV_PASSWORD, KUBECONFIG,
	// OCC_BOOTSTRAP_*, DOCKER_HOST, API keys) into the spawned browser opener.
	cmd.Env = browserOpenerEnv(env)
	if err := cmd.Start(); err != nil {
		fmt.Fprintf(errOut, "Warning: could not launch %s for %s: %v\n", opener, target, err)
		return
	}
	done := make(chan error, 1)
	go func() {
		done <- cmd.Wait()
	}()
	timer := time.NewTimer(browserOpenTimeout)
	defer timer.Stop()
	select {
	case err := <-done:
		if err != nil {
			fmt.Fprintf(errOut, "Warning: %s failed (%v); open %s manually.\n", opener, err, target)
		}
	case <-ctx.Done():
	case <-timer.C:
	}
}
