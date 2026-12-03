package observerruntime

import (
	"bytes"
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/observercapture"
)

func TestRunInvokesBoundedCapture(t *testing.T) {
	ctx := context.Background()
	input := Invocation{
		TargetContainerID:         "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		InterfaceName:             "eth0",
		FilterIdentity:            "dns-filter-v1",
		MaximumDuration:           60 * time.Second,
		MaximumCapturedRecords:    100,
		MaximumEncodedOutputBytes: 100000,
	}
	record := observercapture.CapturedQuery{ObservedAt: time.Date(2026, 11, 26, 10, 0, 1, 0, time.UTC), QueryName: "example.com.", QueryType: 1}
	called := false
	readyAt := time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC)
	times := []time.Time{readyAt, readyAt.Add(2 * time.Second)}
	next := 0
	var output bytes.Buffer
	now := func() time.Time { value := times[next]; next++; return value }
	readyCalled := false
	capture := func(got context.Context, interfaceName string, gotReady func() error, gotAdmit func(observercapture.CapturedQuery) (bool, error), limits observercapture.CaptureLimits) (observercapture.CaptureResult, error) {
		called = true
		readyCalled = true
		if err := gotReady(); err != nil {
			return observercapture.CaptureResult{}, err
		}
		if output.Len() == 0 {
			t.Fatal("readiness was not emitted before capture admission")
		}
		if admitted, err := gotAdmit(record); err != nil || !admitted {
			t.Fatalf("runtime-owned admission = %v, %v, want true, nil", admitted, err)
		}
		expectedCapture, err := encodeCaptureRecord(record)
		if err != nil {
			t.Fatal(err)
		}
		expectedReadiness, err := encodeReadinessRecord(input, readyAt)
		if err != nil {
			t.Fatal(err)
		}
		if output.String() != string(expectedReadiness)+string(expectedCapture) {
			t.Fatalf("capture evidence was not emitted immediately after admission: %q", output.String())
		}
		if got != ctx || interfaceName != "eth0" {
			t.Fatalf("capture context/interface = %#v, %q", got, interfaceName)
		}
		if limits.MaximumDuration != 60*time.Second || limits.MaximumRecords != 100 {
			t.Fatalf("capture limits = %#v", limits)
		}
		return observercapture.CaptureResult{Records: []observercapture.CapturedQuery{record}, StartedAt: readyAt, StoppedAt: record.ObservedAt}, nil
	}
	got, err := run(ctx, input, now, &output, capture)
	if err != nil {
		t.Fatal(err)
	}
	readiness, err := encodeReadinessRecord(input, readyAt)
	if err != nil {
		t.Fatal(err)
	}
	if string(got.ReadinessBytes) != string(readiness) {
		t.Fatalf("runtime readiness bytes = %q, want %q", got.ReadinessBytes, readiness)
	}
	encoded, err := encodeCaptureRecord(record)
	if err != nil {
		t.Fatal(err)
	}
	if string(got.CaptureBytes) != string(encoded) {
		t.Fatalf("runtime capture bytes = %q, want %q", got.CaptureBytes, encoded)
	}
	terminal, err := encodeTerminalRecord(input, got.Capture, times[1], int64(len(got.CaptureBytes)))
	if err != nil {
		t.Fatal(err)
	}
	if string(got.TerminalBytes) != string(terminal) {
		t.Fatalf("runtime terminal bytes = %q, want %q", got.TerminalBytes, terminal)
	}
	if output.String() != string(got.ReadinessBytes)+string(got.CaptureBytes)+string(got.TerminalBytes) {
		t.Fatalf("runtime lifecycle output = %q, want readiness + capture + terminal", output.String())
	}
	if !called {
		t.Fatal("run did not invoke capture")
	}
	if !readyCalled {
		t.Fatal("run did not deliver readiness callback")
	}
}

func TestRunFailsClosedWhenReadinessOutputFails(t *testing.T) {
	ctx := context.Background()
	input := Invocation{
		TargetContainerID:         "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		InterfaceName:             "eth0",
		FilterIdentity:            "dns-filter-v1",
		MaximumDuration:           60 * time.Second,
		MaximumCapturedRecords:    100,
		MaximumEncodedOutputBytes: 100000,
	}
	writeError := errors.New("synthetic readiness output failure")
	now := func() time.Time { return time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC) }
	admissionAttempted := false
	capture := func(_ context.Context, _ string, ready func() error, admit func(observercapture.CapturedQuery) (bool, error), _ observercapture.CaptureLimits) (observercapture.CaptureResult, error) {
		if err := ready(); err != nil {
			return observercapture.CaptureResult{}, err
		}
		admissionAttempted = true
		_, err := admit(observercapture.CapturedQuery{})
		return observercapture.CaptureResult{}, err
	}
	result, err := run(ctx, input, now, failingWriter{err: writeError}, capture)
	if !errors.Is(err, writeError) {
		t.Fatalf("run error = %v, want readiness writer error", err)
	}
	if admissionAttempted {
		t.Fatal("capture admission proceeded after readiness output failure")
	}
	if len(result.ReadinessBytes) != 0 || len(result.CaptureBytes) != 0 || len(result.TerminalBytes) != 0 {
		t.Fatalf("run returned lifecycle evidence after readiness output failure: %#v", result)
	}
}

