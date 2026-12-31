package occcli

import (
	"archive/tar"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json/v2"
	"errors"
	"fmt"
	"io"
	"maps"
	"math"
	"path"
	"regexp"
	"slices"
	"strings"
	"unicode"
	"unicode/utf8"

	"golang.org/x/text/cases"
)

type workspaceManifest struct {
	gatewayArchiveOwnership
	Paths struct {
		gatewayCoveredPaths
		SharedDatabase string `json:"sharedDatabaseSourcePath"`
	} `json:"paths"`
	Schema    int    `json:"schemaVersion"`
	Platform  string `json:"platform"`
	Snapshots []struct {
		Role   string `json:"role"`
		Agent  string `json:"agentId"`
		Source string `json:"sourcePath"`
	} `json:"sqliteSnapshots"`
}

var errWorkspaceConfig = errors.New("workspace review requires one JSON configuration object without includes; consolidate the configuration before capture")
var errWorkspaceTerminator = errors.New("workspace review requires the backup to end at the tar terminator")
var errWorkspaceLayout = errors.New("workspace review requires one default main Agent, its default POSIX workspace inside the state directory, and an unambiguous full backup")
var errWorkspacePath = errors.New("workspace review refuses unsupported, duplicate or conflicting archive paths and entry types")

// The shared scanner bounds the whole archive. Workspace review also limits
// its path index and selected content.
const (
	maxArchivePathBytes   = 1024
	maxReviewNameBytes    = 4 << 20
	maxWorkspaceEntries   = 1_024
	maxWorkspaceBytes     = 16 << 20
	maxWorkspaceFileBytes = 1 << 20
	// Keep the four bootstrap candidates within packages/contracts/src/workspace-setup.ts.
	maxBootstrapBytes = 16 << 10
)

type reviewEntry struct {
	name string
	dir  bool
	size int64
}

type reviewArchiveIndex struct {
	entries          map[string]reviewEntry
	nameBytes        int
	protected        bool
	needsMemberScope bool
}

func nonASCIIPath(name string) bool {
	return strings.IndexFunc(name, func(r rune) bool { return r >= utf8.RuneSelf }) >= 0
}

func (index *reviewArchiveIndex) add(h *tar.Header) error {
	dir := h.Typeflag == tar.TypeDir
	if (!dir && h.Typeflag != tar.TypeReg) || h.Linkname != "" || (dir && h.Size != 0) {
		return errWorkspacePath
	}
	for key := range h.PAXRecords {
		switch key {
		case "path", "size", "mtime", "atime", "ctime", "uid", "gid", "uname", "gname":
		default:
			return errWorkspacePath
		}
	}
	name := h.Name
	if dir {
		name = strings.TrimSuffix(name, "/")
	}
	long := len(name) > maxArchivePathBytes
	nonASCII := nonASCIIPath(name)
	if len(index.entries) >= maxGatewayArchiveEntries || len(name) > maxReviewNameBytes-index.nameBytes ||
		(long && (!index.protected || (!dir && !nonASCII))) {
		return errors.New("backup exceeds workspace review entry or path limits")
	}
	if name == "." || name == "" || path.IsAbs(name) || path.Clean(name) != name || strings.Count(name, "/") > 31 {
		return errWorkspacePath
	}
	// Keep the portable component and byte limits, including for omitted members.
	for part := range strings.SplitSeq(name, "/") {
		if part == ".." || len(part) > 255 || strings.HasSuffix(part, ".") || strings.HasSuffix(part, " ") {
			return errWorkspacePath
		}
		for _, c := range part {
			if c < 0x20 || c == 0x7f || c == '\\' || c == ':' {
				return errWorkspacePath
			}
		}
	}
	if nonASCII && !index.protected {
		return errWorkspacePath
	}
	if nonASCII || long {
		// The manifest supplies the workspace prefix for the relative path limit.
		index.needsMemberScope = true
	}
	key := strings.ToLower(name)
	if _, exists := index.entries[key]; exists {
		return errWorkspacePath
	}
	index.entries[key] = reviewEntry{name, dir, h.Size}
	index.nameBytes += len(name)
	return nil
}

// The default workspace must own every non-ASCII member. Manifest declarations
// only narrow the index here; opening or transferring bytes still needs stock
// verification of the same staged archive.
func (index *reviewArchiveIndex) checkMemberScope(manifestName string, data []byte) error {
	var m workspaceManifest
	if json.Unmarshal(data, &m) != nil || m.Root+"/manifest.json" != manifestName {
		return errWorkspaceLayout
	}
	if err := index.checkLayout(m, true); err != nil {
		return err
	}
	root := m.payload(m.Paths.Workspaces[0]) + "/"
	if nonASCIIPath(root) {
		return errWorkspacePath
	}
	// The original lower-case index and exact directory checks still apply.
	// Also reject full Unicode case aliases across regular files and directories.
	fold := cases.Fold()
	seen := make(map[string]bool, len(index.entries))
	longParents := make(map[string]bool)
	var longASCIIDirs []string
	for _, e := range index.entries {
		key := fold.String(e.name)
		if seen[key] {
			return errWorkspacePath
		}
		seen[key] = true
		nonASCII := nonASCIIPath(e.name)
		if !nonASCII && len(e.name) <= maxArchivePathBytes {
			continue
		}
		rel, owned := strings.CutPrefix(e.name, root)
		if !owned || !validImportReviewPath(rel) {
			return errWorkspacePath
		}
		if !nonASCII {
			longASCIIDirs = append(longASCIIDirs, e.name) // add refused long ASCII files.
			continue
		}
		// An ASCII directory above the byte limit is needed only if it leads
		// to a Unicode omission. Record shared ancestors once, in any tar order.
		for parent := path.Dir(e.name); len(parent) > maxArchivePathBytes && !longParents[parent]; parent = path.Dir(parent) {
			longParents[parent] = true
		}
	}
	for _, dir := range longASCIIDirs {
		if !longParents[dir] {
			return errWorkspacePath
		}
	}
	// Configuration fragments are not omitted workspace data.
	for _, row := range m.Skipped {
		if row.Kind == "config" && nonASCIIPath(row.Source) {
			return errWorkspacePath
		}
	}
	return nil
}

// The pinned producer includes the default state asset and records its workspace
// as skipped(reason=covered). coveredBy is a display label, not an archive path.
// All import modes require the verified snapshot to exclude PostgreSQL captures.
func (index *reviewArchiveIndex) checkLayout(m workspaceManifest, allowConfigRows bool) error {
	state := m.Paths.State
	workspace, agent := state+"/workspace", state+"/agents/main/agent"
	if m.Schema != 1 || (m.Platform != "linux" && m.Platform != "darwin") || !m.Options.IncludeWorkspace ||
		!path.IsAbs(state) || path.Clean(state) != state || path.Base(state) != ".openclaw" ||
		m.Paths.Config != state+"/openclaw.json" || m.Paths.Source != m.Paths.Config ||
		(m.Paths.SharedDatabase != "" && m.Paths.SharedDatabase != state+"/state/openclaw.sqlite") ||
		m.Paths.OAuth != state+"/credentials" || !slices.Equal(m.Paths.Workspaces, []string{workspace}) ||
		len(m.Paths.Agents) != 1 || m.Paths.Agents[0].ID != "main" || m.Paths.Agents[0].Source != agent ||
		len(m.Assets) != 1 || m.Assets[0].Kind != "state" || m.Assets[0].Source != state || m.Assets[0].Archive != m.payload(state) {
		return errWorkspaceLayout
	}
	for _, snapshot := range m.Snapshots {
		if (snapshot.Role != "global" && snapshot.Role != "agent") ||
			(snapshot.Role == "global" && snapshot.Source != state+"/state/openclaw.sqlite") ||
			(snapshot.Role == "agent" && (snapshot.Agent != "main" || snapshot.Source != agent+"/openclaw-agent.sqlite")) {
			return errWorkspaceLayout
		}
	}
	covered := false
	seen := make(map[string]bool)
	for _, s := range m.Skipped {
		key := strings.ToLower(s.Source)
		if seen[key] || path.Clean(s.Source) != s.Source || !strings.HasPrefix(s.Source, state+"/") {
			return errWorkspaceLayout
		}
		seen[key] = true
		if (s.Kind == "workspace" || s.Kind == "agent") && !slices.Contains([]string{state, "~/.openclaw", "$OPENCLAW_HOME/.openclaw"}, s.CoveredBy) {
			return errWorkspaceLayout
		}
		switch s.Kind {
		case "workspace":
			if s.Source != workspace || s.Reason != "covered" {
				return errWorkspaceLayout
			}
			covered = true
		case "agent":
			if s.Source != agent || s.Reason != "covered" {
				return errWorkspaceLayout
			}
		case "config":
			// Transfer preflight does not interpret includes. Activation must
			// corroborate these rows with readArchivedIncludes; offline review refuses.
			if !allowConfigRows {
				return errWorkspaceLayout
			}
		case "state", "credentials":
			return errWorkspaceLayout
		default:
			if s.Source == workspace || strings.HasPrefix(s.Source, workspace+"/") {
				return errWorkspaceLayout
			}
		}
	}
	if !covered {
		return errWorkspaceLayout
	}
	return index.checkTree(m, m.payload(workspace))
}

