//go:build darwin || dragonfly || freebsd || linux || netbsd || openbsd

package occdev

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestComposeCancellationStopsProviderDescendants(t *testing.T) {
	for _, invocation := range []string{"run", "capture", "bootstrap", "bootstrap lookup", "shell bootstrap up", "shell browser ps"} {
		t.Run(invocation, func(t *testing.T) {
			directory := t.TempDir()
			child := filepath.Join(directory, "child")
			late := filepath.Join(directory, "late")
			// The provider owns a further engine client which inherits its output
			// pipes and ignores TERM. Killing only the outer wrapper leaves it live.
			var beforeStall string
			if invocation == "bootstrap lookup" {
				beforeStall = `"compose "*" up --no-start --no-build --no-deps bootstrap") touch "$CREATED" ;;
`
				t.Setenv("CREATED", filepath.Join(directory, "created"))
			}
			fakeEngine(t, "podman", beforeStall+`"compose "*" build bootstrap"|"compose -f compose.yaml build browser-proxy"|"compose -f compose.yaml up --no-start --no-build --no-deps browser-proxy") ;;
"compose "*" up"|"compose "*" up --no-start --no-build --no-deps bootstrap"|"compose -f compose.yaml ps --format json"|"ps --all --quiet --filter label=com.docker.compose.project=occ-dev-cancel --filter label=com.docker.compose.service=bootstrap")
  /bin/sh -c 'trap "" TERM; echo $$ > "$CHILD"; sleep 3; touch "$LATE"' & wait ;;
`)
			t.Setenv("OCC_DEVELOPMENT_CONTAINER_ENGINE", "podman")
			t.Setenv("CHILD", child)
			t.Setenv("LATE", late)
			t.Setenv("OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS", "1")
			if strings.HasPrefix(invocation, "shell ") {
				// Docker Compute inherits only its caller's deadline during reader preparation.
				t.Setenv("OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS", "invalid")
			}
			opts := Options{Repository: directory, ComposeArgs: []string{"-f", "compose.yaml"}}
			r := newRunner(opts)
			r.engine = "podman"
			state := &developmentState{directory: directory, ComposeProject: "occ-dev-cancel"}
			started := time.Now()
			// Bootstrap preparation must join the same provider descendants before
			// its caller can begin rollback or remove credential inputs.
			timeout := time.Second
			if invocation == "run" || invocation == "bootstrap lookup" {
				// Let the configured startup deadline fire before the caller's safety bound.
				timeout = 5 * time.Second
			}
			ctx, cancel := context.WithTimeout(context.Background(), timeout)
			defer cancel()
			var err error
			switch invocation {
			case "capture":
				_, err = r.composeOutput(ctx, state, "up")
			case "bootstrap", "bootstrap lookup":
				err = r.prepareBootstrapMounts(ctx, state)
			case "shell bootstrap up":
				err = PrepareBootstrapMounts(ctx, opts, directory)
			case "shell browser ps":
				err = PrepareBrowserTLSMounts(ctx, opts, directory)
			default:
				err = r.compose(ctx, state, "up")
			}
			if !errors.Is(err, context.DeadlineExceeded) {
				t.Fatalf("expected Compose deadline: %v", err)
			}
			if invocation == "bootstrap lookup" {
				if _, err := os.Stat(filepath.Join(directory, "created")); err != nil {
					t.Fatalf("bootstrap creation did not complete before the stalled lookup: %v", err)
				}
				if ctx.Err() != nil {
					t.Fatalf("lookup exhausted the caller deadline: %v", ctx.Err())
				}
			}
			if time.Since(started) > 2500*time.Millisecond {
				t.Fatalf("provider was not joined promptly: %v", err)
			}
			data, err := os.ReadFile(child)
			if err != nil {
				t.Fatal(err)
			}
			pid, err := strconv.Atoi(strings.TrimSpace(string(data)))
			if err != nil {
				t.Fatal(err)
			}
			if err := syscall.Kill(pid, 0); !errors.Is(err, syscall.ESRCH) {
				t.Fatalf("provider descendant remains after cancellation: %v", err)
			}
			if _, err := os.Stat(late); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("descendant performed work after cancellation: %v", err)
			}
		})
	}
}

func TestComposeColdBuildDoesNotConsumeReadinessTimeout(t *testing.T) {
	fakeEngine(t, "compose-engine", `*" build "*) sleep 2 ;;`)
	r := newRunner(Options{Repository: t.TempDir()})
	r.engine = "compose-engine"
	r.env["OCC_DEVELOPMENT_STARTUP_TIMEOUT_SECONDS"] = "1"
	if err := r.compose(context.Background(), &developmentState{ComposeProject: "occ-dev-build"}, "build", "migrate"); err != nil {
		t.Fatalf("cold build inherited the readiness deadline: %v", err)
	}
}
