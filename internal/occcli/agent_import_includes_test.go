package occcli

import (
	"archive/tar"
	"compress/gzip"
	"context"
	"encoding/json/v2"
	"errors"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
)

func TestGatewayArchivedConfigMerge(t *testing.T) {
	files := map[string][]byte{
		"/config/root":        []byte(`{"$include":["parts/first","second"],"list":["local"],"object":{"wins":"sibling"}}`),
		"/config/parts/first": []byte(`{"$include":"../leaf","nested":[{"$include":"../leaf"}]}`),
		"/config/leaf":        []byte(`{"list":["first"],"object":{"keep":true,"wins":"first"}}`),
		"/config/second":      []byte(`{"list":["second"],"object":{"later":true,"wins":"second"}}`),
	}
	got, err := resolveArchivedConfig(t.Context(), files, "/config/root")
	var want map[string]any
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal([]byte(`{"list":["first","second","local"],"object":{"keep":true,"later":true,"wins":"sibling"},"nested":[{"list":["first"],"object":{"keep":true,"wins":"first"}}]}`), &want); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatal("resolved values or array order differ")
	}
}

func TestGatewayArchivedConfigRefusals(t *testing.T) {
	for _, tc := range []struct {
		name, root, leaf string
		want             error
	}{
		{"missing", `{"$include":"private-missing"}`, "", errConfigProvenance},
		{"absolute", `{"$include":"/config/private-leaf"}`, "{}", errConfigReference},
		{"escape", `{"$include":"../private-leaf"}`, "{}", errConfigReference},
		{"url", `{"$include":"https://example.test/private-leaf"}`, "{}", errConfigReference},
		{"cycle", `{"$include":"private-leaf"}`, `{"$include":"root"}`, nil},
		{"blocked", `{"$include":"private-leaf"}`, `{"nested":[{"__proto__":"private-value"}]}`, nil},
		{"duplicates", `{"$include":"private-leaf"}`, `{"n":1,"n":2}`, nil},
		{"wrong-type", `{"$include":"private-leaf","setting":true}`, "[]", nil},
		{"repeat-visits", `{"$include":[` + strings.Repeat(`"private-leaf",`, 255) + `"private-leaf"]}`, "{}", errConfigGraphLimit},
		{"repeat-bytes", `{"$include":["private-leaf","private-leaf","private-leaf","private-leaf","private-leaf"]}`, `{"v":"` + strings.Repeat("v", maxGatewayConfigBytes-8) + `"}`, errConfigGraphLimit},
	} {
		t.Run(tc.name, func(t *testing.T) {
			files := map[string][]byte{"/config/root": []byte(tc.root), "/config/private-leaf": []byte(tc.leaf)}
			_, err := resolveArchivedConfig(t.Context(), files, "/config/root")
			if err == nil || (tc.want != nil && !errors.Is(err, tc.want)) || strings.Contains(err.Error(), "private-") {
				t.Fatal("expected a bounded, non-disclosing refusal")
			}
		})
	}
	files := map[string][]byte{}
	for i := range 10 {
		files[fmt.Sprintf("/config/%d", i)] = fmt.Appendf(nil, `{"$include":"%d"}`, i+1)
	}
	files["/config/10"] = []byte("{}")
	if _, err := resolveArchivedConfig(t.Context(), files, "/config/0"); err != nil {
		t.Fatal(err)
	}
	files["/config/10"] = []byte(`{"$include":"11"}`)
	files["/config/11"] = []byte("{}")
	if _, err := resolveArchivedConfig(t.Context(), files, "/config/0"); !errors.Is(err, errConfigGraphLimit) {
		t.Fatal("eleventh include accepted")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := resolveArchivedConfig(ctx, files, "/config/0"); !errors.Is(err, context.Canceled) {
		t.Fatal("ignored cancellation")
	}
}

func TestGatewayArchivedConfigOwnership(t *testing.T) {
	const inventory = `{"archiveRoot":"capture","paths":{"configPath":"/cfg/root","stateDir":"/cfg/state"},"assets":[
		{"kind":"config","sourcePath":"/cfg/root","archivePath":"capture/payload/posix/cfg/root"},
		{"kind":"state","sourcePath":"/cfg/state","archivePath":"capture/payload/posix/cfg/state"}],
		"skipped":[{"kind":"config","sourcePath":"/cfg/state/part","reason":"covered","coveredBy":"~/state"}]}`
	for _, tc := range []struct {
		name, manifest string
		accept         bool
	}{
		{"explicit-and-covered", inventory, true},
		{"explicit-home-display", strings.Replace(inventory, "~/state", "$OPENCLAW_HOME/state", 1), true},
		{"wrong-payload", strings.Replace(inventory, "posix/cfg/root", "posix/cfg/other", 1), false},
		{"wrong-cover", strings.Replace(inventory, "~/state", "~/other", 1), false},
		{"workspace", strings.Replace(inventory, `"kind":"state"`, `"kind":"workspace"`, 1), false},
		{"missing", strings.Replace(inventory, `"covered"`, `"missing"`, 1), false},
		{"noncanonical-owner", strings.Replace(inventory, `"assets":[`, `"assets":[{"kind":"workspace","sourcePath":"/cfg/sub/../state","archivePath":"capture/payload/posix/cfg/sub/../state"},`, 1), false},
		{"alias-destination", strings.Replace(inventory, `"assets":[`, `"assets":[{"kind":"workspace","sourcePath":"/else","archivePath":"capture/payload/posix/cfg/state"},`, 1), false},
		{"overlapping-config-files", strings.Replace(inventory, `"skipped":[`, `"skipped":[{"kind":"config","sourcePath":"/cfg/state/part/child","reason":"covered","coveredBy":"~/state"},`, 1), false},
		{"skipped-nonconfig-owner", strings.Replace(inventory, `"skipped":[`, `"skipped":[{"kind":"workspace","sourcePath":"/cfg/state","reason":"covered","coveredBy":"~/state"},`, 1), false},
		{"duplicate-skipped", strings.Replace(inventory, `"skipped":[`, `"skipped":[{"kind":"entry","sourcePath":"/cfg/state/part"},`, 1), false},
		{"invalid-declared-skip", strings.Replace(inventory, `"skipped":[`, `"skipped":[{"kind":"workspace","sourcePath":"/cfg/state/dir/../part"},`, 1), false},
		{"different-root", strings.Replace(inventory, "/cfg/state/part", "/cfg/elsewhere/part", 1), false},
		{"ambiguous", strings.Replace(inventory, `"assets":[`, `"assets":[{"kind":"workspace","sourcePath":"/cfg/state"},`, 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var m importManifest
			if err := json.Unmarshal([]byte(tc.manifest), &m); err != nil {
				t.Fatal(err)
			}
			members, err := m.configMembers("/cfg/root")
			if tc.accept {
				if err != nil || len(members) != 2 || members[m.payload("/cfg/state/part")] == "" || members[m.payload("/cfg/state/other")] != "" {
					t.Fatal("incorrect configuration inventory")
				}
			} else if !errors.Is(err, errConfigProvenance) {
				t.Fatal("accepted unsupported inventory")
			}
		})
	}
}

// Exercise member selection, not stock backup verification (covered by the
// registered k3d test). Even valid JSON in a state asset is not by itself a
// declared configuration fragment.
func TestGatewayArchivedConfigRegularMembers(t *testing.T) {
	const root = "/cfg/root"
	const manifest = `{"archiveRoot":"capture","paths":{"configPath":"/cfg/root","stateDir":"/cfg"},"assets":[{"kind":"state","sourcePath":"/cfg","archivePath":"capture/payload/posix/cfg"}],"skipped":[{"kind":"config","sourcePath":"/cfg/part","reason":"covered","coveredBy":"/cfg"}]}`
	for _, name := range []string{"declared", "undeclared", "missing-member", "link", "duplicate", "alias", "case-alias", "backslash-alias"} {
		t.Run(name, func(t *testing.T) {
			var m importManifest
			if err := json.Unmarshal([]byte(manifest), &m); err != nil {
				t.Fatal(err)
			}
			part := "part"
			if name == "undeclared" {
				part = "other"
			}
			rootData := fmt.Appendf(nil, `{"$include":"%s"}`, part)
			f, err := os.CreateTemp(t.TempDir(), "archive-*.tar.gz")
			if err != nil {
				t.Fatal(err)
			}
			z := gzip.NewWriter(f)
			w := tar.NewWriter(z)
			member := func(path string, b []byte, kind byte) {
				h := tar.Header{Name: path, Size: int64(len(b)), Mode: 0600, Typeflag: kind}
				if kind == tar.TypeSymlink {
					h.Linkname = "other"
				}
				if err := w.WriteHeader(&h); err != nil {
					t.Fatal(err)
				}
				if _, err := w.Write(b); err != nil {
					t.Fatal(err)
				}
			}
			member(m.payload(root), rootData, tar.TypeReg)
			member(m.payload("/cfg/other"), []byte(`{"present":true}`), tar.TypeReg)
			switch name {
			case "link":
				member(m.payload("/cfg/part"), nil, tar.TypeSymlink)
			case "missing-member":
			default:
				member(m.payload("/cfg/part"), []byte(`{"present":true}`), tar.TypeReg)
				if name == "duplicate" {
					member(m.payload("/cfg/part"), []byte("{}"), tar.TypeReg)
				}
				if name == "case-alias" {
					member(m.payload("/cfg/Part"), []byte("{}"), tar.TypeReg)
				}
				if name == "backslash-alias" {
					member(m.payload(`/cfg\part`), []byte("{}"), tar.TypeReg)
				}
				if name == "alias" {
					member(m.payload("/cfg/./part"), []byte("{}"), tar.TypeReg)
				}
			}
			if err := errors.Join(w.Close(), z.Close(), f.Close()); err != nil {
				t.Fatal(err)
			}
			got, err := readArchivedIncludes(t.Context(), f.Name(), m, root, rootData)
			if name == "declared" {
				if err != nil || got["present"] != true {
					t.Fatal("regular declared configuration was not resolved")
				}
			} else if !errors.Is(err, errConfigProvenance) {
				t.Fatal("ambiguous, missing or undeclared member was not refused")
			}
		})
	}
}

func TestGatewayArchivedConfigWorkspaceCovers(t *testing.T) {
	const head = `{"archiveRoot":"capture","paths":{"configPath":"/cfg/root","stateDir":"/cfg/state","workspaceDirs":["WORK"]},"options":{"includeWorkspace":true},"assets":[{"kind":"config","sourcePath":"/cfg/root","archivePath":"capture/payload/posix/cfg/root"},{"kind":"state","sourcePath":"/cfg/state","archivePath":"capture/payload/posix/cfg/state"}`
	workspace := strings.ReplaceAll(head+`,{"kind":"workspace","sourcePath":"WORK","archivePath":"capture/payload/posixWORK"}],"skipped":[{"kind":"config","sourcePath":"WORK/part","reason":"covered","coveredBy":"~/work"}]}`, "WORK", "/cfg/work")
	nested := strings.ReplaceAll(head+`],"skipped":[{"kind":"config","sourcePath":"WORK/part","reason":"covered","coveredBy":"$OPENCLAW_HOME/state"},{"kind":"workspace","sourcePath":"WORK","reason":"covered","coveredBy":"~/state"}]}`, "WORK", "/cfg/state/work")
	for _, tc := range []struct {
		name, manifest string
		accept         bool
	}{
		{"workspace", workspace, true}, {"state-workspace", nested, true},
		{"not-configured", strings.Replace(workspace, `["/cfg/work"]`, "[]", 1), false},
		{"disabled", strings.Replace(workspace, "true", "false", 1), false},
		{"wrong-workspace-cover", strings.Replace(workspace, "~/work", "~/state", 1), false},
		{"wrong-state-cover", strings.Replace(nested, "~/state", "~/work", 1), false},
		{"missing-workspace", strings.Replace(nested, `"covered","coveredBy":"~/state"`, `"missing","coveredBy":"~/state"`, 1), false},
		{"case-alias", strings.Replace(nested, `["/cfg/state/work"]`, `["/cfg/state/Work"]`, 1), false},
		{"overlapping-workspaces", strings.Replace(nested, `["/cfg/state/work"]`, `["/cfg/state/work","/cfg/state/work/nested"]`, 1), false},
		{"workspace-not-an-asset", strings.Replace(workspace, `"kind":"workspace"`, `"kind":"agent"`, 1), false},
		{"fragment-owner-is-state-not-workspace", strings.Replace(nested, "$OPENCLAW_HOME/state", "~/work", 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var m importManifest
			if err := json.Unmarshal([]byte(tc.manifest), &m); err != nil {
				t.Fatal(err)
			}
			files, err := m.configMembers("/cfg/root")
			if !tc.accept {
				if !errors.Is(err, errConfigProvenance) {
					t.Fatal("invalid workspace cover accepted")
				}
				return
			}
			ws := m.Paths.Workspaces[0]
			if err != nil || len(files) != 2 || files[m.payload(ws+"/part")] != ws+"/part" || files[m.payload(ws+"/other")] != "" {
				t.Fatal("only the explicitly declared fragment should be eligible")
			}
		})
	}
}

func TestGatewayArchivedConfigAgentCovers(t *testing.T) {
	const state = "/cfg/state"
	const main = state + "/agents/main/agent"
	const manifest = `{"archiveRoot":"capture","paths":{"configPath":"/cfg/root","stateDir":"/cfg/state","agentRoots":[{"agentId":"main","sourcePath":"AGENT"}]},"assets":[{"kind":"config","sourcePath":"/cfg/root","archivePath":"capture/payload/posix/cfg/root"},{"kind":"state","sourcePath":"/cfg/state","archivePath":"capture/payload/posix/cfg/state"}ASSET],"skipped":[{"kind":"config","sourcePath":"AGENT/part","reason":"covered","coveredBy":"OWNER"}SCOPE]}`
	const scope = `,{"kind":"agent","sourcePath":"AGENT","reason":"covered","coveredBy":"~/state"}`
	nested := strings.NewReplacer("ASSET", "", "SCOPE", strings.ReplaceAll(scope, "AGENT", main), "AGENT", main, "OWNER", "~/state").Replace(manifest)
	const external = "/cfg/custom-main"
	separate := strings.NewReplacer("ASSET", `,{"kind":"agent","sourcePath":"/cfg/custom-main","archivePath":"capture/payload/posix/cfg/custom-main"}`, "SCOPE", "", "AGENT", external, "OWNER", "$OPENCLAW_HOME/custom-main").Replace(manifest)
	// An agent may itself be covered by an included workspace. Its
	// metadata must name that same outer payload, not the state directory.
	inWorkspace := strings.NewReplacer(
		`"stateDir":"/cfg/state"`, `"stateDir":"/cfg/state","workspaceDirs":["/cfg/work"]`,
		`"assets":[`, `"options":{"includeWorkspace":true},"assets":[{"kind":"workspace","sourcePath":"/cfg/work","archivePath":"capture/payload/posix/cfg/work"},`,
		main, "/cfg/work/main-agent", "~/state", "~/work").Replace(nested)
	// Same canonical directory: workspace wins the planner's tie, whether
	// it is an included payload or itself covered by state.
	shared := strings.NewReplacer(`"kind":"agent"`, `"kind":"workspace"`, `"agentRoots":`, `"workspaceDirs":["/cfg/custom-main"],"agentRoots":`, `"assets":`, `"options":{"includeWorkspace":true},"assets":`).Replace(separate)
	stateShared := strings.NewReplacer(`"kind":"agent"`, `"kind":"workspace"`, `"agentRoots":`, `"workspaceDirs":["`+main+`"],"agentRoots":`, `"assets":`, `"options":{"includeWorkspace":true},"assets":`).Replace(nested)
	// Only the workspace declaration uses the external spelling. Neither
	// a config member nor its coveredBy is looked up using that spelling.
	lexical := func(in, root string) string {
		return strings.Replace(in, `"workspaceDirs":["`+root+`"]`, `"workspaceDirs":["/outside/work"]`, 1)
	}
	alias := lexical(shared, external)
	stateAlias := lexical(stateShared, main)
	for _, tc := range []struct {
		name, input string
		accept      bool
	}{
		{"shared", shared, true}, {"state-shared", stateShared, true},
		{"canonical-workspace-asset", alias, true}, {"canonical-workspace-covered", stateAlias, true},
		{"alias-without-main", strings.Replace(alias, `"agentId":"main"`, `"agentId":"work"`, 1), false},
		{"alias-with-unrelated-main", strings.Replace(alias, `"agentId":"main","sourcePath":"`+external, `"agentId":"main","sourcePath":"/other`, 1), false},
		{"multiple-spellings", strings.Replace(alias, `["/outside/work"]`, `["/outside/work","/outside/another"]`, 1), false},
		{"case-only-spelling", strings.Replace(alias, "/outside/work", "/cfg/CUSTOM-MAIN", 1), false},
		{"spelling-claims-asset", strings.Replace(alias, "/outside/work", "/cfg/root", 1), false},
		{"spelling-claims-credential-tree", strings.Replace(alias, `"stateDir":`, `"oauthDir":"/outside","stateDir":`, 1), false},
		{"distinct-workspace-asset", strings.Replace(alias, `"assets":[`, `"assets":[{"kind":"workspace","sourcePath":"/other","archivePath":"capture/payload/posix/other"},`, 1), false},
		{"extra-skipped-workspace", strings.Replace(stateAlias, `"skipped":[`, `"skipped":[{"kind":"workspace","sourcePath":"/lost","reason":"missing"},`, 1), false},
		{"covered-by-lexical-not-owner", strings.Replace(stateAlias, `"coveredBy":"~/state"}]`, `"coveredBy":"/outside/work"}]`, 1), false},
		{"lexical-config-not-a-member", strings.Replace(alias, external+"/part", "/outside/work/part", 1), false},
		{"shared-reverse-owner", strings.Replace(shared, `"kind":"workspace"`, `"kind":"agent"`, 1), false},
		{"shared-reverse-covered", strings.Replace(stateShared, `"kind":"workspace"`, `"kind":"agent"`, 1), false},
		{"shared-nonmain", strings.Replace(shared, `"agentId":"main"`, `"agentId":"other"`, 1), false},
		{"shared-agent-alias", strings.Replace(shared, `"agentId":"main","sourcePath":"/cfg/custom-main"`, `"agentId":"main","sourcePath":"/cfg/CUSTOM-MAIN"`, 1), false},
		{"shared-agent-ambiguous", strings.Replace(stateShared, `"agentRoots":[`, `"agentRoots":[{"agentId":"other","sourcePath":"/cfg/other"},`, 1), false},
		{"state-agent", nested, true}, {"agent", separate, true},
		{"workspace-agent", inWorkspace, true},
		{"conflicting-owner", strings.Replace(inWorkspace, `"coveredBy":"~/work"}]`, `"coveredBy":"~/state"}]`, 1), false},
		{"external-not-main", strings.Replace(separate, `"agentId":"main"`, `"agentId":"work"`, 1), false},
		{"multiple-roots", strings.Replace(nested, `"agentRoots":[`, `"agentRoots":[{"agentId":"work","sourcePath":"/cfg/work"},`, 1), false},
		{"undeclared-root", strings.Replace(nested, `"agentId":"main","sourcePath":"`+main, `"agentId":"main","sourcePath":"/elsewhere`, 1), false},
		{"wrong-agent-cover", strings.Replace(nested, `"coveredBy":"~/state"}]`, `"coveredBy":"~/other"}]`, 1), false},
		{"fragment-not-covered-by-owner", strings.Replace(nested, `"coveredBy":"~/state"}`, `"coveredBy":"~/agent"}`, 1), false},
		{"private-agent", strings.Replace(nested, `"reason":"covered","coveredBy":"~/state"}]`, `"reason":"private","coveredBy":"~/state"}]`, 1), false},
		{"managed-skill", strings.Replace(nested, `"kind":"agent"`, `"kind":"managed skill"`, 1), false},
		{"credential-owner", strings.Replace(separate, `"kind":"agent"`, `"kind":"credentials"`, 1), false},
		{"workspace-collision", strings.Replace(separate, `"agentRoots":`, `"workspaceDirs":["/cfg/custom-main"],"agentRoots":`, 1), false},
		{"credential-path", strings.Replace(nested, `"agentRoots":`, `"oauthDir":"`+main+`","agentRoots":`, 1), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var m importManifest
			if err := json.Unmarshal([]byte(tc.input), &m); err != nil {
				t.Fatal(err)
			}
			members, err := m.configMembers("/cfg/root")
			if !tc.accept {
				if !errors.Is(err, errConfigProvenance) {
					t.Fatal("unsupported Agent claim accepted")
				}
				return
			}
			dir := m.Paths.Agents[0].Source
			if err != nil || len(members) != 2 || members[m.payload(dir+"/part")] != dir+"/part" || members[m.payload(dir+"/other")] != "" {
				t.Fatal("only declared configuration is eligible")
			}
		})
	}
}
