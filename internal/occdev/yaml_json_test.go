package occdev

import (
	"bytes"
	"encoding/json/v2"
	"errors"
	"io"
	"strings"
	"testing"
	"time"
)

type errReader struct{ err error }

func (r errReader) Read([]byte) (int, error) { return 0, r.err }

type errWriter struct{ err error }

func (w errWriter) Write([]byte) (int, error) { return 0, w.err }

func TestYAMLToJSONEmptyAndNullInputs(t *testing.T) {
	for name, input := range map[string]string{
		"empty":              "",
		"spaces only":        "   \n  \r\n",
		"whitespace only":    "   \n\t\r\n  ",
		"comments only":      "# header comment\n  # second comment\n",
		"document start":     "---\n",
		"document start end": "---\n...\n",
		"explicit null":      "null\n",
		"tilde null":         "~\n",
	} {
		t.Run(name, func(t *testing.T) {
			var out bytes.Buffer
			if err := YAMLToJSON(strings.NewReader(input), &out); err != nil {
				t.Fatalf("YAMLToJSON(%q) returned unexpected error: %v", input, err)
			}
			if got := out.String(); got != "null\n" {
				t.Fatalf("YAMLToJSON(%q) = %q, want %q", input, got, "null\n")
			}
		})
	}
}

func TestYAMLToJSONScalarTypesAndCollections(t *testing.T) {
	input := strings.Join([]string{
		"bool_false: false",
		"bool_true: true",
		"date_only: 2026-01-02",
		"empty_list: []",
		"empty_map: {}",
		"float_val: 3.25",
		"html_chars: \"<tag>&value>\"",
		"int_neg: -9223372036854775808",
		"int_pos: 42",
		"null_val: null",
		"quoted_num_key:",
		"  \"1\": one",
		"string_val: hello",
		"timestamp_nano: 2026-01-02T03:04:05.123456789Z",
		"timestamp_offset: 2026-01-02T03:04:05+02:00",
		"uint64_max: 18446744073709551615",
		"yaml12_yes: yes",
		"...",
		"# trailing comment after document end",
		"",
	}, "\n")

	var out bytes.Buffer
	if err := YAMLToJSON(strings.NewReader(input), &out); err != nil {
		t.Fatalf("YAMLToJSON returned unexpected error: %v", err)
	}
	want := `{"bool_false":false,"bool_true":true,"date_only":"2026-01-02T00:00:00Z","empty_list":[],"empty_map":{},"float_val":3.25,"html_chars":"<tag>&value>","int_neg":-9223372036854775808,"int_pos":42,"null_val":null,"quoted_num_key":{"1":"one"},"string_val":"hello","timestamp_nano":"2026-01-02T03:04:05.123456789Z","timestamp_offset":"2026-01-02T03:04:05+02:00","uint64_max":18446744073709551615,"yaml12_yes":"yes"}` + "\n"
	if got := out.String(); got != want {
		t.Fatalf("YAMLToJSON output mismatch:\ngot:  %s\nwant: %s", got, want)
	}
}

