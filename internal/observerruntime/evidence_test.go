package observerruntime

import (
	"encoding/json"
	"errors"
	"github.com/openclaw/openclaw-enterprise/internal/observercapture"
	"io"
	"strings"
	"testing"
	"time"
)

func TestEncodeCaptureRecordUsesExactNDJSONSchema(t *testing.T) {
	record := observercapture.CapturedQuery{ObservedAt: time.Date(2026, 11, 26, 10, 0, 1, 0, time.UTC), QueryName: "example.com.", QueryType: 1}
	got, err := encodeCaptureRecord(record)
	if err != nil {
		t.Fatal(err)
	}
	want := "{\"type\":\"capture\",\"observedAt\":\"2026-11-26T10:00:01.000Z\",\"queryName\":\"example.com.\",\"queryType\":1}\n"
	if string(got) != want {
		t.Fatalf("encodeCaptureRecord() = %q, want %q", got, want)
	}
}

func TestCaptureEvidenceAdmitsExactFitAndRejectsOverflow(t *testing.T) {
	record := observercapture.CapturedQuery{ObservedAt: time.Date(2026, 11, 26, 10, 0, 1, 0, time.UTC), QueryName: "example.com.", QueryType: 1}
	encoded, err := encodeCaptureRecord(record)
	if err != nil {
		t.Fatal(err)
	}
	exact := newCaptureEvidence(io.Discard, int64(len(encoded)))
	if admitted, err := exact.admit(record); err != nil || !admitted {
		t.Fatalf("exact-fit admission = %v, %v, want true, nil", admitted, err)
	}
	if exact.encodedBytes != int64(len(encoded)) || string(exact.bytes) != string(encoded) {
		t.Fatalf("exact-fit evidence = %d bytes %q", exact.encodedBytes, exact.bytes)
	}
	overflow := newCaptureEvidence(io.Discard, int64(len(encoded)-1))
	if admitted, err := overflow.admit(record); err != nil || admitted {
		t.Fatalf("would-overflow admission = %v, %v, want false, nil", admitted, err)
	}
	if overflow.encodedBytes != 0 || len(overflow.bytes) != 0 {
		t.Fatalf("would-overflow evidence retained %d bytes %q, want none", overflow.encodedBytes, overflow.bytes)
	}
}

func TestCaptureEvidencePreservesPriorBytesWhenNextRecordWouldOverflow(t *testing.T) {
	first := observercapture.CapturedQuery{ObservedAt: time.Date(2026, 11, 26, 10, 0, 1, 0, time.UTC), QueryName: "example.com.", QueryType: 1}
	second := observercapture.CapturedQuery{ObservedAt: time.Date(2026, 11, 26, 10, 0, 2, 0, time.UTC), QueryName: "example.net.", QueryType: 28}
	firstEncoded, err := encodeCaptureRecord(first)
	if err != nil {
		t.Fatal(err)
	}
	secondEncoded, err := encodeCaptureRecord(second)
	if err != nil {
		t.Fatal(err)
	}
	evidence := newCaptureEvidence(io.Discard, int64(len(firstEncoded)+len(secondEncoded)-1))
	if admitted, err := evidence.admit(first); err != nil || !admitted {
		t.Fatalf("first admission = %v, %v, want true, nil", admitted, err)
	}
	if admitted, err := evidence.admit(second); err != nil || admitted {
		t.Fatalf("second admission = %v, %v, want false, nil", admitted, err)
	}
	if evidence.encodedBytes != int64(len(firstEncoded)) || string(evidence.bytes) != string(firstEncoded) {
		t.Fatalf("evidence after overflow = %d bytes %q, want preserved first record", evidence.encodedBytes, evidence.bytes)
	}
}

func TestEncodeReadinessRecordUsesExactNDJSONSchema(t *testing.T) {
	input := Invocation{
		TargetContainerID: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		InterfaceName:     "eth0",
		FilterIdentity:    "dns-filter-v1",
	}
	got, err := encodeReadinessRecord(input, time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	want := "{\"type\":\"readiness\",\"targetContainerId\":\"cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc\",\"interfaceName\":\"eth0\",\"filterIdentity\":\"dns-filter-v1\",\"readyAt\":\"2026-11-26T10:00:00.000Z\"}\n"
	if string(got) != want {
		t.Fatalf("encodeReadinessRecord() = %q, want %q", got, want)
	}
}

func TestEncodeTerminalRecordUsesExactNDJSONSchema(t *testing.T) {
	input := Invocation{
		MaximumDuration:           60 * time.Second,
		MaximumCapturedRecords:    2,
		MaximumEncodedOutputBytes: 1000,
	}
	captured := observercapture.CaptureResult{
		StartedAt:  time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC),
		StoppedAt:  time.Date(2026, 11, 26, 10, 0, 2, 0, time.UTC),
		StopReason: observercapture.CaptureStopRecordCount,
		Records: []observercapture.CapturedQuery{
			{ObservedAt: time.Date(2026, 11, 26, 10, 0, 1, 0, time.UTC), QueryName: "example.com.", QueryType: 1},
			{ObservedAt: time.Date(2026, 11, 26, 10, 0, 2, 0, time.UTC), QueryName: "example.net.", QueryType: 28},
		},
	}
	terminalCompletedAt := time.Date(2026, 11, 26, 10, 0, 3, 0, time.UTC)
	got, err := encodeTerminalRecord(input, captured, terminalCompletedAt, 197)
	if err != nil {
		t.Fatal(err)
	}
	want := "{\"type\":\"terminal\",\"startedAt\":\"2026-11-26T10:00:00.000Z\",\"captureDeadlineAt\":\"2026-11-26T10:01:00.000Z\",\"captureStoppedAt\":\"2026-11-26T10:00:02.000Z\",\"terminalCompletedAt\":\"2026-11-26T10:00:03.000Z\",\"startOutcome\":\"succeeded\",\"stopOutcome\":\"succeeded\",\"boundsReached\":[\"record_count\"],\"capturedRecordCount\":2,\"encodedOutputBytes\":197}\n"
	if string(got) != want {
		t.Fatalf("encodeTerminalRecord() = %q, want %q", got, want)
	}
}

