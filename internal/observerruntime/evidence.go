package observerruntime

import (
	"encoding/json"
	"fmt"
	"io"
	"time"

	"github.com/openclaw/openclaw-enterprise/internal/observercapture"
)

type captureRecord struct {
	Type       string `json:"type"`
	ObservedAt string `json:"observedAt"`
	QueryName  string `json:"queryName"`
	QueryType  uint16 `json:"queryType"`
}

func encodeCaptureRecord(record observercapture.CapturedQuery) ([]byte, error) {
	encoded, err := json.Marshal(captureRecord{Type: "capture", ObservedAt: record.ObservedAt.UTC().Format("2006-01-02T15:04:05.000Z07:00"), QueryName: record.QueryName, QueryType: record.QueryType})
	if err != nil {
		return nil, err
	}
	return append(encoded, '\n'), nil
}

type captureEvidence struct {
	writer       io.Writer
	maximumBytes int64
	encodedBytes int64
	bytes        []byte
}

func newCaptureEvidence(writer io.Writer, maximumBytes int64) *captureEvidence {
	return &captureEvidence{writer: writer, maximumBytes: maximumBytes}
}

func (e *captureEvidence) admit(record observercapture.CapturedQuery) (bool, error) {
	encoded, err := encodeCaptureRecord(record)
	if err != nil {
		return false, err
	}
	recordBytes := int64(len(encoded))
	if e.encodedBytes > e.maximumBytes || recordBytes > e.maximumBytes-e.encodedBytes {
		return false, nil
	}
	if err := writeEvidence(e.writer, encoded); err != nil {
		return false, err
	}
	e.bytes = append(e.bytes, encoded...)
	e.encodedBytes += recordBytes
	return true, nil
}

type readinessRecord struct {
	Type              string `json:"type"`
	TargetContainerID string `json:"targetContainerId"`
	InterfaceName     string `json:"interfaceName"`
	FilterIdentity    string `json:"filterIdentity"`
	ReadyAt           string `json:"readyAt"`
}

func encodeReadinessRecord(input Invocation, readyAt time.Time) ([]byte, error) {
	encoded, err := json.Marshal(readinessRecord{
		Type:              "readiness",
		TargetContainerID: input.TargetContainerID,
		InterfaceName:     input.InterfaceName,
		FilterIdentity:    input.FilterIdentity,
		ReadyAt:           readyAt.UTC().Format("2006-01-02T15:04:05.000Z07:00"),
	})
	if err != nil {
		return nil, err
	}
	return append(encoded, '\n'), nil
}

type terminalRecord struct {
	Type                string   `json:"type"`
	StartedAt           string   `json:"startedAt"`
	CaptureDeadlineAt   string   `json:"captureDeadlineAt"`
	CaptureStoppedAt    string   `json:"captureStoppedAt"`
	TerminalCompletedAt string   `json:"terminalCompletedAt"`
	StartOutcome        string   `json:"startOutcome"`
	StopOutcome         string   `json:"stopOutcome"`
	BoundsReached       []string `json:"boundsReached"`
	CapturedRecordCount int      `json:"capturedRecordCount"`
	EncodedOutputBytes  int64    `json:"encodedOutputBytes"`
}

const observerEvidenceTimestampLayout = "2006-01-02T15:04:05.000Z07:00"

func validateSerializedTerminalChronology(captureStoppedAt, terminalCompletedAt string) error {
	stopped, err := time.Parse(observerEvidenceTimestampLayout, captureStoppedAt)
	if err != nil {
		return fmt.Errorf("invalid serialized capture stop: %w", err)
	}
	completed, err := time.Parse(observerEvidenceTimestampLayout, terminalCompletedAt)
	if err != nil {
		return fmt.Errorf("invalid serialized terminal completion: %w", err)
	}
	if completed.Before(stopped) {
		return fmt.Errorf("serialized terminal completion precedes capture stop: captureStoppedAt=%s terminalCompletedAt=%s", captureStoppedAt, terminalCompletedAt)
	}
	return nil
}

var validateTerminalSerializedChronology = validateSerializedTerminalChronology

func encodeTerminalRecord(input Invocation, captured observercapture.CaptureResult, terminalCompletedAt time.Time, encodedOutputBytes int64) ([]byte, error) {
	if terminalCompletedAt.Before(captured.StoppedAt) {
		return nil, fmt.Errorf("terminal completion precedes capture stop: captureStoppedAt=%s terminalCompletedAt=%s", captured.StoppedAt.UTC().Format(time.RFC3339Nano), terminalCompletedAt.UTC().Format(time.RFC3339Nano))
	}
	captureStoppedAt := captured.StoppedAt.UTC().Format(observerEvidenceTimestampLayout)
	serializedTerminalCompletedAt := terminalCompletedAt.UTC().Format(observerEvidenceTimestampLayout)
	if err := validateTerminalSerializedChronology(captureStoppedAt, serializedTerminalCompletedAt); err != nil {
		return nil, err
	}
	boundsReached := make([]string, 0, 3)
	switch captured.StopReason {
	case observercapture.CaptureStopDuration:
		boundsReached = append(boundsReached, "duration")
	case observercapture.CaptureStopRecordCount:
		boundsReached = append(boundsReached, "record_count")
	}
	if encodedOutputBytes == input.MaximumEncodedOutputBytes {
		boundsReached = append(boundsReached, "encoded_output")
	}
	record := terminalRecord{
		Type:                "terminal",
		StartedAt:           captured.StartedAt.UTC().Format(observerEvidenceTimestampLayout),
		CaptureDeadlineAt:   captured.StartedAt.Add(input.MaximumDuration).UTC().Format(observerEvidenceTimestampLayout),
		CaptureStoppedAt:    captureStoppedAt,
		TerminalCompletedAt: serializedTerminalCompletedAt,
		StartOutcome:        "succeeded",
		StopOutcome:         "succeeded",
		BoundsReached:       boundsReached,
		CapturedRecordCount: len(captured.Records),
		EncodedOutputBytes:  encodedOutputBytes,
	}
	encoded, err := json.Marshal(record)
	if err != nil {
		return nil, err
	}
	return append(encoded, '\n'), nil
}

func writeEvidence(writer io.Writer, evidence []byte) error {
	for len(evidence) != 0 {
		written, err := writer.Write(evidence)
		if err != nil {
			return err
		}
		if written <= 0 || written > len(evidence) {
			return io.ErrShortWrite
		}
		evidence = evidence[written:]
	}
	return nil
}