func (index *reviewArchiveIndex) checkTree(m workspaceManifest, workspace string) error {
	state := m.payload(m.Paths.State)
	isDir := func(name string) bool {
		e := index.entries[strings.ToLower(name)]
		return e.name == name && e.dir
	}
	if !isDir(state) || !isDir(workspace) {
		return errWorkspaceLayout
	}
	for _, e := range index.entries {
		if e.name == m.Root+"/manifest.json" || e.name == state {
			continue
		}
		relative, ok := strings.CutPrefix(e.name, state+"/")
		if !ok || !isDir(path.Dir(e.name)) {
			return errWorkspacePath
		}
		lower := strings.ToLower(relative)
		if strings.HasPrefix(lower, "workspace-") || (strings.HasPrefix(lower, "agents/") && relative != "agents/main" && !strings.HasPrefix(relative, "agents/main/")) {
			return errWorkspaceLayout
		}
	}
	return nil
}

// Offline review inventories the entire workspace, including omissions. Upload
// and local activation check the tree without reviewing every workspace file.
func (index *reviewArchiveIndex) checkOfflineWorkspaceBudget(workspace string) error {
	count := 0
	var size int64
	for _, e := range index.entries {
		if !strings.HasPrefix(e.name, workspace+"/") {
			continue
		}
		// Directories count toward the tree limit regardless of their suffix.
		// Only the regular file pass determines document eligibility.
		count++
		if count > maxWorkspaceEntries || e.size > maxWorkspaceFileBytes || e.size > maxWorkspaceBytes-size {
			return errors.New("workspace exceeds 1024 entries, 1 MiB per file or 16 MiB in total")
		}
		size += e.size
	}
	return nil
}

func workspaceObject(m map[string]any, key string) (map[string]any, bool) {
	value, exists := m[key]
	if !exists {
		return nil, true
	}
	object, ok := value.(map[string]any)
	return object, ok
}

func onlyWorkspaceKeys(m map[string]any, allowed ...string) bool {
	for key := range m {
		if !slices.Contains(allowed, key) {
			return false
		}
	}
	return true
}

// Inspect archived JSON only. Do not apply environment substitutions, profiles,
// plugins or legacy roster migrations.
func checkWorkspaceConfig(config map[string]any, m workspaceManifest) error {
	// Unrelated settings (for example, logging and channel options) do
	// not change ownership. Reject legacy layout declarations instead.
	for _, key := range []string{"agent", "workspace", "workspaceDir", "agentDir"} {
		if _, exists := config[key]; exists {
			return errWorkspaceLayout
		}
	}
	environment, ok := workspaceObject(config, "env")
	if !ok {
		return errWorkspaceLayout
	}
	shell, ok := workspaceObject(environment, "shellEnv")
	if !ok {
		return errWorkspaceLayout
	}
	if shell != nil {
		if shell["enabled"] != false || !onlyWorkspaceKeys(shell, "enabled", "timeoutMs") {
			return errWorkspaceLayout
		}
		if raw, exists := shell["timeoutMs"]; exists {
			// Stock accepts nonnegative JavaScript safe integers. Never use this timeout.
			n, ok := raw.(float64)
			if !ok || n < 0 || n > 1<<53-1 || math.Trunc(n) != n {
				return errWorkspaceLayout
			}
		}
	}
	vars, ok := workspaceObject(environment, "vars")
	if !ok {
		return errWorkspaceLayout
	}
	allowedVariable := func(name string, value any) bool {
		if _, ok := value.(string); !ok {
			return false
		}
		// Stock trims variable names with JavaScript String.trim before applying them.
		name = strings.ToUpper(strings.TrimFunc(name, func(r rune) bool {
			return r == '\uFEFF' || (r != '\u0085' && unicode.IsSpace(r))
		}))
		return !strings.HasPrefix(name, "OPENCLAW_") && !strings.HasPrefix(name, "CLAWDBOT_") && !slices.Contains([]string{"HOME", "USERPROFILE", "PREFIX", "ANDROID_DATA"}, name)
	}
	for name, value := range vars {
		if !allowedVariable(name, value) {
			return errWorkspaceLayout
		}
	}
	// Stock can migrate flat strings for discovery while archiving the authored
	// config. Inspect both spellings, even when one would shadow the other.
	for name, value := range environment {
		if name != "shellEnv" && name != "vars" && !allowedVariable(name, value) {
			return errWorkspaceLayout
		}
	}
	agents, ok := workspaceObject(config, "agents")
	if !ok || !onlyWorkspaceKeys(agents, "defaults", "entries", "ownership") {
		return errWorkspaceLayout
	}
	defaults, ok := workspaceObject(agents, "defaults")
	if !ok {
		return errWorkspaceLayout
	}
	main, ok := gatewayMainEntry(agents)
	// Stock supplies main for absent or empty entries, but not for JSON null.
	if entries, present := agents["entries"]; !ok || (present && entries == nil) {
		return errWorkspaceLayout
	}
	if ownership, exists := agents["ownership"]; exists && (ownership != "explicit" || main == nil) {
		return errWorkspaceLayout
	}
	if declared, exists := main["agentDir"]; exists && declared != m.Paths.Agents[0].Source && declared != "~/.openclaw/agents/main/agent" {
		return errWorkspaceLayout
	}
	if _, exists := defaults["agentDir"]; exists {
		return errWorkspaceLayout
	}
	for _, settings := range []map[string]any{defaults, main} {
		if w, exists := settings["workspace"]; exists && w != m.Paths.Workspaces[0] && w != "~/.openclaw/workspace" {
			return errWorkspaceLayout
		}
		system, ok := workspaceObject(settings, "systemAgent")
		if !ok || (system != nil && (system["agentId"] != "main" || !onlyWorkspaceKeys(system, "agentId"))) {
			return errWorkspaceLayout
		}
	}
	return nil
}

type workspaceCandidate struct {
	source, destination, disposition string
	limit                            int64
}

// Only list document metadata in the operator's private report. A file suffix
// never grants consent to place a file or activate instructions.
var documentPart = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9 _-]*$`)

func classifyWorkspaceFile(name string) (workspaceCandidate, bool) {
	switch name {
	case "AGENTS.md", "SOUL.md", "IDENTITY.md", "USER.md":
		return workspaceCandidate{name, "", "bootstrap-omitted", maxBootstrapBytes}, true
	}
	dir, rel, ok := strings.Cut(name, "/")
	ext := path.Ext(rel)
	stemPath := strings.TrimSuffix(rel, ext)
	if !ok || (dir != "docs" && dir != "memory") ||
		!slices.Contains([]string{".md", ".txt"}, strings.ToLower(ext)) || len(path.Base(stemPath)) > 96 {
		return workspaceCandidate{}, false
	}
	// Do not offer nested startup files, Skills, hooks or hidden directories
	// as inert documents. Names do not establish sensitivity.
	for part := range strings.SplitSeq(stemPath, "/") {
		if !documentPart.MatchString(part) || strings.TrimSpace(part) != part {
			return workspaceCandidate{}, false
		}
		switch strings.ToLower(part) {
		case "agents", "claude", "gemini", "soul", "identity", "user", "bootstrap", "boot", "heartbeat", "tools", "memory", "skill", "skills", "hooks", "plugins", "extensions", "node_modules":
			return workspaceCandidate{}, false
		}
	}
	return workspaceCandidate{name, "imported/" + rel, "document-not-selected", maxWorkspaceFileBytes}, true
}

// Element names follow the existing tag grammar. HTML attribute names end at
// delimiters, not at punctuation used by templates or custom attributes.
const (
	reviewMarkupName = `[\pL_:][\pL\pM\pN_.:-]*`
	reviewAttrName   = `[^\s/"'=<>\x00]+`
	reviewAttrValue  = `(?:"[^"]*"|'[^']*'|[^\s"'=<>\x60]+)`
	reviewURILink    = `<[a-zA-Z][a-zA-Z0-9+.-]*:[^\s<>]*>`
	reviewEmailLink  = `<[^\s<>]+@[^\s<>]+>`
)