func TestEncodeTerminalRecordDoesNotClaimEncodedOutputForRejectedOverflow(t *testing.T) {
	input := Invocation{
		MaximumDuration:           60 * time.Second,
		MaximumCapturedRecords:    10,
		MaximumEncodedOutputBytes: 1000,
	}
	captured := observercapture.CaptureResult{
		StartedAt:  time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC),
		StoppedAt:  time.Date(2026, 11, 26, 10, 0, 2, 0, time.UTC),
		StopReason: observercapture.CaptureStopEncodedOutputRejected,
		Records: []observercapture.CapturedQuery{
			{ObservedAt: time.Date(2026, 11, 26, 10, 0, 1, 0, time.UTC), QueryName: "example.com.", QueryType: 1},
		},
	}
	got, err := encodeTerminalRecord(input, captured, time.Date(2026, 11, 26, 10, 0, 3, 0, time.UTC), 99)
	if err != nil {
		t.Fatal(err)
	}
	var decoded terminalRecord
	if err := json.Unmarshal(got, &decoded); err != nil {
		t.Fatal(err)
	}
	if len(decoded.BoundsReached) != 0 || decoded.EncodedOutputBytes != 99 || decoded.CapturedRecordCount != 1 {
		t.Fatalf("terminal overflow evidence = %#v, want no bound marker with preserved admitted counts", decoded)
	}
}

func TestEncodeTerminalRecordMarksExactEncodedOutputBound(t *testing.T) {
	input := Invocation{
		MaximumDuration:           60 * time.Second,
		MaximumCapturedRecords:    10,
		MaximumEncodedOutputBytes: 99,
	}
	captured := observercapture.CaptureResult{
		StartedAt: time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC),
		StoppedAt: time.Date(2026, 11, 26, 10, 0, 2, 0, time.UTC),
		Records: []observercapture.CapturedQuery{
			{ObservedAt: time.Date(2026, 11, 26, 10, 0, 1, 0, time.UTC), QueryName: "example.com.", QueryType: 1},
		},
	}
	got, err := encodeTerminalRecord(input, captured, time.Date(2026, 11, 26, 10, 0, 3, 0, time.UTC), 99)
	if err != nil {
		t.Fatal(err)
	}
	var decoded terminalRecord
	if err := json.Unmarshal(got, &decoded); err != nil {
		t.Fatal(err)
	}
	if len(decoded.BoundsReached) != 1 || decoded.BoundsReached[0] != "encoded_output" || decoded.EncodedOutputBytes != 99 {
		t.Fatalf("terminal exact-output evidence = %#v, want exact encoded_output bound", decoded)
	}
}

type shortWriter struct {
	bytes []byte
}

func (w *shortWriter) Write(p []byte) (int, error) {
	if len(p) > 2 {
		p = p[:2]
	}
	w.bytes = append(w.bytes, p...)
	return len(p), nil
}

func TestWriteEvidenceWritesCompleteRecordAcrossShortWrites(t *testing.T) {
	writer := &shortWriter{}
	record := []byte("abcdef\n")
	if err := writeEvidence(writer, record); err != nil {
		t.Fatal(err)
	}
	if string(writer.bytes) != string(record) {
		t.Fatalf("writeEvidence() wrote %q, want %q", writer.bytes, record)
	}
}

type failingWriter struct {
	err error
}

func (w failingWriter) Write([]byte) (int, error) {
	return 0, w.err
}