type failAfterWritesWriter struct {
	writes    int
	failAfter int
	err       error
}

func (w *failAfterWritesWriter) Write(p []byte) (int, error) {
	w.writes++
	if w.writes > w.failAfter {
		return 0, w.err
	}
	return len(p), nil
}

func TestRunFailsClosedWhenTerminalOutputFails(t *testing.T) {
	ctx := context.Background()
	input := Invocation{
		TargetContainerID:         "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		InterfaceName:             "eth0",
		FilterIdentity:            "dns-filter-v1",
		MaximumDuration:           60 * time.Second,
		MaximumCapturedRecords:    100,
		MaximumEncodedOutputBytes: 100000,
	}
	readyAt := time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC)
	record := observercapture.CapturedQuery{ObservedAt: readyAt.Add(time.Second), QueryName: "example.com.", QueryType: 1}
	times := []time.Time{readyAt, readyAt.Add(2 * time.Second)}
	next := 0
	now := func() time.Time { value := times[next]; next++; return value }
	writeError := errors.New("synthetic terminal output failure")
	output := &failAfterWritesWriter{failAfter: 2, err: writeError}
	capture := func(_ context.Context, _ string, ready func() error, admit func(observercapture.CapturedQuery) (bool, error), _ observercapture.CaptureLimits) (observercapture.CaptureResult, error) {
		if err := ready(); err != nil {
			return observercapture.CaptureResult{}, err
		}
		admitted, err := admit(record)
		if err != nil {
			return observercapture.CaptureResult{}, err
		}
		if !admitted {
			t.Fatal("capture record was unexpectedly rejected")
		}
		return observercapture.CaptureResult{Records: []observercapture.CapturedQuery{record}, StartedAt: readyAt, StoppedAt: record.ObservedAt}, nil
	}
	result, err := run(ctx, input, now, output, capture)
	if !errors.Is(err, writeError) {
		t.Fatalf("run error = %v, want terminal writer error", err)
	}
	if output.writes != 3 {
		t.Fatalf("lifecycle write attempts = %d, want readiness, capture, terminal", output.writes)
	}
	if len(result.ReadinessBytes) != 0 || len(result.CaptureBytes) != 0 || len(result.TerminalBytes) != 0 {
		t.Fatalf("run returned successful lifecycle evidence after terminal output failure: %#v", result)
	}
}

func TestCaptureForFilterIdentitySelectsExactImplementation(t *testing.T) {
	v1 := captureFunc(func(context.Context, string, func() error, func(observercapture.CapturedQuery) (bool, error), observercapture.CaptureLimits) (observercapture.CaptureResult, error) {
		return observercapture.CaptureResult{}, nil
	})
	v2 := captureFunc(func(context.Context, string, func() error, func(observercapture.CapturedQuery) (bool, error), observercapture.CaptureLimits) (observercapture.CaptureResult, error) {
		return observercapture.CaptureResult{}, nil
	})

	if got, err := captureForFilterIdentity("dns-filter-v1", v1, v2); err != nil || reflect.ValueOf(got).Pointer() != reflect.ValueOf(v1).Pointer() {
		t.Fatalf("V1 selection = %#v, %v, want V1 capture", got, err)
	}
	if got, err := captureForFilterIdentity("dns-filter-v2", v1, v2); err != nil || reflect.ValueOf(got).Pointer() != reflect.ValueOf(v2).Pointer() {
		t.Fatalf("V2 selection = %#v, %v, want V2 capture", got, err)
	}
	if got, err := captureForFilterIdentity("dns-filter-v3", v1, v2); err == nil || got != nil {
		t.Fatalf("unsupported selection = %#v, %v, want nil capture and error", got, err)
	}
}

