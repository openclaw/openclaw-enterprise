package occdev

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestWaitDevelopmentCRDEstablishedRetriesWhileConditionsAreNil(t *testing.T) {
	// kubectl wait exits immediately when status.conditions is nil, before its
	// timeout. A CRD that has just been applied is in that state. Startup must
	// read the object again and continue until Established is True.
	directory := t.TempDir()
	count := filepath.Join(directory, "count")
	log := filepath.Join(directory, "log")
	script := "#!/bin/sh\n" +
		"echo \"$*\" >> " + shellQuote(log) + "\n" +
		"case \"$*\" in\n" +
		"*wait*) echo \"used kubectl wait\" >&2; exit 97 ;;\n" +
		"\"get crd securitypolicies.gateway.envoyproxy.io --ignore-not-found -o json\")\n" +
		"  n=0\n" +
		"  if [ -f " + shellQuote(count) + " ]; then n=$(cat " + shellQuote(count) + "); fi\n" +
		"  n=$((n+1))\n" +
		"  echo \"$n\" > " + shellQuote(count) + "\n" +
		"  if [ \"$n\" -eq 1 ]; then\n" +
		"    printf '%s\\n' '{\"status\":{\"conditions\":null}}'\n" +
		"    exit 0\n" +
		"  fi\n" +
		"  printf '%s\\n' '{\"status\":{\"conditions\":[{\"type\":\"Established\",\"status\":\"True\"}]}}'\n" +
		"  exit 0 ;;\n" +
		"*) echo \"unexpected: $*\" >&2; exit 99 ;;\n" +
		"esac\n"
	installFakeKubectl(t, script)
	runner := newRunner(Options{Repository: t.TempDir()})

	if err := runner.waitDevelopmentCRDEstablished(context.Background(), "securitypolicies.gateway.envoyproxy.io", 3*time.Second); err != nil {
		t.Fatal(err)
	}
	calls, err := os.ReadFile(log)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(calls), "wait") {
		t.Fatalf("used kubectl wait: %s", calls)
	}
}

func TestWaitDevelopmentCRDEstablishedTimesOutWhileConditionsStayNil(t *testing.T) {
	installFakeKubectl(t, `#!/bin/sh
case "$*" in
"get crd securitypolicies.gateway.envoyproxy.io --ignore-not-found -o json")
  printf '%s\n' '{"status":{"conditions":null}}'
  exit 0 ;;
*) echo "unexpected: $*" >&2; exit 99 ;;
esac
`)
	runner := newRunner(Options{Repository: t.TempDir()})
	if err := runner.waitDevelopmentCRDEstablished(context.Background(), "securitypolicies.gateway.envoyproxy.io", 200*time.Millisecond); err == nil {
		t.Fatal("succeeded while conditions stayed nil")
	}
}

func TestWaitDevelopmentCRDEstablishedReturnsKubectlFailure(t *testing.T) {
	installFakeKubectl(t, `#!/bin/sh
echo "kubectl get failed" >&2
exit 1
`)
	runner := newRunner(Options{Repository: t.TempDir()})
	started := time.Now()
	err := runner.waitDevelopmentCRDEstablished(context.Background(), "securitypolicies.gateway.envoyproxy.io", 5*time.Second)
	if err == nil {
		t.Fatal("accepted a failed kubectl read")
	}
	if time.Since(started) > time.Second {
		t.Fatal("kept polling after kubectl failed")
	}
}

func TestWaitDevelopmentCRDEstablishedRetriesTransientKubectlFailure(t *testing.T) {
	directory := t.TempDir()
	count := filepath.Join(directory, "count")
	script := "#!/bin/sh\n" +
		"n=0\n" +
		"if [ -f " + shellQuote(count) + " ]; then n=$(cat " + shellQuote(count) + "); fi\n" +
		"n=$((n+1))\n" +
		"echo \"$n\" > " + shellQuote(count) + "\n" +
		"if [ \"$n\" -eq 1 ]; then\n" +
		"  echo 'The connection to the server 127.0.0.1:6443 was refused - did you specify the right host or port?' >&2\n" +
		"  exit 1\n" +
		"fi\n" +
		"printf '%s\\n' '{\"status\":{\"conditions\":[{\"type\":\"Established\",\"status\":\"True\"}]}}'\n" +
		"exit 0\n"
	installFakeKubectl(t, script)
	runner := newRunner(Options{Repository: t.TempDir()})
	if err := runner.waitDevelopmentCRDEstablished(context.Background(), "securitypolicies.gateway.envoyproxy.io", 3*time.Second); err != nil {
		t.Fatalf("transient failure was not retried: %v", err)
	}
	got, err := os.ReadFile(count)
	if err != nil || strings.TrimSpace(string(got)) != "2" {
		t.Fatalf("expected 2 kubectl calls, got %q (err=%v)", got, err)
	}
}

func TestWaitDevelopmentCRDEstablishedTimesOutWithLastTransientError(t *testing.T) {
	installFakeKubectl(t, `#!/bin/sh
echo "Unable to connect to the server: EOF" >&2
exit 1
`)
	runner := newRunner(Options{Repository: t.TempDir()})
	err := runner.waitDevelopmentCRDEstablished(context.Background(), "securitypolicies.gateway.envoyproxy.io", 200*time.Millisecond)
	if err == nil || !strings.Contains(err.Error(), "last error:") || !strings.Contains(err.Error(), "kubectl get crd") {
		t.Fatalf("expected timeout error with last error context, got %v", err)
	}
}

