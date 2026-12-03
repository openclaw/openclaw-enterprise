//go:build linux

package observercapture

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

type dnsFilterV2ResolverEndpoint struct {
	Port  uint16
	Inode uint64
}

func discoverDNSFilterV2ResolverEndpoint(input io.Reader) (dnsFilterV2ResolverEndpoint, error) {
	scanner := bufio.NewScanner(input)
	var candidates []dnsFilterV2ResolverEndpoint
	for scanner.Scan() {
		fields := strings.Fields(scanner.Text())
		if len(fields) < 10 || fields[3] != "07" {
			continue
		}
		local := strings.Split(fields[1], ":")
		if len(local) != 2 || local[0] != "0B00007F" {
			continue
		}
		port, err := strconv.ParseUint(local[1], 16, 16)
		if err != nil {
			return dnsFilterV2ResolverEndpoint{}, fmt.Errorf("invalid Docker resolver UDP port: %w", err)
		}
		inode, err := strconv.ParseUint(fields[9], 10, 64)
		if err != nil {
			return dnsFilterV2ResolverEndpoint{}, fmt.Errorf("invalid Docker resolver UDP inode: %w", err)
		}
		candidates = append(candidates, dnsFilterV2ResolverEndpoint{Port: uint16(port), Inode: inode})
	}
	if err := scanner.Err(); err != nil {
		return dnsFilterV2ResolverEndpoint{}, fmt.Errorf("read Docker resolver UDP table: %w", err)
	}
	if len(candidates) != 1 {
		return dnsFilterV2ResolverEndpoint{}, fmt.Errorf("Docker resolver UDP endpoint is unavailable or ambiguous")
	}
	return candidates[0], nil
}

type dnsFilterV2UDPTableOpener func(string) (io.ReadCloser, error)

var openDNSFilterV2UDPTable dnsFilterV2UDPTableOpener = func(path string) (io.ReadCloser, error) { return os.Open(path) }

func currentDNSFilterV2ResolverEndpoint() (dnsFilterV2ResolverEndpoint, error) {
	if openDNSFilterV2UDPTable == nil {
		return dnsFilterV2ResolverEndpoint{}, errors.New("Docker resolver UDP table opener is unavailable")
	}
	return readDNSFilterV2ResolverEndpoint(openDNSFilterV2UDPTable)
}

func readDNSFilterV2ResolverEndpoint(open dnsFilterV2UDPTableOpener) (dnsFilterV2ResolverEndpoint, error) {
	reader, err := open("/proc/net/udp")
	if err != nil {
		return dnsFilterV2ResolverEndpoint{}, fmt.Errorf("open Docker resolver UDP table: %w", err)
	}
	endpoint, discoverErr := discoverDNSFilterV2ResolverEndpoint(reader)
	closeErr := reader.Close()
	if discoverErr != nil {
		return dnsFilterV2ResolverEndpoint{}, discoverErr
	}
	if closeErr != nil {
		return dnsFilterV2ResolverEndpoint{}, fmt.Errorf("close Docker resolver UDP table: %w", closeErr)
	}
	return endpoint, nil
}

func interfaceIndex(name string) (int, error) {
	iface, err := net.InterfaceByName(name)
	if err != nil {
		return 0, err
	}
	return iface.Index, nil
}

func networkUint16(value uint16) uint16 {
	return value<<8 | value>>8
}

func openPacketSocket() (int, error) {
	return unix.Socket(unix.AF_PACKET, unix.SOCK_RAW|unix.SOCK_CLOEXEC, int(networkUint16(uint16(unix.ETH_P_ALL))))
}

func bindPacketSocket(fd, ifindex int) error {
	return unix.Bind(fd, &unix.SockaddrLinklayer{
		Protocol: networkUint16(uint16(unix.ETH_P_ALL)),
		Ifindex:  ifindex,
	})
}

