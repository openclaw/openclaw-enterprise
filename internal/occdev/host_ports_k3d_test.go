package occdev

import (
	"context"
	"errors"
	"os"
	"strings"
	"testing"
)

func TestPublishesLoopbackPortMatchesHostBindings(t *testing.T) {
	for _, tc := range []struct {
		published string
		port      int
		want      bool
	}{
		{"127.0.0.1:3000->3000/tcp", 3000, true},
		{"0.0.0.0:3000->3000/tcp, [::]:3000->3000/tcp", 3000, true},
		{"[::]:8443->8443/tcp", 8443, true},
		{"127.0.0.1:2999-3001->2999-3001/tcp", 3000, true},
		{"127.0.0.1:55432->5432/tcp, 127.0.0.1:6443->6443/tcp", 6443, true},
		// The container port is not the host port.
		{"127.0.0.1:4000->3000/tcp", 3000, false},
		// Exposed, not published.
		{"3000/tcp", 3000, false},
		// Another specific address does not hold 127.0.0.1's loopback port.
		{"192.0.2.10:3000->3000/tcp", 3000, false},
		{"127.0.0.2:3000->3000/tcp", 3000, false},
		{"127.255.255.254:3000->3000/tcp", 3000, false},
		// A UDP or SCTP publication does not hold the TCP port.
		{"0.0.0.0:3000->3000/udp", 3000, false},
		{"127.0.0.1:2999-3001->2999-3001/udp, [::]:3000->3000/sctp", 3000, false},
		{"0.0.0.0:3000->3000/udp, 0.0.0.0:3000->3000/tcp", 3000, true},
		{"", 3000, false},
	} {
		if got := publishesLoopbackPort(tc.published, tc.port); got != tc.want {
			t.Errorf("publishesLoopbackPort(%q, %d) = %t, want %t", tc.published, tc.port, got, tc.want)
		}
	}
}

func TestContainerLabelReadsDockerAndPodmanFormats(t *testing.T) {
	for _, labels := range []string{
		"com.docker.compose.service=controller,com.docker.compose.project=openclaw-enterprise-development",
		"map[com.docker.compose.project:openclaw-enterprise-development com.docker.compose.service:controller]",
	} {
		if project, ok := containerLabel(labels, "com.docker.compose.project"); !ok || project != "openclaw-enterprise-development" {
			t.Errorf("containerLabel(%q) = %q, %t", labels, project, ok)
		}
		if _, ok := containerLabel(labels, "k3d.cluster"); ok {
			t.Errorf("containerLabel(%q) found an absent label", labels)
		}
	}
}

func TestComposePortAdviceUsesPublishedBinding(t *testing.T) {
	// The Compose file fixes the host binding. Changing the shell value alone
	// would leave the same port occupied on the next attempt.
	composeAPIPortCollisionFixture(t, "3000", "4000", "6443", map[string]string{
		"docker": `"ps --format "*) printf 'web\t127.0.0.1:4000->3000/tcp\tcom.docker.compose.project=other\n' ;;
`,
	})
	err := Up(t.Context(), Options{Repository: os.Getenv("OCC_TEST_REPOSITORY")})
	if err == nil || !strings.Contains(err.Error(), "127.0.0.1:4000") || !strings.Contains(err.Error(), "host port for the controller in Compose") {
		t.Fatalf("expected guidance for the published Compose port, got %v", err)
	}
}

