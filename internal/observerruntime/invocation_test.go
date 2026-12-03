package observerruntime

import (
	"testing"
	"time"
)

func TestParseInvocationAcceptsExactAdmittedArguments(t *testing.T) {
	input, err := ParseInvocation([]string{
		"--target-container-id", "c" + "ccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		"--interface", "eth0",
		"--filter", "dns-filter-v1",
		"--maximum-duration-ms", "60000",
		"--maximum-captured-records", "100",
		"--maximum-encoded-output-bytes", "100000",
	})
	if err != nil {
		t.Fatal(err)
	}
	if input.TargetContainerID != "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" || input.InterfaceName != "eth0" || input.FilterIdentity != "dns-filter-v1" {
		t.Fatalf("parsed invocation identity = %#v", input)
	}
	if input.MaximumDuration != 60*time.Second || input.MaximumCapturedRecords != 100 || input.MaximumEncodedOutputBytes != 100000 {
		t.Fatalf("parsed invocation limits = %#v", input)
	}
}
func TestParseInvocationAcceptsPostTranslationDNSFilter(t *testing.T) {
	input, err := ParseInvocation([]string{"--target-container-id", "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc", "--interface", "lo", "--filter", "dns-filter-v2", "--maximum-duration-ms", "60000", "--maximum-captured-records", "100", "--maximum-encoded-output-bytes", "100000"})
	if err != nil { t.Fatal(err) }
	if input.FilterIdentity != "dns-filter-v2" { t.Fatalf("filter identity = %q, want dns-filter-v2", input.FilterIdentity) }
}


func TestParseInvocationRejectsInvalidArgumentShape(t *testing.T) {
	valid := []string{
		"--target-container-id", "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		"--interface", "eth0",
		"--filter", "dns-filter-v1",
		"--maximum-duration-ms", "60000",
		"--maximum-captured-records", "100",
		"--maximum-encoded-output-bytes", "100000",
	}
	cases := map[string][]string{
		"missing":    valid[2:],
		"duplicate":  append(append([]string{}, valid...), "--interface", "eth1"),
		"positional": append(append([]string{}, valid...), "unexpected"),
		"unknown":    append(append([]string{}, valid...), "--unexpected", "value"),
	}
	for name, args := range cases {
		t.Run(name, func(t *testing.T) {
			if _, err := ParseInvocation(args); err == nil {
				t.Fatal("ParseInvocation accepted invalid argument shape")
			}
		})
	}
}

func TestParseInvocationRejectsInvalidValues(t *testing.T) {
	valid := []string{
		"--target-container-id", "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
		"--interface", "eth0",
		"--filter", "dns-filter-v1",
		"--maximum-duration-ms", "60000",
		"--maximum-captured-records", "100",
		"--maximum-encoded-output-bytes", "100000",
	}
	cases := []struct {
		name, flag, value string
	}{
		{"short target", "--target-container-id", "cccc"},
		{"uppercase target", "--target-container-id", "Cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"},
		{"empty interface", "--interface", ""},
		{"long interface", "--interface", "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"},
		{"unsafe interface", "--interface", "eth 0"},
		{"unsupported filter", "--filter", "dns-filter-v3"},
		{"zero duration", "--maximum-duration-ms", "0"},
		{"negative duration", "--maximum-duration-ms", "-1"},
		{"noncanonical duration", "--maximum-duration-ms", "060000"},
		{"duration overflow", "--maximum-duration-ms", "9223372036855"},
		{"zero records", "--maximum-captured-records", "0"},
		{"negative records", "--maximum-captured-records", "-1"},
		{"noncanonical records", "--maximum-captured-records", "0100"},
		{"records above contract maximum", "--maximum-captured-records", "9007199254740992"},
		{"zero encoded output", "--maximum-encoded-output-bytes", "0"},
		{"negative encoded output", "--maximum-encoded-output-bytes", "-1"},
		{"noncanonical encoded output", "--maximum-encoded-output-bytes", "0100000"},
		{"encoded output above contract maximum", "--maximum-encoded-output-bytes", "9007199254740992"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			args := append([]string{}, valid...)
			for i := 0; i < len(args)-1; i += 2 {
				if args[i] == tc.flag {
					args[i+1] = tc.value
					break
				}
			}
			if _, err := ParseInvocation(args); err == nil {
				t.Fatalf("ParseInvocation accepted invalid %s value %q", tc.flag, tc.value)
			}
		})
	}
}