var (
	reviewOtherMarkup = regexp.MustCompile(`<[!?]|</` + reviewMarkupName + `\s*>|` + reviewURILink + `|` + reviewEmailLink)
	reviewTagStart    = regexp.MustCompile(`^` + reviewMarkupName)
	reviewTagEnd      = regexp.MustCompile(`^\s*/?>`)
	reviewAttribute   = regexp.MustCompile(`^\s+` + reviewAttrName + `(?:\s*=\s*` + reviewAttrValue + `)?`)
	// Punctuation can join parts of a name. End at its last word character
	// so trailing prose stays available to the surrounding grammar.
	reviewMiddleName = regexp.MustCompile(`^[\pL\pM\pN_.:-]*[\pL\pM\pN_]`)
	reviewBoundName  = regexp.MustCompile(`^[\pL\pN_](?:[\pL\pM\pN_.:-]*[\pL\pM\pN_])?`)
)

// Classify the whole name-shaped token before reading a decimal. A word
// such as 1east or 2nd-limit is a name. A token made of numeric notation,
// or a signed exponent after a numeric prefix, must parse as a number.
func reviewOperandSize(data []byte, name *regexp.Regexp) int {
	if len(data) == 0 {
		return 0
	}
	spelling := name.Find(data)
	if (data[0] < '0' || data[0] > '9') && data[0] != '.' {
		return len(spelling)
	}
nameScan:
	for i, c := range spelling {
		switch {
		case c >= '0' && c <= '9', c == '.', c == 'e', c == 'E', c == '_':
		case c == '-' && i > 0 && (spelling[i-1] == 'e' || spelling[i-1] == 'E'):
			break nameScan
		default:
			return len(spelling)
		}
	}

	return reviewNumberSize(data)
}

func reviewNumberSize(data []byte) int {
	digit := func(i int) bool { return i < len(data) && data[i] >= '0' && data[i] <= '9' }
	i := 0
	digits := func() bool {
		start := i
		for digit(i) {
			i++
			if i < len(data) && data[i] == '_' && digit(i+1) {
				i++
			}
		}
		return i > start
	}
	integer := digits()
	if i < len(data) && data[i] == '.' {
		i++
		if !digits() && !integer {
			return 0
		}
	} else if !integer {
		return 0
	}
	if i < len(data) && (data[i] == 'e' || data[i] == 'E') {
		i++
		if i < len(data) && (data[i] == '+' || data[i] == '-') {
			i++
		}
		if !digits() {
			return 0
		}
	}
	// Only an adjacent word character, or a dot that continues numeric
	// notation, belongs to this numeric token. Never scan across punctuation
	// into the next word. The caller still requires any open group to close.
	if i < len(data) {
		next, _ := utf8.DecodeRune(data[i:])
		if unicode.IsLetter(next) || unicode.IsMark(next) || unicode.IsNumber(next) || next == '_' ||
			(next == '.' && i+1 < len(data) && (digit(i+1) || data[i+1] == '_')) {
			return 0
		}
	}
	return i
}

func reviewOperator(c rune) bool {
	return c != '<' && (unicode.Is(unicode.Sm, c) || strings.ContainsRune("!%&*/?^-|", c))
}

// A mark at a detached prose boundary is literal text, not an arithmetic
// operand. Inspect only its first same-line span; a failed match consumes
// nothing. Parentheses inside the span cannot close the surrounding note.
func reviewMarkedSpanSize(data []byte) int {
	stars := len(data) - len(bytes.TrimLeft(data, "*"))
	if stars == 0 || stars == len(data) {
		return 0
	}
	first, _ := utf8.DecodeRune(data[stars:])
	if unicode.IsSpace(first) {
		return 0
	}
	hasText := false
	linkDepth := 0
	fieldStart := stars
	var prev rune
	for i := stars; i < len(data); {
		c, size := utf8.DecodeRune(data[i:])
		switch c {
		case '<', '\r', '\n', '\f', '\u2028', '\u2029':
			return 0
		case '(':
			// Keep expression groups on the arithmetic path. A Markdown
			// link destination belongs to its preceding bracketed label.
			if linkDepth == 0 && prev != ']' {
				return 0
			}
			linkDepth++
		case ')':
			if linkDepth == 0 {
				return 0
			}
			linkDepth--
		case '*':
			rest := bytes.TrimLeft(data[i:], "*")
			end := len(data) - len(rest)
			if !hasText || linkDepth != 0 || unicode.IsSpace(prev) || end-i != stars {
				return 0
			}
			// A separated operator still needs an operand; ! and ? alone can end prose.
			if fieldStart > stars {
				field := data[fieldStart:i]
				if len(bytes.TrimLeftFunc(field, reviewOperator)) == 0 && len(bytes.Trim(field, "!?")) != 0 {
					return 0
				}
			}
			return end
		default:
			hasText = hasText || unicode.IsLetter(c) || unicode.IsNumber(c)
		}
		if unicode.IsSpace(c) {
			fieldStart = i + size
		}
		prev = c
		i += size
	}
	return 0
}

// Decide whether the closing stars end text or continue a product. For
// example, "Check *2*." ends at punctuation, while "scale *2* rate +"
// still needs an operand. A later marked span is not an infix operator.
func reviewMarkedTextSize(data []byte) int {
	for at := 0; ; {
		n := reviewMarkedSpanSize(data[at:])
		if n == 0 {
			return 0
		}
		end := at + n
		rest := data[end:]
		after := bytes.TrimLeft(rest, " \t")
		next, _ := utf8.DecodeRune(after)
		fraction := next == '.' && len(after) > 1 && after[1] >= '0' && after[1] <= '9'
		if next == '(' || next >= '0' && next <= '9' || fraction || bytes.HasPrefix(after, []byte("!=")) {
			return 0
		}
		if len(after) == len(rest) {
			if len(rest) == 0 || unicode.IsSpace(next) || next != '_' && unicode.IsPunct(next) &&
				(!reviewOperator(next) || next == '!' || next == '?') {
				return end
			}
			return 0
		}
		// A named factor followed by another operator or call stays arithmetic.
		if size := reviewOperandSize(after, reviewBoundName); size != 0 {
			after = bytes.TrimLeft(after[size:], " \t")
			next, _ = utf8.DecodeRune(after)
		}
		if next == '*' {
			at = len(data) - len(after)
			continue
		}
		if next == '(' || bytes.HasPrefix(after, []byte("!=")) || reviewOperator(next) && next != '!' && next != '?' {
			return 0
		}
		return end
	}
}

// Once a token cannot continue the expression, require text in the list
// item or balanced note. Start at that token, never at an earlier offset.
func reviewDetachedText(data []byte, depth int, hasText bool) bool {
	for len(data) != 0 {
		c, size := utf8.DecodeRune(data)
		data = data[size:]
		switch {
		case c == '<', depth == 0 && (c == '\r' || c == '\n'):
			return false
		case depth > 0 && c == '(':
			depth++
		case depth > 0 && c == ')':
			depth--
			if depth == 0 {
				return hasText
			}
		case unicode.IsLetter(c) || unicode.IsNumber(c):
			if depth == 0 {
				return true
			}
			hasText = true
		}
	}
	return false
}

type reviewExpressionMode bool

const (
	reviewPairedTail reviewExpressionMode = false
	reviewWholeBound reviewExpressionMode = true
)

func reviewIndentColumn(data []byte, column int) int {
	for _, c := range data {
		switch c {
		case ' ':
			column++
		case '\t':
			column += 4 - column%4
		default:
			return column
		}
	}
	return column
}

