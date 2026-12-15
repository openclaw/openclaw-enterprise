package occcli

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOptionalDevelopmentRepository(t *testing.T) {
	t.Run("returns empty outside checkout", func(t *testing.T) {
		t.Chdir(t.TempDir())
		got, err := optionalDevelopmentRepository()
		if err != nil || got != "" {
			t.Fatalf("optionalDevelopmentRepository() = %q, %v; want empty, nil", got, err)
		}
	})

	t.Run("returns permission error on unreadable go.mod", func(t *testing.T) {
		if os.Geteuid() == 0 {
			t.Skip("root bypasses file read permissions")
		}
		dir := t.TempDir()
		goMod := filepath.Join(dir, "go.mod")
		if err := os.WriteFile(goMod, []byte("module github.com/openclaw/openclaw-enterprise\n"), 0o000); err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = os.Chmod(goMod, 0o600) })
		t.Chdir(dir)
		got, err := optionalDevelopmentRepository()
		if got != "" || err == nil || !strings.Contains(err.Error(), goMod) {
			t.Fatalf("optionalDevelopmentRepository() = %q, %v; want read error naming %s", got, err, goMod)
		}
	})
}

func TestDevCommandStandaloneCLI(t *testing.T) {
	t.Run("dev help uses standalone-ready description and documents --open", func(t *testing.T) {
		out, _, err := runHelp(t, "help")
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(out, "Start or stop a local development stack") || strings.Contains(out, "from a source checkout") {
			t.Fatalf("unexpected dev description in help:\n%s", out)
		}
		upHelp, _, err := runHelp(t, "dev", "up", "--help")
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(upHelp, "--open") {
			t.Fatalf("dev up --help missing --open:\n%s", upHelp)
		}
	})

	t.Run("docker compute up refused outside checkout", func(t *testing.T) {
		t.Chdir(t.TempDir())
		t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", "docker")
		t.Setenv("OCC_DEVELOPMENT_CONTROL_PLANE", "")
		t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", "none")
		command := New(&bytes.Buffer{}, &bytes.Buffer{})
		command.SetArgs([]string{"dev", "up"})
		err := command.Execute()
		if err == nil || !strings.Contains(err.Error(), "source checkout") || !strings.Contains(err.Error(), "Kubernetes") {
			t.Fatalf("error = %v, want Docker Compose checkout refusal mentioning Kubernetes", err)
		}
	})

	t.Run("docker compute rejects --open", func(t *testing.T) {
		t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", "docker")
		t.Setenv("OCC_DEVELOPMENT_CONTROL_PLANE", "")
		t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", "none")
		command := New(&bytes.Buffer{}, &bytes.Buffer{})
		command.SetArgs([]string{"dev", "up", "--open"})
		err := command.Execute()
		if err == nil || !strings.Contains(err.Error(), "--open is supported with Kubernetes Compute") {
			t.Fatalf("error = %v, want --open Kubernetes Compute refusal", err)
		}
	})

	t.Run("check and down work outside checkout using XDG_STATE_HOME", func(t *testing.T) {
		root, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		xdg := filepath.Join(root, "xdg")
		wantDir := filepath.Join(xdg, "openclaw-enterprise", "dev")
		t.Chdir(root)
		t.Setenv("XDG_STATE_HOME", xdg)
		t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", "")
		t.Setenv("OCC_DEVELOPMENT_COMPUTE_DRIVER", "")
		t.Setenv("OCC_DEVELOPMENT_CONTROL_PLANE", "")
		t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", "")

		for _, sub := range []string{"check", "down"} {
			command := New(&bytes.Buffer{}, &bytes.Buffer{})
			command.SetArgs([]string{"dev", sub})
			err := command.Execute()
			if err == nil || !strings.Contains(err.Error(), "no recorded Kubernetes development state in "+wantDir) {
				t.Fatalf("occ dev %s error = %v, want missing state in %s", sub, err, wantDir)
			}
		}
	})

	t.Run("hidden compose helpers still require a source checkout", func(t *testing.T) {
		t.Chdir(t.TempDir())
		for _, args := range [][]string{
			{"dev", "prepare-browser"},
			{"dev", "prepare-bootstrap-mounts", "--directory", t.TempDir()},
		} {
			command := New(&bytes.Buffer{}, &bytes.Buffer{})
			command.SetArgs(args)
			err := command.Execute()
			if err == nil || err.Error() != "run occ dev from an OpenClaw Enterprise source checkout" {
				t.Fatalf("occ %v error = %v, want checkout requirement", args, err)
			}
		}
	})
}
