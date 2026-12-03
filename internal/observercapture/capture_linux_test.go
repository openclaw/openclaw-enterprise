//go:build linux

package observercapture

import (
	"context"
	"errors"
	"fmt"
	"io"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/unix"
)

func TestNetworkUint16ForEthernetProtocol(t *testing.T) {
	if got := networkUint16(uint16(unix.ETH_P_ALL)); got != 0x0300 {
		t.Fatalf("networkUint16(ETH_P_ALL) = %#04x, want 0x0300", got)
	}
}

func TestDNSFilterV1InstructionCount(t *testing.T) {
	if got := len(dnsFilterV1()); got != 13 {
		t.Fatalf("dnsFilterV1 instruction count = %d, want 13", got)
	}
}

func TestDNSFilterV1BranchOffsets(t *testing.T) {
	filter := dnsFilterV1()
	checks := []struct {
		index  int
		jt, jf uint8
	}{
		{1, 0, 10},
		{3, 0, 8},
		{5, 6, 0},
		{8, 0, 3},
		{10, 0, 1},
	}
	for _, check := range checks {
		if got := filter[check.index]; got.Jt != check.jt || got.Jf != check.jf {
			t.Fatalf("instruction %d jumps = (%d,%d), want (%d,%d)", check.index, got.Jt, got.Jf, check.jt, check.jf)
		}
	}
}

func TestDNSFilterV1TerminalReturns(t *testing.T) {
	filter := dnsFilterV1()
	if got := filter[11]; got.Code != unix.BPF_RET|unix.BPF_K || got.K != 353 {
		t.Fatalf("accept instruction = %#v, want RET 353", got)
	}
	if got := filter[12]; got.Code != unix.BPF_RET|unix.BPF_K || got.K != 0 {
		t.Fatalf("reject instruction = %#v, want RET 0", got)
	}
}

func TestDNSFilterV1Predicates(t *testing.T) {
	filter := dnsFilterV1()
	checks := []struct {
		index int
		code  uint16
		k     uint32
	}{
		{0, unix.BPF_LD | unix.BPF_H | unix.BPF_ABS, 12},
		{1, unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, unix.ETH_P_IP},
		{2, unix.BPF_LD | unix.BPF_B | unix.BPF_ABS, 23},
		{3, unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, unix.IPPROTO_UDP},
		{4, unix.BPF_LD | unix.BPF_H | unix.BPF_ABS, 20},
		{5, unix.BPF_JMP | unix.BPF_JSET | unix.BPF_K, unix.IP_OFFMASK},
		{6, unix.BPF_LDX | unix.BPF_B | unix.BPF_MSH, 14},
		{7, unix.BPF_LD | unix.BPF_H | unix.BPF_IND, 16},
		{8, unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, 53},
		{9, unix.BPF_LD | unix.BPF_W | unix.BPF_ABS, 30},
		{10, unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, 0x7f00000b},
	}
	for _, check := range checks {
		if got := filter[check.index]; got.Code != check.code || got.K != check.k {
			t.Fatalf("instruction %d = %#v, want code=%#x k=%#x", check.index, got, check.code, check.k)
		}
	}
}
func TestDNSFilterV2UsesDiscoveredResolverEndpoint(t *testing.T) {
	filter := dnsFilterV2(39736)
	if got := filter[8]; got.Code != unix.BPF_JMP|unix.BPF_JEQ|unix.BPF_K || got.K != 39736 {
		t.Fatalf("destination-port instruction = %#v, want discovered UDP port 39736", got)
	}
	if got := filter[10]; got.Code != unix.BPF_JMP|unix.BPF_JEQ|unix.BPF_K || got.K != 0x7f00000b {
		t.Fatalf("resolver-address instruction = %#v, want 127.0.0.11", got)
	}
}
func TestDNSFilterV2OtherwiseMatchesV1(t *testing.T) {
	v1 := dnsFilterV1()
	v2 := dnsFilterV2(39736)
	if len(v2) != len(v1) {
		t.Fatalf("instruction count = %d, want %d", len(v2), len(v1))
	}
	for i := range v1 {
		if i == 8 {
			continue
		}
		if v2[i] != v1[i] {
			t.Fatalf("instruction %d = %#v, want %#v", i, v2[i], v1[i])
		}
	}
	if v2[8].Code != v1[8].Code || v2[8].Jt != v1[8].Jt || v2[8].Jf != v1[8].Jf || v2[8].K != 39736 {
		t.Fatalf("destination-port instruction = %#v, want V1 shape with runtime port 39736", v2[8])
	}
}
func TestAttachDNSFilterV2UsesRuntimePort(t *testing.T) {
	called := false
	setter := func(fd, level, option int, program *unix.SockFprog) error {
		called = true
		if fd != 7 || level != unix.SOL_SOCKET || option != unix.SO_ATTACH_FILTER {
			t.Fatalf("setter args = (%d,%d,%d)", fd, level, option)
		}
		if program == nil || program.Len != 13 {
			t.Fatalf("filter program = %#v, want 13 instructions", program)
		}
		filter := unsafe.Slice(program.Filter, int(program.Len))
		if filter[8].K != 39736 {
			t.Fatalf("destination port = %d, want 39736", filter[8].K)
		}
		called = true
		return nil
	}
	if err := attachDNSFilterV2With(7, 39736, setter); err != nil {
		t.Fatal(err)
	}
	if !called {
		t.Fatal("V2 filter setter was not called")
	}
}
func TestAttachDNSFilterV2PropagatesSetterFailure(t *testing.T) {
	setErr := errors.New("synthetic filter attach failure")
	setter := func(int, int, int, *unix.SockFprog) error { return setErr }
	if err := attachDNSFilterV2With(7, 39736, setter); !errors.Is(err, setErr) {
		t.Fatalf("attach error = %v, want synthetic filter attach failure", err)
	}
}

