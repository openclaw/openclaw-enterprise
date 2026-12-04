package occdev

import (
	"bytes"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"math"
	"time"

	"go.yaml.in/yaml/v3"
)

const (
	maxYAMLBytes = 16 << 20 // 16 MiB
	maxYAMLDepth = 512
)

// YAMLToJSON reads a single YAML document from r and writes its deterministic
// JSON encoding followed by a newline to w. Empty, whitespace-only, or
// comment-only input produces "null\n". Inputs larger than 16 MiB, multiple
// documents, duplicate or non-string mapping keys, and non-finite floats are
// rejected.
func YAMLToJSON(r io.Reader, w io.Writer) error {
	data, err := io.ReadAll(io.LimitReader(r, maxYAMLBytes+1))
	if err != nil {
		return fmt.Errorf("read YAML input: %w", err)
	}
	if len(data) > maxYAMLBytes {
		return fmt.Errorf("YAML input exceeds maximum size of %d bytes", maxYAMLBytes)
	}
	if len(bytes.TrimSpace(data)) == 0 {
		_, writeErr := io.WriteString(w, "null\n")
		return writeErr
	}

	decoder := yaml.NewDecoder(bytes.NewReader(data))
	var document any
	if err := decoder.Decode(&document); err != nil {
		if errors.Is(err, io.EOF) {
			_, writeErr := io.WriteString(w, "null\n")
			return writeErr
		}
		return fmt.Errorf("decode YAML input: %w", err)
	}
	var trailing any
	if err := decoder.Decode(&trailing); !errors.Is(err, io.EOF) {
		if err == nil {
			return errors.New("YAML input must contain a single document")
		}
		return fmt.Errorf("decode trailing YAML document: %w", err)
	}

	normalized, err := normalizeYAMLValue(document, 0)
	if err != nil {
		return err
	}
	encoded, err := json.Marshal(normalized, json.Deterministic(true))
	if err != nil {
		return fmt.Errorf("encode JSON output: %w", err)
	}
	encoded = append(encoded, '\n')
	_, err = w.Write(encoded)
	return err
}

func normalizeYAMLValue(value any, depth int) (any, error) {
	if depth > maxYAMLDepth {
		return nil, fmt.Errorf("YAML nesting exceeds maximum depth of %d", maxYAMLDepth)
	}
	switch typed := value.(type) {
	case nil, bool, string, int, int64, uint64:
		return typed, nil
	case float64:
		if math.IsNaN(typed) || math.IsInf(typed, 0) {
			return nil, errors.New("YAML float value is not representable in JSON")
		}
		return typed, nil
	case time.Time:
		return typed.Format(time.RFC3339Nano), nil
	case []any:
		out := make([]any, len(typed))
		for index, item := range typed {
			normalized, err := normalizeYAMLValue(item, depth+1)
			if err != nil {
				return nil, err
			}
			out[index] = normalized
		}
		return out, nil
	case map[string]any:
		out := make(map[string]any, len(typed))
		for key, item := range typed {
			normalized, err := normalizeYAMLValue(item, depth+1)
			if err != nil {
				return nil, err
			}
			out[key] = normalized
		}
		return out, nil
	case map[any]any:
		out := make(map[string]any, len(typed))
		for rawKey, item := range typed {
			key, ok := rawKey.(string)
			if !ok {
				return nil, fmt.Errorf("YAML mapping key must be a string, got %T", rawKey)
			}
			normalized, err := normalizeYAMLValue(item, depth+1)
			if err != nil {
				return nil, err
			}
			out[key] = normalized
		}
		return out, nil
	default:
		return nil, fmt.Errorf("unsupported YAML value type %T", value)
	}
}