func TestRunForFilterIdentityDispatchesExactCapture(t *testing.T) {
	v1Called := false
	v2Called := false
	v1 := captureFunc(func(context.Context, string, func() error, func(observercapture.CapturedQuery) (bool, error), observercapture.CaptureLimits) (observercapture.CaptureResult, error) {
		v1Called = true
		return observercapture.CaptureResult{}, nil
	})
	v2 := captureFunc(func(context.Context, string, func() error, func(observercapture.CapturedQuery) (bool, error), observercapture.CaptureLimits) (observercapture.CaptureResult, error) {
		v2Called = true
		return observercapture.CaptureResult{}, nil
	})

	base := Invocation{
		TargetContainerID:         "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		InterfaceName:             "lo",
		MaximumDuration:           time.Second,
		MaximumCapturedRecords:    1,
		MaximumEncodedOutputBytes: 4096,
	}
	now := func() time.Time { return time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC) }

	for _, tc := range []struct {
		filter string
		wantV1 bool
		wantV2 bool
	}{
		{filter: "dns-filter-v1", wantV1: true},
		{filter: "dns-filter-v2", wantV2: true},
	} {
		v1Called, v2Called = false, false
		input := base
		input.FilterIdentity = tc.filter
		var output bytes.Buffer
		if _, err := runForFilterIdentity(context.Background(), input, now, &output, v1, v2); err != nil {
			t.Fatal(err)
		}
		if v1Called != tc.wantV1 || v2Called != tc.wantV2 {
			t.Fatalf("filter %q dispatched v1=%v v2=%v, want v1=%v v2=%v", tc.filter, v1Called, v2Called, tc.wantV1, tc.wantV2)
		}
	}
}

func TestRunDispatchesProductionCaptureByFilterIdentity(t *testing.T) {
	originalV1, originalV2 := runCaptureV1, runCaptureV2
	defer func() {
		runCaptureV1, runCaptureV2 = originalV1, originalV2
	}()

	var called string
	capture := func(name string) captureFunc {
		return func(_ context.Context, _ string, ready func() error, _ func(observercapture.CapturedQuery) (bool, error), limits observercapture.CaptureLimits) (observercapture.CaptureResult, error) {
			called = name
			if err := ready(); err != nil {
				return observercapture.CaptureResult{}, err
			}
			started := time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC)
			return observercapture.CaptureResult{
				StartedAt:  started,
				StoppedAt:  started.Add(limits.MaximumDuration),
				StopReason: observercapture.CaptureStopDuration,
			}, nil
		}
	}
	runCaptureV1 = capture("v1")
	runCaptureV2 = capture("v2")

	for _, tc := range []struct {
		filter string
		want   string
	}{
		{filter: "dns-filter-v1", want: "v1"},
		{filter: "dns-filter-v2", want: "v2"},
	} {
		called = ""
		input := Invocation{
			TargetContainerID:         "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
			InterfaceName:             "lo",
			FilterIdentity:            tc.filter,
			MaximumDuration:           time.Second,
			MaximumCapturedRecords:    1,
			MaximumEncodedOutputBytes: 4096,
		}
		var output bytes.Buffer
		if _, err := Run(context.Background(), input, &output); err != nil {
			t.Fatal(err)
		}
		if called != tc.want {
			t.Fatalf("filter %q called %q, want %q", tc.filter, called, tc.want)
		}
	}
}

func TestRunFailsClosedWhenCaptureStopExceedsRuntimeCompletionClock(t *testing.T) {
	ctx := context.Background()
	input := Invocation{
		TargetContainerID:         "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		InterfaceName:             "lo",
		FilterIdentity:            "dns-filter-v2",
		MaximumDuration:           time.Second,
		MaximumCapturedRecords:    1,
		MaximumEncodedOutputBytes: 4096,
	}
	readyAt := time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC)
	terminalClock := readyAt.Add(800 * time.Millisecond)
	times := []time.Time{readyAt, terminalClock}
	next := 0
	now := func() time.Time {
		value := times[next]
		next++
		return value
	}
	capture := func(_ context.Context, _ string, ready func() error, _ func(observercapture.CapturedQuery) (bool, error), _ observercapture.CaptureLimits) (observercapture.CaptureResult, error) {
		if err := ready(); err != nil {
			return observercapture.CaptureResult{}, err
		}
		return observercapture.CaptureResult{
			StartedAt:  readyAt,
			StoppedAt:  readyAt.Add(900 * time.Millisecond),
			StopReason: observercapture.CaptureStopRecordCount,
		}, nil
	}
	var output bytes.Buffer
	result, err := run(ctx, input, now, &output, capture)
	if err == nil {
		t.Fatal("run accepted capture stop after the runtime terminal-completion clock")
	}
	if len(result.ReadinessBytes) != 0 || len(result.CaptureBytes) != 0 || len(result.TerminalBytes) != 0 {
		t.Fatalf("run returned successful lifecycle evidence after chronology failure: %#v", result)
	}
}