type dnsFilterV2Discover func() (dnsFilterV2ResolverEndpoint, error)
type dnsFilterV2InterfaceIndex func(string) (int, error)
type dnsFilterV2Open func() (int, error)
type dnsFilterV2Bind func(int, int) error
type dnsFilterV2Attach func(int, uint16) error

func openDNSFilterV2SocketWith(interfaceName string, discover dnsFilterV2Discover, index dnsFilterV2InterfaceIndex, open dnsFilterV2Open, bind dnsFilterV2Bind, attach dnsFilterV2Attach, closeSocket captureClose) (int, dnsFilterV2ResolverEndpoint, error) {
	endpoint, err := discover()
	if err != nil {
		return -1, dnsFilterV2ResolverEndpoint{}, err
	}
	ifindex, err := index(interfaceName)
	if err != nil {
		return -1, dnsFilterV2ResolverEndpoint{}, err
	}
	fd, err := open()
	if err != nil {
		return -1, dnsFilterV2ResolverEndpoint{}, err
	}
	if err := bind(fd, ifindex); err != nil {
		_ = closeSocket(fd)
		return -1, dnsFilterV2ResolverEndpoint{}, err
	}
	if err := attach(fd, endpoint.Port); err != nil {
		_ = closeSocket(fd)
		return -1, dnsFilterV2ResolverEndpoint{}, err
	}
	verified, err := discover()
	if err != nil {
		_ = closeSocket(fd)
		return -1, dnsFilterV2ResolverEndpoint{}, err
	}
	if verified != endpoint {
		_ = closeSocket(fd)
		return -1, dnsFilterV2ResolverEndpoint{}, errors.New("Docker resolver UDP endpoint changed during capture establishment")
	}
	return fd, endpoint, nil
}

var discoverDNSFilterV2Endpoint dnsFilterV2Discover = currentDNSFilterV2ResolverEndpoint
var resolveDNSFilterV2InterfaceIndex dnsFilterV2InterfaceIndex = interfaceIndex
var openDNSFilterV2PacketSocket dnsFilterV2Open = openPacketSocket
var bindDNSFilterV2PacketSocket dnsFilterV2Bind = bindPacketSocket
var attachDNSFilterV2PacketFilter dnsFilterV2Attach = attachDNSFilterV2
var closeDNSFilterV2PacketSocket captureClose = unix.Close

func openDNSFilterV2Socket(interfaceName string) (int, dnsFilterV2ResolverEndpoint, error) {
	return openDNSFilterV2SocketWith(interfaceName, discoverDNSFilterV2Endpoint, resolveDNSFilterV2InterfaceIndex, openDNSFilterV2PacketSocket, bindDNSFilterV2PacketSocket, attachDNSFilterV2PacketFilter, closeDNSFilterV2PacketSocket)
}

func openBoundPacketSocket(interfaceName string) (int, error) {
	ifindex, err := interfaceIndex(interfaceName)
	if err != nil {
		return -1, fmt.Errorf("resolve capture interface: %w", err)
	}
	fd, err := openPacketSocket()
	if err != nil {
		return -1, fmt.Errorf("open capture packet socket: %w", err)
	}
	if err := bindPacketSocket(fd, ifindex); err != nil {
		_ = unix.Close(fd)
		return -1, fmt.Errorf("bind capture packet socket: %w", err)
	}
	if err := attachDNSFilterV1(fd); err != nil {
		_ = unix.Close(fd)
		return -1, fmt.Errorf("attach dns-filter-v1: %w", err)
	}
	return fd, nil
}

