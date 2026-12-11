package occdev

import (
	"encoding/json/v2"
	"os"
	"strings"
	"testing"
)

func TestDecodeRuntimeSourceIdentity(t *testing.T) {
	data, err := os.ReadFile("../../deploy/runtime/openclaw-source.json")
	if err != nil {
		t.Fatal(err)
	}
	actual, err := decodeRuntimeSourceIdentity(data)
	if err != nil || len(actual.RequiredMCPPolicy) == 0 {
		t.Fatalf("current source identity: %v", err)
	}
	var source map[string]any
	if err := json.Unmarshal(data, &source); err != nil {
		t.Fatal(err)
	}
	policy, ok := source["requiredMcpPolicy"].(map[string]any)
	if !ok || len(policy) != 5 {
		t.Fatal("expected the complete current policy identity")
	}
	check := func(t *testing.T, value map[string]any, accept bool) {
		t.Helper()
		body, err := json.Marshal(value)
		if err != nil {
			t.Fatal(err)
		}
		got, err := decodeRuntimeSourceIdentity(body)
		if accept {
			if err != nil || got.Commit != actual.Commit || got.SourceArchiveSHA256 != actual.SourceArchiveSHA256 || got.BuildTimestamp != actual.BuildTimestamp {
				t.Fatalf("source build arguments changed: %#v, %v", got, err)
			}
		} else if err == nil || !strings.Contains(err.Error(), "openclaw-source.json") {
			t.Fatalf("invalid source accepted: %s, %v", body, err)
		}
	}
	clone := func(input map[string]any) map[string]any {
		out := make(map[string]any, len(input))
		for key, value := range input {
			out[key] = value
		}
		return out
	}
	legacy := clone(source)
	delete(legacy, "requiredMcpPolicy")
	check(t, legacy, true)
	check(t, source, true)
	for key := range policy {
		for _, invalid := range []any{nil, "stale", 3, strings.ToUpper(policy[key].(string))} {
			t.Run(key+"-invalid", func(t *testing.T) {
				changed := clone(policy)
				changed[key] = invalid
				value := clone(source)
				value["requiredMcpPolicy"] = changed
				check(t, value, false)
			})
		}
		changed := clone(policy)
		delete(changed, key)
		value := clone(source)
		value["requiredMcpPolicy"] = changed
		check(t, value, false)
	}
	for _, invalid := range []any{nil, false, "", []any{}, map[string]any{}, map[string]any{"extra": true}} {
		value := clone(source)
		value["requiredMcpPolicy"] = invalid
		check(t, value, false)
	}
	withUnknown := clone(policy)
	withUnknown["extra"] = true
	value := clone(source)
	value["requiredMcpPolicy"] = withUnknown
	check(t, value, false)
	value = clone(source)
	value["extra"] = true
	check(t, value, false)
}
