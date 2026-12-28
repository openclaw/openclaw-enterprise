package occcli

import (
	"archive/tar"
	"context"
	"encoding/json/v2"
	"errors"
	"io"
	"path"
	"slices"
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

// These are archived POSIX names, never filesystem paths on the operator's host.
func canonicalConfigPath(s string) bool {
	return path.IsAbs(s) && path.Clean(s) == s && s != "/" && len(s) < 4096 && !strings.Contains(s, "\\") && strings.IndexFunc(s, unicode.IsControl) < 0
}

func withinConfigDir(dir, s string) bool {
	return strings.HasPrefix(s, strings.TrimSuffix(dir, "/")+"/")
}

// Validate all asset declarations before using any as an include owner. A
// noncanonical source or an archivePath alias could otherwise hide an overlap.
func (m importManifest) unambiguousAssets() bool {
	roots := make([]string, 0, len(m.Assets))
	for _, a := range m.Assets {
		if !canonicalConfigPath(a.Source) || a.Archive != m.payload(a.Source) {
			return false
		}
		roots = append(roots, strings.ToLower(a.Source)+"/")
	}
	slices.Sort(roots)
	for i := 1; i < len(roots); i++ {
		if strings.HasPrefix(roots[i], roots[i-1]) {
			return false
		}
	}
	return true
}

// The source home is not available. Compare the producer's display spelling
// against the one actual owning asset; never resolve the spelling locally.
func configCoverMatches(owner, display string) bool {
	if display == owner {
		return true
	}
	for _, prefix := range []string{"~", "$OPENCLAW_HOME"} {
		if display == prefix {
			return true
		}
		if suffix, ok := strings.CutPrefix(display, prefix+"/"); ok && suffix != "" && strings.HasSuffix(owner, "/"+suffix) {
			return true
		}
	}
	return false
}

func (m importManifest) declaredWorkspace(source string) bool {
	if !m.Options.IncludeWorkspace {
		return false
	}
	found := false
	for _, ws := range m.Paths.Workspaces {
		if configPathsOverlap(strings.ToLower(path.Clean(ws)), strings.ToLower(source)) {
			if ws != source || found {
				return false
			}
			found = true
		}
	}
	if found {
		return true
	}
	return m.uniqueCanonicalWorkspace(source)
}

// Stock keeps the configured workspace spelling, but canonicalizes both its
// role row and the Agent root. Those rows, not a reconstructed alias map,
// must establish the same sole main directory. Called after unambiguousAssets.
func (m importManifest) uniqueCanonicalWorkspace(source string) bool {
	if len(m.Paths.Workspaces) != 1 || len(m.Paths.Agents) != 1 || m.Paths.Agents[0].ID != "main" || m.Paths.Agents[0].Source != source {
		return false
	}
	spelling := m.Paths.Workspaces[0]
	if !canonicalConfigPath(spelling) {
		return false
	}
	lex := strings.ToLower(spelling)
	collides := func(declared string) bool {
		return declared != "" && configPathsOverlap(lex, strings.ToLower(path.Clean(declared)))
	}
	if collides(m.Paths.State) || collides(m.Paths.OAuth) || collides(m.Paths.Config) || collides(m.Paths.Source) {
		return false
	}
	rows := 0
	stateAsset := false
	for _, a := range m.Assets {
		if collides(a.Source) {
			return false
		}
		if a.Kind == "state" && a.Source == m.Paths.State {
			stateAsset = true
		}
		if a.Kind == "workspace" {
			if a.Source != source {
				return false
			}
			rows++
		}
	}
	for _, s := range m.Skipped {
		if collides(s.Source) {
			return false
		}
		if s.Kind == "workspace" {
			if s.Source != source || s.Reason != "covered" || !stateAsset || !withinConfigDir(m.Paths.State, source) || !configCoverMatches(m.Paths.State, s.CoveredBy) {
				return false
			}
			rows++
		}
	}
	return rows == 1
}

// Directory declarations corroborate an asset or a covered directory row;
// neither can declare any of its contents to be configuration.
func (m importManifest) configDirectory(kind, source string) bool {
	same := func(other string) bool { return strings.EqualFold(path.Clean(other), source) }
	if same(m.Paths.State) || same(m.Paths.OAuth) {
		return false
	}
	switch kind {
	case "workspace":
		// Stock sorts workspace before agent, then deduplicates canonical paths.
		// Accept that winning role only for the exact sole main root. An agent
		// asset cannot win the reverse tie (checked below).
		for _, a := range m.Paths.Agents {
			if same(a.Source) && (len(m.Paths.Agents) != 1 || a.ID != "main" || a.Source != source) {
				return false
			}
		}
		return m.declaredWorkspace(source)
	case "agent":
		if len(m.Paths.Agents) != 1 || m.Paths.Agents[0].ID != "main" || m.Paths.Agents[0].Source != source {
			return false
		}
		for _, ws := range m.Paths.Workspaces {
			if same(ws) {
				return false
			}
		}
		return true
	}
	return false
}

// unambiguousAssets established disjoint canonical payloads. An implicit
// primary needs the state owner; every fragment needs an explicit config row.
func (m importManifest) configCover(source, display string) bool {
	for _, a := range m.Assets {
		if !withinConfigDir(a.Source, source) {
			continue
		}
		if a.Kind == "state" && a.Source == m.Paths.State {
			return display == "" || configCoverMatches(a.Source, display)
		}
		return display != "" && m.configDirectory(a.Kind, a.Source) && configCoverMatches(a.Source, display)
	}
	return false
}

func configPathsOverlap(a, b string) bool {
	return a == b || withinConfigDir(a, b) || withinConfigDir(b, a)
}

func (m importManifest) configMembers(root string) (map[string]string, error) {
	// The manifest cannot resolve lexical aliases for references next to a symlinked root.
	if !canonicalConfigPath(root) || m.Root == "." || m.Root == ".." || (m.Paths.Source != "" && m.Paths.Config != root) || !m.unambiguousAssets() {
		return nil, errConfigProvenance
	}
	members := make(map[string]string)
	add := func(source string) error {
		// A directory role must never reclassify the declared credential tree.
		if m.Paths.OAuth != "" {
			cred, file := strings.ToLower(path.Clean(m.Paths.OAuth)), strings.ToLower(source)
			if file == cred || withinConfigDir(cred, file) {
				return errConfigProvenance
			}
		}
		member := m.payload(source)
		if !canonicalConfigPath(source) || !withinConfigDir(path.Dir(root), source) {
			return errConfigProvenance
		}
		if len(members) >= maxGatewayConfigFiles {
			return errConfigGraphLimit
		}
		key := strings.ToLower(member)
		for existing := range members {
			if configPathsOverlap(key, existing) {
				return errConfigProvenance
			}
		}
		members[key] = source
		return nil
	}
	for _, a := range m.Assets {
		if a.Kind != "config" {
			continue
		}
		if err := add(a.Source); err != nil {
			return nil, err
		}
	}
	skipped := make(map[string]bool)
	for _, s := range m.Skipped {
		key := strings.ToLower(s.Source)
		if !canonicalConfigPath(s.Source) || skipped[key] {
			return nil, errConfigProvenance
		}
		skipped[key] = true
		if s.Kind != "config" {
			continue
		}
		if s.Reason != "covered" || s.CoveredBy == "" || !m.configCover(s.Source, s.CoveredBy) {
			return nil, errConfigProvenance
		}
		if err := add(s.Source); err != nil {
			return nil, err
		}
	}
	// Stock full backups need not list the primary config separately from state.
	if members[strings.ToLower(m.payload(root))] != root {
		if !m.configCover(root, "") {
			return nil, errConfigProvenance
		}
		if err := add(root); err != nil {
			return nil, err
		}
	}
	// A corroborated directory strictly between the owning asset and the
	// declared file is not a competing payload. Disjoint assets guarantee
	// that the directory and its descendant have the same physical owner.
	for _, s := range m.Skipped {
		if s.Kind == "config" {
			continue
		}
		key := strings.ToLower(m.payload(s.Source))
		for selected, source := range members {
			if !configPathsOverlap(key, selected) {
				continue
			}
			if s.Reason == "covered" && s.CoveredBy != "" && withinConfigDir(s.Source, source) &&
				m.configDirectory(s.Kind, s.Source) && m.configCover(s.Source, s.CoveredBy) {
				continue
			}
			return nil, errConfigProvenance
		}
	}
	return members, nil
}

func readArchivedIncludes(ctx context.Context, staged string, m importManifest, root string, data []byte) (map[string]any, error) {
	members, err := m.configMembers(root)
	if err != nil {
		return nil, err
	}
	files := map[string][]byte{root: data}
	total := int64(len(data))
	// One extra bounded traversal for the entire declared graph, never one per include.
	err = scanGatewayMembers(ctx, staged, func(h *tar.Header, r io.Reader) error {
		// Never resolve an alias. Look it up only so a colliding member is refused.
		name := strings.TrimLeft(path.Clean(strings.ReplaceAll(h.Name, "\\", "/")), "/")
		source := members[strings.ToLower(name)]
		if source == "" {
			return nil
		}
		if h.Name != m.payload(source) || h.Typeflag != tar.TypeReg || h.Linkname != "" {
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
