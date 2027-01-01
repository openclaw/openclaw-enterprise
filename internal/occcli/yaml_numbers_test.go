package occcli

import (
	"strings"
	"testing"
)

func TestYAMLOutputPrintsWholeNumbersWithoutExponent(t *testing.T) {
	const id = "cfg_66666666-6666-4666-8666-666666666666"
	path := "GET /namespaces/" + testNamespaceID + "/configurations/" + id
	responses := map[string]string{
		path: `{"id":"` + id + `","values":{"models":[{"contextWindow":1048576,"maxTokens":1000000,"offset":-2500000,"temperature":0.5,"topK":0}]}}`,
	}
	out, _, err := runOCC(t, responses, "--namespace", testNamespaceID, "-o", "yaml", "configuration", "get", id)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"contextWindow: 1048576\n", "maxTokens: 1000000\n", "offset: -2500000\n", "temperature: 0.5\n", "topK: 0\n"} {
		if !strings.Contains(out, want) {
			t.Errorf("YAML output lacks %q:\n%s", want, out)
		}
	}
}
