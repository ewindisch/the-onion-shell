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
	if c.Max != 1 {
		t.Errorf("expected Max=1, got %d", c.Max)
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
	if len(c.ICEAddresses) != 5 {
		t.Errorf("expected 5 ICE addresses, got %d", len(c.ICEAddresses))
	}
}
