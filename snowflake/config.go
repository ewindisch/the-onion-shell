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
	FrontDomains       []string // Always empty in WASM — fetch() forbids custom Host headers, making domain fronting impossible.
	ICEAddresses       []string
	KeepLocalAddresses bool
	Max                int
	UTLSClientID       string // Leave empty for WASM (browser handles TLS)
	RendezvousType     string // "direct", "amp", or "sqs"
	AmpProxyURL        string // CORS proxy URL prefix for AMP rendezvous (required in browser — cdn.ampproject.org blocks cross-origin fetch)
	SQSQueueURL        string // used when RendezvousType == "sqs"
	SQSCredsStr        string // base64 AWS credentials, used when RendezvousType == "sqs"
}

// DefaultConfig returns a default Snowflake configuration for WASM/browser contexts.
//
// Uses direct HTTPS rendezvous by default — the only method that works in the
// browser without additional setup.
//
// AMP cache rendezvous requires a user-supplied CORS proxy (AmpProxyURL) because
// cdn.ampproject.org returns Access-Control-Allow-Origin set to the broker domain,
// not the requesting origin, causing fetch() to block the response.
//
// Domain fronting (FrontDomains) is architecturally impossible in WASM: the
// fetch() API forbids setting a custom Host header (forbidden header per spec).
//
// SQS rendezvous works if the user provides valid queue URL + credentials.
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