func reviewBorrowedItemSize(data []byte, column int) int {
	if tag := bytes.IndexByte(data, '<'); tag >= 0 {
		data = data[:tag+1]
	}
	afterBlank := false
	for start := 0; start < len(data); {
		end := len(data)
		if n := bytes.IndexAny(data[start:], "\r\n"); n >= 0 {
			end = start + n
		}
		if start != 0 {
			line := data[start:end]
			body := bytes.TrimLeft(line, " \t")
			if len(body) != 0 && reviewIndentColumn(line, 0) < column &&
				(afterBlank || body[0] == '>' || reviewTableBlock.Match(body) ||
					reviewTableBullet.Match(body) || reviewOrderedItem.Match(body)) {
				return start
			}
			afterBlank = len(body) == 0
		}
		start = end + 1
		if start < len(data) && data[end] == '\r' && data[start] == '\n' {
			start++
		}
	}
	return len(data)
}

// Read just the tokens that distinguish a paired comparison from a start
// tag. The cursor moves forward, never past another '<'. Parentheses need
// only a depth counter, not a recursive expression parser.
func reviewExpression(data []byte, mode reviewExpressionMode, nextBlockColumn int) bool {
	const space = " \t\n\f\r"
	// Keep the gap after each token: spaces can separate a note, while a
	// Markdown list starts on a new line. Failed matches leave it untouched.
	var gap []byte
	itemColumn, lineColumn := 0, -1
	advance := func(size int) {
		rest := data[size:]
		data = bytes.TrimLeft(rest, space)
		gap = rest[:len(rest)-len(data)]
		lineColumn = -1
		if last := bytes.LastIndexAny(gap, "\r\n"); last >= 0 {
			lineColumn = reviewIndentColumn(gap[last+1:], 0)
		}
	}
	advance(0)
	take := func(token string) bool {
		if !bytes.HasPrefix(data, []byte(token)) {
			return false
		}
		advance(len(token))
		return true
	}
	term := func(name *regexp.Regexp) bool {
		if lineColumn >= 0 && reviewOrderedItem.Match(data) {
			return false
		}
		size := reviewOperandSize(data, name)
		if size == 0 {
			return false
		}
		advance(size)
		return true
	}
	wholeBound := func() bool { return mode == reviewWholeBound || itemColumn != 0 }
	// Only leading groups on the left can wrap the entire comparison.
	// Groups opened in a call or after an infix operator must close on that side.
	wrappers := 0
	readSide := func(name *regexp.Regexp, left bool) bool {
		depth := 0
		first := true
		// A spaced note or new list item is ambiguous only after a complete
		// top-level bound. Keep a name on the expression path until ordinary
		// text or a delimited span distinguishes prose. Bare numbers, groups,
		// and arithmetic continuations do not get that fallback.
		possibleProse := false
		readSign := func() bool {
			if len(data) == 0 || data[0] != '+' && data[0] != '-' {
				return true
			}
			markerColumn := lineColumn
			advance(1)
			possibleProse = false
			if !left && mode == reviewPairedTail && itemColumn == 0 && markerColumn >= 0 && len(gap) != 0 {
				padding := reviewIndentColumn(gap, markerColumn+1) - markerColumn - 1
				if padding < 1 || padding > 4 {
					padding = 1
				}
				itemColumn = markerColumn + 1 + padding
				if lineColumn >= 0 && lineColumn < itemColumn {
					return false
				}
				if end := reviewBorrowedItemSize(data, itemColumn); end < len(data) {
					data = data[:end]
					nextBlockColumn = -1
				}
			}
			return true
		}
	operand:
		for {
			if !readSign() {
				return false
			}
			for take("(") {
				possibleProse = false
				if left && first {
					wrappers++
				} else {
					depth++
				}
				if !readSign() {
					return false
				}
			}
			if len(data) != 0 && (data[0] == '.' || data[0] >= '0' && data[0] <= '9') {
				possibleProse = false
			}
			if !term(name) {
				// A failed numeric token or missing argument is never prose.
				c, _ := utf8.DecodeRune(data)
				if possibleProse && c == '*' {
					n := reviewMarkedTextSize(data)
					return n > 0 && (depth == 0 || reviewDetachedText(data[n:], depth, true))
				}
				return possibleProse && c != ',' && c != ')' &&
					(depth == 0 || !reviewOperator(c)) && reviewDetachedText(data, depth, false)
			}
			first = false
			for {
				grouped := depth > 0 || wrappers > 0
				spaced := len(gap) != 0
				horizontal := spaced && !bytes.ContainsAny(gap, "\r\n\f")
				if possibleProse {
					// A separator can follow the word, as in "Review, *95%*".
					mark := data
					separated := horizontal
					if len(data) != 0 && strings.ContainsRune(",!?", rune(data[0])) {
						mark = bytes.TrimLeft(data[1:], " \t")
						separated = !bytes.ContainsAny(gap, "\r\n\f") && len(mark) < len(data)-1
					}
					if separated {
						if n := reviewMarkedTextSize(mark); n != 0 {
							return depth == 0 || reviewDetachedText(mark[n:], depth, true)
						}
					}
				}
				switch {
				case grouped && take(")"):
					if depth > 0 {
						depth--
						if depth == 0 {
							possibleProse = false
						}
					} else {
						wrappers--
					}
				case left && take(">>"):
					continue operand
				case left && len(data) > 0 && data[0] == '>':
					return depth == 0
				case take("("): // Argument list after a complete term.
					possibleProse = !wholeBound() && !left && horizontal && (!grouped || possibleProse)
					if !take(")") {
						depth++
						continue operand
					}
					possibleProse = false
				case grouped && take(","):
					possibleProse = false
					continue operand
				default:
					// A question or exclamation can end a sentence after a
					// complete bound. Inside a group it is not prose.
					if !left && !grouped && len(data) > 0 && (data[0] == '?' || data[0] == '!') &&
						!bytes.HasPrefix(data, []byte("!=")) {
						return true
					}
					// On the left, reserve the comparator and tag attribute
					// delimiters. Neither side can scan across a new '<'.
					tail := bytes.TrimLeftFunc(data, func(c rune) bool {
						return !(left && strings.ContainsRune(">=!?", c)) && reviewOperator(c)
					})
					size := len(data) - len(tail)
					if size == 0 {
						return (!left && !grouped) || (possibleProse && reviewDetachedText(data, depth, false))
					}
					// At the start of a line a standalone bullet can introduce
					// text instead of an operand. Keep numeric and grouped starts
					// on the expression path, including malformed ones.
					bullet := !left && !grouped && size == 1 && strings.ContainsRune("-+*", rune(data[0])) &&
						bytes.ContainsAny(gap, "\r\n")
					advance(size)
					possibleProse = !wholeBound() && bullet && len(gap) != 0 && !bytes.ContainsAny(gap, "\r\n\f")
					continue operand
				}
			}
		}
	}
	if mode == reviewPairedTail && !((take("&&") || take("||")) &&
		readSide(reviewMiddleName, true) && (take(">=") || take(">"))) {
		return false
	}
	return readSide(reviewBoundName, false) && (!wholeBound() || len(data) == 0) &&
		(itemColumn == 0 || nextBlockColumn < itemColumn)
}

type reviewSpan struct{ start, end, nextBlockColumn int }

var (
	reviewTableBlock   = regexp.MustCompile(`^(?:#{1,6}(?:[ \t]|$)|\x60{3}|~{3}|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$)`)
	reviewSetext       = regexp.MustCompile(`^(?:-+|=+)$`)
	reviewOrderedItem  = regexp.MustCompile(`^[0-9]{1,9}[.)](?:[ \t\r\n]|$)`)
	reviewProseWord    = regexp.MustCompile(`^[\pL_](?:[\pL\pM\pN_.:-]*[\pL\pM\pN_])?`)
	reviewTableBullet  = regexp.MustCompile(`^[-+*](?:[ \t]|$)`)
	reviewTableDivider = regexp.MustCompile("^:?-+:?$")
	reviewBeforeOr     = regexp.MustCompile("<" + reviewMarkupName + "[ \\t]*$")
)

type reviewItemText uint8

const (
	reviewExpressionItem reviewItemText = iota
	reviewWordItem
	reviewCaptionItem
)