func dnsFilterV1() []unix.SockFilter {
	return []unix.SockFilter{
		{Code: unix.BPF_LD | unix.BPF_H | unix.BPF_ABS, K: 12},
		{Code: unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, Jt: 0, Jf: 10, K: unix.ETH_P_IP},
		{Code: unix.BPF_LD | unix.BPF_B | unix.BPF_ABS, K: 23},
		{Code: unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, Jt: 0, Jf: 8, K: unix.IPPROTO_UDP},
		{Code: unix.BPF_LD | unix.BPF_H | unix.BPF_ABS, K: 20},
		{Code: unix.BPF_JMP | unix.BPF_JSET | unix.BPF_K, Jt: 6, Jf: 0, K: unix.IP_OFFMASK},
		{Code: unix.BPF_LDX | unix.BPF_B | unix.BPF_MSH, K: 14},
		{Code: unix.BPF_LD | unix.BPF_H | unix.BPF_IND, K: 16},
		{Code: unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, Jt: 0, Jf: 3, K: 53},
		{Code: unix.BPF_LD | unix.BPF_W | unix.BPF_ABS, K: 30},
		{Code: unix.BPF_JMP | unix.BPF_JEQ | unix.BPF_K, Jt: 0, Jf: 1, K: 0x7f00000b},
		{Code: unix.BPF_RET | unix.BPF_K, K: 353},
		{Code: unix.BPF_RET | unix.BPF_K, K: 0},
	}
}

func dnsFilterV2(resolverPort uint16) []unix.SockFilter {
	filter := dnsFilterV1()
	filter[8].K = uint32(resolverPort)
	return filter
}

type dnsFilterV2Setter func(int, int, int, *unix.SockFprog) error

func attachDNSFilterV2With(fd int, resolverPort uint16, setter dnsFilterV2Setter) error {
	filter := dnsFilterV2(resolverPort)
	program := unix.SockFprog{
		Len:    uint16(len(filter)),
		Filter: &filter[0],
	}
	return setter(fd, unix.SOL_SOCKET, unix.SO_ATTACH_FILTER, &program)
}

func attachDNSFilterV2(fd int, resolverPort uint16) error {
	return attachDNSFilterV2With(fd, resolverPort, unix.SetsockoptSockFprog)
}

func attachDNSFilterV1(fd int) error {
	filter := dnsFilterV1()
	program := unix.SockFprog{
		Len:    uint16(len(filter)),
		Filter: &filter[0],
	}
	return unix.SetsockoptSockFprog(fd, unix.SOL_SOCKET, unix.SO_ATTACH_FILTER, &program)
}

func receiveCapturedFrame(fd int) ([]byte, error) {
	frame := make([]byte, 353)
	n, _, err := unix.Recvfrom(fd, frame, 0)
	if err != nil {
		return nil, err
	}
	return frame[:n], nil
}

func receiveCapturedQuery(fd int, observedAt time.Time) (CapturedQuery, error) {
	frame, err := receiveCapturedFrame(fd)
	if err != nil {
		return CapturedQuery{}, err
	}
	return ParseCapturedDNSQuery(frame, observedAt)
}

type captureReceive func(fd int, observedAt, deadline time.Time) (CapturedQuery, bool, error)
type captureAdmit func(CapturedQuery) (bool, error)

var admitEveryCapturedQuery captureAdmit = func(CapturedQuery) (bool, error) { return true, nil }

type captureNow func() time.Time
type capturePoll func(fds []unix.PollFd, timeout *unix.Timespec, sigmask *unix.Sigset_t) (int, error)
type captureRecvfrom func(fd int, frame []byte, flags int) (int, error)

type CaptureLimits struct {
	MaximumDuration time.Duration
	MaximumRecords  int
}

type CaptureStopReason string

const (
	CaptureStopDuration              CaptureStopReason = "duration"
	CaptureStopEncodedOutputRejected CaptureStopReason = "encoded_output_rejected"
	CaptureStopRecordCount           CaptureStopReason = "record_count"
)

type CaptureResult struct {
	Records    []CapturedQuery
	StartedAt  time.Time
	StoppedAt  time.Time
	StopReason CaptureStopReason
}

func validateCaptureLimits(limits CaptureLimits) error {
	if limits.MaximumDuration <= 0 {
		return errors.New("maximum capture duration must be positive")
	}
	if limits.MaximumRecords <= 0 {
		return errors.New("maximum captured records must be positive")
	}
	return nil
}