func TestOpenDNSFilterV2SocketDiscoversAttachesAndRevalidates(t *testing.T) {
	var calls []string
	endpoint := dnsFilterV2ResolverEndpoint{Port: 39736, Inode: 2633228}
	discoveries := 0
	discover := func() (dnsFilterV2ResolverEndpoint, error) {
		discoveries++
		calls = append(calls, "discover")
		return endpoint, nil
	}
	index := func(name string) (int, error) { calls = append(calls, "interface:"+name); return 2, nil }
	open := func() (int, error) { calls = append(calls, "open"); return 7, nil }
	bind := func(fd, ifindex int) error { calls = append(calls, fmt.Sprintf("bind:%d:%d", fd, ifindex)); return nil }
	attach := func(fd int, port uint16) error {
		calls = append(calls, fmt.Sprintf("attach:%d:%d", fd, port))
		return nil
	}
	closeSocket := func(fd int) error { calls = append(calls, fmt.Sprintf("close:%d", fd)); return nil }
	gotFD, gotEndpoint, err := openDNSFilterV2SocketWith("lo", discover, index, open, bind, attach, closeSocket)
	if err != nil {
		t.Fatal(err)
	}
	if gotFD != 7 || gotEndpoint != endpoint || discoveries != 2 {
		t.Fatalf("result = fd=%d endpoint=%#v discoveries=%d", gotFD, gotEndpoint, discoveries)
	}
	want := []string{"discover", "interface:lo", "open", "bind:7:2", "attach:7:39736", "discover"}
	if strings.Join(calls, "|") != strings.Join(want, "|") {
		t.Fatalf("calls = %#v, want %#v", calls, want)
	}
}
func TestOpenDNSFilterV2SocketRejectsChangedEndpointAndCloses(t *testing.T) {
	first := dnsFilterV2ResolverEndpoint{Port: 39736, Inode: 2633228}
	second := dnsFilterV2ResolverEndpoint{Port: 39736, Inode: 2633229}
	discoveries := 0
	discover := func() (dnsFilterV2ResolverEndpoint, error) {
		discoveries++
		if discoveries == 1 {
			return first, nil
		}
		return second, nil
	}
	closed := false
	closeSocket := func(fd int) error {
		if fd != 7 {
			t.Fatalf("close fd = %d, want 7", fd)
		}
		closed = true
		return nil
	}
	fd, _, err := openDNSFilterV2SocketWith("lo", discover, func(string) (int, error) { return 2, nil }, func() (int, error) { return 7, nil }, func(int, int) error { return nil }, func(int, uint16) error { return nil }, closeSocket)
	if err == nil {
		t.Fatal("V2 socket establishment accepted changed resolver endpoint")
	}
	if fd != -1 {
		t.Fatalf("fd = %d, want -1", fd)
	}
	if !closed {
		t.Fatal("V2 socket was not closed after resolver endpoint changed")
	}
}

func TestOpenDNSFilterV2SocketClosesAfterPostOpenFailure(t *testing.T) {
	endpoint := dnsFilterV2ResolverEndpoint{Port: 39736, Inode: 2633228}
	failErr := errors.New("synthetic post-open failure")
	tests := []struct {
		name     string
		bind     func(int, int) error
		attach   func(int, uint16) error
		discover func() (dnsFilterV2ResolverEndpoint, error)
	}{
		{name: "bind", bind: func(int, int) error { return failErr }, attach: func(int, uint16) error { return nil }, discover: func() (dnsFilterV2ResolverEndpoint, error) { return endpoint, nil }},
		{name: "attach", bind: func(int, int) error { return nil }, attach: func(int, uint16) error { return failErr }, discover: func() (dnsFilterV2ResolverEndpoint, error) { return endpoint, nil }},
		{name: "revalidation", bind: func(int, int) error { return nil }, attach: func(int, uint16) error { return nil }, discover: func() func() (dnsFilterV2ResolverEndpoint, error) {
			calls := 0
			return func() (dnsFilterV2ResolverEndpoint, error) {
				calls++
				if calls == 1 {
					return endpoint, nil
				}
				return dnsFilterV2ResolverEndpoint{}, failErr
			}
		}()},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			closed := false
			closeSocket := func(fd int) error {
				if fd != 7 {
					t.Fatalf("close fd = %d, want 7", fd)
				}
				closed = true
				return nil
			}
			fd, _, err := openDNSFilterV2SocketWith("lo", tc.discover, func(string) (int, error) { return 2, nil }, func() (int, error) { return 7, nil }, tc.bind, tc.attach, closeSocket)
			if !errors.Is(err, failErr) {
				t.Fatalf("error = %v, want synthetic post-open failure", err)
			}
			if fd != -1 {
				t.Fatalf("fd = %d, want -1", fd)
			}
			if !closed {
				t.Fatal("V2 socket was not closed after post-open failure")
			}
		})
	}
}

func TestOpenDNSFilterV2SocketRejectsPreOpenFailureWithoutClose(t *testing.T) {
	endpoint := dnsFilterV2ResolverEndpoint{Port: 39736, Inode: 2633228}
	failErr := errors.New("synthetic pre-open failure")
	tests := []struct {
		name     string
		discover dnsFilterV2Discover
		index    dnsFilterV2InterfaceIndex
		open     dnsFilterV2Open
	}{
		{name: "initial discovery", discover: func() (dnsFilterV2ResolverEndpoint, error) { return dnsFilterV2ResolverEndpoint{}, failErr }, index: func(string) (int, error) { t.Fatal("interface lookup called after discovery failure"); return 0, nil }, open: func() (int, error) { t.Fatal("socket open called after discovery failure"); return -1, nil }},
		{name: "interface resolution", discover: func() (dnsFilterV2ResolverEndpoint, error) { return endpoint, nil }, index: func(string) (int, error) { return 0, failErr }, open: func() (int, error) { t.Fatal("socket open called after interface failure"); return -1, nil }},
		{name: "socket open", discover: func() (dnsFilterV2ResolverEndpoint, error) { return endpoint, nil }, index: func(string) (int, error) { return 2, nil }, open: func() (int, error) { return -1, failErr }},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			closeSocket := func(fd int) error {
				t.Fatalf("close called for unowned fd %d", fd)
				return nil
			}
			fd, _, err := openDNSFilterV2SocketWith("lo", tc.discover, tc.index, tc.open, func(int, int) error { t.Fatal("bind called before socket ownership"); return nil }, func(int, uint16) error { t.Fatal("attach called before socket ownership"); return nil }, closeSocket)
			if !errors.Is(err, failErr) {
				t.Fatalf("error = %v, want synthetic pre-open failure", err)
			}
			if fd != -1 {
				t.Fatalf("fd = %d, want -1", fd)
			}
		})
	}
}