func reviewListText(text []byte) reviewItemText {
	if !reviewTableBullet.Match(text) {
		return reviewExpressionItem
	}
	body := bytes.TrimLeft(text[1:], " \t")
	spacedWord := func(rest []byte) bool {
		word := bytes.TrimLeft(rest, " \t")
		c, _ := utf8.DecodeRune(word)
		return len(word) < len(rest) && (unicode.IsLetter(c) || c == '_')
	}
	if word := reviewProseWord.Find(body); word != nil {
		if spacedWord(body[len(word):]) {
			return reviewWordItem
		}
		return reviewExpressionItem
	}
	if len(body) != 0 && (body[0] == '+' || body[0] == '-') {
		body = body[1:]
	}
	size := reviewNumberSize(body)
	if size == 0 {
		return reviewExpressionItem
	}
	rest := body[size:]
	percent := bytes.HasPrefix(rest, []byte("%"))
	if percent {
		rest = rest[1:]
	}
	if reviewCaptionText(rest, percent, false) {
		return reviewCaptionItem
	}
	return reviewExpressionItem
}

func reviewCaptionText(text []byte, barePercent, afterLineBreak bool) bool {
	hasProse := false
	for len(text) != 0 {
		tail := bytes.TrimLeft(text, " \t.,;:!?–—")
		if len(tail) == len(text) && !afterLineBreak {
			return false
		}
		afterLineBreak = false
		if len(tail) == 0 {
			break
		}
		barePercent = false
		if c, _ := utf8.DecodeRune(tail); unicode.IsNumber(c) {
			n := reviewOperandSize(tail, reviewBoundName)
			if n == 0 {
				return false
			}
			text = bytes.TrimPrefix(tail[n:], []byte("%"))
			continue
		}
		n := reviewCaptionAtom(tail)
		if n == 0 {
			return false
		}
		hasProse = true
		text = tail[n:]
	}
	return barePercent || hasProse
}

func reviewCaptionAtom(text []byte) int {
	open, width := utf8.DecodeRune(text)
	if unicode.IsLetter(open) {
		return len(reviewProseWord.Find(text))
	}
	if open == '[' {
		n := reviewDelimitedEnd(text, '[', ']')
		if n < 3 || n >= len(text) || bytes.ContainsRune(text[:n], '<') ||
			bytes.IndexFunc(text[1:n-1], unicode.IsLetter) < 0 {
			return 0
		}
		if text[n] == '[' {
			end := reviewDelimitedEnd(text[n:], '[', ']')
			if end > 0 && !bytes.ContainsRune(text[n:n+end], '<') {
				return n + end
			}
			return 0
		}
		if text[n] != '(' {
			return 0
		}
		depth := 1
		for i := n + 1; i < len(text); i++ {
			switch {
			case reviewEscapedPunctuation(text[i:]):
				i++
			case text[i] == '<' || text[i] <= ' ' || text[i] == 127:
				return 0
			case text[i] == '(':
				depth++
			case text[i] == ')':
				depth--
				if depth == 0 {
					return i + 1
				}
			}
		}
		return 0
	}
	close := open
	switch open {
	case '*', '_', 0x60, '"', '\'':
	case '“':
		close = '”'
	case '‘':
		close = '’'
	default:
		return 0
	}
	repeated := open == '*' || open == '_' || open == 0x60
	begin := width
	if repeated {
		for begin < len(text) && text[begin] == byte(open) {
			begin++
		}
		if open != 0x60 && begin > 3 {
			return 0
		}
	}
	if begin == len(text) || (open != 0x60 && (text[begin] == ' ' || text[begin] == '\t')) {
		return 0
	}
	named := false
	for i := begin; i < len(text); {
		if open != 0x60 && reviewEscapedPunctuation(text[i:]) {
			i += 2
			continue
		}
		c, size := utf8.DecodeRune(text[i:])
		if c == '<' {
			return 0
		}
		if c == close {
			end := i + size
			if repeated {
				for end < len(text) && text[end] == byte(close) {
					end++
				}
				if end-i != begin {
					if open != 0x60 {
						return 0
					}
					i = end
					continue
				}
			}
			if !named || (open != 0x60 && (text[i-1] == ' ' || text[i-1] == '\t')) {
				return 0
			}
			return end
		}
		named = named || unicode.IsLetter(c)
		i += size
	}
	return 0
}

func reviewEscapedPunctuation(text []byte) bool {
	if len(text) < 2 || text[0] != '\\' {
		return false
	}
	c := text[1]
	return c >= '!' && c <= '/' || c >= ':' && c <= '@' ||
		c >= '[' && c <= 0x60 || c >= '{' && c <= '~'
}

func reviewDelimitedEnd(text []byte, open, close byte) int {
	for i := 1; i < len(text); i++ {
		switch {
		case reviewEscapedPunctuation(text[i:]):
			i++
		case text[i] == close:
			return i + 1
		case text[i] == open:
			return 0
		}
	}
	return 0
}

type definitionPart uint8

const (
	noDefinition definitionPart = iota
	definitionLabel
	definitionDestination
	definitionOptionalTitle
	definitionTitle
	definitionComplete
)

type reviewDefinition struct {
	part                definitionPart
	close               byte
	count, line, column int
	named               bool
}

func (d reviewDefinition) complete() bool {
	return d.part == definitionOptionalTitle || d.part == definitionComplete
}

func (d reviewDefinition) read(text []byte) reviewDefinition {
	if d.part == definitionLabel {
		for len(text) > 0 && text[0] != ']' {
			if text[0] == '[' {
				return reviewDefinition{}
			}
			if text[0] != ' ' && text[0] != '\t' {
				d.named = true
			}
			if reviewEscapedPunctuation(text) {
				d.count += 2
				text = text[2:]
			} else {
				_, size := utf8.DecodeRune(text)
				d.count++
				text = text[size:]
			}
			if d.count > 999 {
				return reviewDefinition{}
			}
		}
		if len(text) == 0 {
			return d
		}
		if !d.named || d.count > 999 || !bytes.HasPrefix(text, []byte("]:")) {
			return reviewDefinition{}
		}
		text = bytes.TrimLeft(text[2:], " \t")
		d.part = definitionDestination
		if len(text) == 0 {
			return d
		}
	}
	if d.part == definitionDestination {
		end := 0
		if len(text) != 0 && text[0] == '<' {
			end = reviewDelimitedEnd(text, '<', '>')
		} else {
			depth := 0
			for end < len(text) && text[end] > ' ' && text[end] != 0x7f {
				switch {
				case reviewEscapedPunctuation(text[end:]):
					end++
				case text[end] == '(':
					depth++
				case text[end] == ')':
					if depth == 0 {
						return reviewDefinition{}
					}
					depth--
				}
				end++
			}
			if depth != 0 {
				return reviewDefinition{}
			}
		}
		if end == 0 {
			return reviewDefinition{}
		}
		rest := bytes.TrimLeft(text[end:], " \t")
		d.part = definitionOptionalTitle
		if len(rest) == 0 {
			return d
		}
		if len(rest) == len(text)-end {
			return reviewDefinition{}
		}
		text = rest
	}
	if d.part == definitionOptionalTitle {
		if len(text) == 0 || !bytes.ContainsRune([]byte("(\"'"), rune(text[0])) {
			return reviewDefinition{}
		}
		d.part, d.close = definitionTitle, text[0]
		if d.close == '(' {
			d.close = ')'
		}
		text = text[1:]
	}
	for i := 0; i < len(text); i++ {
		switch {
		case reviewEscapedPunctuation(text[i:]):
			i++
		case text[i] == d.close:
			if len(bytes.Trim(text[i+1:], " \t")) != 0 {
				return reviewDefinition{}
			}
			d.part = definitionComplete
			return d
		case text[i] == '(' && d.close == ')':
			return reviewDefinition{}
		}
	}
	return d
}

type reviewTableRow struct {
	line, content, depth, column, indent, boundaryColumn  int
	text                                                  []byte
	leaf, leafIndent, leafPadding, orderedEnd             int
	newItem, emptyItem, ordered, leftItem, lazy, newQuote bool
	paragraph, standalone, code, joinsDefinition          bool
	definition                                            reviewDefinition
	itemText                                              reviewItemText
}

type reviewContainers struct {
	items [][]int
}

func reviewMarkerWidth(text []byte) int {
	if reviewTableBullet.Match(text) {
		return 1
	}
	if marker := reviewOrderedItem.FindIndex(text); marker != nil {
		n := marker[1]
		if text[n-1] == ' ' || text[n-1] == '\t' {
			n--
		}
		return n
	}
	return 0
}