func TestYAMLToJSONComposeAnchorsAndMergeKeys(t *testing.T) {
	input := `
x-common-env: &common-env
  NODE_ENV: development
  LOG_LEVEL: info
x-extra-env: &extra-env
  LOG_LEVEL: debug
  FEATURE: enabled
x-default-service: &default-service
  image: oce-application
  restart: unless-stopped
name: openclaw-enterprise-development
x-openclaw-bootstrap-password: openclaw-development-password
services:
  controller:
    <<: *default-service
    ports:
      - "127.0.0.1:3000:3000"
    environment:
      <<: [*common-env, *extra-env]
      OCC_PORT: 3000
  worker:
    <<: *default-service
    restart: on-failure
volumes:
  occ_postgres_data:
`
	var out bytes.Buffer
	if err := YAMLToJSON(strings.NewReader(input), &out); err != nil {
		t.Fatalf("YAMLToJSON failed on Compose YAML: %v", err)
	}
	var decoded struct {
		Name              string `json:"name"`
		BootstrapPassword string `json:"x-openclaw-bootstrap-password"`
		Services          map[string]struct {
			Image       string         `json:"image"`
			Restart     string         `json:"restart"`
			Ports       []string       `json:"ports"`
			Environment map[string]any `json:"environment"`
		} `json:"services"`
		Volumes map[string]any `json:"volumes"`
	}
	if err := json.Unmarshal(out.Bytes(), &decoded); err != nil {
		t.Fatalf("output is not valid JSON: %v\noutput: %s", err, out.String())
	}
	if decoded.Name != "openclaw-enterprise-development" {
		t.Fatalf("name = %q, want openclaw-enterprise-development", decoded.Name)
	}
	if decoded.BootstrapPassword != "openclaw-development-password" {
		t.Fatalf("bootstrap password = %q, want openclaw-development-password", decoded.BootstrapPassword)
	}
	controller := decoded.Services["controller"]
	if controller.Image != "oce-application" || controller.Restart != "unless-stopped" {
		t.Fatalf("unexpected controller merge result: %+v", controller)
	}
	if len(controller.Ports) != 1 || controller.Ports[0] != "127.0.0.1:3000:3000" {
		t.Fatalf("unexpected controller ports: %+v", controller.Ports)
	}
	if controller.Environment["NODE_ENV"] != "development" ||
		controller.Environment["LOG_LEVEL"] != "info" ||
		controller.Environment["FEATURE"] != "enabled" ||
		controller.Environment["OCC_PORT"] != float64(3000) {
		t.Fatalf("unexpected controller environment: %+v", controller.Environment)
	}
	worker := decoded.Services["worker"]
	if worker.Image != "oce-application" || worker.Restart != "on-failure" {
		t.Fatalf("unexpected worker override result: %+v", worker)
	}
	if val, ok := decoded.Volumes["occ_postgres_data"]; !ok || val != nil {
		t.Fatalf("unexpected volumes: %+v", decoded.Volumes)
	}
}

func TestYAMLToJSONAcceptsJSONInput(t *testing.T) {
	input := `{"name":"oce","services":{"controller":{"ports":["127.0.0.1:3000:3000"]}}}`
	var out bytes.Buffer
	if err := YAMLToJSON(strings.NewReader(input), &out); err != nil {
		t.Fatalf("YAMLToJSON failed on JSON input: %v", err)
	}
	if got := out.String(); got != input+"\n" {
		t.Fatalf("YAMLToJSON(JSON) = %q, want %q", got, input+"\n")
	}
}

func TestYAMLToJSONRejectsInvalidInputs(t *testing.T) {
	for name, tc := range map[string]struct {
		input string
		want  string
	}{
		"multiple documents": {
			input: "a: 1\n---\nb: 2\n",
			want:  "single document",
		},
		"two empty documents": {
			input: "---\n---\n",
			want:  "single document",
		},
		"trailing empty document": {
			input: "a: 1\n---\n",
			want:  "single document",
		},
		"trailing malformed document": {
			input: "a: 1\n---\n: [unclosed\n",
			want:  "trailing YAML document",
		},
		"integer map key": {
			input: "1: value\n",
			want:  "mapping key must be a string",
		},
		"mixed string and integer map keys": {
			input: "ok: true\n2: bad\n",
			want:  "mapping key must be a string",
		},
		"boolean map key": {
			input: "true: value\n",
			want:  "mapping key must be a string",
		},
		"null map key": {
			input: "null: value\n",
			want:  "mapping key must be a string",
		},
		"float map key": {
			input: "1.5: value\n",
			want:  "mapping key must be a string",
		},
		"timestamp map key": {
			input: "2026-01-02: value\n",
			want:  "mapping key must be a string",
		},
		"nested non-string map key": {
			input: "services:\n  - {42: bad}\n",
			want:  "mapping key must be a string",
		},
		"sequence map key": {
			input: "[1, 2]: value\n",
			want:  "decode YAML input",
		},
		"mapping map key": {
			input: "{a: 1}: value\n",
			want:  "decode YAML input",
		},
		"duplicate map key": {
			input: "a: 1\na: 2\n",
			want:  "already defined",
		},
		"NaN float": {
			input: "value: .nan\n",
			want:  "not representable in JSON",
		},
		"positive infinity float": {
			input: "value: .inf\n",
			want:  "not representable in JSON",
		},
		"negative infinity float": {
			input: "value: -.inf\n",
			want:  "not representable in JSON",
		},
		"malformed YAML": {
			input: "services:\n  controller: [unclosed\n",
			want:  "decode YAML input",
		},
		"self-referential alias cycle": {
			input: "a: &a [*a]\n",
			want:  "contains itself",
		},
		"excessive nesting depth": {
			input: strings.Repeat("[", maxYAMLDepth+2) + strings.Repeat("]", maxYAMLDepth+2) + "\n",
			want:  "maximum depth",
		},
		"invalid UTF-8 binary value": {
			input: "blob: !!binary /+8=\n",
			want:  "encode JSON output",
		},
	} {
		t.Run(name, func(t *testing.T) {
			var out bytes.Buffer
			err := YAMLToJSON(strings.NewReader(tc.input), &out)
			if err == nil {
				t.Fatalf("YAMLToJSON(%q) succeeded with %q, want error containing %q", tc.input, out.String(), tc.want)
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("YAMLToJSON(%q) error = %q, want substring %q", tc.input, err.Error(), tc.want)
			}
			if out.Len() != 0 {
				t.Fatalf("YAMLToJSON(%q) wrote partial output %q on error", tc.input, out.String())
			}
		})
	}
}

