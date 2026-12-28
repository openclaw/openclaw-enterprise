package occcli

import (
	"archive/tar"
	"context"
	"encoding/json/v2"
	"errors"
	"io"
	"path"
	"strings"
	"unicode"
)

const (
	maxGatewayConfigBytes  = 1 << 20
	maxGatewayGraphBytes   = 4 << 20
	maxGatewayConfigFiles  = 64 // includes the root
	maxGatewayIncludeDepth = 10 // stock OpenClaw
	maxGatewayGraphVisits  = 256
)

var (
	errConfigProvenance = errors.New("settings preview requires uniquely declared regular configuration files in the verified archive; consolidate the configuration and capture again")
	errConfigReference  = errors.New("unsupported archived configuration include; use relative JSON references inside the configuration directory")
	errConfigGraphLimit = errors.New("archived configuration exceeds settings preview limits; consolidate the configuration and capture again")
)

type gatewayConfigAsset struct {
	Kind   string `json:"kind"`
	Source string `json:"sourcePath"`
	Member string `json:"archivePath"`
}
type gatewayArchiveHeader struct {
	Root  string `json:"archiveRoot"`
	Paths struct {
		Config string `json:"configPath"`
		Source string `json:"configSourcePath"`
		State  string `json:"stateDir"`
	} `json:"paths"`
	Options struct {
		OnlyConfig *bool `json:"onlyConfig"`
	} `json:"options"`
}

type gatewayConfigManifest struct {
	gatewayArchiveHeader
	Assets  []gatewayConfigAsset `json:"assets"`
	Skipped []struct {
		Kind      string `json:"kind"`
		Source    string `json:"sourcePath"`
		Reason    string `json:"reason"`
		CoveredBy string `json:"coveredBy"`
	} `json:"skipped"`
}

// These are archived POSIX names, never filesystem paths on the operator's host.
func canonicalConfigPath(s string) bool {
	return path.IsAbs(s) && path.Clean(s) == s && s != "/" && len(s) < 4096 && !strings.Contains(s, "\\") && strings.IndexFunc(s, unicode.IsControl) < 0
}

func withinConfigDir(dir, s string) bool {
	return strings.HasPrefix(s, strings.TrimSuffix(dir, "/")+"/")
}

// For a fragment covered by a directory, that directory must be its only
// possible owner. Neither overlapping assets nor a display path locate a file.
func (m gatewayConfigManifest) soleOwner(source string) (gatewayConfigAsset, bool) {
	var owner gatewayConfigAsset
	found := false
	for _, a := range m.Assets {
		if a.Source == source || withinConfigDir(a.Source, source) {
			if found {
				return gatewayConfigAsset{}, false
			}
			found, owner = true, a
		}
	}
	return owner, found
}

func (m gatewayConfigManifest) stateCovers(source, display string) bool {
	a, ok := m.soleOwner(source)
	if !ok || a.Kind != "state" || !canonicalConfigPath(a.Source) || a.Source != m.Paths.State || a.Member != m.member(a.Source) || source == a.Source {
		return false
	}
	// Stock shortens coveredBy relative to the source home; never expand it here.
	if display == "" || display == a.Source {
		return true
	}
	for _, prefix := range []string{"~", "$OPENCLAW_HOME"} {
		if display == prefix {
			return true
		}
		if suffix, ok := strings.CutPrefix(display, prefix+"/"); ok && suffix != "" && strings.HasSuffix(a.Source, "/"+suffix) {
			return true
		}
	}
	return false
}

func (m gatewayConfigManifest) member(source string) string {
	return m.Root + "/payload/posix" + source
}

func (m gatewayConfigManifest) configMembers(root string) (map[string]string, error) {
	// The manifest cannot resolve lexical aliases for references next to a symlinked root.
	if !canonicalConfigPath(root) || m.Root == "." || m.Root == ".." || (m.Paths.Source != "" && m.Paths.Config != root) {
		return nil, errConfigProvenance
	}
	members := make(map[string]string)
	add := func(source string) error {
		member := m.member(source)
		if !canonicalConfigPath(source) || !withinConfigDir(path.Dir(root), source) || members[member] != "" {
			return errConfigProvenance
		}
		if len(members) >= maxGatewayConfigFiles {
			return errConfigGraphLimit
		}
		members[member] = source
		return nil
	}
	for _, a := range m.Assets {
		if a.Kind != "config" {
			continue
		}
		if _, unique := m.soleOwner(a.Source); !unique || a.Member != m.member(a.Source) {
			return nil, errConfigProvenance
		}
		if err := add(a.Source); err != nil {
			return nil, err
		}
	}
	for _, s := range m.Skipped {
		if s.Kind != "config" {
			continue
		}
		if s.Reason != "covered" || s.CoveredBy == "" || !m.stateCovers(s.Source, s.CoveredBy) {
			return nil, errConfigProvenance
		}
		if err := add(s.Source); err != nil {
			return nil, err
		}
	}
	// Stock full backups need not list the primary config separately from state.
	if members[m.member(root)] == "" {
		if !m.stateCovers(root, "") {
			return nil, errConfigProvenance
		}
		if err := add(root); err != nil {
			return nil, err
		}
	}
	return members, nil
}

