package snowflake

// Config represents Snowflake client configuration
type Config struct {
	BrokerURL          string
	FrontDomains       []string
	ICEAddresses       []string
	KeepLocalAddresses bool
	Max                int
	UTLSClientID       string // Leave empty for WASM (browser handles TLS)
}

// DefaultConfig returns a default Snowflake configuration for WASM/browser contexts.
// Domain fronting is disabled by default because CORS restrictions prevent it
// from working from localhost. In production, deploy to a domain to enable fronting.
func DefaultConfig() Config {
	return Config{
		BrokerURL:    "https://snowflake-broker.torproject.net/",
		FrontDomains: []string{}, // Empty = no domain fronting (works from localhost)
		ICEAddresses: []string{
			"stun:stun.l.google.com:19302",
			"stun:stun.voip.blackberry.com:3478",
			"stun:stun.altar.com.pl:3478",
			"stun:stun.antisip.com:3478",
			"stun:stun.bluesip.net:3478",
		},
		KeepLocalAddresses: false,
		Max:                2,
		UTLSClientID:       "", // Empty for WASM - browser handles TLS
	}
}
