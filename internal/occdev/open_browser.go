package occdev

import (
	"context"
	"fmt"
	"io"
	"net/url"
	"os/exec"
	"strings"
	"time"
	"unicode"
)

var browserOpenTimeout = 5 * time.Second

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
	binary, err := exec.LookPath(opener)
	if err != nil {
		fmt.Fprintf(errOut, "Warning: could not open browser (%s not found on PATH); open %s manually.\n", opener, target)
		return
	}
	cmd := exec.Command(binary, target)
	cmd.Stdin = nil
	cmd.Stdout = nil
	cmd.Stderr = nil
	if len(env) > 0 {
		cmd.Env = make([]string, 0, len(env))
		for key, value := range env {
			cmd.Env = append(cmd.Env, key+"="+value)
		}
	}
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