func TestOpenDNSFilterV2SocketUsesProductionComposition(t *testing.T) {
	var calls []string
	endpoint := dnsFilterV2ResolverEndpoint{Port: 39736, Inode: 2633228}
	originalDiscover, originalIndex, originalOpen, originalBind, originalAttach, originalClose := discoverDNSFilterV2Endpoint, resolveDNSFilterV2InterfaceIndex, openDNSFilterV2PacketSocket, bindDNSFilterV2PacketSocket, attachDNSFilterV2PacketFilter, closeDNSFilterV2PacketSocket
	defer func() {
		discoverDNSFilterV2Endpoint, resolveDNSFilterV2InterfaceIndex, openDNSFilterV2PacketSocket, bindDNSFilterV2PacketSocket, attachDNSFilterV2PacketFilter, closeDNSFilterV2PacketSocket = originalDiscover, originalIndex, originalOpen, originalBind, originalAttach, originalClose
	}()
	discoverDNSFilterV2Endpoint = func() (dnsFilterV2ResolverEndpoint, error) { calls = append(calls, "discover"); return endpoint, nil }
	resolveDNSFilterV2InterfaceIndex = func(name string) (int, error) { calls = append(calls, "interface:"+name); return 2, nil }
	openDNSFilterV2PacketSocket = func() (int, error) { calls = append(calls, "open"); return 7, nil }
	bindDNSFilterV2PacketSocket = func(fd, ifindex int) error { calls = append(calls, fmt.Sprintf("bind:%d:%d", fd, ifindex)); return nil }
	attachDNSFilterV2PacketFilter = func(fd int, port uint16) error {
		calls = append(calls, fmt.Sprintf("attach:%d:%d", fd, port))
		return nil
	}
	closeDNSFilterV2PacketSocket = func(fd int) error { calls = append(calls, fmt.Sprintf("close:%d", fd)); return nil }
	fd, gotEndpoint, err := openDNSFilterV2Socket("lo")
	if err != nil {
		t.Fatal(err)
	}
	if fd != 7 || gotEndpoint != endpoint {
		t.Fatalf("result = fd=%d endpoint=%#v", fd, gotEndpoint)
	}
	want := []string{"discover", "interface:lo", "open", "bind:7:2", "attach:7:39736", "discover"}
	if strings.Join(calls, "|") != strings.Join(want, "|") {
		t.Fatalf("calls = %#v, want %#v", calls, want)
	}
}

func TestDiscoverDNSFilterV2ResolverEndpoint(t *testing.T) {
	input := "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n  41: 020016AC:C350 00000000:0000 07 00000000:00000000 00:00000000 00000000  1000        0 999999 2 0000000000000000 0\n1743: 0B00007F:8.UA03 00000000:0000 07 00000000:00000000 00:00000000 00000000     0        0 1718823 2 0000000000000000 0\n"
	endpoint, err := discoverDNSFilterV2ResolverEndpoint(strings.NewReader(strings.ReplaceAll(input, "8.UA03", "89F3")))
	if err != nil {
		t.Fatal(err)
	}
	if endpoint.Port != 35315 || endpoint.Inode != 1718823 {
		t.Fatalf("resolver endpoint = %#v, want port 35315 inode 1718823", endpoint)
	}
}
func TestDiscoverDNSFilterV2ResolverEndpointRejectsUnavailableOrAmbiguous(t *testing.T) {
	for _, input := range []string{
		"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n  41: 020016AC:C350 00000000:0000 07 00000000:00000000 00:00000000 00000000 1000 0 999999 2 0000000000000000 0\n",
		"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n1743: 0B00007F:89F3 00000000:0000 07 00000000:00000000 00:00000000 00000000 0 0 1718823 2 0000000000000000 0\n1744: 0B00007F:C350 00000000:0000 07 00000000:00000000 00:00000000 00000000 65532 0 1719999 2 0000000000000000 0\n",
	} {
		if _, err := discoverDNSFilterV2ResolverEndpoint(strings.NewReader(input)); err == nil {
			t.Fatal("resolver discovery accepted unavailable or ambiguous endpoint")
		}
	}
}
func TestDiscoverDNSFilterV2ResolverEndpointRejectsMalformedCandidate(t *testing.T) {
	for _, input := range []string{
		"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n1743: 0B00007F:ZZZZ 00000000:0000 07 00000000:00000000 00:00000000 00000000 0 0 1718823 2 0000000000000000 0\n",
		"  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n1743: 0B00007F:89F3 00000000:0000 07 00000000:00000000 00:00000000 00000000 0 0 not-an-inode 2 0000000000000000 0\n",
	} {
		if _, err := discoverDNSFilterV2ResolverEndpoint(strings.NewReader(input)); err == nil {
			t.Fatal("resolver discovery accepted malformed matching candidate")
		}
	}
}
func TestDiscoverDNSFilterV2ResolverEndpointRejectsTruncatedMatchingCandidate(t *testing.T) {
	input := "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n1743: 0B00007F:89F3 00000000:0000 07\n"
	if _, err := discoverDNSFilterV2ResolverEndpoint(strings.NewReader(input)); err == nil {
		t.Fatal("resolver discovery accepted truncated matching candidate")
	}
}
func TestReadDNSFilterV2ResolverEndpointUsesFixedUDPTableAndCloses(t *testing.T) {
	input := "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n1743: 0B00007F:89F3 00000000:0000 07 00000000:00000000 00:00000000 00000000 0 0 1718823 2 0000000000000000 0\n"
	closed := false
	opener := func(path string) (io.ReadCloser, error) {
		if path != "/proc/net/udp" {
			t.Fatalf("open path = %q, want /proc/net/udp", path)
		}
		return &trackingReadCloser{Reader: strings.NewReader(input), closed: &closed}, nil
	}
	endpoint, err := readDNSFilterV2ResolverEndpoint(opener)
	if err != nil {
		t.Fatal(err)
	}
	if endpoint.Port != 35315 || endpoint.Inode != 1718823 {
		t.Fatalf("resolver endpoint = %#v, want port 35315 inode 1718823", endpoint)
	}
	if !closed {
		t.Fatal("resolver UDP table reader was not closed")
	}
}

type trackingReadCloser struct {
	io.Reader
	closed   *bool
	closeErr error
}

func (r *trackingReadCloser) Close() error {
	*r.closed = true
	return r.closeErr
}
func TestReadDNSFilterV2ResolverEndpointRejectsOpenFailure(t *testing.T) {
	openErr := errors.New("synthetic open failure")
	opener := func(path string) (io.ReadCloser, error) {
		if path != "/proc/net/udp" {
			t.Fatalf("open path = %q, want /proc/net/udp", path)
		}
		return nil, openErr
	}
	if _, err := readDNSFilterV2ResolverEndpoint(opener); !errors.Is(err, openErr) {
		t.Fatalf("read error = %v, want synthetic open failure", err)
	}
}

func TestReadDNSFilterV2ResolverEndpointRejectsCloseFailure(t *testing.T) {
	input := "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n1743: 0B00007F:89F3 00000000:0000 07 00000000:00000000 00:00000000 00000000 0 0 1718823 2 0000000000000000 0\n"
	closeErr := errors.New("synthetic close failure")
	closed := false
	opener := func(string) (io.ReadCloser, error) {
		return &trackingReadCloser{Reader: strings.NewReader(input), closed: &closed, closeErr: closeErr}, nil
	}
	if _, err := readDNSFilterV2ResolverEndpoint(opener); !errors.Is(err, closeErr) {
		t.Fatalf("read error = %v, want synthetic close failure", err)
	}
	if !closed {
		t.Fatal("resolver UDP table reader was not closed")
	}
}

