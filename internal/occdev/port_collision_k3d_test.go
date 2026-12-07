package occdev

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"go.yaml.in/yaml/v3"
)

func TestK3dStartupRejectsConflictingHostPortsBeforeSetup(t *testing.T) {
	for _, tc := range []struct{ name, plane, mode, api, kubernetes, browser string }{
		{"OpenShell API collision", "kubernetes", "openshell", "6443", "6443", "8443"},
		{"no sandbox API collision", "kubernetes", "none", "6443", "6443", "8443"},
		{"browser and development API collision", "kubernetes", "none", "3000", "6443", "3000"},
		{"browser and Kubernetes API collision", "kubernetes", "none", "3000", "6443", "6443"},
		// The Compose control plane publishes the controller API on the host too.
		{"Compose plane API collision", "compose", "none", "3000", "3000", "8443"},
		{"Compose plane OpenShell API collision", "compose", "openshell", "6443", "6443", "8443"},
		{"Compose plane existing browser and Kubernetes API check", "compose", "openshell", "3000", "6443", "6443"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, key := range []string{"OCC_DEVELOPMENT_CONTROLLER_IMAGE", "OCC_KUBERNETES_RUNTIME_IMAGE", "OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY", "OCC_DEVELOPMENT_REPOSITORY_IMAGE", developmentImageRegistrySetting} {
				t.Setenv(key, "")
			}
			t.Setenv("OPENCLAW_DEV_PORT", tc.api)
			t.Setenv("OCC_DEVELOPMENT_KUBERNETES_API_PORT", tc.kubernetes)
			t.Setenv("OCC_DEVELOPMENT_BROWSER_PORT", tc.browser)
			parent, err := filepath.EvalSymlinks(t.TempDir())
			if err != nil {
				t.Fatal(err)
			}
			state := filepath.Join(parent, "state")
			t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", state)
			// No external tools can run: invalid ports must be rejected first.
			t.Setenv("PATH", t.TempDir())
			if tc.plane == "kubernetes" {
				err = upK3d(context.Background(), Options{Repository: parent}, tc.mode, nil, nil)
			} else {
				t.Setenv("OCC_DEVELOPMENT_CONTROL_PLANE", tc.plane)
				t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", tc.mode)
				err = Up(context.Background(), Options{Repository: parent})
			}
			if err == nil || !strings.Contains(err.Error(), "ports must differ") {
				t.Fatalf("expected port rejection before setup, got %v", err)
			}
			if _, err := os.Stat(state); !os.IsNotExist(err) {
				t.Fatalf("startup touched its state directory: %v", err)
			}
		})
	}
}

func TestComposeKubernetesStartupRejectsRenderedAPIPortCollisionBeforeSetup(t *testing.T) {
	for _, tc := range []struct{ name, shellAPI, rendered, kubernetes string }{
		// A Compose file publishes the API on a port the shell did not name.
		{"Compose file moved the API port", "3000", "6443", "6443"},
		// No shell value: .env may still move the port, so the rendered default decides.
		{"default API port", "", "3000", "3000"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			composeAPIPortCollision(t, tc.shellAPI, tc.rendered, tc.kubernetes)
		})
	}
}

func TestComposeKubernetesStartupLetsAnEnvFileMoveTheDefaultAPIPort(t *testing.T) {
	// .env.example sets OPENCLAW_DEV_PORT; a copied .env that moves it off the
	// Kubernetes API port must not be refused from the shell default alone.
	composeAPIPortCollisionFixture(t, "", "4000", "3000")
	err := Up(context.Background(), Options{Repository: os.Getenv("OCC_TEST_REPOSITORY")})
	// The fixture engine refuses the saved configuration. Reaching that stage
	// proves the real loader accepted the .env port before startup creates resources.
	if err == nil || !strings.Contains(err.Error(), "container engine cannot consume the resolved Compose configuration") {
		t.Fatalf("expected startup past the port checks, got %v", err)
	}
}

