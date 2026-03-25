package snowflake

// Rendezvous type constants for Config.RendezvousType.
const (
	RendezvousDirect = "direct" // Direct HTTPS to broker (works on unrestricted networks)
	RendezvousAMP    = "amp"    // AMP cache fronting via cdn.ampproject.org (works in many censored regions)
	RendezvousSQS    = "sqs"    // AWS SQS queue rendezvous (most effective against GFW/China)
)

// AmpCacheURL is the CDN used for AMP cache rendezvous.
const AmpCacheURL = "https://cdn.ampproject.org/"

// Config represents Snowflake client configuration
type Config struct {
	BrokerURL          string
	FrontDomains       []string
	ICEAddresses       []string
	KeepLocalAddresses bool
	Max                int
	UTLSClientID       string // Leave empty for WASM (browser handles TLS)
	RendezvousType     string // "direct", "amp", or "sqs"
	SQSQueueURL        string // used when RendezvousType == "sqs"
	SQSCredsStr        string // base64 AWS credentials, used when RendezvousType == "sqs"
}

// DefaultConfig returns a default Snowflake configuration for WASM/browser contexts.
// Uses direct HTTPS rendezvous — AMP cache rendezvous does not work in browser
// contexts because the AMP CDN sets Access-Control-Allow-Origin to the broker URL
// rather than the requesting origin, causing a CORS block.
// For China/GFW where direct HTTPS to the broker is blocked, use RendezvousSQS
// with a valid SQS queue (write to cap/$id/config before dialing).
func DefaultConfig() Config {
	return Config{
		BrokerURL:    "https://snowflake-broker.torproject.net/",
		FrontDomains: []string{},
		ICEAddresses: []string{
			"stun:stun.l.google.com:19302",
			"stun:stun.voip.blackberry.com:3478",
			"stun:stun.altar.com.pl:3478",
			"stun:stun.antisip.com:3478",
			"stun:stun.bluesip.net:3478",
			"stun:stun.cloudflare.com:443",
		},
		KeepLocalAddresses: false,
		Max:                3,
		UTLSClientID:       "",
		RendezvousType:     RendezvousDirect,
	}
}
