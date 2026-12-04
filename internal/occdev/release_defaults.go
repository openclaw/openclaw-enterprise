package occdev

import (
	"regexp"
	"strings"
)

const (
	// ReleaseChartRepository is the published OCI Helm chart repository for
	// OpenClaw Enterprise releases (matches scripts/ci/chart-package.ts).
	ReleaseChartRepository = "oci://ghcr.io/openclaw/charts/openclaw-enterprise"
	// ReleaseControllerRepository is the published GHCR repository for the
	// OpenClaw Enterprise controller image.
	ReleaseControllerRepository = "ghcr.io/openclaw/openclaw-enterprise-controller"
	// ReleaseRuntimeRepository is the published GHCR repository for the
	// OpenClaw Enterprise runtime image.
	ReleaseRuntimeRepository = "ghcr.io/openclaw/openclaw-enterprise-runtime"
)

// ReleaseControllerImage, ReleaseRuntimeImage, and ReleaseChartVersion are
// stamped via -ldflags -X during release packaging and remain empty in
// development builds.
var (
	ReleaseControllerImage string
	ReleaseRuntimeImage    string
	ReleaseChartVersion    string
)

var (
	releaseImageRepository = regexp.MustCompile(`^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*(?::[0-9]{1,5})?/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*$`)
	releaseChartVersion    = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
)

func isDigestPinnedImageRef(ref string) bool {
	repo, digest, ok := strings.Cut(ref, "@")
	return ok && len(repo) <= 255 && releaseImageRepository.MatchString(repo) && imageDigest.MatchString(digest)
}

// ReleaseImages returns the stamped controller and runtime image references
// when both are valid digest-pinned <repo>@sha256:<64-lowercase-hex> refs.
func ReleaseImages() (controller, runtime string, ok bool) {
	if !isDigestPinnedImageRef(ReleaseControllerImage) || !isDigestPinnedImageRef(ReleaseRuntimeImage) {
		return "", "", false
	}
	return ReleaseControllerImage, ReleaseRuntimeImage, true
}

// ReleaseChartRef returns ReleaseChartRepository and the stamped chart version
// when ReleaseChartVersion is a valid X.Y.Z release version.
func ReleaseChartRef() (repository, version string, ok bool) {
	if !releaseChartVersion.MatchString(ReleaseChartVersion) {
		return "", "", false
	}
	return ReleaseChartRepository, ReleaseChartVersion, true
}