func TestCurrentDNSFilterV2ResolverEndpointUsesConfiguredOpener(t *testing.T) {
	input := "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt uid timeout inode\n1743: 0B00007F:89F3 00000000:0000 07 00000000:00000000 00:00000000 00000000 0 0 1718823 2 0000000000000000 0\n"
	closed := false
	original := openDNSFilterV2UDPTable
	openDNSFilterV2UDPTable = func(path string) (io.ReadCloser, error) {
		if path != "/proc/net/udp" {
			t.Fatalf("open path = %q, want /proc/net/udp", path)
		}
		return &trackingReadCloser{Reader: strings.NewReader(input), closed: &closed}, nil
	}
	defer func() { openDNSFilterV2UDPTable = original }()
	endpoint, err := currentDNSFilterV2ResolverEndpoint()
	if err != nil {
		t.Fatal(err)
	}
	if endpoint.Port != 35315 || endpoint.Inode != 1718823 {
		t.Fatalf("resolver endpoint = %#v, want port 35315 inode 1718823", endpoint)
	}
	if !closed {
		t.Fatal("resolver UDP table reader was not closed")
	}
}

func TestCaptureTiming(t *testing.T) {
	now := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	startedAt, deadline, err := captureTiming(CaptureLimits{MaximumDuration: 5 * time.Second, MaximumRecords: 1}, now)
	if err != nil {
		t.Fatal(err)
	}
	if startedAt != now || deadline != now.Add(5*time.Second) {
		t.Fatalf("captureTiming() = (%s,%s), want (%s,%s)", startedAt, deadline, now, now.Add(5*time.Second))
	}
}

func TestCaptureTimingRejectsInvalidLimits(t *testing.T) {
	cases := []CaptureLimits{
		{MaximumDuration: 0, MaximumRecords: 1},
		{MaximumDuration: -time.Second, MaximumRecords: 1},
		{MaximumDuration: time.Second, MaximumRecords: 0},
		{MaximumDuration: time.Second, MaximumRecords: -1},
	}
	for _, limits := range cases {
		if _, _, err := captureTiming(limits, time.Time{}); err == nil {
			t.Fatalf("captureTiming accepted invalid limits: %#v", limits)
		}
	}
}

func TestCaptureLoopStopsAtRecordLimit(t *testing.T) {
	times := []time.Time{
		time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC),
		time.Date(2026, 11, 26, 6, 30, 1, 0, time.UTC),
		time.Date(2026, 11, 26, 6, 30, 2, 0, time.UTC),
		time.Date(2026, 11, 26, 6, 30, 3, 0, time.UTC),
	}
	next := 0
	now := func() time.Time { value := times[next]; next++; return value }
	calls := 0
	receive := func(_ int, observedAt, _ time.Time) (CapturedQuery, bool, error) {
		calls++
		return CapturedQuery{ObservedAt: observedAt, QueryName: "example.com.", QueryType: 1}, true, nil
	}
	got, err := captureLoop(7, CaptureLimits{MaximumDuration: 10 * time.Second, MaximumRecords: 2}, now, receive, admitEveryCapturedQuery)
	if err != nil {
		t.Fatal(err)
	}
	if calls != 2 || len(got.Records) != 2 || got.StartedAt != times[0] || got.StoppedAt != times[3] || got.StopReason != "record_count" {
		t.Fatalf("captureLoop() = %#v with %d receives, want two records and record-limit termination", got, calls)
	}
	if got.Records[0].ObservedAt != times[1] || got.Records[1].ObservedAt != times[2] {
		t.Fatalf("record observation times = (%s,%s), want (%s,%s)", got.Records[0].ObservedAt, got.Records[1].ObservedAt, times[1], times[2])
	}
}
func TestCaptureLoopStopsBeforeRejectedRecord(t *testing.T) {
	startedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	times := []time.Time{startedAt, startedAt.Add(time.Second), startedAt.Add(2 * time.Second), startedAt.Add(3 * time.Second)}
	next := 0
	now := func() time.Time { value := times[next]; next++; return value }
	receives := 0
	receive := func(_ int, observedAt, _ time.Time) (CapturedQuery, bool, error) {
		receives++
		return CapturedQuery{ObservedAt: observedAt, QueryName: "example.com.", QueryType: 1}, true, nil
	}
	admissions := 0
	admit := func(CapturedQuery) (bool, error) {
		admissions++
		return admissions == 1, nil
	}
	got, err := captureLoop(7, CaptureLimits{MaximumDuration: 10 * time.Second, MaximumRecords: 3}, now, receive, admit)
	if err != nil {
		t.Fatal(err)
	}
	if receives != 2 || admissions != 2 || len(got.Records) != 1 || got.Records[0].ObservedAt != times[1] || got.StoppedAt != times[3] || got.StopReason != "encoded_output_rejected" {
		t.Fatalf("captureLoop() = %#v with receives=%d admissions=%d, want one admitted record and normal rejection termination", got, receives, admissions)
	}
}

func TestCaptureLoopStopsAtDeadlineBeforeReceive(t *testing.T) {
	startedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	times := []time.Time{startedAt, startedAt.Add(5 * time.Second)}
	next := 0
	now := func() time.Time { value := times[next]; next++; return value }
	calls := 0
	receive := func(_ int, _, _ time.Time) (CapturedQuery, bool, error) {
		calls++
		return CapturedQuery{}, true, nil
	}
	got, err := captureLoop(7, CaptureLimits{MaximumDuration: 5 * time.Second, MaximumRecords: 2}, now, receive, admitEveryCapturedQuery)
	if err != nil {
		t.Fatal(err)
	}
	if calls != 0 || len(got.Records) != 0 || got.StartedAt != startedAt || got.StoppedAt != times[1] || got.StopReason != "duration" {
		t.Fatalf("captureLoop() = %#v with %d receives, want deadline termination before receive", got, calls)
	}
}