func TestComposeKubernetesStartupChecksProjectResources(t *testing.T) {
	const listVolumes = "volume ls --filter name=demo_ --format {{json .Name}}"
	const listNetworks = "network ls --filter name=demo_ --format {{json .Name}}"
	for _, tc := range []struct {
		name, command, reply, want string
		wantExit                   int
	}{
		{
			"failed network listing", listNetworks,
			"echo private_engine_stdout; echo private_engine_stderr >&2; exit 7",
			"cannot check network names for Compose project demo", 7,
		},
		{
			"trailing garbage", listVolumes, `echo '"demo_other" private_engine_garbage'`,
			"invalid name in engine listing", 0,
		},
		{
			"null after a name", listNetworks, `printf '%s\n' '"demo_other"' null`,
			"invalid name in engine listing", 0,
		},
		{
			"default volume", listVolumes, `echo '"demo_occ_postgres_data"'`,
			"Compose resource already exists: demo_occ_postgres_data", 0,
		},
		{
			"additional volume", listVolumes, `printf '%s\n' '"demo_other"' '"demo_audit"'`,
			"Compose resource already exists: demo_audit", 0,
		},
		// Docker can omit a plugin volume from a successful listing and still find it by name.
		{
			"unlisted default", "volume inspect --format {{.Name}} demo_occ_configuration_data",
			"echo demo_occ_configuration_data", "Compose resource already exists: demo_occ_configuration_data", 0,
		},
		{
			"unlisted additional volume", "volume inspect --format {{.Name}} demo_audit",
			"echo demo_audit", "Compose resource already exists: demo_audit", 0,
		},
		{"neighbor", listVolumes, `echo '"demo_audit_backup"'`, "", 0},
		// Splitting on spaces or trimming a decoded name would invent a collision.
		{"network neighbors", listNetworks, `printf '%s\n' '"spare demo_development copy"' '"demo_development\n"'`, "", 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			commands := composeAPIPortCollisionFixture(t, "", "4000", "6443", map[string]string{
				"docker": shellQuote(tc.command) + ") " + tc.reply + " ;;\n",
			})
			t.Setenv("OCC_DEVELOPMENT_COMPOSE_PROJECT", "demo")
			repository := os.Getenv("OCC_TEST_REPOSITORY")
			// Only the rendered model names this volume. The default data volume is
			// absent from this model and must still be checked before startup.
			model := `{"services":{"postgres":{"volumes":["audit:/audit"]}},"volumes":{"audit":{}}}`
			if err := os.WriteFile(filepath.Join(repository, "compose.native-admin.yaml"), []byte(model), 0600); err != nil {
				t.Fatal(err)
			}
			err := Up(context.Background(), Options{Repository: repository})
			if tc.want == "" {
				// The fixture rejects the saved configuration at the provider. Reaching
				// that point proves a neighboring name did not block startup.
				if err == nil || !strings.Contains(err.Error(), "container engine cannot consume the resolved Compose configuration") {
					t.Fatalf("expected startup past the resource checks, got %v", err)
				}
				return
			}
			if err == nil {
				t.Fatal("expected startup to refuse the project")
			}
			if strings.Contains(err.Error(), "private_engine_") {
				t.Fatal("engine output appeared in the startup error")
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("want %q, got %v", tc.want, err)
			}
			if tc.wantExit != 0 {
				var exit *exec.ExitError
				if !errors.As(err, &exit) || exit.ExitCode() != tc.wantExit {
					t.Fatal("startup lost the engine failure")
				}
				if !strings.Contains(err.Error(), "list networks on the selected engine, then retry occ dev up") {
					t.Fatal("missing listing recovery advice")
				}
			}
			if _, err := os.Stat(os.Getenv("OCC_DEVELOPMENT_STATE_DIRECTORY")); !os.IsNotExist(err) {
				t.Fatalf("unexpected startup state: %v", err)
			}
			for _, command := range commands() {
				if strings.HasPrefix(command, "docker compose ") && command != "docker compose version" {
					t.Fatal("admission reached Compose setup or rollback")
				}
			}
		})
	}
}

