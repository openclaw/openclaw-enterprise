package occdev

import (
	"encoding/json/jsontext"
	"encoding/json/v2"
	"fmt"
	"regexp"
	"time"
)

// Keep this strict consumer aligned with scripts/lib/openclaw-source.ts. The
// optional policy identity selects an authored patch, never replacement build args.
type runtimeSourceIdentity struct {
	Commit              string         `json:"commit"`
	SourceArchiveSHA256 string         `json:"sourceArchiveSha256"`
	BuildTimestamp      string         `json:"buildTimestamp"`
	RequiredMCPPolicy   jsontext.Value `json:"requiredMcpPolicy,omitempty"`
}

func decodeRuntimeSourceIdentity(data []byte) (runtimeSourceIdentity, error) {
	var source runtimeSourceIdentity
	const sourcePath = "deploy/runtime/openclaw-source.json"
	if err := json.Unmarshal(data, &source, json.RejectUnknownMembers(true)); err != nil {
		return source, fmt.Errorf("invalid %s: %w", sourcePath, err)
	}
	commit := regexp.MustCompile(`^[a-f0-9]{40}$`)
	checksum := regexp.MustCompile(`^[a-f0-9]{64}$`)
	timestamp, err := time.Parse(time.RFC3339, source.BuildTimestamp)
	if !commit.MatchString(source.Commit) || !checksum.MatchString(source.SourceArchiveSHA256) ||
		err != nil || len(source.BuildTimestamp) != 20 || timestamp.Format(time.RFC3339) != source.BuildTimestamp {
		return source, fmt.Errorf("invalid %s: require a lowercase 40-character commit, 64-character archive SHA-256, and UTC build timestamp YYYY-MM-DDTHH:mm:ssZ", sourcePath)
	}
	if len(source.RequiredMCPPolicy) != 0 {
		var policy struct {
			Commit         string `json:"commit"`
			Tree           string `json:"tree"`
			PatchSHA256    string `json:"patchSha256"`
			CommitSHA256   string `json:"commitSha256"`
			LockfileSHA256 string `json:"lockfileSha256"`
		}
		if err := json.Unmarshal(source.RequiredMCPPolicy, &policy, json.RejectUnknownMembers(true)); err != nil {
			return source, fmt.Errorf("invalid %s requiredMcpPolicy: %w", sourcePath, err)
		}
		if !commit.MatchString(policy.Commit) || !commit.MatchString(policy.Tree) ||
			!checksum.MatchString(policy.PatchSHA256) || !checksum.MatchString(policy.CommitSHA256) || !checksum.MatchString(policy.LockfileSHA256) {
			return source, fmt.Errorf("invalid %s requiredMcpPolicy: require complete lowercase Git and SHA-256 identities", sourcePath)
		}
	}
	return source, nil
}