func TestCaptureEvidenceDoesNotCommitRecordWhenWriteFails(t *testing.T) {
	writeError := errors.New("synthetic evidence write failure")
	evidence := newCaptureEvidence(failingWriter{err: writeError}, 1000)
	record := observercapture.CapturedQuery{
		ObservedAt: time.Date(2026, 11, 26, 10, 0, 1, 0, time.UTC),
		QueryName:  "example.com.",
		QueryType:  1,
	}
	admitted, err := evidence.admit(record)
	if !errors.Is(err, writeError) || admitted {
		t.Fatalf("capture admission = %v, %v, want false and writer error", admitted, err)
	}
	if evidence.encodedBytes != 0 || len(evidence.bytes) != 0 {
		t.Fatalf("capture evidence committed after write failure: %d bytes %q", evidence.encodedBytes, evidence.bytes)
	}
}

func TestEncodeTerminalRecordRejectsCompletionBeforeCaptureStop(t *testing.T) {
	input := Invocation{
		MaximumDuration:           60 * time.Second,
		MaximumCapturedRecords:    1,
		MaximumEncodedOutputBytes: 1000,
	}
	captured := observercapture.CaptureResult{
		StartedAt:  time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC),
		StoppedAt:  time.Date(2026, 11, 26, 10, 0, 0, 900000000, time.UTC),
		StopReason: observercapture.CaptureStopRecordCount,
	}
	terminalCompletedAt := time.Date(2026, 11, 26, 10, 0, 0, 800000000, time.UTC)
	if _, err := encodeTerminalRecord(input, captured, terminalCompletedAt, 0); err == nil {
		t.Fatal("encodeTerminalRecord accepted terminal completion before capture stop")
	}
}

func TestValidateSerializedTerminalChronologyRejectsCompletionBeforeStop(t *testing.T) {
	if err := validateSerializedTerminalChronology(
		"2026-11-26T10:00:00.900Z",
		"2026-11-26T10:00:00.800Z",
	); err == nil {
		t.Fatal("serialized terminal chronology accepted completion before capture stop")
	}
}

func TestEncodeTerminalRecordValidatesExactSerializedChronology(t *testing.T) {
	original := validateTerminalSerializedChronology
	defer func() { validateTerminalSerializedChronology = original }()

	called := false
	validateTerminalSerializedChronology = func(stopped, completed string) error {
		called = true
		if stopped != "2026-11-26T10:00:00.900Z" || completed != "2026-11-26T10:00:01.100Z" {
			t.Fatalf("serialized chronology = (%q,%q)", stopped, completed)
		}
		return nil
	}

	input := Invocation{
		MaximumDuration:           time.Second,
		MaximumCapturedRecords:    1,
		MaximumEncodedOutputBytes: 1000,
	}
	captured := observercapture.CaptureResult{
		StartedAt:  time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC),
		StoppedAt:  time.Date(2026, 11, 26, 10, 0, 0, 900000000, time.UTC),
		StopReason: observercapture.CaptureStopRecordCount,
	}
	if _, err := encodeTerminalRecord(input, captured, time.Date(2026, 11, 26, 10, 0, 1, 100000000, time.UTC), 0); err != nil {
		t.Fatal(err)
	}
	if !called {
		t.Fatal("encodeTerminalRecord did not validate serialized chronology")
	}
}

func TestEncodeTerminalRecordRawChronologyErrorIncludesTimestamps(t *testing.T) {
	input := Invocation{
		MaximumDuration:           time.Second,
		MaximumCapturedRecords:    1,
		MaximumEncodedOutputBytes: 1000,
	}
	captured := observercapture.CaptureResult{
		StartedAt:  time.Date(2026, 11, 26, 10, 0, 0, 0, time.UTC),
		StoppedAt:  time.Date(2026, 11, 26, 10, 0, 0, 900000000, time.UTC),
		StopReason: observercapture.CaptureStopRecordCount,
	}
	completed := time.Date(2026, 11, 26, 10, 0, 0, 800000000, time.UTC)
	_, err := encodeTerminalRecord(input, captured, completed, 0)
	if err == nil {
		t.Fatal("encodeTerminalRecord accepted reversed raw chronology")
	}
	message := err.Error()
	for _, want := range []string{
		"terminal completion precedes capture stop",
		"captureStoppedAt=2026-11-26T10:00:00.9Z",
		"terminalCompletedAt=2026-11-26T10:00:00.8Z",
	} {
		if !strings.Contains(message, want) {
			t.Fatalf("raw chronology error = %q, want %q", message, want)
		}
	}
}

func TestValidateSerializedTerminalChronologyErrorIncludesTimestamps(t *testing.T) {
	stopped := "2026-11-26T10:00:00.900Z"
	completed := "2026-11-26T10:00:00.800Z"
	err := validateSerializedTerminalChronology(stopped, completed)
	if err == nil {
		t.Fatal("serialized chronology accepted completion before capture stop")
	}
	message := err.Error()
	for _, want := range []string{
		"serialized terminal completion precedes capture stop",
		"captureStoppedAt=" + stopped,
		"terminalCompletedAt=" + completed,
	} {
		if !strings.Contains(message, want) {
			t.Fatalf("serialized chronology error = %q, want %q", message, want)
		}
	}
}