func readArchivedIncludes(ctx context.Context, staged string, m gatewayConfigManifest, root string, data []byte) (map[string]any, error) {
	members, err := m.configMembers(root)
	if err != nil {
		return nil, err
	}
	files := map[string][]byte{root: data}
	total := int64(len(data))
	// One extra bounded traversal for the entire declared graph, never one per include.
	err = scanGatewayMembers(ctx, staged, func(h *tar.Header, r io.Reader) error {
		name := path.Clean(h.Name)
		source := members[name]
		if source == "" {
			return nil
		}
		if h.Name != name || h.Typeflag != tar.TypeReg {
			return errConfigProvenance
		}
		// The primary read already checked exact-name uniqueness.
		if source == root {
			return nil
		}
		if _, seen := files[source]; seen {
			return errConfigProvenance
		}
		total += h.Size
		if h.Size > maxGatewayConfigBytes || total > maxGatewayGraphBytes {
			return errConfigGraphLimit
		}
		b, err := io.ReadAll(r)
		if err != nil {
			return errConfigProvenance
		}
		files[source] = b
		return nil
	})
	if err != nil {
		return nil, err
	}
	if len(files) != len(members) {
		return nil, errConfigProvenance
	}
	return resolveArchivedConfig(ctx, files, root)
}

type configResolver struct {
	ctx           context.Context
	dir           string
	files         map[string][]byte
	active        map[string]bool
	bytes, visits int
}

func resolveArchivedConfig(ctx context.Context, files map[string][]byte, root string) (map[string]any, error) {
	r := configResolver{ctx: ctx, dir: path.Dir(root), files: files, active: map[string]bool{}}
	value, err := r.file(root, 0, 0)
	if err != nil {
		return nil, err
	}
	obj, ok := value.(map[string]any)
	if !ok {
		return nil, errors.New("settings preview requires the resolved configuration to be a JSON object")
	}
	encoded, err := json.Marshal(obj)
	if err != nil || len(encoded) > maxGatewayGraphBytes {
		return nil, errConfigGraphLimit
	}
	return obj, nil
}

func (r *configResolver) file(source string, depth, nesting int) (any, error) {
	if err := r.ctx.Err(); err != nil {
		return nil, err
	}
	if r.active[source] {
		return nil, errors.New("archived configuration includes form a cycle")
	}
	b, ok := r.files[source]
	if !ok {
		return nil, errConfigProvenance
	}
	r.visits++
	r.bytes += len(b) // charge every expansion, including repeated references
	if depth > maxGatewayIncludeDepth || r.visits > maxGatewayGraphVisits || r.bytes > maxGatewayGraphBytes {
		return nil, errConfigGraphLimit
	}
	var v any
	if json.Unmarshal(b, &v) != nil {
		return nil, errors.New("settings preview requires strict JSON in every archived configuration file")
	}
	r.active[source] = true
	defer delete(r.active, source)
	return r.walk(v, source, depth, nesting)
}

func (r *configResolver) walk(v any, source string, depth, nesting int) (any, error) {
	if err := r.ctx.Err(); err != nil {
		return nil, err
	}
	if nesting > 128 {
		return nil, errConfigGraphLimit
	}
	switch obj := v.(type) {
	case []any:
		for i, child := range obj {
			val, err := r.walk(child, source, depth, nesting+1)
			if err != nil {
				return nil, err
			}
			obj[i] = val
		}
	case map[string]any:
		directive, includes := obj["$include"]
		delete(obj, "$include")
		for key, child := range obj {
			switch key {
			case "__proto__", "prototype", "constructor":
				return nil, errors.New("archived configuration contains an unsupported object key")
			}
			val, err := r.walk(child, source, depth, nesting+1)
			if err != nil {
				return nil, err
			}
			obj[key] = val
		}
		if !includes {
			return obj, nil
		}
		refs, multiple := directive.([]any)
		if !multiple {
			refs = []any{directive}
		}
		var merged any = map[string]any{}
		for _, ref := range refs {
			s, ok := ref.(string)
			if !ok || s == "" || len(s) >= 4096 || path.IsAbs(s) || strings.HasPrefix(s, "~") || strings.ContainsAny(s, "\\:$") || strings.IndexFunc(s, unicode.IsControl) >= 0 {
				return nil, errConfigReference
			}
			target := path.Join(path.Dir(source), s)
			if !canonicalConfigPath(target) || !withinConfigDir(r.dir, target) {
				return nil, errConfigReference
			}
			val, err := r.file(target, depth+1, nesting)
			if err != nil {
				return nil, err
			}
			if multiple {
				merged = mergeArchivedConfig(merged, val)
			} else {
				merged = val
			}
		}
		if len(obj) == 0 {
			return merged, nil
		}
		if _, ok := merged.(map[string]any); !ok {
			return nil, errors.New("archived configuration siblings require an included object")
		}
		return mergeArchivedConfig(merged, obj), nil
	}
	return v, nil
}

// Each expansion owns its decoded tree. Later objects override recursively;
// arrays concatenate in source order both for include lists and sibling keys.
func mergeArchivedConfig(base, override any) any {
	if b, ok := base.(map[string]any); ok {
		if o, ok := override.(map[string]any); ok {
			for k, v := range o {
				b[k] = mergeArchivedConfig(b[k], v)
			}
			return b
		}
	}
	if b, ok := base.([]any); ok {
		if o, ok := override.([]any); ok {
			return append(b, o...)
		}
	}
	return override
}
