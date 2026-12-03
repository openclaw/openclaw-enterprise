package observercapture

import (
	"encoding/binary"
	"errors"
	"fmt"
	"strings"
	"time"
)

type CapturedQuery struct {
	ObservedAt time.Time
	QueryName  string
	QueryType  uint16
}

func dnsQuestionOffset(message []byte) (int, error) {
	if len(message) < 12 {
		return 0, errors.New("DNS message is shorter than its header")
	}
	if binary.BigEndian.Uint16(message[4:6]) != 1 {
		return 0, errors.New("DNS message must contain exactly one question")
	}
	return 12, nil
}

func parseQueryName(message []byte, offset int) (string, int, error) {
	labels := make([]string, 0, 4)
	wireLength := 1
	for {
		if offset >= len(message) {
			return "", 0, errors.New("DNS question name is truncated")
		}
		length := int(message[offset])
		offset++
		if length == 0 {
			if len(labels) == 0 {
				return ".", offset, nil
			}
			return strings.ToLower(strings.Join(labels, ".") + "."), offset, nil
		}
		if length&0xc0 != 0 {
			return "", 0, errors.New("compressed DNS question name is not admitted")
		}
		if length > 63 || offset+length > len(message) {
			return "", 0, errors.New("DNS question label is invalid or truncated")
		}
		wireLength += 1 + length
		if wireLength > 255 {
			return "", 0, errors.New("DNS question name exceeds 255 wire bytes")
		}
		labels = append(labels, string(message[offset:offset+length]))
		offset += length
	}
}

func ParseDNSQuery(message []byte, observedAt time.Time) (CapturedQuery, error) {
	offset, err := dnsQuestionOffset(message)
	if err != nil {
		return CapturedQuery{}, err
	}
	name, offset, err := parseQueryName(message, offset)
	if err != nil {
		return CapturedQuery{}, err
	}
	if offset+4 > len(message) {
		return CapturedQuery{}, errors.New("DNS question type or class is truncated")
	}
	queryType := binary.BigEndian.Uint16(message[offset : offset+2])
	queryClass := binary.BigEndian.Uint16(message[offset+2 : offset+4])
	if queryClass != 1 {
		return CapturedQuery{}, errors.New("DNS question class is not IN")
	}
	return CapturedQuery{ObservedAt: observedAt, QueryName: name, QueryType: queryType}, nil
}

func ipv4PayloadOffset(frame []byte) (int, error) {
	if len(frame) < 34 {
		return 0, errors.New("captured frame is shorter than Ethernet plus minimum IPv4 header")
	}
	if binary.BigEndian.Uint16(frame[12:14]) != 0x0800 {
		return 0, errors.New("captured frame is not IPv4")
	}
	if frame[14]>>4 != 4 {
		return 0, errors.New("captured frame has an invalid IPv4 version")
	}
	headerLength := int(frame[14]&0x0f) * 4
	if headerLength < 20 || headerLength > 60 || 14+headerLength > len(frame) {
		return 0, fmt.Errorf("captured frame has invalid IPv4 header length %d", headerLength)
	}
	totalLength := int(binary.BigEndian.Uint16(frame[16:18]))
	if totalLength < headerLength || totalLength > len(frame)-14 {
		return 0, errors.New("captured frame has invalid IPv4 total length")
	}
	return 14 + headerLength, nil
}

func udpPayloadOffset(frame []byte) (int, error) {
	ipPayload, err := ipv4PayloadOffset(frame)
	if err != nil {
		return 0, err
	}
	if binary.BigEndian.Uint16(frame[20:22])&0x3fff != 0 {
		return 0, errors.New("captured IPv4 packet is a non-initial fragment")
	}
	if frame[23] != 17 {
		return 0, errors.New("captured IPv4 packet is not UDP")
	}
	if ipPayload+8 > len(frame) {
		return 0, errors.New("captured UDP header is truncated")
	}
	return ipPayload + 8, nil
}

func dnsPayload(frame []byte, resolverPort uint16) ([]byte, error) {
	udpPayload, err := udpPayloadOffset(frame)
	if err != nil {
		return nil, err
	}
	if binary.BigEndian.Uint32(frame[30:34]) != 0x7f00000b {
		return nil, errors.New("captured IPv4 destination is not the admitted DNS resolver")
	}
	if binary.BigEndian.Uint16(frame[udpPayload-6:udpPayload-4]) != resolverPort {
		return nil, errors.New("captured UDP destination port is not DNS")
	}
	ipPacketEnd := 14 + int(binary.BigEndian.Uint16(frame[16:18]))
	udpLength := int(binary.BigEndian.Uint16(frame[udpPayload-4 : udpPayload-2]))
	if udpLength < 8 || udpPayload+udpLength-8 > ipPacketEnd {
		return nil, errors.New("captured frame has invalid UDP length")
	}
	udpPacketEnd := udpPayload + udpLength - 8
	return frame[udpPayload:udpPacketEnd], nil
}

func ParseCapturedDNSQuery(frame []byte, observedAt time.Time) (CapturedQuery, error) {
	message, err := dnsPayload(frame, 53)
	if err != nil {
		return CapturedQuery{}, err
	}
	return ParseDNSQuery(message, observedAt)
}

func ParseCapturedDNSQueryV2(frame []byte, observedAt time.Time, resolverPort uint16) (CapturedQuery, error) {
	message, err := dnsPayload(frame, resolverPort)
	if err != nil {
		return CapturedQuery{}, err
	}
	return ParseDNSQuery(message, observedAt)
}
