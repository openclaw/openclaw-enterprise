package occdev

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

// The k3d network probe target must carry the same ordinary profile that Compute's
// allow-gateway-ingress selects, or dev-up's actual=true probe can never be admitted.
func TestDevelopmentGatewayProbeLabelsCarryComputeNetworkProfile(t *testing.T) {
	labels := developmentGatewayProbeLabels()
	if labels["openclaw.dev/workload-role"] != "gateway" {
		t.Fatalf("probe target workload role = %q, want gateway", labels["openclaw.dev/workload-role"])
	}
	source, err := os.ReadFile(filepath.Join("..", "..", "apps", "controller", "src", "drivers", "compute", "kubernetes", "resources", "network.ts"))
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{
		`NETWORK_PROFILE_LABEL = "` + networkProfileLabel + `"`,
		`ORDINARY_NETWORK_PROFILE = "` + ordinaryNetworkProfile + `"`,
	} {
		if !strings.Contains(string(source), want) {
			t.Fatalf("Compute network.ts no longer declares %s", want)
		}
	}
	if labels[networkProfileLabel] != ordinaryNetworkProfile {
		t.Fatalf("probe target network profile = %q, want %q", labels[networkProfileLabel], ordinaryNetworkProfile)
	}
	labels[networkProfileLabel] = "mutated"
	if developmentGatewayProbeLabels()[networkProfileLabel] != ordinaryNetworkProfile {
		t.Fatal("probe labels must be freshly allocated")
	}
}

func TestDevelopmentNetworkPolicyRequiresProbeCompletion(t *testing.T) {
	const echoReceipt = `for receipt do :; done; printf '%s\n' "$receipt"`
	failDenyProbe := func(failOn int) string {
		return fmt.Sprintf(`
count=0
if test -f "$OCC_TEST_DENY_PROBE_COUNT"; then
  read -r count < "$OCC_TEST_DENY_PROBE_COUNT"
fi
count=$((count + 1))
echo "$count" > "$OCC_TEST_DENY_PROBE_COUNT"
if test "$count" -eq %d; then
  echo synthetic-raw-output
  exit 1
fi
`, failOn) + echoReceipt
	}

	for _, scenario := range []struct {
		name        string
		wrongPeer   string
		timeout     time.Duration
		cancelAfter time.Duration
		wantCause   error
		wantStage   string
		wantMessage string
		wantExecs   int
	}{
		{
			name:      "one complete round then a failed check and three fresh rounds",
			wrongPeer: failDenyProbe(2),
			timeout:   4500 * time.Millisecond,
			wantExecs: 4 + 2 + 3*4,
		},
		{
			name:        "zero exit without remote completion",
			wrongPeer:   "exit 0",
			timeout:     3500 * time.Millisecond,
			wantCause:   context.DeadlineExceeded,
			wantStage:   "network-verification",
			wantMessage: "missing or invalid completion receipt for the deny probe in Pod occ-netcheck-other-",
			wantExecs:   8,
		},
		{
			name:        "zero exit with a mismatched receipt",
			wrongPeer:   "echo synthetic-raw-output",
			timeout:     3500 * time.Millisecond,
			wantCause:   context.DeadlineExceeded,
			wantStage:   "network-verification",
			wantMessage: "missing or invalid completion receipt for the deny probe in Pod occ-netcheck-other-",
			wantExecs:   8,
		},
		{
			name:        "failed check followed by one complete round and deadline",
			wrongPeer:   failDenyProbe(1),
			timeout:     1500 * time.Millisecond,
			wantCause:   context.DeadlineExceeded,
			wantStage:   "network-verification",
			wantMessage: "kubectl exec failed for the deny probe in Pod occ-netcheck-other-",
			wantExecs:   6,
		},
		{
			name:      "deadline without a failed check",
			wrongPeer: echoReceipt,
			timeout:   1500 * time.Millisecond,
			wantCause: context.DeadlineExceeded,
			wantStage: "deadline",
			wantExecs: 8,
		},
		{
			name:        "cancellation without a failed check",
			wrongPeer:   echoReceipt,
			timeout:     4 * time.Second,
			cancelAfter: 500 * time.Millisecond,
			wantCause:   context.Canceled,
			wantStage:   "canceled",
			wantExecs:   4,
		},
	} {
		t.Run(scenario.name, func(t *testing.T) {
			state := kubernetesOnlyOpenShellState(t)
			t.Setenv("OCC_TEST_DENY_PROBE_COUNT", filepath.Join(t.TempDir(), "deny-count"))
			// Keep the startup verifier, poll cadence, and cleanup. Control only
			// kubectl's results and the time between checks.
			commands := fakeProfileCommands(t, map[string]string{"kubectl": `
"create -f "*" -o json") sed 's/"metadata":{/"metadata":{"uid":"fixture-probe",/' "$3" ;;
"-n "*" get pod occ-netcheck-control-"*" -o json") echo '{"status":{"podIP":"192.0.2.10"}}' ;;
"-n "*" get pod occ-netcheck-"*" -o json") echo '{"status":{"podIP":"192.0.2.20"}}' ;;
"-n "*" exec occ-netcheck-wrong-ns-"*) ` + scenario.wrongPeer + ` ;;
"-n "*" exec occ-netcheck-"*) ` + echoReceipt + ` ;;
"-n "*" wait --for=condition=Ready pod/occ-netcheck-"*|"delete --raw "*|"wait --for=delete -f "*) : ;;
`})
			r := newRunner(Options{Repository: state.Repository})
			synctest.Test(t, func(t *testing.T) {
				ctx, cancel := context.WithCancel(t.Context())
				defer cancel()
				if scenario.cancelAfter != 0 {
					timer := time.AfterFunc(scenario.cancelAfter, cancel)
					defer timer.Stop()
				}
				err := r.verifyDevelopmentNetworkPolicy(ctx, state, "test-image", "", "", false, scenario.timeout)
				if !errors.Is(err, scenario.wantCause) {
					t.Fatalf("verify development network policy = %v, want cause %v", err, scenario.wantCause)
				}
				if err == nil {
					return
				}
				if !strings.Contains(err.Error(), scenario.wantMessage) || strings.Contains(err.Error(), "synthetic-raw-output") {
					t.Fatalf("verify development network policy = %v, want diagnostic %q without command output", err, scenario.wantMessage)
				}
				if stage, cleanupFailed := startupFailureDetails(err); stage != scenario.wantStage || cleanupFailed {
					t.Fatalf("startup failure = (%q, %t), want (%q, false)", stage, cleanupFailed, scenario.wantStage)
				}
			})

			// Count execs to distinguish early acceptance, a partly successful
			// poll, and all three complete rounds.
			execs := 0
			for _, command := range commands() {
				if strings.HasPrefix(command, "kubectl -n ") && strings.Contains(command, " exec occ-netcheck-") {
					execs++
				}
			}
			if execs != scenario.wantExecs {
				t.Fatalf("executed %d probes, want %d", execs, scenario.wantExecs)
			}
		})
	}
}