func captureTiming(limits CaptureLimits, now time.Time) (time.Time, time.Time, error) {
	if err := validateCaptureLimits(limits); err != nil {
		return time.Time{}, time.Time{}, err
	}
	return now, now.Add(limits.MaximumDuration), nil
}

func captureLoop(fd int, limits CaptureLimits, now captureNow, receive captureReceive, admit captureAdmit) (CaptureResult, error) {
	startedAt := now()
	_, deadline, err := captureTiming(limits, startedAt)
	if err != nil {
		return CaptureResult{}, err
	}
	records := make([]CapturedQuery, 0, limits.MaximumRecords)
	for len(records) < limits.MaximumRecords {
		observedAt := now()
		if !observedAt.Before(deadline) {
			return CaptureResult{Records: records, StartedAt: startedAt, StoppedAt: observedAt, StopReason: CaptureStopDuration}, nil
		}
		record, captured, err := receive(fd, observedAt, deadline)
		if err != nil {
			return CaptureResult{Records: records, StartedAt: startedAt, StoppedAt: now()}, err
		}
		if !captured {
			return CaptureResult{Records: records, StartedAt: startedAt, StoppedAt: deadline, StopReason: CaptureStopDuration}, nil
		}
		admitted, err := admit(record)
		if err != nil {
			return CaptureResult{Records: records, StartedAt: startedAt, StoppedAt: now()}, err
		}
		if !admitted {
			return CaptureResult{Records: records, StartedAt: startedAt, StoppedAt: now(), StopReason: CaptureStopEncodedOutputRejected}, nil
		}
		records = append(records, record)
	}
	return CaptureResult{Records: records, StartedAt: startedAt, StoppedAt: now(), StopReason: CaptureStopRecordCount}, nil
}

func remainingPollTimeout(now, deadline time.Time) (unix.Timespec, bool) {
	remaining := deadline.Sub(now)
	if remaining <= 0 {
		return unix.Timespec{}, false
	}
	return unix.NsecToTimespec(remaining.Nanoseconds()), true
}

func waitCaptureReadable(fd int, now, deadline time.Time, poll capturePoll) (bool, error) {
	timeout, ok := remainingPollTimeout(now, deadline)
	if !ok {
		return false, nil
	}
	fds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}}
	n, err := poll(fds, &timeout, nil)
	if err != nil {
		return false, err
	}
	if n == 0 {
		return false, nil
	}
	if fds[0].Revents&(unix.POLLERR|unix.POLLHUP|unix.POLLNVAL) != 0 {
		return false, errors.New("capture socket poll reported an error event")
	}
	if fds[0].Revents&unix.POLLIN == 0 {
		return false, errors.New("capture socket poll returned without readable data")
	}
	return true, nil
}

func waitCaptureReadableContext(ctx context.Context, fd, cancelFD int, now, deadline time.Time, poll capturePoll) (bool, bool, error) {
	if err := ctx.Err(); err != nil {
		return false, true, err
	}
	timeout, ok := remainingPollTimeout(now, deadline)
	if !ok {
		return false, false, nil
	}
	fds := []unix.PollFd{{Fd: int32(fd), Events: unix.POLLIN}, {Fd: int32(cancelFD), Events: unix.POLLIN}}
	n, err := poll(fds, &timeout, nil)
	if err != nil {
		return false, false, err
	}
	if n == 0 {
		return false, false, nil
	}
	if fds[1].Revents&unix.POLLIN != 0 {
		return false, true, ctx.Err()
	}
	if fds[1].Revents&(unix.POLLERR|unix.POLLHUP|unix.POLLNVAL) != 0 {
		return false, false, errors.New("capture cancellation poll reported an error event")
	}
	if fds[0].Revents&(unix.POLLERR|unix.POLLHUP|unix.POLLNVAL) != 0 {
		return false, false, errors.New("capture socket poll reported an error event")
	}
	if fds[0].Revents&unix.POLLIN == 0 {
		return false, false, errors.New("capture poll returned without readable data")
	}
	return true, false, nil
}