func TestDevelopmentHostPortPreflightIdentifiesConflicts(t *testing.T) {
	ports := []developmentHostPort{{3000, "OPENCLAW_DEV_PORT"}, {8443, "OCC_DEVELOPMENT_BROWSER_PORT"}, {6443, "OCC_DEVELOPMENT_KUBERNETES_API_PORT"}}
	for _, tc := range []struct {
		name, listing string
		starting      developmentStack
		want          []string
	}{
		{
			// The stack holds several ports; the API port is named whatever the listing order.
			name:    "default Docker-compatible stack",
			listing: `printf 'openclaw-enterprise-development-browser-proxy-1\t127.0.0.1:8443->8443/tcp\tcom.docker.compose.project=openclaw-enterprise-development\nopenclaw-enterprise-development-postgres-1\t127.0.0.1:55432->5432/tcp\tcom.docker.compose.project=openclaw-enterprise-development\nopenclaw-enterprise-development-controller-1\t127.0.0.1:3000->3000/tcp\tcom.docker.compose.project=openclaw-enterprise-development,com.docker.compose.service=controller\n'`,
			want: []string{
				"127.0.0.1:3000 (OPENCLAW_DEV_PORT)",
				"container openclaw-enterprise-development-controller-1",
				"Compose project openclaw-enterprise-development",
				"Set OPENCLAW_DEV_PORT to a free port",
			},
		},
		{
			name:    "Compose control plane with Kubernetes Compute",
			listing: `printf 'openclaw-enterprise-development-kubernetes-browser-proxy-1\t127.0.0.1:8443->8443/tcp\tcom.docker.compose.project=openclaw-enterprise-development-kubernetes\n'`,
			want:    []string{"OCC_DEVELOPMENT_BROWSER_PORT", "Compose project openclaw-enterprise-development-kubernetes", "Set OCC_DEVELOPMENT_BROWSER_PORT to a free port"},
		},
		{
			name:    "another k3d development cluster",
			listing: `printf 'k3d-occ-dev-other-serverlb\t0.0.0.0:3000->30080/tcp, 127.0.0.1:6443->6443/tcp\tapp=k3d,k3d.cluster=occ-dev-other,k3d.role=loadbalancer\n'`,
			want:    []string{"container k3d-occ-dev-other-serverlb", "k3d cluster occ-dev-other", "Set OPENCLAW_DEV_PORT to a free port"},
		},
		{
			name:     "matching k3d name",
			listing:  `printf 'k3d-occ-dev-fixed-serverlb\t127.0.0.1:6443->6443/tcp\tapp=k3d,k3d.cluster=occ-dev-fixed\n'`,
			starting: developmentStack{cluster: "occ-dev-fixed"},
			want:     []string{"k3d cluster occ-dev-fixed", "change OCC_DEVELOPMENT_KUBERNETES_CLUSTER", "original shutdown instructions"},
		},
		{
			name:    "Compose control plane via Podman compose label",
			listing: `printf 'openclaw-enterprise-development-kubernetes_browser-proxy_1\t127.0.0.1:8443->8443/tcp\tmap[io.podman.compose.project:openclaw-enterprise-development-kubernetes]\n'`,
			want:    []string{"OCC_DEVELOPMENT_BROWSER_PORT", "Compose project openclaw-enterprise-development-kubernetes", "Set OCC_DEVELOPMENT_BROWSER_PORT to a free port"},
		},
		{
			name:     "matching custom project via Podman label",
			listing:  `printf 'custom-plane_controller_1\t127.0.0.1:3000->3000/tcp\tmap[io.podman.compose.project:custom-plane]\n'`,
			starting: developmentStack{composeProject: "custom-plane", cluster: "occ-dev-new"},
			want:     []string{"Compose project custom-plane", "change OCC_DEVELOPMENT_COMPOSE_PROJECT", "verify ownership"},
		},
		{
			name:    "unrelated container",
			listing: `printf 'web\t[::]:6443->443/tcp\t\n'`,
			want:    []string{"OCC_DEVELOPMENT_KUBERNETES_API_PORT", "container web", "Set OCC_DEVELOPMENT_KUBERNETES_API_PORT to a free port"},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fakeEngine(t, "docker", `"ps --format "*) `+tc.listing+` ;;
`)
			r := &runner{engine: "docker", env: newRunner(Options{}).env}
			err := r.checkDevelopmentHostPorts(context.Background(), tc.starting, ports)
			if err == nil {
				t.Fatal("a held port was not refused")
			}
			for _, want := range tc.want {
				if !strings.Contains(err.Error(), want) {
					t.Errorf("error %q does not contain %q", err, want)
				}
			}
			if strings.Contains(err.Error(), "occ dev down") || strings.Contains(err.Error(), "stop that container") {
				t.Errorf("port ownership alone cannot select a shutdown command: %v", err)
			}
		})
	}
	t.Run("free ports", func(t *testing.T) {
		fakeEngine(t, "docker", `"ps --format "*) printf 'other\t127.0.0.1:4000->3000/tcp\t\n' ;;
`)
		r := &runner{engine: "docker", env: newRunner(Options{}).env}
		if err := r.checkDevelopmentHostPorts(context.Background(), developmentStack{}, ports); err != nil {
			t.Fatalf("free ports were refused: %v", err)
		}
	})
	t.Run("engine cannot list containers", func(t *testing.T) {
		// Best effort: k3d's own error still reports a clash.
		fakeEngine(t, "docker", "")
		r := &runner{engine: "docker", env: newRunner(Options{}).env}
		if err := r.checkDevelopmentHostPorts(context.Background(), developmentStack{}, ports); err != nil {
			t.Fatalf("a failed listing refused startup: %v", err)
		}
	})
}

func TestK3dRolledBackCleanlyNeedsK3dRollbackAndNoLeftovers(t *testing.T) {
	rolledBack := k3dCreateError(errors.New("exit status 1"), []byte("ERRO[0009] Failed Cluster Start: Bind for 127.0.0.1:3000 failed: port is already allocated\nFATA[0009] Cluster creation FAILED, all changes have been rolled back!\n"), false)
	notRolledBack := k3dCreateError(errors.New("exit status 1"), []byte("FATA[0009] Cluster creation FAILED, also FAILED to rollback changes!\n"), false)
	for _, tc := range []struct {
		name       string
		err        error
		clusters   string
		containers string
		volumes    string
		want       bool
	}{
		{"k3d rolled back and nothing remains", rolledBack, "[]", "", "", true},
		{"k3d did not roll back", notRolledBack, "[]", "", "", false},
		{"not a k3d create failure", errors.New("cancelled"), "[]", "", "", false},
		{"cluster still listed", rolledBack, `[{"name":"occ-dev-test"}]`, "", "", false},
		{"node container remains", rolledBack, "[]", "echo 0123456789ab", "", false},
		{"image volume remains", rolledBack, "[]", "", "echo k3d-occ-dev-test-images", false},
		{"volume listing fails", rolledBack, "[]", "", "exit 1", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fakeProfileCommands(t, map[string]string{
				"k3d": `"cluster list -o json") echo '` + tc.clusters + `' ;;`,
				"docker": `"ps --all --quiet --filter label=k3d.cluster=occ-dev-test") ` + tc.containers + ` ;;
"volume ls --quiet --filter label=k3d.cluster=occ-dev-test") ` + tc.volumes + ` ;;`,
			})
			r := &runner{engine: "docker", env: newRunner(Options{}).env}
			if got := r.k3dRolledBackCleanly(context.Background(), tc.err, "occ-dev-test"); got != tc.want {
				t.Fatalf("k3dRolledBackCleanly = %t, want %t", got, tc.want)
			}
		})
	}
}
