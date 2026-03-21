package snowflake

import (
	"strings"
	"testing"
)

func TestDefaultConfig_BrokerURL(t *testing.T) {
	c := DefaultConfig()
	if c.BrokerURL != "https://snowflake-broker.torproject.net/" {
		t.Errorf("unexpected BrokerURL: %q", c.BrokerURL)
	}
}

func TestDefaultConfig_FrontDomainsEmpty(t *testing.T) {
	c := DefaultConfig()
	if c.FrontDomains == nil {
		t.Error("FrontDomains should be empty slice, not nil")
	}
	if len(c.FrontDomains) != 0 {
		t.Errorf("expected 0 FrontDomains, got %d", len(c.FrontDomains))
	}
}

func TestDefaultConfig_Max(t *testing.T) {
	c := DefaultConfig()
	if c.Max != 2 {
		t.Errorf("expected Max=2, got %d", c.Max)
	}
}

func TestDefaultConfig_UTLSClientIDEmpty(t *testing.T) {
	c := DefaultConfig()
	if c.UTLSClientID != "" {
		t.Errorf("expected empty UTLSClientID, got %q", c.UTLSClientID)
	}
}

func TestDefaultConfig_KeepLocalAddressesFalse(t *testing.T) {
	c := DefaultConfig()
	if c.KeepLocalAddresses {
		t.Error("expected KeepLocalAddresses=false")
	}
}

func TestDefaultConfig_ICEAddresses(t *testing.T) {
	c := DefaultConfig()
	if len(c.ICEAddresses) == 0 {
		t.Fatal("expected ICE addresses, got none")
	}
	for _, addr := range c.ICEAddresses {
		if !strings.HasPrefix(addr, "stun:") {
			t.Errorf("ICE address %q does not start with stun:", addr)
		}
		parts := strings.SplitN(strings.TrimPrefix(addr, "stun:"), ":", 2)
		if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
			t.Errorf("ICE address %q is not in stun:host:port format", addr)
		}
	}
}

func TestDefaultConfig_ICEAddressCount(t *testing.T) {
	c := DefaultConfig()
	if len(c.ICEAddresses) != 6 {
		t.Errorf("expected 6 ICE addresses, got %d", len(c.ICEAddresses))
	}
}

func TestDefaultConfig_RendezvousType(t *testing.T) {
	c := DefaultConfig()
	if c.RendezvousType != RendezvousAMP {
		t.Errorf("expected default RendezvousType=%q, got %q", RendezvousAMP, c.RendezvousType)
	}
}

func TestParseConfigText_Rendezvous(t *testing.T) {
	for _, rt := range []string{RendezvousDirect, RendezvousAMP} {
		c, err := parseConfigText("rendezvous=" + rt + "\n")
		if err != nil {
			t.Errorf("rendezvous=%s: unexpected error: %v", rt, err)
			continue
		}
		if c.RendezvousType != rt {
			t.Errorf("rendezvous=%s: got %q", rt, c.RendezvousType)
		}
	}
}

func TestParseConfigText_SQS(t *testing.T) {
	text := "rendezvous=sqs\nsqs=https://sqs.us-east-1.amazonaws.com/123/Queue\nsqscreds=dGVzdA==\n"
	c, err := parseConfigText(text)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if c.RendezvousType != RendezvousSQS {
		t.Errorf("expected RendezvousSQS, got %q", c.RendezvousType)
	}
	if c.SQSQueueURL != "https://sqs.us-east-1.amazonaws.com/123/Queue" {
		t.Errorf("unexpected SQSQueueURL: %q", c.SQSQueueURL)
	}
	if c.SQSCredsStr != "dGVzdA==" {
		t.Errorf("unexpected SQSCredsStr: %q", c.SQSCredsStr)
	}
}

func TestParseConfigText_ICE(t *testing.T) {
	text := "ice=stun:stun.example.com:3478,stun:stun2.example.com:3478\n"
	c, err := parseConfigText(text)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(c.ICEAddresses) != 2 {
		t.Fatalf("expected 2 ICE addresses, got %d", len(c.ICEAddresses))
	}
	if c.ICEAddresses[0] != "stun:stun.example.com:3478" {
		t.Errorf("unexpected first ICE address: %q", c.ICEAddresses[0])
	}
}

func TestParseConfigText_ICEEmpty(t *testing.T) {
	_, err := parseConfigText("ice=\n")
	if err == nil {
		t.Error("expected error for empty ice= value")
	}
}

func TestParseConfigText_Max(t *testing.T) {
	c, err := parseConfigText("max=3\n")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if c.Max != 3 {
		t.Errorf("expected Max=3, got %d", c.Max)
	}
}

func TestParseConfigText_MaxInvalid(t *testing.T) {
	for _, s := range []string{"max=0", "max=-1", "max=abc"} {
		if _, err := parseConfigText(s + "\n"); err == nil {
			t.Errorf("expected error for %q", s)
		}
	}
}

func TestParseConfigText_UnknownRendezvous(t *testing.T) {
	_, err := parseConfigText("rendezvous=unknown\n")
	if err == nil {
		t.Error("expected error for unknown rendezvous type")
	}
}

func TestRenderConfig_RoundTrip(t *testing.T) {
	orig := DefaultConfig()
	text := renderConfig(orig)
	if !strings.Contains(text, "rendezvous=") {
		t.Error("rendered config missing rendezvous= line")
	}
	if !strings.Contains(text, "ice=") {
		t.Error("rendered config missing ice= line")
	}
	parsed, err := parseConfigText(text)
	if err != nil {
		t.Fatalf("round-trip parse failed: %v", err)
	}
	if parsed.RendezvousType != orig.RendezvousType {
		t.Errorf("RendezvousType: want %q got %q", orig.RendezvousType, parsed.RendezvousType)
	}
	if parsed.Max != orig.Max {
		t.Errorf("Max: want %d got %d", orig.Max, parsed.Max)
	}
	if len(parsed.ICEAddresses) != len(orig.ICEAddresses) {
		t.Errorf("ICEAddresses len: want %d got %d", len(orig.ICEAddresses), len(parsed.ICEAddresses))
	}
}