func (state *reviewContainers) readRow(data []byte, line, end int, prev reviewTableRow) reviewTableRow {
	row := reviewTableRow{line: line, boundaryColumn: -1}
	at, column, base := line, 0, 0
	textEnd := line + len(bytes.TrimRight(data[line:end], " \t"))
	prefix, checkedRun := true, line
	for {
		indentAt, indentColumn := at, column
		column = reviewIndentColumn(data[at:end], column)
		for at < end && (data[at] == ' ' || data[at] == '\t') {
			at++
		}
		indent := column - base
		body := data[at:max(at, textEnd)]
		if prefix {
			row.content, row.column, row.text, row.indent = at, column, body, indent
			if row.depth == prev.depth {
				row.boundaryColumn = indent
			}
			prefix = false
		}
		if len(state.items) == row.depth {
			state.items = append(state.items, nil)
		}
		items := state.items[row.depth]
		n := len(items)
		if n > 0 && indent < items[n-1] {
			n = 0
			for n < len(items) && items[n] <= indent {
				n++
			}
		}
		row.leaf, row.leafIndent = at, indent
		if n != 0 {
			row.leafIndent -= items[n-1]
		}
		for indentAt < at && indentColumn < column-row.leafIndent {
			indentColumn = reviewIndentColumn(data[indentAt:indentAt+1], indentColumn)
			indentAt++
		}
		row.leafPadding = at - indentAt
		if len(body) == 0 {
			if !row.newItem && prev.emptyItem && row.depth == prev.depth && len(items) != 0 {
				state.items[row.depth] = items[:len(items)-1]
			}
			break
		}
		marker, quote := 0, false
		if row.leafIndent < 4 {
			quote = body[0] == '>'
			marker = reviewMarkerWidth(body)
			if marker != 0 && n == len(items) && prev.paragraph && prev.depth == row.depth && !row.newItem &&
				(len(body) == marker || marker > 1 && !bytes.Equal(bytes.TrimLeft(body[:marker-1], "0"), []byte("1"))) {
				if marker > 1 {
					row.ordered, row.orderedEnd = true, at+marker
				}
				marker = 0
			}
			if marker == 1 && (body[0] == '-' || body[0] == '*') && at >= checkedRun {
				run := len(body) - len(bytes.TrimLeft(body, string(body[0])+" \t"))
				checkedRun = at + run
				if run == len(body) && reviewTableBlock.Match(body) {
					marker = 0
				}
			}
		}
		if n < len(items) && prev.paragraph && prev.depth == row.depth && !row.newItem &&
			!quote && marker == 0 && (row.leafIndent >= 4 || !reviewTableBlock.Match(body)) {
			row.lazy = true
			break
		}
		if n != len(items) || marker != 0 {
			row.leftItem = row.leftItem || n != len(items)
			state.items = state.items[:row.depth+1]
			items = items[:n]
			state.items[row.depth] = items
		}
		if quote {
			row.newQuote = row.newItem || row.leftItem
			row.depth++
			at++
			column++
			base = column
			if at < end && (data[at] == ' ' || data[at] == '\t') {
				base++
			}
			prefix = true
			continue
		}
		if marker == 0 {
			break
		}
		row.newItem = true
		row.ordered = row.ordered || marker > 1
		at += marker
		row.emptyItem = at == textEnd
		column += marker
		padding := reviewIndentColumn(data[at:end], column) - column
		if padding < 1 || padding > 4 {
			padding = 1
		}
		state.items[row.depth] = append(items, indent+marker+padding)
	}
	state.items = state.items[:row.depth+1]
	if row.newItem {
		row.itemText = reviewListText(row.text)
	}
	return row
}

func (row reviewTableRow) dividerWidth() int {
	text := bytes.TrimSuffix(bytes.TrimPrefix(row.text, []byte("|")), []byte("|"))
	width := 0
	for field := range bytes.SplitSeq(text, []byte("|")) {
		if !reviewTableDivider.Match(bytes.Trim(field, " \t")) {
			return 0
		}
		width++
	}
	return width
}

// Record only the backslashes that quote a pipe. Stepping over each escaped
// byte keeps literal pairs of backslashes intact, just as in boundary scanning.
func reviewPipeEscapes(text []byte, base int, edits []reviewTextEdit) []reviewTextEdit {
	for i := 0; i+1 < len(text); i++ {
		if text[i] == '\\' {
			if text[i+1] == '|' {
				edits = append(edits, reviewTextEdit{base + i, base + i + 1, 0})
			}
			i++
		}
	}
	return edits
}

type reviewTextEdit struct{ start, end, spaces int }

type reviewTextView struct {
	text  []byte
	edits []reviewTextEdit
}

func reviewProjectText(text []byte, edits []reviewTextEdit) reviewTextView {
	if len(edits) == 0 {
		return reviewTextView{text: text}
	}
	out := make([]byte, 0, len(text))
	start := 0
	for _, edit := range edits {
		out = append(out, text[start:edit.start]...)
		for range edit.spaces {
			out = append(out, ' ')
		}
		start = edit.end
	}
	return reviewTextView{append(out, text[start:]...), edits}
}

func (v reviewTextView) offsets() func(int) int {
	n, delta := 0, 0
	return func(raw int) int {
		for n < len(v.edits) && v.edits[n].end <= raw {
			edit := v.edits[n]
			delta += edit.spaces - (edit.end - edit.start)
			n++
		}
		return raw + delta
	}
}

type reviewPipeRun struct {
	start, end int
	grouped    bool
}

func reviewLinePipes(text []byte, depth int, tail bool) ([]reviewPipeRun, int) {
	var runs []reviewPipeRun
	for i := 0; i < len(text); {
		if text[i] == '\\' {
			i += 2
			continue
		}
		if text[i] != '|' {
			switch text[i] {
			case '(':
				depth++
			case ')':
				if depth > 0 {
					depth--
				}
			case '<':
				depth = 0
			}
			i++
			continue
		}
		start := i
		for i < len(text) && text[i] == '|' {
			i++
		}
		if tail && depth > 0 {
			continue
		}
		runs = append(runs, reviewPipeRun{start, i, depth > 0})
		if (i-start)%2 != 0 {
			depth = 0 // Every interpretation has a delimiter here.
		}
	}
	return runs, depth
}

// A pair can be OR or two cell separators. Singles are fixed; a separator
// at either border does not add a column. Thus each optional pair adds one
// or two columns, and the counts alone determine whether a width is possible.
func (row reviewTableRow) boundaries(runs []reviewPipeRun, width int, continuesName, openCell bool) ([]int, int) {
	text := row.text
	if len(text) == 0 {
		return nil, 0
	}
	const edge, missingTerm, newField, notBound, field, group, continuation = 0, 1, 2, 3, 4, 5, 6
	var pairs [continuation + 1][]int
	var remaining [3]int
	cuts := make([]bool, len(text))
	columns := 1
	cost := func(at int) int {
		n := 2
		if at == 0 {
			n--
		}
		if at+2 == len(text) {
			n--
		}
		return n
	}
	// Right-to-left gives each top-level pair its whole following field,
	// including ORs inside groups, without rescanning overlapping fields.
	nextField := len(text)
	for j := len(runs) - 1; j >= 0; j-- {
		r := runs[j]
		start, i := r.start, r.end
		last := 0
		if j > 0 {
			last = runs[j-1].end
		}
		first := start
		before := bytes.TrimRight(text[last:start], " \t")
		if i-first >= 2 && (start == 0 && continuesName || reviewBeforeOr.Match(before)) {
			first += 2 // The opening connector after <name cannot be a boundary.
		}
		if i-first >= 2 {
			kind := field
			switch {
			case start == 0 && openCell:
				kind = continuation
			case start == 0 || i == len(text):
				kind = edge
			case r.grouped:
				kind = group
			default:
				after := text[i:nextField]
				prev, _ := utf8.DecodeLastRune(before)
				switch {
				case reviewOperator(prev) || prev == ',' || prev == '(':
					kind = missingTerm
				case bytes.ContainsRune(after, '<'):
					kind = newField
				case !reviewExpression(reviewProjectText(after, reviewPipeEscapes(after, 0, nil)).text, reviewWholeBound, -1):
					kind = notBound
				}
			}
			for j := i - (i-first)%2 - 2; j >= first; j -= 2 {
				pairs[kind] = append(pairs[kind], j)
				remaining[cost(j)]++
			}
		}
		if (i-first)%2 != 0 {
			at := i - 1
			cuts[at] = true
			columns++
			if at == 0 {
				columns--
			}
			if at+1 == len(text) {
				columns--
			}
		}
		if !r.grouped || (i-start)%2 != 0 {
			nextField = start
		}
	}
	fits := func(n int) bool {
		return n >= 0 && n <= remaining[1]+2*remaining[2] && (remaining[1] != 0 || n%2 == 0)
	}
	need := width - columns
	if fits(need) {
		// Preserve the longest left prefix on a tie. Taking a pair must
		// leave an achievable width; do not speculate and reparse the row.
		for _, tier := range pairs {
			for _, at := range tier {
				if need == 0 {
					break
				}
				n := cost(at)
				remaining[n]--
				if n > 0 && fits(need-n) {
					cuts[at], cuts[at+1] = true, true
					need -= n
				}
			}
		}
		columns = width
	}
	var pipes []int
	for at, cut := range cuts {
		if cut {
			pipes = append(pipes, row.content+at)
		}
	}
	return pipes, columns
}

