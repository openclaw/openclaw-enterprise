package occdev

import (
	"bytes"
	"context"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeFakeOpener(t *testing.T, name, body string) string {
	t.Helper()
	binDir := t.TempDir()
	path := filepath.Join(binDir, name)
	if err := os.WriteFile(path, []byte("#!/bin/sh\n"+body+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return binDir
}

func TestOpenBrowserURL(t *testing.T) {
	const consoleURL = "https://console.occ-dev-test.oce.test:8443/console/"

	t.Run("darwin invokes open", func(t *testing.T) {
		record := filepath.Join(t.TempDir(), "opened.txt")
		binDir := writeFakeOpener(t, "open", `printf '%s' "$1" > `+shellQuote(record))
		t.Setenv("PATH", binDir)
		var out, errOut bytes.Buffer
		openBrowserURL(context.Background(), "darwin", map[string]string{"PATH": binDir}, consoleURL, &out, &errOut)
		if errOut.Len() != 0 {
			t.Fatalf("unexpected stderr: %q", errOut.String())
		}
		got, err := os.ReadFile(record)
		if err != nil || string(got) != consoleURL {
			t.Fatalf("opened = %q, %v; want %q", got, err, consoleURL)
		}
	})

	for _, envKey := range []string{"DISPLAY", "WAYLAND_DISPLAY"} {
		t.Run("linux with "+envKey+" invokes xdg-open", func(t *testing.T) {
			record := filepath.Join(t.TempDir(), "opened.txt")
			binDir := writeFakeOpener(t, "xdg-open", `printf '%s' "$1" > `+shellQuote(record))
			t.Setenv("PATH", binDir)
			var out, errOut bytes.Buffer
			env := map[string]string{"PATH": binDir, envKey: ":0"}
			openBrowserURL(context.Background(), "linux", env, consoleURL, &out, &errOut)
			if errOut.Len() != 0 {
				t.Fatalf("unexpected stderr: %q", errOut.String())
			}
			got, err := os.ReadFile(record)
			if err != nil || string(got) != consoleURL {
				t.Fatalf("opened = %q, %v; want %q", got, err, consoleURL)
			}
		})
	}

	t.Run("linux headless skips opener gracefully", func(t *testing.T) {
		record := filepath.Join(t.TempDir(), "opened.txt")
		binDir := writeFakeOpener(t, "xdg-open", `printf '%s' "$1" > `+shellQuote(record))
		t.Setenv("PATH", binDir)
		var out, errOut bytes.Buffer
		openBrowserURL(context.Background(), "linux", map[string]string{"PATH": binDir}, consoleURL, &out, &errOut)
		if errOut.Len() != 0 {
			t.Fatalf("unexpected stderr: %q", errOut.String())
		}
		want := "Headless session detected; open " + consoleURL + " in your browser."
		if !strings.Contains(out.String(), want) {
			t.Fatalf("stdout = %q, want %q", out.String(), want)
		}
		if _, err := os.Stat(record); !os.IsNotExist(err) {
			t.Fatalf("headless linux unexpectedly launched xdg-open")
		}
	})

	t.Run("other OS writes friendly note", func(t *testing.T) {
		t.Setenv("PATH", t.TempDir())
		var out, errOut bytes.Buffer
		openBrowserURL(context.Background(), "freebsd", map[string]string{}, consoleURL, &out, &errOut)
		if errOut.Len() != 0 {
			t.Fatalf("unexpected stderr: %q", errOut.String())
		}
		if !strings.Contains(out.String(), consoleURL) {
			t.Fatalf("stdout = %q, want URL %q", out.String(), consoleURL)
		}
	})

	t.Run("missing opener warns without failing", func(t *testing.T) {
		t.Setenv("PATH", t.TempDir())
		var out, errOut bytes.Buffer
		openBrowserURL(context.Background(), "linux", map[string]string{"DISPLAY": ":0"}, consoleURL, &out, &errOut)
		if !strings.Contains(errOut.String(), "xdg-open") || !strings.Contains(errOut.String(), consoleURL) {
			t.Fatalf("stderr = %q, want warning naming xdg-open and URL", errOut.String())
		}
	})

	t.Run("failing opener warns without failing", func(t *testing.T) {
		binDir := writeFakeOpener(t, "open", "exit 3")
		t.Setenv("PATH", binDir)
		var out, errOut bytes.Buffer
		openBrowserURL(context.Background(), "darwin", map[string]string{"PATH": binDir}, consoleURL, &out, &errOut)
		if !strings.Contains(errOut.String(), "Warning:") || !strings.Contains(errOut.String(), consoleURL) {
			t.Fatalf("stderr = %q, want non-fatal warning", errOut.String())
		}
	})

	t.Run("blocking opener returns after timeout", func(t *testing.T) {
		previous := browserOpenTimeout
		browserOpenTimeout = 80 * time.Millisecond
		t.Cleanup(func() { browserOpenTimeout = previous })

		binDir := writeFakeOpener(t, "xdg-open", "/bin/sleep 0.4")
		t.Setenv("PATH", binDir)
		start := time.Now()
		var out, errOut bytes.Buffer
		openBrowserURL(context.Background(), "linux", map[string]string{"PATH": binDir, "DISPLAY": ":0"}, consoleURL, &out, &errOut)
		if elapsed := time.Since(start); elapsed >= 350*time.Millisecond {
			t.Fatalf("openBrowserURL blocked for %s, want timeout around %s", elapsed, browserOpenTimeout)
		}
		if errOut.Len() != 0 {
			t.Fatalf("unexpected stderr on detached timeout: %q", errOut.String())
		}
	})

	t.Run("canceled context skips opener", func(t *testing.T) {
		record := filepath.Join(t.TempDir(), "opened.txt")
		binDir := writeFakeOpener(t, "open", `printf '%s' "$1" > `+shellQuote(record))
		t.Setenv("PATH", binDir)
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		var out, errOut bytes.Buffer
		openBrowserURL(ctx, "darwin", map[string]string{"PATH": binDir}, consoleURL, &out, &errOut)
		if errOut.Len() != 0 {
			t.Fatalf("unexpected stderr: %q", errOut.String())
		}
		if _, err := os.Stat(record); !os.IsNotExist(err) {
			t.Fatal("canceled context unexpectedly invoked opener")
		}
	})

	t.Run("rejects unsafe or non-http URLs", func(t *testing.T) {
		record := filepath.Join(t.TempDir(), "opened.txt")
		binDir := writeFakeOpener(t, "open", `printf '%s' "$1" > `+shellQuote(record))
		t.Setenv("PATH", binDir)
		syntheticUser := strings.Join([]string{"fixture", "user"}, "-")
		syntheticToken := strings.Join([]string{"synthetic", "redaction", "value"}, "-")
		credentialURL := (&url.URL{
			Scheme: "https",
			User:   url.UserPassword(syntheticUser, syntheticToken),
			Host:   "example.com",
			Path:   "/console/",
		}).String()
		for _, raw := range []string{
			"",
			"javascript:alert(1)",
			"file:///etc/passwd",
			"ftp://example.com/console/",
			"http://",
			"https://",
			"https://:8443/console/",
			credentialURL,
			"--flag",
			"https://example.com/with space",
			"https://example.com/\nnewline",
			"https://example.com:0/console/",
			"https://example.com:99999/console/",
			"https://example.com:/console/",
		} {
			var out, errOut bytes.Buffer
			openBrowserURL(context.Background(), "darwin", map[string]string{"PATH": binDir}, raw, &out, &errOut)
			if !strings.Contains(errOut.String(), "Warning:") {
				t.Errorf("rawURL=%q: expected warning on stderr, got %q", raw, errOut.String())
			}
			if strings.Contains(errOut.String(), syntheticToken) || strings.Contains(errOut.String(), syntheticUser) {
				t.Errorf("rawURL=%q: stderr leaked URL userinfo: %q", raw, errOut.String())
			}
			if _, err := os.Stat(record); !os.IsNotExist(err) {
				t.Fatalf("rawURL=%q: opener was executed", raw)
			}
		}
	})

	t.Run("strips launcher secrets and resolves opener from env PATH", func(t *testing.T) {
		record := filepath.Join(t.TempDir(), "env.txt")
		binDir := writeFakeOpener(t, "xdg-open", `/usr/bin/env > `+shellQuote(record))
		t.Setenv("PATH", t.TempDir())
		var out, errOut bytes.Buffer
		env := map[string]string{
			"PATH":                  binDir,
			"DISPLAY":               ":0",
			"HOME":                  "/tmp/browser-home",
			"LANG":                  "en_US.UTF-8",
			"LC_ALL":                "C.UTF-8",
			"OPENCLAW_DEV_PASSWORD": "synthetic-admin-password",
			"KUBECONFIG":            "/tmp/state/kubeconfig",
			"OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE": "/tmp/state/pass",
			"OCC_DEVELOPMENT_CONTROLLER_IMAGE":        "ghcr.io/openclaw/controller@sha256:" + strings.Repeat("a", 64),
			"DOCKER_HOST":                             "unix:///var/run/docker.sock",
			"OPENAI_API_KEY":                          "synthetic-model-key",
		}
		openBrowserURL(context.Background(), "linux", env, consoleURL, &out, &errOut)
		if errOut.Len() != 0 {
			t.Fatalf("unexpected stderr: %q", errOut.String())
		}
		gotBytes, err := os.ReadFile(record)
		if err != nil {
			t.Fatalf("expected xdg-open to run from env PATH: %v", err)
		}
		got := string(gotBytes)
		for _, want := range []string{"DISPLAY=:0", "HOME=/tmp/browser-home", "LANG=en_US.UTF-8", "LC_ALL=C.UTF-8"} {
			if !strings.Contains(got, want) {
				t.Errorf("opener env missing %q:\n%s", want, got)
			}
		}
		for _, forbidden := range []string{
			"OPENCLAW_DEV_PASSWORD",
			"synthetic-admin-password",
			"KUBECONFIG",
			"OCC_BOOTSTRAP_ADMIN_PASSWORD_INPUT_FILE",
			"OCC_DEVELOPMENT_CONTROLLER_IMAGE",
			"DOCKER_HOST",
			"OPENAI_API_KEY",
			"synthetic-model-key",
		} {
			if strings.Contains(got, forbidden) {
				t.Errorf("opener env leaked %q:\n%s", forbidden, got)
			}
		}
	})

	t.Run("empty PATH segments do not probe current working directory", func(t *testing.T) {
		record := filepath.Join(t.TempDir(), "opened.txt")
		cwd := writeFakeOpener(t, "xdg-open", `printf '%s' "$1" > `+shellQuote(record))
		t.Chdir(cwd)
		t.Setenv("PATH", t.TempDir())
		for _, pathVal := range []string{"", ":", ":/nonexistent", "/nonexistent:"} {
			var out, errOut bytes.Buffer
			env := map[string]string{"PATH": pathVal, "DISPLAY": ":0"}
			openBrowserURL(context.Background(), "linux", env, consoleURL, &out, &errOut)
			if !strings.Contains(errOut.String(), "xdg-open not found on PATH") {
				t.Errorf("PATH=%q: stderr = %q, want xdg-open not found warning", pathVal, errOut.String())
			}
			if _, err := os.Stat(record); !os.IsNotExist(err) {
				t.Fatalf("PATH=%q: unexpectedly executed ./xdg-open from CWD", pathVal)
			}
		}
	})
}
