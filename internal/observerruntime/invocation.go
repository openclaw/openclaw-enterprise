package observerruntime

import (
	"flag"
	"fmt"
	"regexp"
	"strconv"
	"time"
)

type Invocation struct {
	TargetContainerID         string
	InterfaceName             string
	FilterIdentity            string
	MaximumDuration           time.Duration
	MaximumCapturedRecords    int
	MaximumEncodedOutputBytes int64
}

var targetContainerIDPattern = regexp.MustCompile(`^[a-f0-9]{64}$`)
var interfaceNamePattern = regexp.MustCompile(`^[A-Za-z0-9._~:@/-]{1,64}$`)

var positiveDecimalPattern = regexp.MustCompile(`^[1-9][0-9]*$`)

const maximumContractInteger int64 = 9007199254740991
const maximumDurationMilliseconds int64 = int64(^uint64(0)>>1) / int64(time.Millisecond)

func parsePositiveInteger(value, name string, maximum int64) (int64, error) {
	if !positiveDecimalPattern.MatchString(value) {
		return 0, fmt.Errorf("invalid --%s", name)
	}
	parsed, err := strconv.ParseInt(value, 10, 64)
	if err != nil || parsed > maximum {
		return 0, fmt.Errorf("invalid --%s", name)
	}
	return parsed, nil
}

func ParseInvocation(args []string) (Invocation, error) {
	flags := flag.NewFlagSet("observer", flag.ContinueOnError)
	var input Invocation
	var maximumDurationText string
	var maximumCapturedRecordsText string
	var maximumEncodedOutputBytesText string
	flags.StringVar(&input.TargetContainerID, "target-container-id", "", "")
	flags.StringVar(&input.InterfaceName, "interface", "", "")
	flags.StringVar(&input.FilterIdentity, "filter", "", "")
	flags.StringVar(&maximumDurationText, "maximum-duration-ms", "", "")
	flags.StringVar(&maximumCapturedRecordsText, "maximum-captured-records", "", "")
	flags.StringVar(&maximumEncodedOutputBytesText, "maximum-encoded-output-bytes", "", "")
	if err := flags.Parse(args); err != nil {
		return Invocation{}, err
	}
	if flags.NArg() != 0 {
		return Invocation{}, fmt.Errorf("observer invocation accepts no positional arguments")
	}
	required := []string{"target-container-id", "interface", "filter", "maximum-duration-ms", "maximum-captured-records", "maximum-encoded-output-bytes"}
	for _, name := range required {
		count := 0
		for _, arg := range args {
			if arg == "--"+name || len(arg) > len(name)+3 && arg[:len(name)+3] == "--"+name+"=" {
				count++
			}
		}
		if count != 1 {
			return Invocation{}, fmt.Errorf("observer invocation flag --%s must be provided exactly once", name)
		}
	}
	if !targetContainerIDPattern.MatchString(input.TargetContainerID) {
		return Invocation{}, fmt.Errorf("invalid --target-container-id")
	}
	if !interfaceNamePattern.MatchString(input.InterfaceName) {
		return Invocation{}, fmt.Errorf("invalid --interface")
	}
	if input.FilterIdentity != "dns-filter-v1" && input.FilterIdentity != "dns-filter-v2" {
		return Invocation{}, fmt.Errorf("unsupported --filter")
	}
	maximumDurationMS, err := parsePositiveInteger(maximumDurationText, "maximum-duration-ms", maximumDurationMilliseconds)
	if err != nil {
		return Invocation{}, err
	}
	maximumCapturedRecords, err := parsePositiveInteger(maximumCapturedRecordsText, "maximum-captured-records", maximumContractInteger)
	if err != nil {
		return Invocation{}, err
	}
	maximumEncodedOutputBytes, err := parsePositiveInteger(maximumEncodedOutputBytesText, "maximum-encoded-output-bytes", maximumContractInteger)
	if err != nil {
		return Invocation{}, err
	}
	input.MaximumDuration = time.Duration(maximumDurationMS) * time.Millisecond
	input.MaximumCapturedRecords = int(maximumCapturedRecords)
	input.MaximumEncodedOutputBytes = maximumEncodedOutputBytes
	return input, nil
}
