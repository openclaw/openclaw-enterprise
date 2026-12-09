package occcli

import (
	"bytes"
	"compress/gzip"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

// Helm and kubectl are real subprocesses. The loopback Kubernetes API fixture
// stores Helm release Secrets and serves initialization Job evidence; this does
// not establish cluster deployment.
func TestInstallationInstallOutputFailure(t *testing.T) {
	for _, tool := range []string{"helm", "kubectl"} {
		if _, err := exec.LookPath(tool); err != nil {
			t.Skip("requires " + tool)
		}
	}
	check := installationCheckContainer(installationCheckArg(t))
	for _, phase := range []struct {
		name            string
		failNotice      bool
		failResult      bool
		failHelm        bool
		completeJob     bool
		pendingRelease  bool
		templateFailure string
		archive         string
	}{
		{name: "healthy"},
		{name: "archive-disabled", archive: "disabled"},
		{name: "archive-ready", archive: "ready"},
		{name: "archive-pending", archive: "pending"},
		{name: "healthy-completed-job", completeJob: true},
		{name: "healthy-inherited-stderr"},
		{name: "intent", failNotice: true},
		{name: "result", failResult: true},
		{name: "helm-failed", failHelm: true},
		{name: "helm-failed-completed-job", failHelm: true, completeJob: true},
		{name: "pending-release", pendingRelease: true},
		{name: "stock-suffix-refusal", templateFailure: "stock"},
		{name: "template-canary-refusal", templateFailure: "canary"},
		{name: "template-overflow", templateFailure: "overflow"},
		{name: "helm-failed-result", failHelm: true, failResult: true},
	} {
		t.Run(phase.name, func(t *testing.T) {
			for _, setting := range os.Environ() {
				key, _, _ := strings.Cut(setting, "=")
				if strings.HasPrefix(key, "HELM_KUBE") || key == "HELM_DRIVER" {
					t.Setenv(key, "")
				}
			}
			root := t.TempDir()
			if phase.name == "healthy-inherited-stderr" {
				for _, tool := range []string{"/bin/sh", "/bin/sleep"} {
					if _, err := os.Stat(tool); err != nil {
						t.Skip("requires " + tool)
					}
				}
				helm, err := exec.LookPath("helm")
				if err != nil {
					t.Fatal(err)
				}
				t.Setenv("TEST_REAL_HELM", helm)
				// A child retaining stderr must not turn a successful real Helm
				// install into an unknown receipt when Go stops draining the pipe.
				shim := "#!/bin/sh\nif [ \"$1\" = install ]; then /bin/sleep 3 >&2 & fi\nexec \"$TEST_REAL_HELM\" \"$@\"\n"
				if err := os.WriteFile(filepath.Join(root, "helm"), []byte(shim), 0700); err != nil {
					t.Fatal(err)
				}
				t.Setenv("PATH", root+string(os.PathListSeparator)+os.Getenv("PATH"))
			}
			receipt := filepath.Join(root, "receipt")
			var mu sync.Mutex
			var releases []json.RawMessage
			if phase.pendingRelease {
				releases = []json.RawMessage{installationPendingRelease(t)}
			}
			creates, updates := 0, 0
			archiveCreated, archiveChecked, mandatoryReady := false, false, false
			var fixtureObjects = map[string]json.RawMessage{}
			releaseContentType := "application/json"
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				if r.URL.Path == "/version" {
					fmt.Fprint(w, `{"major":"1","minor":"35","gitVersion":"v1.35.0"}`)
					return
				}
				if r.Method == "GET" && r.URL.Path == "/api/v1/namespaces/operations" {
					fmt.Fprint(w, `{"apiVersion":"v1","kind":"Namespace","metadata":{"name":"operations"}}`)
					return
				}
				if phase.archive != "" && r.URL.Path == "/openapi/v3" {
					fmt.Fprint(w, `{"paths":{"api/v1":{"serverRelativeURL":"/openapi/v3/api/v1"},"apis/apps/v1":{"serverRelativeURL":"/openapi/v3/apis/apps/v1"}}}`)
					return
				}
				if phase.archive != "" && strings.HasPrefix(r.URL.Path, "/openapi/v3/") {
					group, kinds := "", []string{"Pod"}
					if strings.Contains(r.URL.Path, "apps") {
						group, kinds = "apps", []string{"StatefulSet"}
					}
					paths := map[string]any{}
					for _, kind := range kinds {
						paths["/"+kind] = map[string]any{"patch": map[string]any{"x-kubernetes-group-version-kind": map[string]string{"group": group, "version": "v1", "kind": kind}, "parameters": []any{map[string]any{"name": "fieldValidation", "in": "query"}}}}
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"openapi": "3.0.0", "paths": paths})
					return
				}
				if phase.archive != "" && r.URL.Path == "/api/v1" {
					fmt.Fprint(w, `{"kind":"APIResourceList","apiVersion":"v1","groupVersion":"v1","resources":[{"name":"pods","kind":"Pod","namespaced":true,"verbs":["get","create","list"]},{"name":"persistentvolumeclaims","kind":"PersistentVolumeClaim","namespaced":true,"verbs":["get","create"]}]}`)
					return
				}
				if phase.archive != "" && r.URL.Path == "/apis" {
					fmt.Fprint(w, `{"kind":"APIGroupList","apiVersion":"v1","groups":[{"name":"batch","versions":[{"groupVersion":"batch/v1","version":"v1"}]},{"name":"apps","versions":[{"groupVersion":"apps/v1","version":"v1"}]}]}`)
					return
				}
				if phase.archive != "" && r.URL.Path == "/apis/apps/v1" {
					fmt.Fprint(w, `{"kind":"APIResourceList","apiVersion":"v1","groupVersion":"apps/v1","resources":[{"name":"statefulsets","kind":"StatefulSet","namespaced":true,"verbs":["get","create","list"]}]}`)
					return
				}
				if phase.archive != "" && (strings.HasPrefix(r.URL.Path, "/api/v1/namespaces/operations/pods") || strings.HasPrefix(r.URL.Path, "/apis/apps/v1/namespaces/operations/statefulsets")) {
					mu.Lock()
					defer mu.Unlock()
					if r.Method == http.MethodPost {
						raw, _ := io.ReadAll(r.Body)
						var obj map[string]any
						if err := json.Unmarshal(raw, &obj); err != nil {
							t.Error(err)
							w.WriteHeader(500)
							return
						}
						meta := obj["metadata"].(map[string]any)
						name := meta["name"].(string)
						meta["namespace"] = "operations"
						meta["uid"] = name + "-uid"
						if obj["kind"] == "Pod" {
							obj["status"] = map[string]any{"phase": "Running", "conditions": []any{map[string]any{"type": "Ready", "status": "True"}}}
						}
						if obj["kind"] == "StatefulSet" {
							archiveCreated = true
							meta["generation"] = 1
							status := map[string]any{"observedGeneration": 1, "replicas": 1, "updatedReplicas": 1, "readyReplicas": 0, "currentRevision": "one", "updateRevision": "one"}
							if phase.archive == "ready" {
								status["readyReplicas"] = 1
							}
							obj["status"] = status
						}
						data, _ := json.Marshal(obj)
						fixtureObjects[r.URL.Path+"/"+name] = data
						w.WriteHeader(201)
						_, _ = w.Write(data)
						return
					}
					if raw := fixtureObjects[r.URL.Path]; raw != nil {
						if strings.HasSuffix(r.URL.Path, "/mandatory") {
							mandatoryReady = true
						} else if strings.HasSuffix(r.URL.Path, "/openclaw-enterprise-audit-archive") {
							archiveChecked = true
						}
						_, _ = w.Write(raw)
						return
					}
					w.WriteHeader(404)
					fmt.Fprint(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","reason":"NotFound","code":404}`)
					return
				}
				if serveJobDiscovery(w, r.URL.Path) {
					return
				}
				if r.URL.Path == "/api/v1/namespaces/operations/secrets" && r.Method == "GET" {
					mu.Lock()
					defer mu.Unlock()
					items := releases
					if items == nil {
						items = []json.RawMessage{}
					}
					if len(items) > 0 && !json.Valid(items[0]) {
						t.Error("unexpected list after protobuf Secret write")
						items = []json.RawMessage{}
					}
					_ = json.NewEncoder(w).Encode(map[string]any{"apiVersion": "v1", "kind": "SecretList", "items": items})
					return
				}
				if r.Method == "GET" && strings.HasPrefix(r.URL.Path, "/api/v1/namespaces/operations/secrets/") {
					mu.Lock()
					defer mu.Unlock()
					if len(releases) == 0 {
						w.WriteHeader(404)
						return
					}
					w.Header().Set("Content-Type", releaseContentType)
					_, _ = w.Write(releases[0])
					return
				}
				if strings.HasPrefix(r.URL.Path, "/api/v1/namespaces/operations/secrets") && (r.Method == "POST" || r.Method == "PUT") {
					raw, err := io.ReadAll(r.Body)
					if err != nil {
						t.Error(err)
						w.WriteHeader(500)
						return
					}
					mu.Lock()
					releases = []json.RawMessage{raw}
					releaseContentType = r.Header.Get("Content-Type")
					if r.Method == http.MethodPost {
						creates++
					} else {
						updates++
					}
					mu.Unlock()
					if r.Method == http.MethodPost {
						var dispatch map[string]string
						if err := readInstallationRecord(receipt, "dispatch.json", &dispatch); err != nil || dispatch["outcome"] != "unknown" {
							t.Errorf("original dispatch marker before Helm create: %v, err=%v", dispatch, err)
						}
						if phase.completeJob {
							// Keep Helm running until the real kubectl observer captures
							// the original UID, rather than racing Helm's empty-chart exit.
							deadline := time.Now().Add(10 * time.Second)
							for {
								var job installationJobReceipt
								if err := readInstallationRecord(receipt, "job.json", &job); err == nil {
									break
								}
								if time.Now().After(deadline) || r.Context().Err() != nil {
									t.Error("observer did not capture the original Job")
									w.WriteHeader(http.StatusInternalServerError)
									return
								}
								time.Sleep(10 * time.Millisecond)
							}
						}
						// A failed response after storage makes the real Helm process
						// exit nonzero while retaining evidence of the initial dispatch.
						if phase.failHelm {
							w.WriteHeader(http.StatusInternalServerError)
							fmt.Fprint(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","reason":"InternalError","message":"release create response failed","code":500}`)
							return
						}
					}
					w.Header().Set("Content-Type", r.Header.Get("Content-Type"))
					if r.Method == http.MethodPost {
						w.WriteHeader(http.StatusCreated)
					}
					_, _ = w.Write(raw)
					return
				}
				if r.URL.Path == "/apis/batch/v1/namespaces/operations/jobs/demo-initialization" && r.Method == "GET" {
					if phase.completeJob {
						var intent installationIntent
						if err := readInstallationRecord(receipt, "intent.json", &intent); err != nil {
							t.Error(err)
							w.WriteHeader(http.StatusInternalServerError)
							return
						}
						// Match the actual persisted attempt and the supported chart's
						// install steps, labels, release, name and stable original UID.
						job := fmt.Sprintf(`{"apiVersion":"batch/v1","kind":"Job","metadata":{"name":"demo-initialization","namespace":"operations","uid":"original-job","labels":{"app.kubernetes.io/instance":"demo","app.kubernetes.io/name":"openclaw-enterprise","app.kubernetes.io/component":"initialization","app.kubernetes.io/managed-by":"Helm"},"annotations":{"helm.sh/hook":"pre-install,pre-upgrade","openclaw.dev/installation-attempt":%q}},"spec":{"template":{"spec":{"initContainers":[{"name":"migration","args":["scripts/migrate-production.ts","--expect-empty"]}],"containers":[{"name":"bootstrap","args":["scripts/bootstrap-installation.mjs","--require-fresh"]}]}}},"status":{"succeeded":1,"conditions":[{"type":"Complete","status":"True"}]}}`, intent.Attempt)
						fmt.Fprint(w, strings.Replace(job, `"initContainers":[`, `"initContainers":[`+check+`,`, 1))
						return
					}
					w.WriteHeader(http.StatusNotFound)
					fmt.Fprint(w, `{"apiVersion":"v1","kind":"Status","status":"Failure","reason":"NotFound","details":{"name":"demo-initialization","group":"batch","kind":"jobs"},"code":404}`)
					return
				}
				t.Errorf("unexpected Kubernetes request: %s %s", r.Method, r.URL.Path)
				w.WriteHeader(http.StatusNotFound)
			}))
			defer server.Close()
			config := installationDoctorKubeconfig(t, server.URL)
			chart := filepath.Join(root, "chart")
			const canary = "private-template-canary-7b1d"
			valuesData := []byte("{}\n")
			var refusal string
			if phase.templateFailure == "stock" {
				if err := os.CopyFS(chart, os.DirFS("../../deploy/helm/openclaw-enterprise")); err != nil {
					t.Fatal(err)
				}
				var err error
				valuesData, err = os.ReadFile("../../deploy/examples/production/values.yaml")
				if err != nil {
					t.Fatal(err)
				}
				// Invoke the stock suffix validation with a different Console host
				// in an isolated copy of the template values.
				refusal = fmt.Sprintf(`
{{- $context := merge (dict "Values" (deepCopy .Values)) . -}}
{{- $_ := set $context.Values.auth "baseUrl" %q -}}
{{- include "openclaw.validate" $context -}}`, "https://"+canary+".unrelated.invalid")
			} else {
				if err := os.Mkdir(chart, 0700); err != nil {
					t.Fatal(err)
				}
				// The empty chart isolates receipt and output handling from chart resources.
				if err := os.WriteFile(filepath.Join(chart, "Chart.yaml"), []byte("apiVersion: v2\nname: output-proof\nversion: 0.1.0\n"), 0600); err != nil {
					t.Fatal(err)
				}
				switch phase.templateFailure {
				case "canary":
					refusal = `{{ fail .Values.privateDiagnostic }}`
				case "overflow":
					// Excess diagnostics must be drained without changing Helm's failure
					// or treating a partial message as evidence for guidance.
					refusal = `{{ fail (repeat 200000 .Values.privateDiagnostic) }}`
				}
				if phase.archive != "" {
					templates := filepath.Join(chart, "templates")
					if err := os.MkdirAll(templates, 0700); err != nil {
						t.Fatal(err)
					}
					manifest := `apiVersion: v1
kind: Pod
metadata: {name: mandatory}
spec: {containers: [{name: api, image: fixture}]}
---
`
					// Exercise the shipped workload template with the real Helm waiter.
					// The loopback API models a StatefulSet with a pending or ready Pod.
					for _, file := range []string{"_helpers.tpl", "audit-archive.yaml"} {
						source, err := os.ReadFile(filepath.Join("../../deploy/helm/openclaw-enterprise/templates", file))
						if err != nil {
							t.Fatal(err)
						}
						if file == "_helpers.tpl" {
							if err := os.WriteFile(filepath.Join(templates, file), source, 0600); err != nil {
								t.Fatal(err)
							}
						} else {
							workload, _, found := strings.Cut(string(source), "\n---\n")
							if !found {
								t.Fatal("archive workload is missing")
							}
							manifest += workload + "\n{{- end }}\n"
						}
					}
					valuesData = []byte(fmt.Sprintf("auditArchive: {enabled: %t}\ncontrolPlane: {}\nimages: {controller: fixture}\nresources: {}\n", phase.archive != "disabled"))
					if err := os.WriteFile(filepath.Join(templates, "archive.yaml"), []byte(manifest), 0600); err != nil {
						t.Fatal(err)
					}
				}
				if refusal != "" {
					valuesData = []byte("privateDiagnostic: " + canary + "\n")
				}
			}
			if refusal != "" {
				templates := filepath.Join(chart, "templates")
				if err := os.MkdirAll(templates, 0700); err != nil {
					t.Fatal(err)
				}
				// Only live discovery from the fixture supplies the Job kind. Offline
				// preflight passes, then the real install encounters the refusal.
				template := `{{- if .Capabilities.APIVersions.Has "batch/v1/Job" -}}` + refusal + `{{- end -}}`
				if err := os.WriteFile(filepath.Join(templates, "refusal.yaml"), []byte(template), 0600); err != nil {
					t.Fatal(err)
				}
			}
			values := filepath.Join(root, "values.yaml")
			if err := os.WriteFile(values, valuesData, 0600); err != nil {
				t.Fatal(err)
			}
			var outputAttempt, stderr bytes.Buffer
			var output io.Writer = &outputAttempt
			failure := errors.New("synthetic output delivery failure")
			if phase.failNotice || phase.failResult {
				remaining := 0
				if phase.failResult {
					remaining = len(fmt.Sprintf("Installation intent persisted in %s. An interrupted dispatch remains unknown; do not repeat install.\n", receipt))
				}
				// Record the bytes before the failing writer so the dual-failure case
				// also proves that the command attempted to report the outcome.
				output = io.MultiWriter(&outputAttempt, &handoffFailingWriter{remaining: remaining, err: failure})
			}
			cmd := New(output, &stderr)
			args := []string{"installation", "install", "--bootstrap-credentials", "existing", "--kubeconfig", config, "--context", "read", "--kube-namespace", "operations", "--release", "demo", "--chart", chart, "--values", values, "--receipt", receipt}
			if phase.archive != "" {
				args = append(args, "--wait-timeout", "3s")
			}
			cmd.SetArgs(args)
			err := cmd.ExecuteContext(t.Context())
			if phase.pendingRelease {
				if err == nil || !strings.Contains(err.Error(), "Helm release is not confirmed unused") {
					t.Errorf("pending release: got %v, want unused-release refusal", err)
				}
				if _, err := os.Stat(receipt); !os.IsNotExist(err) {
					t.Errorf("pending release left a fresh receipt: %v", err)
				}
				mu.Lock()
				defer mu.Unlock()
				if creates != 0 || updates != 0 {
					t.Error("pending release check changed Helm storage")
				}
				return
			}
			mu.Lock()
			created, checked, ready := archiveCreated, archiveChecked, mandatoryReady
			mu.Unlock()
			if phase.archive != "" {
				enabled := phase.archive != "disabled"
				if created != enabled || checked != enabled || !ready {
					t.Errorf("archive=%s created=%v checked=%v mandatoryReady=%v", phase.archive, created, checked, ready)
				}
			}
			wantOutcome := "succeeded"
			switch {
			case phase.failHelm || phase.templateFailure != "" || phase.archive == "pending":
				wantOutcome = "failed"
				var status *ExitStatusError
				if !errors.As(err, &status) || status.Code != 1 {
					t.Errorf("error=%v, want Helm ExitStatusError with code 1", err)
				}
			case phase.failNotice || phase.failResult:
				if !errors.Is(err, failure) {
					t.Errorf("error=%v, want the exact output delivery failure", err)
				}
			default:
				if err != nil {
					t.Errorf("healthy install: err=%v stderr=%q", err, stderr.String())
				}
			}
			mu.Lock()
			createCount, updateCount := creates, updates
			mu.Unlock()
			if phase.failNotice {
				if createCount != 0 || updateCount != 0 {
					t.Errorf("Helm attempted release writes after intent output failed: creates=%d updates=%d", createCount, updateCount)
				}
				if _, err := os.Stat(filepath.Join(receipt, "dispatch.json")); !os.IsNotExist(err) {
					t.Errorf("failed intent output left dispatch evidence: %v", err)
				}
				if _, err := os.Stat(filepath.Join(receipt, "intent.json")); err != nil {
					t.Errorf("original persisted intent was lost: %v", err)
				}
			} else {
				wantCreates := 1
				if phase.templateFailure != "" {
					wantCreates = 0
				}
				if createCount != wantCreates || (phase.templateFailure != "" && updateCount != 0) {
					t.Errorf("Helm release writes: creates=%d updates=%d, want %d creates", createCount, updateCount, wantCreates)
				}
				var dispatch map[string]string
				if err := readInstallationRecord(receipt, "dispatch.json", &dispatch); err != nil || dispatch["outcome"] != "unknown" {
					t.Errorf("stored original dispatch marker: %v, err=%v", dispatch, err)
				}
				if outcome, err := readInstallationOutcome(receipt); err != nil || outcome != wantOutcome {
					t.Errorf("stored Helm outcome=%q err=%v, want %q", outcome, err, wantOutcome)
				}
				if !strings.Contains(outputAttempt.String(), "Helm outcome: "+wantOutcome+".") {
					t.Errorf("missing reported Helm outcome %q in %q", wantOutcome, outputAttempt.String())
				}
			}
			const nextStep = "After verifying the API and worker rollouts, follow “Authenticate to the production API” in docs/guides/deploy/production-installation.md to sign in and prepare your first Namespace."
			wantNextStep := phase.completeJob && !phase.failHelm
			if got := strings.Contains(outputAttempt.String(), nextStep); got != wantNextStep {
				t.Errorf("next-step guidance on stdout=%v, want %v: %q", got, wantNextStep, outputAttempt.String())
			}
			if strings.Contains(stderr.String(), nextStep) || (err != nil && strings.Contains(err.Error(), nextStep)) {
				t.Error("next-step guidance escaped to stderr or the returned error")
			}
			if phase.completeJob {
				for _, evidence := range []string{"Initialization Job (install hook): complete", `UID "original-job" matches the recorded UID`, "Use installation doctor or plan with --receipt"} {
					if !strings.Contains(outputAttempt.String(), evidence) {
						t.Errorf("missing original Job diagnostic %q in stdout", evidence)
					}
				}
			}
			text := outputAttempt.String() + stderr.String()
			if strings.Contains(text, canary) || (err != nil && strings.Contains(err.Error(), canary)) {
				t.Fatal("private template value escaped to output")
			}
			if phase.templateFailure == "" || phase.templateFailure == "overflow" {
				if strings.Contains(text, "helm template") {
					t.Fatal("unrelated outcome gained template guidance")
				}
				if phase.templateFailure == "" {
					return
				}
			}
			if phase.templateFailure != "overflow" {
				for _, guidance := range []string{"Helm reported a template validation failure", "helm template", "protected", "does not establish", "unknown"} {
					if !strings.Contains(text, guidance) {
						t.Errorf("missing guidance %q", guidance)
					}
				}
			}
			if phase.templateFailure == "stock" && !strings.Contains(text, "auth.baseUrl and agentNativeAdmin.domain must share a non-public DNS suffix") {
				t.Error("stock suffix refusal lacks actionable settings")
			}
			if phase.templateFailure == "canary" && strings.Contains(text, "auth.baseUrl") {
				t.Error("unrelated template refusal gained suffix guidance")
			}
			// Recovery reads must neither rewrite the receipt nor infer original Job
			// completion from Helm's diagnostic or the fixture's absent Job.
			entries, err := os.ReadDir(receipt)
			if err != nil {
				t.Fatal(err)
			}
			if len(entries) != 3 {
				t.Fatalf("unexpected receipt files: %d", len(entries))
			}
			before := make(map[string]string)
			for _, entry := range entries {
				raw, err := os.ReadFile(filepath.Join(receipt, entry.Name()))
				if err != nil {
					t.Fatal(err)
				}
				if bytes.Contains(raw, []byte(canary)) || bytes.Contains(raw, []byte("execution error")) {
					t.Fatal("raw diagnostic persisted")
				}
				before[entry.Name()] = string(raw)
			}
			for _, action := range []string{"doctor", "plan"} {
				out, errout, err := runHelp(t, "installation", action, "--receipt", receipt, "--kubeconfig", config, "--context", "read", "--kube-namespace", "operations", "--release", "demo")
				if err == nil || !strings.Contains(out, "Helm outcome: failed") || !strings.Contains(out, "original") || !strings.Contains(out, "unknown") || strings.Contains(out+errout, canary) {
					t.Fatalf("%s did not preserve failed Helm and unknown original Job", action)
				}
			}
			for name, original := range before {
				raw, err := os.ReadFile(filepath.Join(receipt, name))
				if err != nil || string(raw) != original {
					t.Fatal("recovery changed receipt")
				}
			}
			// A lost result still means unknown, even after a template refusal.
			if err := os.Remove(filepath.Join(receipt, "helm-result.json")); err != nil {
				t.Fatal(err)
			}
			out, _, err := runHelp(t, "installation", "plan", "--receipt", receipt, "--kubeconfig", config, "--context", "read", "--kube-namespace", "operations", "--release", "demo")
			if err == nil || !strings.Contains(out, "Helm outcome: unknown") {
				t.Fatal("missing result lost unknown outcome")
			}

		})
	}
}

// Seed the fixture with Helm's Secret storage format. The real Helm process
// must decode the release, include pending installs, and stop the CLI before dispatch.
func installationPendingRelease(t *testing.T) json.RawMessage {
	t.Helper()
	var compressed bytes.Buffer
	writer := gzip.NewWriter(&compressed)
	if _, err := io.WriteString(writer, `{"name":"demo","namespace":"operations","version":1,"info":{"status":"pending-install"},"chart":{"metadata":{"name":"output-proof","version":"0.1.0"}}}`); err != nil {
		t.Fatal(err)
	}
	if err := writer.Close(); err != nil {
		t.Fatal(err)
	}
	release := base64.StdEncoding.EncodeToString(compressed.Bytes())
	return json.RawMessage(fmt.Sprintf(`{
		"apiVersion":"v1","kind":"Secret","type":"helm.sh/release.v1",
		"metadata":{"name":"sh.helm.release.v1.demo.v1","namespace":"operations",
			"labels":{"owner":"helm","name":"demo","version":"1","status":"pending-install"}},
		"data":{"release":%q}
	}`, base64.StdEncoding.EncodeToString([]byte(release))))
}