func TestWaitDevelopmentCRDEstablishedStopsImmediatelyOnCancel(t *testing.T) {
	installFakeKubectl(t, `#!/bin/sh
echo "The connection to the server 127.0.0.1:6443 was refused" >&2
exit 1
`)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	runner := newRunner(Options{Repository: t.TempDir()})
	started := time.Now()
	err := runner.waitDevelopmentCRDEstablished(ctx, "securitypolicies.gateway.envoyproxy.io", 5*time.Second)
	if err == nil || !strings.Contains(err.Error(), context.Canceled.Error()) {
		t.Fatalf("expected context.Canceled, got %v", err)
	}
	if time.Since(started) > time.Second {
		t.Fatal("kept polling after context cancellation")
	}
}

func TestWaitDevelopmentGatewayAPICRDsSkipsDiagnosticsWhenCanceled(t *testing.T) {
	for _, canceled := range []bool{true, false} {
		name := "timeout runs diagnostics"
		if canceled {
			name = "canceled skips diagnostics"
		}
		t.Run(name, func(t *testing.T) {
			log := filepath.Join(t.TempDir(), "calls")
			script := "#!/bin/sh\n" +
				"echo \"$*\" >> " + shellQuote(log) + "\n" +
				"case \"$*\" in\n" +
				"get\\ crd\\ *) printf '%s\\n' '{\"status\":{\"conditions\":null}}'; exit 0 ;;\n" +
				"-n\\ kube-system\\ *) exit 0 ;;\n" +
				"*) exit 99 ;;\n" +
				"esac\n"
			installFakeKubectl(t, script)
			ctx, cancel := context.WithCancel(context.Background())
			if canceled {
				cancel()
			} else {
				defer cancel()
			}
			runner := newRunner(Options{Repository: t.TempDir()})
			if err := runner.waitDevelopmentGatewayAPICRDs(ctx, 150*time.Millisecond); err == nil {
				t.Fatal("expected waitDevelopmentGatewayAPICRDs to fail")
			}
			data, _ := os.ReadFile(log)
			ranDiagnostics := strings.Contains(string(data), "-n kube-system")
			if canceled && ranDiagnostics {
				t.Fatalf("ran diagnostics after context cancellation:\n%s", data)
			}
			if !canceled && !ranDiagnostics {
				t.Fatalf("skipped diagnostics on timeout:\n%s", data)
			}
		})
	}
}

func TestWaitDevelopmentGatewayAPICRDsSharesSingleDeadline(t *testing.T) {
	// Each CRD takes 250ms to report Established. With a fresh 400ms timeout per
	// CRD, all 4 would succeed (~1s total). With a single shared 400ms deadline,
	// waiting must expire with context.DeadlineExceeded before completing all 4.
	script := `#!/bin/sh
case "$*" in
"get crd "*)
  sleep 0.25
  printf '%s\n' '{"status":{"conditions":[{"type":"Established","status":"True"}]}}'
  exit 0 ;;
"-n kube-system "*)
  exit 0 ;;
*) exit 99 ;;
esac
`
	installFakeKubectl(t, script)
	runner := newRunner(Options{Repository: t.TempDir()})
	started := time.Now()
	err := runner.waitDevelopmentGatewayAPICRDs(context.Background(), 400*time.Millisecond)
	elapsed := time.Since(started)
	if !errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("expected shared deadline timeout, got %v (elapsed %v)", err, elapsed)
	}
	if strings.Contains(err.Error(), "referencegrants.gateway.networking.k8s.io") {
		t.Fatalf("reached final CRD instead of sharing one 400ms deadline: %v (elapsed %v)", err, elapsed)
	}
}

func TestDevelopmentCRDEstablishedReadsTheCondition(t *testing.T) {
	established, err := developmentCRDEstablished([]byte(`{"apiVersion":"apiextensions.k8s.io/v1","kind":"CustomResourceDefinition","metadata":{"name":"securitypolicies.gateway.envoyproxy.io"},"spec":{"group":"gateway.envoyproxy.io"},"status":{"conditions":[{"type":"NamesAccepted","status":"True"},{"type":"Established","status":"True"}]}}`))
	if err != nil || !established {
		t.Fatalf("established=%v err=%v", established, err)
	}
	established, err = developmentCRDEstablished([]byte(`{"status":{"conditions":[{"type":"Established","status":"False"}]}}`))
	if err != nil || established {
		t.Fatalf("false condition: established=%v err=%v", established, err)
	}
	established, err = developmentCRDEstablished(nil)
	if err != nil || established {
		t.Fatalf("missing CRD: established=%v err=%v", established, err)
	}
	if _, err = developmentCRDEstablished([]byte(`not-json`)); err == nil {
		t.Fatal("accepted invalid CRD status")
	}
}

func installFakeKubectl(t *testing.T, script string) {
	t.Helper()
	directory := t.TempDir()
	if err := os.WriteFile(filepath.Join(directory, "kubectl"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", directory+string(os.PathListSeparator)+os.Getenv("PATH"))
}
