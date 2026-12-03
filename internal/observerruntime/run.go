package observerruntime

import (
	"context"
	"fmt"
	"io"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/observercapture"
)

type RunResult struct {
	Capture        observercapture.CaptureResult
	ReadinessBytes []byte
	CaptureBytes   []byte
	TerminalBytes  []byte
}

type captureFunc func(context.Context, string, func() error, func(observercapture.CapturedQuery) (bool, error), observercapture.CaptureLimits) (observercapture.CaptureResult, error)

func captureForFilterIdentity(filterIdentity string, v1, v2 captureFunc) (captureFunc, error) {
	switch filterIdentity {
	case "dns-filter-v1":
		return v1, nil
	case "dns-filter-v2":
		return v2, nil
	default:
		return nil, fmt.Errorf("unsupported observer filter identity %q", filterIdentity)
	}
}

func runForFilterIdentity(ctx context.Context, input Invocation, now func() time.Time, output io.Writer, v1, v2 captureFunc) (RunResult, error) {
	capture, err := captureForFilterIdentity(input.FilterIdentity, v1, v2)
	if err != nil {
		return RunResult{}, err
	}
	return run(ctx, input, now, output, capture)
}

var runCaptureV1 captureFunc = observercapture.Capture
var runCaptureV2 captureFunc = observercapture.CaptureV2

// Run executes one validated observer invocation through the owned live-capture boundary.
func Run(ctx context.Context, input Invocation, output io.Writer) (RunResult, error) {
	return runForFilterIdentity(ctx, input, time.Now, output, runCaptureV1, runCaptureV2)
}

func run(ctx context.Context, input Invocation, now func() time.Time, output io.Writer, capture captureFunc) (RunResult, error) {
	evidence := newCaptureEvidence(output, input.MaximumEncodedOutputBytes)
	var readinessBytes []byte
	ready := func() error {
		encoded, err := encodeReadinessRecord(input, now())
		if err != nil {
			return err
		}
		if err := writeEvidence(output, encoded); err != nil {
			return err
		}
		readinessBytes = encoded
		return nil
	}
	captured, err := capture(ctx, input.InterfaceName, ready, evidence.admit, observercapture.CaptureLimits{
		MaximumDuration: input.MaximumDuration,
		MaximumRecords:  input.MaximumCapturedRecords,
	})
	if err != nil {
		return RunResult{}, err
	}
	terminalBytes, err := encodeTerminalRecord(input, captured, now(), evidence.encodedBytes)
	if err != nil {
		return RunResult{}, err
	}
	if err := writeEvidence(output, terminalBytes); err != nil {
		return RunResult{}, err
	}
	return RunResult{Capture: captured, ReadinessBytes: append([]byte(nil), readinessBytes...), CaptureBytes: append([]byte(nil), evidence.bytes...), TerminalBytes: append([]byte(nil), terminalBytes...)}, nil
}