func (row reviewTableRow) sameContainer(prev reviewTableRow) bool {
	return row.depth == prev.depth && !row.newItem && !row.leftItem && !row.newQuote
}

func (row reviewTableRow) leafText() []byte {
	return row.text[min(row.leaf-row.content, len(row.text)):]
}

func (row reviewTableRow) interruptsParagraph(prev reviewTableRow) bool {
	body := row.leafText()
	return !row.lazy && row.leafIndent < 4 && (reviewTableBlock.Match(body) ||
		prev.paragraph && row.sameContainer(prev) && reviewSetext.Match(body))
}

func (row *reviewTableRow) blockStart(prev reviewTableRow, table bool, raw []byte) (int, bool) {
	body := row.leafText()
	same := row.sameContainer(prev)
	paragraph := prev.paragraph && same
	block := row.interruptsParagraph(prev)
	if d := prev.definition; d.part != noDefinition && d.part != definitionComplete && len(body) > 0 && same && !block {
		if d.part == definitionLabel {
			d.count += 1 + row.leafPadding
		}
		row.definition = d.read(raw)
		row.joinsDefinition = row.definition.complete()
	}
	if row.definition.part == noDefinition && !paragraph && (!table || row.newItem) && !row.lazy && row.leafIndent < 4 && len(body) > 0 && body[0] == '[' {
		d := reviewDefinition{part: definitionLabel, line: row.line, column: row.boundaryColumn}
		row.definition = d.read(raw[1:])
	}
	row.standalone = block || row.definition.complete()
	row.code = !row.standalone && !table && !paragraph && row.leafIndent >= 4 && len(body) != 0
	row.paragraph = !row.standalone && !row.code && len(body) != 0 && (!table || row.ordered || row.itemText != reviewExpressionItem || row.definition.part != noDefinition)
	if row.ordered {
		return max(row.leaf, row.orderedEnd), true
	}
	return row.line, !table && row.leftItem || row.standalone || prev.standalone || row.code != prev.code || row.itemText == reviewWordItem
}

func (row reviewTableRow) startsOr() bool {
	return bytes.HasPrefix(row.text, []byte("||")) || bytes.HasPrefix(row.text, []byte(`\|\|`))
}

