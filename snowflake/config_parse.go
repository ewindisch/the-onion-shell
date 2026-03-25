// config_parse.go — pure config serialisation/deserialisation (no build constraints).
// The functions here are shared between the WASM binary and the test binary.

package snowflake

import (
	"fmt"
	"strconv"
	"strings"
)

// renderConfig serialises a Config to the VFS text format.
func renderConfig(c Config) string {
	rt := c.RendezvousType
	if rt == "" {
		rt = RendezvousAMP
	}
	ice := strings.Join(c.ICEAddresses, ",")
	s := fmt.Sprintf("rendezvous=%s\nice=%s\nmax=%d\n", rt, ice, c.Max)
	if c.AmpProxyURL != "" {
		s += "ampproxy=" + c.AmpProxyURL + "\n"
	}
	if c.SQSQueueURL != "" {
		s += "sqs=" + c.SQSQueueURL + "\n"
	}
	return s
}

// parseConfigText parses the VFS config format into a Config.
// Unknown keys are silently ignored. Missing keys retain DefaultConfig values.
func parseConfigText(text string) (Config, error) {
	c := DefaultConfig()
	for _, line := range strings.Split(strings.TrimSpace(text), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		eq := strings.IndexByte(line, '=')
		if eq < 0 {
			return c, fmt.Errorf("malformed config line: %q", line)
		}
		key := strings.TrimSpace(line[:eq])
		val := strings.TrimSpace(line[eq+1:])
		switch key {
		case "rendezvous":
			switch val {
			case RendezvousDirect, RendezvousAMP, RendezvousSQS:
				c.RendezvousType = val
			default:
				return c, fmt.Errorf("unknown rendezvous type: %q", val)
			}
		case "ampproxy":
			c.AmpProxyURL = val
		case "sqs":
			c.SQSQueueURL = val
		case "sqscreds":
			c.SQSCredsStr = val
		case "ice":
			var valid []string
			for _, a := range strings.Split(val, ",") {
				if a = strings.TrimSpace(a); a != "" {
					valid = append(valid, a)
				}
			}
			if len(valid) == 0 {
				return c, fmt.Errorf("ice= must list at least one STUN address")
			}
			c.ICEAddresses = valid
		case "max":
			n, err := strconv.Atoi(val)
			if err != nil || n < 1 {
				return c, fmt.Errorf("invalid max value: %q", val)
			}
			c.Max = n
		}
	}
	return c, nil
}
