package occdev

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestControllerBuildCancellationPreservesTiming(t *testing.T) {
	directory := t.TempDir()
	pidFile := filepath.Join(directory, "engine.pid")
	argsFile := filepath.Join(directory, "engine.args")
	command := filepath.Join(directory, "docker")
	// Exercise the launcher's real process boundary, not Docker itself. A sibling
	// startup failure must stop the engine process and retain its timing record.
	if err := os.WriteFile(command, []byte("#!/bin/sh\nprintf '%s\\n' \"$@\" > "+shellQuote(argsFile)+"\necho $$ > "+shellQuote(pidFile)+"\nexec sleep 30\n"), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", directory+string(os.PathListSeparator)+os.Getenv("PATH"))
	repository, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	var output bytes.Buffer
	r := newRunner(Options{Repository: repository, Out: &output})
	r.engine = "docker"
	delete(r.env, "OCC_DEVELOPMENT_CONTROLLER_IMAGE")
	// A protected CI base can differ from the compiled default. The real build
	// owner must receive it even when a sibling cancels startup.
	selectedBase := "docker.io/library/node:24-bookworm@sha256:" + strings.Repeat("a", 64)
	r.env["OCC_DEVELOPMENT_NODE_BASE_IMAGE"] = selectedBase
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	cause := errors.New("routing installation failed")
	done := make(chan error, 1)
	go func() {
		done <- r.concurrently(ctx, func(ctx context.Context, r *runner) error {
			_, err := r.importDevelopmentController(ctx, &developmentState{})
			return err
		}, failingStep(pidFile, cause))
	}()
	select {
	case err := <-done:
		if !errors.Is(err, cause) {
			t.Fatalf("want the sibling failure, got %v", err)
		}
	case <-time.After(5 * time.Second):
		// Reap the regression's orphan before failing, so the proof leaves no build running.
		data, _ := os.ReadFile(pidFile)
		if pid, err := strconv.Atoi(strings.TrimSpace(string(data))); err == nil {
			_ = syscall.Kill(pid, syscall.SIGKILL)
		}
		cancel()
		<-done
		t.Fatal("canceling startup did not stop the controller build process")
	}
	assertExited(t, pidFile)
	arguments, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(arguments), "--build-arg\nNODE_BASE_IMAGE="+selectedBase+"\n") {
		t.Fatalf("selected controller base was not delivered to the engine: %q", arguments)
	}
	if !strings.Contains(output.String(), "stage=controller-build") || !strings.Contains(output.String(), "failed=true") {
		t.Fatalf("missing failed controller-build timing: %q", output.String())
	}
}

func TestImportDevelopmentControllerForwardsBuildCA(t *testing.T) {
	t.Setenv("OCC_DEVELOPMENT_BUILD_CA_FILE", "")
	t.Setenv("OCC_DEVELOPMENT_CONTROLLER_IMAGE", "")
	repository := t.TempDir()
	certDir := t.TempDir()
	if err := writeDevelopmentRepositoryTLS(certDir, "test.local"); err != nil {
		t.Fatal(err)
	}
	caFile := filepath.Join(certDir, "repository-ca.crt")
	argsFile := filepath.Join(repository, "build-args")
	const revision = "0123456789abcdef0123456789abcdef01234567"
	t.Setenv("PATH", t.TempDir())
	fakeProfileCommands(t, map[string]string{
		"git":    `"rev-parse --verify HEAD") echo ` + revision + ` ;;`,
		"docker": `build*) printf '%s\n' "$@" > ` + shellQuote(argsFile) + `; exit 17 ;;`,
	})
	r := newRunner(Options{Repository: repository})
	r.engine = "docker"
	r.env["OCC_DEVELOPMENT_BUILD_CA_FILE"] = caFile
	if _, err := r.importDevelopmentController(context.Background(), &developmentState{}); err == nil {
		t.Fatal("the failed build was reported as success")
	}
	arguments, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	want := []string{
		"build", "--target", "runtime",
		"--build-arg", "NODE_BASE_IMAGE=" + developmentNodeBase,
		"--build-arg", "OCC_BUILD_REVISION=" + revision,
		"--label", "org.opencontainers.image.revision=" + revision,
		"--secret", "id=build-ca,src=" + caFile,
		"--tag", developmentController, ".",
	}
	if got := strings.Split(strings.TrimSpace(string(arguments)), "\n"); !slices.Equal(got, want) {
		t.Fatalf("controller build arguments = %q, want %q", got, want)
	}
	if err := os.Remove(argsFile); err != nil {
		t.Fatal(err)
	}
	r.env["OCC_DEVELOPMENT_BUILD_CA_FILE"] = filepath.Join(certDir, "repository-tls.key")
	if _, err := r.importDevelopmentController(context.Background(), &developmentState{}); err == nil || !strings.Contains(err.Error(), "OCC_DEVELOPMENT_BUILD_CA_FILE") {
		t.Fatalf("unexpected build CA validation result: %v", err)
	}
	if _, err := os.Stat(argsFile); !os.IsNotExist(err) {
		t.Fatal("the engine ran with an invalid build CA")
	}
}
