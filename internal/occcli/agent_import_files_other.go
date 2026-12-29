//go:build !darwin && !linux

package occcli

import (
	"errors"
	"os"
)

// The existing offline preparation path still checks the opened file against
// Lstat. Remote transfer needs descriptor-relative file and permission checks.
func openImportArchive(path string, _ bool) (*os.File, error) { return os.Open(path) }
func openGatewayReceipt(string) (*os.File, *os.File, error) {
	return nil, nil, errors.New("secure Gateway import receipts require Linux or macOS")
}

func protectedImportScratch(string) (string, error) {
	return "", errors.New("protected Gateway import scratch requires Linux or macOS")
}

func publishGatewayReceipt(string, []byte, func() error) error {
	return errors.New("secure Gateway import receipts require Linux or macOS")
}