func TestCaptureLoopPreservesRecordsOnReceiveError(t *testing.T) {
	startedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	times := []time.Time{startedAt, startedAt.Add(time.Second), startedAt.Add(2 * time.Second), startedAt.Add(3 * time.Second)}
	next := 0
	now := func() time.Time { value := times[next]; next++; return value }
	receiveError := errors.New("synthetic receive failure")
	calls := 0
	receive := func(_ int, observedAt, _ time.Time) (CapturedQuery, bool, error) {
		calls++
		if calls == 2 {
			return CapturedQuery{}, false, receiveError
		}
		return CapturedQuery{ObservedAt: observedAt, QueryName: "example.com.", QueryType: 1}, true, nil
	}
	got, err := captureLoop(7, CaptureLimits{MaximumDuration: 10 * time.Second, MaximumRecords: 3}, now, receive, admitEveryCapturedQuery)
	if err != receiveError {
		t.Fatalf("captureLoop error = %v, want sentinel receive error", err)
	}
	if calls != 2 || len(got.Records) != 1 || got.Records[0].ObservedAt != times[1] || got.StoppedAt != times[3] {
		t.Fatalf("captureLoop() = %#v with %d receives, want one preserved record and injected stop time", got, calls)
	}
}

func TestRemainingPollTimeout(t *testing.T) {
	now := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	got, ok := remainingPollTimeout(now, now.Add(1500*time.Millisecond))
	if !ok {
		t.Fatal("remainingPollTimeout rejected a positive remaining duration")
	}
	want := unix.NsecToTimespec((1500 * time.Millisecond).Nanoseconds())
	if got != want {
		t.Fatalf("remainingPollTimeout() = %#v, want %#v", got, want)
	}
}

func TestRemainingPollTimeoutRejectsReachedDeadline(t *testing.T) {
	now := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	for _, deadline := range []time.Time{now, now.Add(-time.Nanosecond)} {
		if _, ok := remainingPollTimeout(now, deadline); ok {
			t.Fatalf("remainingPollTimeout accepted reached deadline %s", deadline)
		}
	}
}

func TestWaitCaptureReadableTimesOut(t *testing.T) {
	now := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	deadline := now.Add(1500 * time.Millisecond)
	calls := 0
	poll := func(fds []unix.PollFd, timeout *unix.Timespec, sigmask *unix.Sigset_t) (int, error) {
		calls++
		want := unix.NsecToTimespec((1500 * time.Millisecond).Nanoseconds())
		if len(fds) != 1 || fds[0].Fd != 7 || fds[0].Events != unix.POLLIN || timeout == nil || *timeout != want || sigmask != nil {
			t.Fatalf("unexpected synthetic poll request: fds=%#v timeout=%#v sigmask=%#v", fds, timeout, sigmask)
		}
		return 0, nil
	}
	ready, err := waitCaptureReadable(7, now, deadline, poll)
	if err != nil {
		t.Fatal(err)
	}
	if ready || calls != 1 {
		t.Fatalf("waitCaptureReadable() = %v with %d poll calls, want timeout after one call", ready, calls)
	}
}

func TestWaitCaptureReadableReportsPOLLIN(t *testing.T) {
	now := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	calls := 0
	poll := func(fds []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
		calls++
		if len(fds) != 1 || fds[0].Fd != 7 || fds[0].Events != unix.POLLIN {
			t.Fatalf("unexpected synthetic poll request: %#v", fds)
		}
		fds[0].Revents = unix.POLLIN
		return 1, nil
	}
	ready, err := waitCaptureReadable(7, now, now.Add(time.Second), poll)
	if err != nil {
		t.Fatal(err)
	}
	if !ready || calls != 1 {
		t.Fatalf("waitCaptureReadable() = %v with %d poll calls, want readable after one call", ready, calls)
	}
}

func TestWaitCaptureReadableRejectsErrorEvents(t *testing.T) {
	now := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	cases := []struct {
		name  string
		event int16
	}{
		{"POLLERR", unix.POLLERR},
		{"POLLHUP", unix.POLLHUP},
		{"POLLNVAL", unix.POLLNVAL},
	}
	for _, testCase := range cases {
		t.Run(testCase.name, func(t *testing.T) {
			calls := 0
			poll := func(fds []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
				calls++
				fds[0].Revents = testCase.event
				return 1, nil
			}
			ready, err := waitCaptureReadable(7, now, now.Add(time.Second), poll)
			if err == nil || ready || calls != 1 {
				t.Fatalf("waitCaptureReadable() = %v, %v with %d poll calls, want fail-closed error", ready, err, calls)
			}
		})
	}
}

func TestWaitCaptureReadablePropagatesPollError(t *testing.T) {
	now := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	pollError := errors.New("synthetic poll failure")
	calls := 0
	poll := func(_ []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
		calls++
		return 0, pollError
	}
	ready, err := waitCaptureReadable(7, now, now.Add(time.Second), poll)
	if err != pollError || ready || calls != 1 {
		t.Fatalf("waitCaptureReadable() = %v, %v with %d poll calls, want sentinel poll error", ready, err, calls)
	}
}

func TestReceiveCapturedFrameBeforeDeadlineRetriesWouldBlock(t *testing.T) {
	startedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	times := []time.Time{startedAt, startedAt.Add(time.Millisecond)}
	next := 0
	now := func() time.Time { value := times[next]; next++; return value }
	pollCalls := 0
	poll := func(fds []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
		pollCalls++
		fds[0].Revents = unix.POLLIN
		return 1, nil
	}
	recvCalls := 0
	recv := func(fd int, frame []byte, flags int) (int, error) {
		recvCalls++
		if fd != 7 || len(frame) != 353 || flags != unix.MSG_DONTWAIT {
			t.Fatalf("unexpected synthetic receive: fd=%d len=%d flags=%#x", fd, len(frame), flags)
		}
		if recvCalls == 1 {
			return 0, unix.EAGAIN
		}
		copy(frame, []byte{1, 2, 3})
		return 3, nil
	}
	frame, ready, err := receiveCapturedFrameBeforeDeadline(7, now, startedAt.Add(time.Second), poll, recv)
	if err != nil {
		t.Fatal(err)
	}
	if !ready || pollCalls != 2 || recvCalls != 2 || len(frame) != 3 || frame[0] != 1 || frame[1] != 2 || frame[2] != 3 {
		t.Fatalf("receive result = %v, %v with poll=%d recv=%d, want three-byte frame after retry", frame, ready, pollCalls, recvCalls)
	}
}