// Inspect both outputs at the first provider call. The bootstrap password
// has already left the Compose model by the time the engine reads it.
func TestComposeKubernetesStartupSelectsEnvironmentFiles(t *testing.T) {
	for _, tc := range []struct {
		name, selected, inherited, password, secret string
		args                                        []string
	}{
		{name: "repository default", password: "repo-password", secret: "repo-secret"},
		{name: "ordered shell list", selected: "first.env,last.env", password: "last-password", secret: "first-secret"},
		{
			name: "inherited environment wins", selected: "first.env,last.env", inherited: "shell-secret",
			password: "last-password", secret: "shell-secret",
		},
		{
			name: "explicit files replace shell list", selected: "missing.env",
			args:     []string{"--env-file", "first.env", "--env-file=explicit.env"},
			password: "explicit-password", secret: "first-secret",
		},
		{name: "selected file replaces repository defaults", selected: "last.env", password: "last-password", secret: "model-secret"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			captured := t.TempDir()
			// A provider that receives the overridden missing file would try
			// to open it. Let valid selectors reach the credential assertions.
			composeAPIPortCollisionFixture(t, "", "4000", "6443", map[string]string{
				"docker": `
"compose version")
  [ "$COMPOSE_ENV_FILES" != missing.env ] || exit 42 ;;
"compose "*" config --quiet")
  [ "$COMPOSE_ENV_FILES" != missing.env ] || exit 42
  cp "$OCC_DEVELOPMENT_STATE_DIRECTORY/initial-admin-password" "$OCC_DEVELOPMENT_STATE_DIRECTORY/compose.yaml" ` + shellQuote(captured) + ` || exit 43
  exit 41 ;;
`,
			})
			repository := os.Getenv("OCC_TEST_REPOSITORY")
			for name, data := range map[string]string{
				"compose.native-admin.yaml": `x-openclaw-bootstrap-password: ${OPENCLAW_DEV_PASSWORD:-model-password}
services:
  controller:
    environment:
      OCC_AUTH_SECRET: ${OCC_AUTH_SECRET:-model-secret}
`,
				".env":         "OPENCLAW_DEV_PASSWORD=repo-password\nOCC_AUTH_SECRET=repo-secret\n",
				"first.env":    "OPENCLAW_DEV_PASSWORD=first-password\nOCC_AUTH_SECRET=first-secret\n",
				"last.env":     "OPENCLAW_DEV_PASSWORD=last-password\n",
				"explicit.env": "OPENCLAW_DEV_PASSWORD=explicit-password\n",
			} {
				if err := os.WriteFile(filepath.Join(repository, name), []byte(data), 0600); err != nil {
					t.Fatal(err)
				}
			}
			t.Setenv("COMPOSE_ENV_FILES", tc.selected)
			for _, key := range []string{"OPENCLAW_DEV_PASSWORD", "OCC_AUTH_SECRET"} {
				t.Setenv(key, "")
				if err := os.Unsetenv(key); err != nil {
					t.Fatal(err)
				}
			}
			if tc.inherited != "" {
				t.Setenv("OCC_AUTH_SECRET", tc.inherited)
			}
			err := Up(context.Background(), Options{Repository: repository, ComposeArgs: tc.args})
			if err == nil || !strings.Contains(err.Error(), "exit status 41") {
				t.Fatalf("expected the provider to reject the captured snapshot, got %v", err)
			}
			password, err := os.ReadFile(filepath.Join(captured, "initial-admin-password"))
			if err != nil {
				t.Fatal(err)
			}
			if string(password) != tc.password {
				t.Fatal("bootstrap password did not use the selected environment")
			}
			data, err := os.ReadFile(filepath.Join(captured, "compose.yaml"))
			if err != nil {
				t.Fatal(err)
			}
			var snapshot struct {
				Services map[string]struct{ Environment map[string]string }
			}
			if err := yaml.Unmarshal(data, &snapshot); err != nil {
				t.Fatal(err)
			}
			if snapshot.Services["controller"].Environment["OCC_AUTH_SECRET"] != tc.secret {
				t.Fatal("frozen controller secret did not use the selected environment")
			}
		})
	}
}