func (row reviewTableRow) startsNewRow(tag, firstSeparator int) bool {
	if firstSeparator == 0 || firstSeparator > 0 && !row.startsOr() {
		return true
	}
	if tag < 0 && firstSeparator < 0 {
		return false
	}
	first, _ := utf8.DecodeRune(row.text)
	return !reviewOperator(first) && !strings.ContainsRune(`(),\`, first)
}

func (row reviewTableRow) hasLeadingBorder(inTable bool) bool {
	rest := bytes.TrimLeft(row.text, "|")
	if (len(row.text)-len(rest))%2 == 0 {
		return false
	}
	if inTable {
		return true
	}
	runs, _ := reviewLinePipes(rest, 0, true)
	return reviewFirstSingle(runs) >= 0
}

func reviewFirstSingle(runs []reviewPipeRun) int {
	for _, r := range runs {
		if (r.end-r.start)%2 != 0 {
			return r.end - 1
		}
	}
	return -1
}

func reviewComparisonSpans(data []byte) ([]reviewSpan, reviewTextView) {
	var spans []reviewSpan
	var edits []reviewTextEdit
	projectQuote := func(row reviewTableRow) {
		if row.depth == 0 || len(edits) != 0 && edits[len(edits)-1].end > row.line {
			return
		}
		edits = append(edits, reviewTextEdit{row.line, row.content, row.indent})
		if reviewTableBullet.Match(row.text) {
			rest := row.text[1:]
			padding := rest[:len(rest)-len(bytes.TrimLeft(rest, " \t"))]
			if bytes.IndexByte(padding, '\t') >= 0 {
				start := row.content + 1
				width := reviewIndentColumn(padding, row.column+1) - (row.column + 1)
				edits = append(edits, reviewTextEdit{start, start + len(padding), width})
			}
		}
	}
	projectRow := func(row reviewTableRow) {
		projectQuote(row)
		edits = reviewPipeEscapes(row.text, row.content, edits)
	}
	begin := 0
	cut := func(end, next, nextColumn int) {
		if bytes.IndexByte(data[begin:end], '<') >= 0 {
			spans = append(spans, reviewSpan{begin, end, nextColumn})
		}
		begin = next
	}
	cutBefore := func(row reviewTableRow) {
		if begin < row.line {
			cut(row.line, row.line, row.boundaryColumn)
		}
	}
	cutPipes := func(pipes []int) {
		for _, at := range pipes {
			cut(at, at+1, -1)
		}
	}
	mayHaveTable := bytes.IndexByte(data, '|') >= 0
	var prev, caption reviewTableRow
	var containers reviewContainers
	width := 0
	lastTag := -1
	pendingCell := false
	groupDepth := 0
	for line := 0; line < len(data); {
		end := len(data)
		if n := bytes.IndexAny(data[line:], "\r\n"); n >= 0 {
			end = line + n
		}
		next := end
		if next < len(data) {
			next++
			if data[end] == '\r' && next < len(data) && data[next] == '\n' {
				next++
			}
		}
		row := containers.readRow(data, line, end, prev)
		if caption.itemText == reviewCaptionItem {
			switch {
			case row.leftItem || row.newQuote || row.depth != prev.depth || len(row.leafText()) == 0 ||
				row.interruptsParagraph(prev) || row.newItem && (row.ordered || row.itemText != reviewExpressionItem):
				cutBefore(caption)
				caption = reviewTableRow{}
			case row.newItem || !reviewCaptionText(row.leafText(), false, true):
				caption = reviewTableRow{}
			}
		}
		tag := bytes.LastIndexByte(row.text, '<')
		if row.depth != prev.depth || row.newQuote {
			cut(line, line, row.boundaryColumn)
			width, pendingCell = 0, false
		}
		if mayHaveTable && width == 0 && prev.paragraph && !row.lazy && !row.leftItem && !row.newItem && row.leafIndent < 4 {
			if w := row.dividerWidth(); w != 0 && prev.depth == row.depth {
				runs, _ := reviewLinePipes(prev.text, 0, false)
				pipes, columns := prev.boundaries(runs, w, false, false)
				if columns == w && (len(pipes) != 0 || bytes.ContainsRune(row.text, '|')) {
					cutBefore(prev)
					projectRow(prev)
					cutPipes(pipes)
					cut(line, next, row.boundaryColumn)
					width, pendingCell, groupDepth = w, false, 0
					prev, line = row, next
					continue
				}
			}
		}
		afterBlank := len(prev.text) == 0 && len(row.text) != 0
		tableContinuation := pendingCell && (reviewTableBullet.Match(row.text) ||
			groupDepth > 0 && (bytes.HasPrefix(row.text, []byte("|")) || bytes.HasPrefix(row.text, []byte(`\|`))))
		table := (width != 0 || pendingCell) && (!afterBlank || tableContinuation)
		content, block := row.blockStart(prev, table, data[row.leaf:end])
		if row.itemText == reviewCaptionItem {
			caption = row
		}
		if row.joinsDefinition {
			if d := row.definition; begin < d.line {
				cut(d.line, d.line, d.column)
			}
			width, pendingCell = 0, false
		} else if block || afterBlank && !tableContinuation {
			cut(line, content, row.boundaryColumn)
			width, pendingCell = 0, false
		} else if width != 0 || pendingCell {
			if groupDepth > 0 && lastTag >= begin && row.hasLeadingBorder(width != 0) {
				cut(line, line, row.boundaryColumn)
			}
			open := lastTag >= begin
			detached := pendingCell || len(row.text) == 0 || reviewTableBullet.Match(row.text)
			tail := open && (detached || tag < 0)
			depth := 0
			if tail {
				depth = groupDepth
			}
			runs, nextDepth := reviewLinePipes(row.text, depth, tail)
			groupDepth = nextDepth
			newRow := row.startsNewRow(tag, reviewFirstSingle(runs))
			switch {
			case detached && !newRow:
				width, pendingCell = 0, open
			case width == 0:
				cut(line, line, row.boundaryColumn)
				pendingCell = false
			default:
				openCell := row.startsOr() && open
				pipes, _ := row.boundaries(runs, width, openCell && reviewBeforeOr.Match(prev.text), openCell)
				first := -1
				if len(pipes) != 0 {
					first = pipes[0] - row.content
				}
				if row.startsNewRow(tag, first) {
					cut(line, line, row.boundaryColumn)
					if tail {
						runs, _ = reviewLinePipes(row.text, 0, false)
						pipes, _ = row.boundaries(runs, width, false, false)
					}
				}
				cutPipes(pipes)
				projectRow(row)
			}
		}
		if width == 0 {
			projectQuote(row)
		}
		if tag >= 0 {
			lastTag = row.content + tag
			if (width != 0 || pendingCell) && lastTag >= begin {
				_, groupDepth = reviewLinePipes(row.text[tag:], 0, true)
			}
		}
		prev = row
		line = next
	}
	if caption.itemText == reviewCaptionItem {
		cutBefore(caption)
	}
	cut(len(data), len(data), -1)
	view := reviewProjectText(data, edits)
	offset := view.offsets()
	for i, span := range spans {
		spans[i].start, spans[i].end = offset(span.start), offset(span.end)
	}
	return spans, view
}

func hasReviewMarkup(data []byte) bool {
	if reviewOtherMarkup.Match(data) {
		return true
	}
	var seen []bool
	start := bytes.IndexByte(data, '<')
	if start < 0 {
		return false
	}
	spans, expression := reviewComparisonSpans(data)
	offset := expression.offsets()
	for start >= 0 {
		i := start + 1
		if name := reviewTagStart.FindIndex(data[i:]); name != nil {
			i += name[1]
			// A complete paired comparison also spells a tag with boolean
			// attributes. Give the expression precedence between operands.
			at := offset(start)
			for len(spans) > 0 && spans[0].end <= at {
				spans = spans[1:]
			}
			paired := false
			if len(spans) > 0 && spans[0].start <= at {
				span := spans[0]
				left, _ := utf8.DecodeLastRune(bytes.TrimRight(expression.text[span.start:at], " \t\n\f\r"))
				operand := unicode.IsLetter(left) || unicode.IsMark(left) || unicode.IsNumber(left) || strings.ContainsRune("_)]", left)
				paired = operand && reviewExpression(expression.text[offset(i):span.end], reviewPairedTail, span.nextBlockColumn)
			}
			if !paired {
				if seen == nil {
					seen = make([]bool, len(data)+1)
				}
				// Nested starts inside quoted values may reach the same
				// suffix. Its result does not depend on the starting tag.
				for !seen[i] {
					seen[i] = true
					if reviewTagEnd.Match(data[i:]) {
						return true
					}
					attr := reviewAttribute.FindIndex(data[i:])
					if attr == nil {
						break
					}
					i += attr[1]
				}
			}
		}
		next := bytes.IndexByte(data[start+1:], '<')
		if next < 0 {
			break
		}
		start += next + 1
	}
	return false
}

// Both instructions and documents may contain ordinary line breaks and tabs,
// but not other control characters or invisible formatting directives.
func hasWorkspaceControls(data []byte) bool {
	for _, c := range string(data) {
		if (unicode.IsControl(c) && c != '\r' && c != '\n' && c != '\t') || unicode.Is(unicode.Cf, c) {
			return true
		}
	}
	return false
}

// Keep ordinary Markdown headings, lists and tables. Exclude markup, code
// blocks and key envelopes from ordinary documents. Text remains untrusted.
func hasExcludedDocumentSyntax(data []byte) bool {
	return hasReviewMarkup(data) || bytes.Contains(data, []byte("-----BEGIN")) ||
		bytes.Contains(data, []byte("```")) || bytes.Contains(data, []byte("~~~"))
}

// The archive and proposed destinations must agree on the exact spelling
// and type of every parent. No selected file can replace another file.
func (index *reviewArchiveIndex) reserve(name string) error {
	key := strings.ToLower(name)
	if _, occupied := index.entries[key]; occupied {
		return errWorkspacePath
	}
	for parent := path.Dir(name); parent != "." && parent != "/"; parent = path.Dir(parent) {
		lower := strings.ToLower(parent)
		if e, exists := index.entries[lower]; exists {
			if !e.dir || e.name != parent {
				return errWorkspacePath
			}
			break
		}
		index.entries[lower] = reviewEntry{name: parent, dir: true}
	}
	index.entries[key] = reviewEntry{name: name}
	return nil
}

func (app *application) reviewGatewayWorkspace(ctx context.Context, archive string) error {
	index := reviewArchiveIndex{entries: make(map[string]reviewEntry)}
	files := make(map[string]map[string]any)
	omitted := 0
	_, err := withImportSnapshot(ctx, archive, &index, func(staged string, header gatewayArchiveHeader, data []byte) error {
		var m workspaceManifest
		if json.Unmarshal(data, &m) != nil {
			return errWorkspaceLayout
		}
		if err := index.checkLayout(m, false); err != nil {
			return err
		}
		root := m.payload(m.Paths.Workspaces[0])
		if err := index.checkOfflineWorkspaceBudget(root); err != nil {
			return err
		}
		config, _, err := readGatewayConfig(ctx, staged, header, data, false)
		if err != nil {
			return err
		}
		if err := checkWorkspaceConfig(config, m); err != nil {
			return err
		}

		return scanGatewayMembers(ctx, staged, func(h *tar.Header, r io.Reader) error {
			name, owned := strings.CutPrefix(h.Name, root+"/")
			if !owned || h.Typeflag == tar.TypeDir {
				return nil
			}
			c, ok := classifyWorkspaceFile(name)
			if !ok || h.Mode&0o7111 != 0 {
				omitted++
				return nil
			}
			if h.Size > c.limit {
				return errors.New("workspace candidate exceeds its file size limit")
			}
			// Only a recognized candidate is read as text. Nothing is interpreted
			// or returned to the caller except byte length and digest.
			data, err := io.ReadAll(io.LimitReader(r, c.limit+1))
			if err != nil || int64(len(data)) != h.Size {
				return errors.New("cannot read the complete workspace candidate")
			}
			if !utf8.Valid(data) || bytes.IndexByte(data, 0) >= 0 {
				return errors.New("workspace candidates must be UTF-8 text without NUL")
			}
			if hasWorkspaceControls(data) || (c.destination != "" && hasExcludedDocumentSyntax(data)) {
				omitted++
				return nil
			}
			if c.destination != "" {
				if err := index.reserve(root + "/" + c.destination); err != nil {
					return err
				}
			}
			row := map[string]any{"path": c.source, "bytes": h.Size, "sha256": fmt.Sprintf("%x", sha256.Sum256(data)), "disposition": c.disposition}
			if c.destination != "" {
				row["proposedDestination"] = c.destination
			}
			files[c.source] = row
			return nil
		})
	})
	if err != nil {
		return err
	}
	rows := make([]any, 0, len(files))
	for _, name := range slices.Sorted(maps.Keys(files)) {
		rows = append(rows, files[name])
	}
	if app.output != "table" {
		return app.printStructured(map[string]any{"files": rows, "omittedFiles": omitted, "imported": false})
	}
	rows = append(rows, map[string]any{"disposition": fmt.Sprintf("other files omitted: %d", omitted)})
	return app.printItems(rows, true, []column{{title: "RELATIVE PATH", key: "path"}, {title: "BYTES", key: "bytes"}, {title: "SHA-256", key: "sha256"}, {title: "PROPOSED DESTINATION", key: "proposedDestination"}, {title: "DISPOSITION", key: "disposition"}})
}