func TestReceiveCapturedFrameBeforeDeadlineStopsAfterWouldBlockAtDeadline(t *testing.T) {
	startedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	deadline := startedAt.Add(time.Second)
	times := []time.Time{startedAt, deadline}
	next := 0
	now := func() time.Time { value := times[next]; next++; return value }
	pollCalls := 0
	poll := func(fds []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
		pollCalls++
		fds[0].Revents = unix.POLLIN
		return 1, nil
	}
	recvCalls := 0
	recv := func(_ int, _ []byte, flags int) (int, error) {
		recvCalls++
		if flags != unix.MSG_DONTWAIT {
			t.Fatalf("synthetic receive flags = %#x, want MSG_DONTWAIT", flags)
		}
		return 0, unix.EAGAIN
	}
	frame, ready, err := receiveCapturedFrameBeforeDeadline(7, now, deadline, poll, recv)
	if err != nil {
		t.Fatal(err)
	}
	if ready || frame != nil || pollCalls != 1 || recvCalls != 1 {
		t.Fatalf("receive result = %v, %v with poll=%d recv=%d, want deadline termination after one would-block race", frame, ready, pollCalls, recvCalls)
	}
}

func TestReceiveCapturedFrameBeforeDeadlinePropagatesReceiveError(t *testing.T) {
	nowValue := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	now := func() time.Time { return nowValue }
	pollCalls := 0
	poll := func(fds []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
		pollCalls++
		fds[0].Revents = unix.POLLIN
		return 1, nil
	}
	receiveError := errors.New("synthetic non-would-block receive failure")
	recvCalls := 0
	recv := func(_ int, _ []byte, flags int) (int, error) {
		recvCalls++
		if flags != unix.MSG_DONTWAIT {
			t.Fatalf("synthetic receive flags = %#x, want MSG_DONTWAIT", flags)
		}
		return 0, receiveError
	}
	frame, ready, err := receiveCapturedFrameBeforeDeadline(7, now, nowValue.Add(time.Second), poll, recv)
	if err != receiveError || ready || frame != nil || pollCalls != 1 || recvCalls != 1 {
		t.Fatalf("receive result = %v, %v, %v with poll=%d recv=%d, want sentinel receive error", frame, ready, err, pollCalls, recvCalls)
	}
}

func TestCaptureLoopStopsWhenReceiveReportsNoCapture(t *testing.T) {
	startedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	times := []time.Time{startedAt, startedAt.Add(time.Second), startedAt.Add(2 * time.Second), startedAt.Add(11 * time.Second)}
	next := 0
	now := func() time.Time { value := times[next]; next++; return value }
	calls := 0
	receive := func(_ int, observedAt, _ time.Time) (CapturedQuery, bool, error) {
		calls++
		if calls == 2 {
			return CapturedQuery{}, false, nil
		}
		return CapturedQuery{ObservedAt: observedAt, QueryName: "example.com.", QueryType: 1}, true, nil
	}
	got, err := captureLoop(7, CaptureLimits{MaximumDuration: 10 * time.Second, MaximumRecords: 3}, now, receive, admitEveryCapturedQuery)
	if err != nil {
		t.Fatal(err)
	}
	if calls != 2 || len(got.Records) != 1 || got.Records[0].ObservedAt != times[1] || got.StoppedAt != startedAt.Add(10*time.Second) || got.StopReason != CaptureStopDuration {
		t.Fatalf("captureLoop() = %#v with %d receives, want one preserved record and canonical duration termination at the admitted deadline", got, calls)
	}
}

func TestWaitCaptureReadableReportsCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	poll := func(fds []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
		if len(fds) != 2 || fds[0].Fd != 7 || fds[0].Events != unix.POLLIN || fds[1].Fd != 8 || fds[1].Events != unix.POLLIN {
			t.Fatalf("unexpected cancellation poll request: %#v", fds)
		}
		cancel()
		fds[1].Revents = unix.POLLIN
		return 1, nil
	}
	ready, cancelled, err := waitCaptureReadableContext(ctx, 7, 8, time.Now(), time.Now().Add(time.Second), poll)
	if !errors.Is(err, context.Canceled) || ready || !cancelled {
		t.Fatalf("waitCaptureReadableContext() = %v, %v, %v, want cancelled context", ready, cancelled, err)
	}
}

func TestWaitCaptureReadableCancellationPrecedesCaptureReadiness(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	poll := func(fds []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
		cancel()
		fds[0].Revents = unix.POLLIN
		fds[1].Revents = unix.POLLIN
		return 2, nil
	}
	ready, cancelled, err := waitCaptureReadableContext(ctx, 7, 8, time.Now(), time.Now().Add(time.Second), poll)
	if !errors.Is(err, context.Canceled) || ready || !cancelled {
		t.Fatalf("waitCaptureReadableContext() = %v, %v, %v, want cancellation precedence", ready, cancelled, err)
	}
}

func TestWaitCaptureReadableContextReportsCaptureReadiness(t *testing.T) {
	ctx := context.Background()
	poll := func(fds []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
		if len(fds) != 2 || fds[0].Fd != 7 || fds[1].Fd != 8 {
			t.Fatalf("unexpected capture poll request: %#v", fds)
		}
		fds[0].Revents = unix.POLLIN
		return 1, nil
	}
	ready, cancelled, err := waitCaptureReadableContext(ctx, 7, 8, time.Now(), time.Now().Add(time.Second), poll)
	if err != nil || !ready || cancelled {
		t.Fatalf("waitCaptureReadableContext() = %v, %v, %v, want capture readiness", ready, cancelled, err)
	}
}

func TestOpenCaptureCancellationPipeIsNonblockingAndCloseOnExec(t *testing.T) {
	readFD, writeFD, err := openCaptureCancellationPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(readFD)
	defer unix.Close(writeFD)
	for _, fd := range []int{readFD, writeFD} {
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFL, 0)
		if err != nil {
			t.Fatal(err)
		}
		descriptorFlags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
		if err != nil {
			t.Fatal(err)
		}
		if flags&unix.O_NONBLOCK == 0 || descriptorFlags&unix.FD_CLOEXEC == 0 {
			t.Fatalf("cancellation fd %d flags = %#x descriptor flags = %#x, want nonblocking and close-on-exec", fd, flags, descriptorFlags)
		}
	}
}

func TestWakeCaptureCancellationMakesPipeReadable(t *testing.T) {
	readFD, writeFD, err := openCaptureCancellationPipe()
	if err != nil {
		t.Fatal(err)
	}
	defer unix.Close(readFD)
	defer unix.Close(writeFD)
	if err := wakeCaptureCancellation(writeFD); err != nil {
		t.Fatal(err)
	}
	fds := []unix.PollFd{{Fd: int32(readFD), Events: unix.POLLIN}}
	timeout := unix.NsecToTimespec(time.Second.Nanoseconds())
	n, err := unix.Ppoll(fds, &timeout, nil)
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 || fds[0].Revents&unix.POLLIN == 0 {
		t.Fatalf("cancellation wakeup poll = %d, %#v, want readable pipe", n, fds)
	}
}

func TestWaitCaptureReadableLiveWakesOnContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	ready, cancelled, err := waitCaptureReadableLive(ctx, 7, time.Now(), time.Now().Add(time.Second))
	if !errors.Is(err, context.Canceled) || ready || !cancelled {
		t.Fatalf("waitCaptureReadableLive() = %v, %v, %v, want context cancellation", ready, cancelled, err)
	}
}

func TestReceiveCapturedFrameLiveReportsContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	frame, ready, err := receiveCapturedFrameLive(ctx, 7, time.Now, time.Now().Add(time.Second))
	if !errors.Is(err, context.Canceled) || ready || frame != nil {
		t.Fatalf("receiveCapturedFrameLive() = %v, %v, %v, want context cancellation", frame, ready, err)
	}
}

func TestReceiveCapturedQueryLiveSkipsMalformedDNS(t *testing.T) {
	oldPoll, oldRecv := liveCapturePoll, liveCaptureRecvfrom
	defer func() { liveCapturePoll, liveCaptureRecvfrom = oldPoll, oldRecv }()
	malformed := capturedDNSFrame(make([]byte, 11))
	valid := capturedDNSFrame([]byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7, 69, 120, 97, 109, 112, 108, 101, 3, 67, 79, 77, 0, 0, 1, 0, 1})
	liveCapturePoll = func(fds []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
		fds[0].Revents = unix.POLLIN
		return 1, nil
	}
	receives := 0
	liveCaptureRecvfrom = func(_ int, buffer []byte, _ int) (int, error) {
		receives++
		if receives == 1 {
			return copy(buffer, malformed), nil
		}
		return copy(buffer, valid), nil
	}
	firstObservedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	secondObservedAt := firstObservedAt.Add(time.Millisecond)
	times := []time.Time{firstObservedAt, secondObservedAt, secondObservedAt.Add(time.Millisecond)}
	next := 0
	now := func() time.Time { value := times[next]; next++; return value }
	record, captured, err := receiveCapturedQueryLive(context.Background(), 7, firstObservedAt, firstObservedAt.Add(time.Second), now)
	if err != nil || !captured || record.QueryName != "example.com." || record.QueryType != 1 || record.ObservedAt != secondObservedAt || receives != 2 {
		t.Fatalf("receiveCapturedQueryLive() = %#v, %v, %v with receives=%d, want later valid query after malformed packet", record, captured, err, receives)
	}
}

func TestCaptureLoopLiveReportsContextCancellation(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := captureLoopLive(ctx, 7, CaptureLimits{MaximumDuration: time.Second, MaximumRecords: 1}, admitEveryCapturedQuery)
	if !errors.Is(err, context.Canceled) {
		t.Fatalf("captureLoopLive error = %v, want context.Canceled", err)
	}
}

func TestCaptureV2WithUsesV2OwnershipBoundary(t *testing.T) {
	ctx := context.Background()
	limits := CaptureLimits{MaximumDuration: time.Second, MaximumRecords: 2}
	var calls []string
	open := func(interfaceName string) (int, dnsFilterV2ResolverEndpoint, error) {
		calls = append(calls, "open-v2:"+interfaceName)
		return 7, dnsFilterV2ResolverEndpoint{Port: 39736, Inode: 2633228}, nil
	}
	ready := func() error { calls = append(calls, "ready"); return nil }
	admit := func(CapturedQuery) (bool, error) {
		calls = append(calls, "admit")
		return true, nil
	}
	run := func(got context.Context, fd int, gotEndpoint dnsFilterV2ResolverEndpoint, gotAdmit captureAdmit, gotLimits CaptureLimits) (CaptureResult, error) {
		if got != ctx || fd != 7 || gotEndpoint.Port != 39736 || gotEndpoint.Inode != 2633228 || gotLimits != limits {
			t.Fatalf("run input = %#v, %d, %#v", got, fd, gotLimits)
		}
		if _, err := gotAdmit(CapturedQuery{}); err != nil {
			t.Fatal(err)
		}
		calls = append(calls, "run")
		return CaptureResult{}, nil
	}
	closeSocket := func(fd int) error {
		if fd != 7 {
			t.Fatalf("close fd = %d, want 7", fd)
		}
		calls = append(calls, "close")
		return nil
	}
	if _, err := captureV2With(ctx, "lo", ready, admit, limits, open, run, closeSocket); err != nil {
		t.Fatal(err)
	}
	if got, want := strings.Join(calls, ","), "open-v2:lo,ready,admit,run,close"; got != want {
		t.Fatalf("V2 entrypoint calls = %q, want %q", got, want)
	}
}

func TestCaptureOwnedV2RevalidatesBeforeReadiness(t *testing.T) {
	ctx := context.Background()
	limits := CaptureLimits{MaximumDuration: time.Second, MaximumRecords: 1}
	var calls []string
	endpoint := dnsFilterV2ResolverEndpoint{Port: 39736, Inode: 2633228}
	open := func(interfaceName string) (int, dnsFilterV2ResolverEndpoint, error) {
		calls = append(calls, "open-v2:"+interfaceName)
		return 7, endpoint, nil
	}
	ready := func() error { calls = append(calls, "ready"); return nil }
	run := func(got context.Context, fd int, gotEndpoint dnsFilterV2ResolverEndpoint, gotLimits CaptureLimits) (CaptureResult, error) {
		if got != ctx || fd != 7 || gotEndpoint != endpoint || gotLimits != limits {
			t.Fatalf("capture run input = %#v, %d, %#v, %#v", got, fd, gotEndpoint, gotLimits)
		}
		calls = append(calls, "run")
		return CaptureResult{}, nil
	}
	closeSocket := func(fd int) error {
		if fd != 7 {
			t.Fatalf("capture close fd = %d, want 7", fd)
		}
		calls = append(calls, "close")
		return nil
	}
	if _, err := captureOwnedV2(ctx, "lo", limits, open, ready, run, closeSocket); err != nil {
		t.Fatal(err)
	}
	if got, want := strings.Join(calls, ","), "open-v2:lo,ready,run,close"; got != want {
		t.Fatalf("V2 capture lifecycle calls = %q, want %q", got, want)
	}
}

