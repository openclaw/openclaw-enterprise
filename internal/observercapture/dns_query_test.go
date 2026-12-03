package observercapture

import (
	"testing"
	"time"
)

func TestParseDNSQuery(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7, 69, 120, 97, 109, 112, 108, 101, 3, 67, 79, 77, 0, 0, 1, 0, 1}
	observedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	got, err := ParseDNSQuery(message, observedAt)
	if err != nil {
		t.Fatal(err)
	}
	if got.ObservedAt != observedAt || got.QueryName != "example.com." || got.QueryType != 1 {
		t.Fatalf("ParseDNSQuery() = %#v, want observed timestamp, example.com., type 1", got)
	}
}

func TestParseDNSQueryRejectsTruncatedHeader(t *testing.T) {
	if _, err := ParseDNSQuery(make([]byte, 11), time.Time{}); err == nil {
		t.Fatal("ParseDNSQuery accepted a truncated DNS header")
	}
}

func TestParseDNSQueryRejectsQuestionCountOtherThanOne(t *testing.T) {
	if _, err := ParseDNSQuery(make([]byte, 12), time.Time{}); err == nil {
		t.Fatal("ParseDNSQuery accepted a DNS message without exactly one question")
	}
}

func TestParseDNSQueryRejectsCompressedQuestionName(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0xc0, 0x00, 0, 1, 0, 1}
	if _, err := ParseDNSQuery(message, time.Time{}); err == nil {
		t.Fatal("ParseDNSQuery accepted a compressed DNS question name")
	}
}

func TestParseDNSQueryRejectsTruncatedTypeOrClass(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0}
	if _, err := ParseDNSQuery(message, time.Time{}); err == nil {
		t.Fatal("ParseDNSQuery accepted truncated QTYPE or QCLASS")
	}
}

func TestParseDNSQueryRejectsNonINClass(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 3}
	if _, err := ParseDNSQuery(message, time.Time{}); err == nil {
		t.Fatal("ParseDNSQuery accepted a non-IN DNS question")
	}
}

func capturedDNSFrame(payload []byte) []byte {
	frame := make([]byte, 14+20+8+len(payload))
	frame[12], frame[13] = 0x08, 0x00
	frame[14] = 0x45
	totalLength := 20 + 8 + len(payload)
	frame[16], frame[17] = byte(totalLength>>8), byte(totalLength)
	frame[23] = 17
	copy(frame[30:34], []byte{127, 0, 0, 11})
	frame[36], frame[37] = 0, 53
	udpLength := 8 + len(payload)
	frame[38], frame[39] = byte(udpLength>>8), byte(udpLength)
	copy(frame[42:], payload)
	return frame
}

func TestParseCapturedDNSQuery(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7, 69, 120, 97, 109, 112, 108, 101, 3, 67, 79, 77, 0, 0, 1, 0, 1}
	observedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	got, err := ParseCapturedDNSQuery(capturedDNSFrame(message), observedAt)
	if err != nil {
		t.Fatal(err)
	}
	if got.ObservedAt != observedAt || got.QueryName != "example.com." || got.QueryType != 1 {
		t.Fatalf("ParseCapturedDNSQuery() = %#v, want observed timestamp, example.com., type 1", got)
	}
}

func TestParseCapturedDNSQueryRejectsOtherResolver(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1}
	frame := capturedDNSFrame(message)
	copy(frame[30:34], []byte{127, 0, 0, 12})
	if _, err := ParseCapturedDNSQuery(frame, time.Time{}); err == nil {
		t.Fatal("ParseCapturedDNSQuery accepted a non-admitted DNS resolver")
	}
}

func TestParseCapturedDNSQueryRejectsOtherPort(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1}
	frame := capturedDNSFrame(message)
	frame[36], frame[37] = 0, 54
	if _, err := ParseCapturedDNSQuery(frame, time.Time{}); err == nil {
		t.Fatal("ParseCapturedDNSQuery accepted a non-admitted UDP destination port")
	}
}

func TestParseCapturedDNSQueryRejectsNonInitialFragment(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1}
	frame := capturedDNSFrame(message)
	frame[20], frame[21] = 0, 1
	if _, err := ParseCapturedDNSQuery(frame, time.Time{}); err == nil {
		t.Fatal("ParseCapturedDNSQuery accepted a non-initial IPv4 fragment")
	}
}

func TestParseCapturedDNSQueryRejectsNonUDP(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1}
	frame := capturedDNSFrame(message)
	frame[23] = 6
	if _, err := ParseCapturedDNSQuery(frame, time.Time{}); err == nil {
		t.Fatal("ParseCapturedDNSQuery accepted a non-UDP IPv4 packet")
	}
}

func TestParseCapturedDNSQueryRejectsInitialFragmentWithMoreFragments(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1}
	frame := capturedDNSFrame(message)
	frame[20], frame[21] = 0x20, 0x00
	if _, err := ParseCapturedDNSQuery(frame, time.Time{}); err == nil {
		t.Fatal("ParseCapturedDNSQuery accepted an initial IPv4 fragment with more fragments")
	}
}

func TestParseCapturedDNSQueryRejectsIPv4TotalLengthShorterThanPacket(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1}
	frame := capturedDNSFrame(message)
	frame[16], frame[17] = 0, 28
	if _, err := ParseCapturedDNSQuery(frame, time.Time{}); err == nil {
		t.Fatal("ParseCapturedDNSQuery accepted DNS bytes beyond the declared IPv4 total length")
	}
}

func TestParseCapturedDNSQueryRejectsUDPLengthShorterThanPacket(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1}
	frame := capturedDNSFrame(message)
	frame[38], frame[39] = 0, 8
	if _, err := ParseCapturedDNSQuery(frame, time.Time{}); err == nil {
		t.Fatal("ParseCapturedDNSQuery accepted DNS bytes beyond the declared UDP length")
	}
}

func TestParseCapturedDNSQueryV2AcceptsDiscoveredResolverPortWithoutWeakeningV1(t *testing.T) {
	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7, 69, 120, 97, 109, 112, 108, 101, 3, 67, 79, 77, 0, 0, 1, 0, 1}
	frame := capturedDNSFrame(message)
	frame[36], frame[37] = 0xeb, 0x61
	observedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)

	if _, err := ParseCapturedDNSQuery(frame, observedAt); err == nil {
		t.Fatal("V1 parser accepted the V2 resolver port")
	}

	got, err := ParseCapturedDNSQueryV2(frame, observedAt, 60257)
	if err != nil {
		t.Fatal(err)
	}
	if got.ObservedAt != observedAt || got.QueryName != "example.com." || got.QueryType != 1 {
		t.Fatalf("ParseCapturedDNSQueryV2() = %#v, want observed timestamp, example.com., type 1", got)
	}
}