func TestYAMLToJSONSizeLimit(t *testing.T) {
	prefix := "k: \""
	suffix := "\"\n"
	exact := prefix + strings.Repeat("a", maxYAMLBytes-len(prefix)-len(suffix)) + suffix
	if len(exact) != maxYAMLBytes {
		t.Fatalf("test input length = %d, want %d", len(exact), maxYAMLBytes)
	}
	if err := YAMLToJSON(strings.NewReader(exact), io.Discard); err != nil {
		t.Fatalf("YAMLToJSON rejected exact %d-byte limit: %v", maxYAMLBytes, err)
	}

	oversize := strings.Repeat(" ", maxYAMLBytes+1)
	var out bytes.Buffer
	err := YAMLToJSON(strings.NewReader(oversize), &out)
	if err == nil || !strings.Contains(err.Error(), "exceeds maximum size") {
		t.Fatalf("YAMLToJSON oversize error = %v, want maximum size error", err)
	}
	if out.Len() != 0 {
		t.Fatalf("YAMLToJSON wrote partial output on oversize input")
	}
}

func TestYAMLToJSONNormalizesMapAnyAnyAndRejectsUnsupportedTypes(t *testing.T) {
	normalized, err := normalizeYAMLValue(map[any]any{
		"ts":   time.Date(2026, 5, 6, 7, 8, 9, 0, time.UTC),
		"i64":  int64(-7),
		"u64":  uint64(9),
		"list": []any{nil, true, "x"},
	}, 0)
	if err != nil {
		t.Fatalf("normalizeYAMLValue returned unexpected error: %v", err)
	}
	encoded, err := json.Marshal(normalized, json.Deterministic(true))
	if err != nil {
		t.Fatalf("json.Marshal failed: %v", err)
	}
	want := `{"i64":-7,"list":[null,true,"x"],"ts":"2026-05-06T07:08:09Z","u64":9}`
	if string(encoded) != want {
		t.Fatalf("encoded = %s, want %s", encoded, want)
	}

	if _, err := normalizeYAMLValue(struct{}{}, 0); err == nil || !strings.Contains(err.Error(), "unsupported YAML value type") {
		t.Fatalf("expected unsupported type error, got %v", err)
	}
}

func TestYAMLToJSONPropagatesIOErrors(t *testing.T) {
	sentinel := errors.New("boom")
	if err := YAMLToJSON(errReader{err: sentinel}, io.Discard); !errors.Is(err, sentinel) {
		t.Fatalf("expected wrapped read error %v, got %v", sentinel, err)
	}
	if err := YAMLToJSON(strings.NewReader("a: 1\n"), errWriter{err: sentinel}); !errors.Is(err, sentinel) {
		t.Fatalf("expected write error %v, got %v", sentinel, err)
	}
	if err := YAMLToJSON(strings.NewReader(""), errWriter{err: sentinel}); !errors.Is(err, sentinel) {
		t.Fatalf("expected empty-input write error %v, got %v", sentinel, err)
	}
}