func TestCaptureOwnedV2StopsWhenEstablishmentFails(t *testing.T) {
	openErr := errors.New("synthetic V2 establishment failure")
	var calls []string
	open := func(string) (int, dnsFilterV2ResolverEndpoint, error) {
		calls = append(calls, "open-v2")
		return -1, dnsFilterV2ResolverEndpoint{}, openErr
	}
	ready := func() error { t.Fatal("readiness called after V2 establishment failure"); return nil }
	run := func(context.Context, int, dnsFilterV2ResolverEndpoint, CaptureLimits) (CaptureResult, error) {
		t.Fatal("capture run called after V2 establishment failure")
		return CaptureResult{}, nil
	}
	closeSocket := func(int) error { t.Fatal("ownership close called without an established V2 socket"); return nil }
	_, err := captureOwnedV2(context.Background(), "lo", CaptureLimits{MaximumDuration: time.Second, MaximumRecords: 1}, open, ready, run, closeSocket)
	if !errors.Is(err, openErr) {
		t.Fatalf("error = %v, want V2 establishment failure", err)
	}
	if got := strings.Join(calls, ","); got != "open-v2" {
		t.Fatalf("calls = %q, want open-v2", got)
	}
}

func TestCaptureOwnedV2ClosesWhenReadinessFails(t *testing.T) {
	readyErr := errors.New("synthetic V2 readiness failure")
	var calls []string
	open := func(string) (int, dnsFilterV2ResolverEndpoint, error) {
		calls = append(calls, "open-v2")
		return 7, dnsFilterV2ResolverEndpoint{Port: 39736, Inode: 2633228}, nil
	}
	ready := func() error { calls = append(calls, "ready"); return readyErr }
	run := func(context.Context, int, dnsFilterV2ResolverEndpoint, CaptureLimits) (CaptureResult, error) {
		t.Fatal("capture run called after V2 readiness failure")
		return CaptureResult{}, nil
	}
	closeSocket := func(fd int) error {
		if fd != 7 {
			t.Fatalf("close fd = %d, want 7", fd)
		}
		calls = append(calls, "close")
		return nil
	}
	_, err := captureOwnedV2(context.Background(), "lo", CaptureLimits{MaximumDuration: time.Second, MaximumRecords: 1}, open, ready, run, closeSocket)
	if !errors.Is(err, readyErr) {
		t.Fatalf("error = %v, want V2 readiness failure", err)
	}
	if got, want := strings.Join(calls, ","), "open-v2,ready,close"; got != want {
		t.Fatalf("calls = %q, want %q", got, want)
	}
}

func TestCaptureOwnedOpensRunsAndClosesSocket(t *testing.T) {
	ctx := context.Background()
	limits := CaptureLimits{MaximumDuration: time.Second, MaximumRecords: 1}
	calls := []string{}
	open := func(interfaceName string) (int, error) {
		calls = append(calls, "open:"+interfaceName)
		return 7, nil
	}
	ready := func() error { calls = append(calls, "ready"); return nil }
	run := func(got context.Context, fd int, gotLimits CaptureLimits) (CaptureResult, error) {
		if got != ctx || fd != 7 || gotLimits != limits {
			t.Fatalf("capture run input = %#v, %d, %#v", got, fd, gotLimits)
		}
		calls = append(calls, "run")
		return CaptureResult{}, nil
	}
	closeSocket := func(fd int) error {
		if fd != 7 {
			t.Fatalf("capture close fd = %d, want 7", fd)
		}
		calls = append(calls, "close")
		return nil
	}
	if _, err := captureOwned(ctx, "eth0", limits, open, ready, run, closeSocket); err != nil {
		t.Fatal(err)
	}
	if got, want := strings.Join(calls, ","), "open:eth0,ready,run,close"; got != want {
		t.Fatalf("capture lifecycle calls = %q, want %q", got, want)
	}
}

func TestCaptureOwnedClosesSocketWhenReadinessFails(t *testing.T) {
	calls := []string{}
	readyError := errors.New("synthetic readiness failure")
	open := func(string) (int, error) {
		calls = append(calls, "open")
		return 7, nil
	}
	ready := func() error {
		calls = append(calls, "ready")
		return readyError
	}
	run := func(context.Context, int, CaptureLimits) (CaptureResult, error) {
		calls = append(calls, "run")
		return CaptureResult{}, nil
	}
	closeSocket := func(int) error {
		calls = append(calls, "close")
		return nil
	}
	_, err := captureOwned(context.Background(), "eth0", CaptureLimits{MaximumDuration: time.Second, MaximumRecords: 1}, open, ready, run, closeSocket)
	if err != readyError {
		t.Fatalf("captureOwned error = %v, want readiness failure", err)
	}
	if got, want := strings.Join(calls, ","), "open,ready,close"; got != want {
		t.Fatalf("capture lifecycle calls = %q, want %q", got, want)
	}
}

func TestCaptureV2HasBoundedCaptureSignature(t *testing.T) {
	var capture func(context.Context, string, func() error, func(CapturedQuery) (bool, error), CaptureLimits) (CaptureResult, error) = CaptureV2
	if capture == nil {
		t.Fatal("CaptureV2 is unavailable")
	}
}

func TestReceiveCapturedQueryLiveV2UsesDiscoveredResolverPort(t *testing.T) {
	oldPoll, oldRecv := liveCapturePoll, liveCaptureRecvfrom
	defer func() { liveCapturePoll, liveCaptureRecvfrom = oldPoll, oldRecv }()

	message := []byte{0, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 7, 69, 120, 97, 109, 112, 108, 101, 3, 67, 79, 77, 0, 0, 1, 0, 1}
	frame := capturedDNSFrame(message)
	frame[36], frame[37] = 0xeb, 0x61

	liveCapturePoll = func(fds []unix.PollFd, _ *unix.Timespec, _ *unix.Sigset_t) (int, error) {
		fds[0].Revents = unix.POLLIN
		return 1, nil
	}
	liveCaptureRecvfrom = func(_ int, buffer []byte, _ int) (int, error) {
		return copy(buffer, frame), nil
	}

	observedAt := time.Date(2026, 11, 26, 6, 30, 0, 0, time.UTC)
	now := func() time.Time { return observedAt.Add(time.Millisecond) }
	record, captured, err := receiveCapturedQueryLiveV2(
		context.Background(),
		7,
		observedAt,
		observedAt.Add(time.Second),
		now,
		60257,
	)
	if err != nil {
		t.Fatal(err)
	}
	if !captured || record.ObservedAt != observedAt || record.QueryName != "example.com." || record.QueryType != 1 {
		t.Fatalf("receiveCapturedQueryLiveV2() = %#v, %v, want admitted V2 query", record, captured)
	}
}

func TestCaptureLoopLiveV2HasEndpointAwareSignature(t *testing.T) {
	var loop func(context.Context, int, dnsFilterV2ResolverEndpoint, CaptureLimits, func(CapturedQuery) (bool, error)) (CaptureResult, error) = captureLoopLiveV2
	if loop == nil {
		t.Fatal("captureLoopLiveV2 is unavailable")
	}
}
