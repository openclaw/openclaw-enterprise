package occdev

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"time"
)

// manifestRetry bounds the retries of a pinned manifest
// download from GitHub releases.
type manifestRetry struct {
	attempts       int
	firstDelay     time.Duration
	maxDelay       time.Duration
	budget         time.Duration
	attemptTimeout time.Duration
}

// The same rule as scripts/ci/routing.ts (fetchPinnedBytes) and
// scripts/ci/download-pinned.sh: eight attempts, backoff doubling from 2 s to a
// 20 s cap. Schedule a retry only when its delay fits the 120 s budget.
var developmentManifestRetry = manifestRetry{
	attempts:       8,
	firstDelay:     2 * time.Second,
	maxDelay:       20 * time.Second,
	budget:         120 * time.Second,
	attemptTimeout: 60 * time.Second,
}

const developmentManifestLimit = 32 * 1024 * 1024

type manifestFailure string

const (
	manifestSelectedInput manifestFailure = "selected-input"
	manifestHTTPStatus    manifestFailure = "http-status"
	manifestTransport     manifestFailure = "transport"
	manifestDeadline      manifestFailure = "deadline"
	manifestCanceled      manifestFailure = "canceled"
	manifestIntegrity     manifestFailure = "integrity"
	manifestLocalIO       manifestFailure = "local-io"
)

// downloadDevelopmentManifest fetches a pinned manifest and verifies its
// checksum. Network failures and HTTP 408, 429, 5xx and 618 are retried; any
// other status, a refused certificate, an oversized body and a checksum
// mismatch fail at once.
func downloadDevelopmentManifest(
	ctx context.Context,
	log io.Writer,
	name, url, expected string,
	policy manifestRetry,
) ([]byte, error) {
	data, _, err := downloadDevelopmentManifestOutcome(ctx, log, name, url, expected, policy)
	return data, err
}

// The outcome is separate from the original error and is used only by the
// Agent Sandbox manifest diagnostic.
func downloadDevelopmentManifestOutcome(
	ctx context.Context,
	log io.Writer,
	name, url, expected string,
	policy manifestRetry,
) ([]byte, manifestFailure, error) {
	client := &http.Client{}
	started := time.Now()
	delay := min(policy.firstDelay, policy.maxDelay)
	for attempt := 1; ; attempt++ {
		data, transient, failure, err := fetchDevelopmentManifest(ctx, client, url, policy.attemptTimeout)
		if err == nil {
			digest := sha256.Sum256(data)
			if hex.EncodeToString(digest[:]) != expected {
				return nil, manifestIntegrity, fmt.Errorf("pinned manifest checksum does not match the pinned version")
			}
			return data, "", nil
		}
		if !transient || attempt >= policy.attempts || time.Since(started)+delay > policy.budget {
			return nil, failure, fmt.Errorf("%w (after %d attempt(s))", err, attempt)
		}
		fmt.Fprintf(log, "%s: %v; retrying in %s (attempt %d/%d)\n", name, err, delay, attempt+1, policy.attempts)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, manifestTransferFailure(ctx, ctx.Err()), fmt.Errorf("download pinned manifest: %w (after %d attempt(s), last error: %v)", context.Cause(ctx), attempt, err)
		case <-timer.C:
		}
		delay = min(delay*2, policy.maxDelay)
	}
}

func fetchDevelopmentManifest(
	ctx context.Context,
	client *http.Client,
	url string,
	timeout time.Duration,
) (data []byte, transient bool, failure manifestFailure, err error) {
	attemptCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	request, err := http.NewRequestWithContext(attemptCtx, http.MethodGet, url, nil)
	if err != nil {
		return nil, false, manifestTransport, err
	}
	response, err := client.Do(request)
	if err != nil {
		return nil, transientManifestError(ctx, err), manifestTransferFailure(attemptCtx, err), fmt.Errorf("download pinned manifest: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		status := response.StatusCode
		return nil, transientManifestHTTPStatus(status), manifestHTTPStatus, fmt.Errorf("download pinned manifest: HTTP %d", status)
	}
	data, err = io.ReadAll(io.LimitReader(response.Body, developmentManifestLimit+1))
	if err != nil {
		return nil, transientManifestError(ctx, err), manifestTransferFailure(attemptCtx, err), fmt.Errorf("read pinned manifest: %w", err)
	}
	if len(data) > developmentManifestLimit {
		return nil, false, manifestIntegrity, fmt.Errorf("pinned manifest exceeds its size limit")
	}
	return data, false, "", nil
}

func manifestTransferFailure(ctx context.Context, err error) manifestFailure {
	if cause := context.Cause(ctx); cause != nil && errors.Is(err, cause) {
		err = ctx.Err()
	}
	switch {
	case errors.Is(err, context.DeadlineExceeded):
		return manifestDeadline
	case errors.Is(err, context.Canceled):
		return manifestCanceled
	}
	var networkError net.Error
	if errors.As(err, &networkError) && networkError.Timeout() {
		return manifestDeadline
	}
	return manifestTransport
}

// Any failure of one attempt may pass on the next: its own timeout, a DNS
// failure, a refused, reset or aborted connection, an HTTP/2 stream reset or
// GOAWAY, a transfer cut short. So everything is retried except the caller's
// cancellation or deadline and a certificate the client refuses, which another
// attempt would only repeat. The attempt and time budget bound the rest.
func transientManifestError(ctx context.Context, err error) bool {
	if ctx.Err() != nil {
		return false
	}
	var verification *tls.CertificateVerificationError
	var unknownAuthority x509.UnknownAuthorityError
	var hostname x509.HostnameError
	var invalid x509.CertificateInvalidError
	return !errors.As(err, &verification) &&
		!errors.As(err, &unknownAuthority) &&
		!errors.As(err, &hostname) &&
		!errors.As(err, &invalid)
}

// transientManifestHTTPStatus classifies HTTP responses from pinned release
// endpoints that should be retried. GitHub's release edge can return
// non-standard HTTP 618 as a transient response alongside 408, 429 and 5xx.
func transientManifestHTTPStatus(status int) bool {
	return status == http.StatusRequestTimeout ||
		status == http.StatusTooManyRequests ||
		status >= 500 && status <= 599 ||
		status == 618
}