func TestComposeKubernetesStartupRejectsMissingSelectedEnvironment(t *testing.T) {
	composeAPIPortCollisionFixture(t, "", "4000", "6443")
	t.Setenv("COMPOSE_ENV_FILES", ".env,private-missing.env")
	err := Up(context.Background(), Options{Repository: os.Getenv("OCC_TEST_REPOSITORY")})
	if err == nil || err.Error() != "could not load Compose environment files; check their paths and syntax" {
		t.Fatalf("expected the sanitized environment file error, got %v", err)
	}
	if _, err := os.Stat(os.Getenv("OCC_DEVELOPMENT_STATE_DIRECTORY")); !os.IsNotExist(err) {
		t.Fatalf("expected rejection before state creation, got %v", err)
	}
}

func composeAPIPortCollision(t *testing.T, shellAPI, renderedAPI, kubernetes string) {
	commands := composeAPIPortCollisionFixture(t, shellAPI, renderedAPI, kubernetes)
	state := os.Getenv("OCC_DEVELOPMENT_STATE_DIRECTORY")
	err := Up(context.Background(), Options{Repository: os.Getenv("OCC_TEST_REPOSITORY")})
	if err == nil || !strings.Contains(err.Error(), "development API and Kubernetes API ports must differ") {
		t.Fatalf("expected rendered port rejection, got %v", err)
	}
	if _, err := os.Stat(state); !os.IsNotExist(err) {
		t.Fatalf("startup touched its state directory: %v", err)
	}
	log := commands()
	for _, command := range log {
		if strings.Contains(command, " up ") || strings.HasPrefix(command, "k3d cluster create") || strings.Contains(command, " build") {
			t.Fatalf("startup did work before the rejection: %s", command)
		}
	}
}