func receiveCapturedFrameBeforeDeadline(fd int, now captureNow, deadline time.Time, poll capturePoll, recv captureRecvfrom) ([]byte, bool, error) {
	for {
		checkedAt := now()
		ready, err := waitCaptureReadable(fd, checkedAt, deadline, poll)
		if err != nil {
			return nil, false, err
		}
		if !ready {
			return nil, false, nil
		}
		frame := make([]byte, 353)
		n, err := recv(fd, frame, unix.MSG_DONTWAIT)
		if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EWOULDBLOCK) {
			continue
		}
		if err != nil {
			return nil, false, err
		}
		return frame[:n], true, nil
	}
}

func openCaptureCancellationPipe() (int, int, error) {
	fds := []int{0, 0}
	if err := unix.Pipe2(fds, unix.O_CLOEXEC|unix.O_NONBLOCK); err != nil {
		return -1, -1, err
	}
	return fds[0], fds[1], nil
}

func wakeCaptureCancellation(fd int) error {
	_, err := unix.Write(fd, []byte{1})
	return err
}

func waitCaptureReadableLive(ctx context.Context, fd int, now, deadline time.Time) (bool, bool, error) {
	readFD, writeFD, err := openCaptureCancellationPipe()
	if err != nil {
		return false, false, err
	}
	defer unix.Close(readFD)
	defer unix.Close(writeFD)
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			_ = wakeCaptureCancellation(writeFD)
		case <-done:
		}
	}()
	return waitCaptureReadableContext(ctx, fd, readFD, now, deadline, liveCapturePoll)
}

var liveCapturePoll capturePoll = unix.Ppoll

var liveCaptureRecvfrom captureRecvfrom = func(fd int, frame []byte, flags int) (int, error) {
	n, _, err := unix.Recvfrom(fd, frame, flags)
	return n, err
}

func receiveCapturedFrameLive(ctx context.Context, fd int, now captureNow, deadline time.Time) ([]byte, bool, error) {
	for {
		ready, _, err := waitCaptureReadableLive(ctx, fd, now(), deadline)
		if err != nil {
			return nil, false, err
		}
		if !ready {
			return nil, false, nil
		}
		frame := make([]byte, 353)
		n, err := liveCaptureRecvfrom(fd, frame, unix.MSG_DONTWAIT)
		if errors.Is(err, unix.EAGAIN) || errors.Is(err, unix.EWOULDBLOCK) {
			continue
		}
		if err != nil {
			return nil, false, err
		}
		return frame[:n], true, nil
	}
}

func receiveCapturedQueryLive(ctx context.Context, fd int, observedAt, deadline time.Time, now captureNow) (CapturedQuery, bool, error) {
	for {
		frame, ready, err := receiveCapturedFrameLive(ctx, fd, now, deadline)
		if err != nil {
			return CapturedQuery{}, false, err
		}
		if !ready {
			return CapturedQuery{}, false, nil
		}
		record, err := ParseCapturedDNSQuery(frame, observedAt)
		if err != nil {
			observedAt = now()
			continue
		}
		return record, true, nil
	}
}

func receiveCapturedQueryLiveV2(ctx context.Context, fd int, observedAt, deadline time.Time, now captureNow, resolverPort uint16) (CapturedQuery, bool, error) {
	for {
		frame, ready, err := receiveCapturedFrameLive(ctx, fd, now, deadline)
		if err != nil {
			return CapturedQuery{}, false, err
		}
		if !ready {
			return CapturedQuery{}, false, nil
		}
		record, err := ParseCapturedDNSQueryV2(frame, observedAt, resolverPort)
		if err != nil {
			observedAt = now()
			continue
		}
		return record, true, nil
	}
}

type captureOpenV2 func(interfaceName string) (int, dnsFilterV2ResolverEndpoint, error)
type captureRunOwnedV2 func(context.Context, int, dnsFilterV2ResolverEndpoint, CaptureLimits) (CaptureResult, error)