// composeAPIPortCollisionFixture supplies real Compose inputs to the loader.
// External tools answer only preflight calls; the engine refuses startup.
func composeAPIPortCollisionFixture(t *testing.T, shellAPI, renderedAPI, kubernetes string, extraCases ...map[string]string) func() []string {
	t.Helper()
	scripts := map[string]string{
		"docker": `
"version --format {{json .Server}}") echo '{"Platform":{"Name":"Docker Engine - Community"}}' ;;
"info"|"compose version"|"info --format "*) ;;
"ps --all --quiet --filter "*|"volume ls --quiet --filter "*|"network ls --quiet --filter "*) ;;
"volume ls --filter name="*|"network ls --filter name="*) ;;
"volume inspect "*) exit 1 ;;
`,
		"k3d":     `"cluster list -o json") echo '[]' ;;`,
		"kubectl": "",
		"node":    "",
	}
	for _, extra := range extraCases {
		for name, cases := range extra {
			// Scenario responses take precedence over the generic preflight fallback.
			scripts[name] = cases + scripts[name]
		}
	}
	commands := fakeProfileCommands(t, scripts)
	for _, key := range []string{"OCC_DEVELOPMENT_CONTROLLER_IMAGE", "OCC_KUBERNETES_RUNTIME_IMAGE", "OCC_DEVELOPMENT_REPOSITORY_INPUT_DIRECTORY", "OCC_DEVELOPMENT_REPOSITORY_IMAGE", developmentImageRegistrySetting, "DOCKER_CONTEXT", "COMPOSE_ENV_FILES"} {
		t.Setenv(key, "")
	}
	t.Setenv("COMPOSE_DISABLE_ENV_FILE", "false")
	t.Setenv("DOCKER_HOST", "unix:///run/occ-test/docker.sock")
	t.Setenv("OCC_DEVELOPMENT_CONTAINER_ENGINE", "docker")
	t.Setenv("OCC_DEVELOPMENT_CONTROL_PLANE", "compose")
	t.Setenv("OCC_DEVELOPMENT_SANDBOX_DRIVER", "none")
	t.Setenv("OPENCLAW_DEV_PORT", shellAPI)
	if shellAPI == "" {
		// An absent shell value lets Compose read OPENCLAW_DEV_PORT from .env.
		if err := os.Unsetenv("OPENCLAW_DEV_PORT"); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("OCC_DEVELOPMENT_KUBERNETES_API_PORT", kubernetes)
	parent, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	publication := renderedAPI
	if shellAPI == "" {
		publication = "${OPENCLAW_DEV_PORT:-3000}"
	}
	files := map[string]string{
		"compose.yaml": `{"x-openclaw-bootstrap-password":"openclaw-development-password","networks":{"development":{"ipam":{"config":[{"subnet":"172.30.0.0/24"}]}}},"services":{` +
			`"postgres":{"image":"example.invalid/postgres:fixture","ports":["127.0.0.1:55432:5432"]},` +
			`"controller":{"image":"example.invalid/controller:fixture","ports":["127.0.0.1:` + publication + `:3000"]},` +
			`"worker-kubernetes":{"image":"example.invalid/controller:fixture"}}}`,
		"compose.kubernetes.yaml":   "services: {}\n",
		"compose.native-admin.yaml": "services: {}\n",
		".env":                      "OPENCLAW_DEV_PORT=" + renderedAPI + "\n",
	}
	for name, content := range files {
		if err := os.WriteFile(filepath.Join(parent, name), []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("OCC_TEST_REPOSITORY", parent)
	t.Setenv("OCC_DEVELOPMENT_STATE_DIRECTORY", filepath.Join(parent, "state"))
	return commands
}

// Exercise the actual launcher and subprocess cancellation, with external tool
// responses stopped at startup. Hosted cases prove the real database/cluster.
func TestComposeSelectedRuntimeStartupDrainsBeforeRollback(t *testing.T) {
	for _, failing := range []string{"database", "cluster"} {
		t.Run(failing, func(t *testing.T) {
			root := t.TempDir()
			network := shellQuote(filepath.Join(root, "network"))
			pidFile := filepath.Join(root, "sibling.pid")
			pid := shellQuote(pidFile)
			cleaned := filepath.Join(root, "cleaned")
			wait := "echo $$ > " + pid + "; exec sleep 30"
			fail := "while [ ! -s " + pid + " ]; do sleep 0.01; done; exit 41"
			database, cluster := wait, fail
			if failing == "database" {
				database, cluster = fail, wait
			}
			commands := composeAPIPortCollisionFixture(t, "", "4000", "3000", map[string]string{
				"docker": `
"compose "*" config --quiet") ;;
"compose "*" build bootstrap"|"compose "*" up --no-start --no-build --no-deps bootstrap") ;;
"ps --all --quiet --filter "*" --filter label=com.docker.compose.service=bootstrap --filter label=com.docker.compose.oneoff=False") echo bootstrap-id ;;
"inspect --format "*" bootstrap-id") echo '{"image":"controller","user":"1000:1000"}' ;;
"run "*" -p "*) echo '[1000,1000]' ;;
"run "*" CHOWN "*) ;;
"compose "*" up --no-start postgres") touch ` + network + ` ;;
"compose "*" build postgres migrate bootstrap") ;;
"compose "*" up --no-build -d postgres migrate bootstrap") touch ` + network + `; ` + database + ` ;;
"compose "*" stop controller worker-kubernetes")
  if kill -0 "$(cat ` + pid + `)" 2>/dev/null; then exit 43; fi
  touch ` + shellQuote(cleaned) + ` ;;
"compose "*" down --volumes") ;;
`,
				"k3d": `
"cluster create "*) [ -f ` + network + ` ] || exit 44; ` + cluster + ` ;;
`,
			})
			t.Setenv("OCC_KUBERNETES_RUNTIME_IMAGE", "runtime@"+profileTestDigest)
			t.Setenv("OCC_DEVELOPMENT_K3D_DNS_RESOLVER", "k3d")
			t.Setenv("OCC_DEVELOPMENT_KEEP_ON_FAILURE", "")
			ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
			defer cancel()
			err := Up(ctx, Options{Repository: os.Getenv("OCC_TEST_REPOSITORY")})
			if err == nil || !strings.Contains(err.Error(), "exit status 41") || ctx.Err() != nil {
				t.Fatalf("expected the independent startup failure, got %v; commands: %v", err, commands())
			}
			assertExited(t, pidFile)
			if _, err := os.Stat(cleaned); err != nil {
				t.Fatalf("rollback did not follow the stopped sibling: %v", err)
			}
			for _, command := range commands() {
				if strings.Contains(command, " -d controller") {
					t.Fatalf("controller started after a preparation failure: %s", command)
				}
			}
		})
	}
}