func captureOwnedV2(ctx context.Context, interfaceName string, limits CaptureLimits, open captureOpenV2, ready captureReady, run captureRunOwnedV2, closeSocket captureClose) (CaptureResult, error) {
	fd, endpoint, err := open(interfaceName)
	if err != nil {
		return CaptureResult{}, err
	}
	defer closeSocket(fd)
	if err := ready(); err != nil {
		return CaptureResult{}, err
	}
	return run(ctx, fd, endpoint, limits)
}

type captureOpen func(interfaceName string) (int, error)
type captureReady func() error
type captureRun func(ctx context.Context, fd int, limits CaptureLimits) (CaptureResult, error)
type captureClose func(fd int) error

func captureOwned(ctx context.Context, interfaceName string, limits CaptureLimits, open captureOpen, ready captureReady, run captureRun, closeSocket captureClose) (CaptureResult, error) {
	fd, err := open(interfaceName)
	if err != nil {
		return CaptureResult{}, err
	}
	defer closeSocket(fd)
	if err := ready(); err != nil {
		return CaptureResult{}, err
	}
	return run(ctx, fd, limits)
}

type captureRunV2 func(context.Context, int, dnsFilterV2ResolverEndpoint, captureAdmit, CaptureLimits) (CaptureResult, error)

func captureV2With(ctx context.Context, interfaceName string, ready captureReady, admit captureAdmit, limits CaptureLimits, open captureOpenV2, run captureRunV2, closeSocket captureClose) (CaptureResult, error) {
	runV2 := func(ctx context.Context, fd int, endpoint dnsFilterV2ResolverEndpoint, limits CaptureLimits) (CaptureResult, error) {
		return run(ctx, fd, endpoint, admit, limits)
	}
	return captureOwnedV2(ctx, interfaceName, limits, open, ready, runV2, closeSocket)
}

// CaptureV2 performs one bounded live capture using the post-translation Docker resolver observation point.
func CaptureV2(ctx context.Context, interfaceName string, ready func() error, admit func(CapturedQuery) (bool, error), limits CaptureLimits) (CaptureResult, error) {
	return captureV2With(ctx, interfaceName, ready, admit, limits, openDNSFilterV2Socket, func(ctx context.Context, fd int, endpoint dnsFilterV2ResolverEndpoint, admit captureAdmit, limits CaptureLimits) (CaptureResult, error) {
		return captureLoopLiveV2(ctx, fd, endpoint, limits, admit)
	}, unix.Close)
}

// Capture performs one bounded live capture on the admitted interface and owns the packet socket for the operation.
func Capture(ctx context.Context, interfaceName string, ready func() error, admit func(CapturedQuery) (bool, error), limits CaptureLimits) (CaptureResult, error) {
	return captureOwned(ctx, interfaceName, limits, openBoundPacketSocket, ready, func(ctx context.Context, fd int, limits CaptureLimits) (CaptureResult, error) {
		return captureLoopLive(ctx, fd, limits, admit)
	}, unix.Close)
}

func captureLoopLive(ctx context.Context, fd int, limits CaptureLimits, admit func(CapturedQuery) (bool, error)) (CaptureResult, error) {
	now := captureNow(time.Now)
	receive := captureReceive(func(fd int, observedAt, deadline time.Time) (CapturedQuery, bool, error) {
		return receiveCapturedQueryLive(ctx, fd, observedAt, deadline, now)
	})
	return captureLoop(fd, limits, now, receive, admit)
}

func captureLoopLiveV2(ctx context.Context, fd int, endpoint dnsFilterV2ResolverEndpoint, limits CaptureLimits, admit func(CapturedQuery) (bool, error)) (CaptureResult, error) {
	now := captureNow(time.Now)
	receive := captureReceive(func(fd int, observedAt, deadline time.Time) (CapturedQuery, bool, error) {
		return receiveCapturedQueryLiveV2(ctx, fd, observedAt, deadline, now, endpoint.Port)
	})
	return captureLoop(fd, limits, now, receive, admit)
}
