//go:build js && wasm

// Package wanixtor provides Tor network capabilities for Wanix.
//
// To use, import this package and call Register with your Wanix kernel:
//
//	import (
//	    "tractor.dev/wanix"
//	    wanixtor "github.com/user/wanix-tor"
//	)
//
//	k := wanix.New()
//	wanixtor.Register(k)
//	// ... continue with normal Wanix initialization
package wanixtor

import (
	"tractor.dev/wanix"

	"github.com/user/wanix-tor/snowflake"
	"github.com/user/wanix-tor/ssh"
	"github.com/user/wanix-tor/tor"
)

// Register registers all Tor-related capabilities and task types with the Wanix kernel.
//
// This adds:
//   - #cap/snowflake - Tor Snowflake transport capability (raw Tor relay connection)
//   - #cap/ssh - SSH client capability
//   - #cap/tor - Full Tor client via Arti (hidden service resolution)
//   - #task/ssh - SSH task type (TODO)
//   - #task/torproxy - SOCKS proxy task type (TODO)
func Register(k *wanix.K) error {
	// Register Snowflake capability (raw transport)
	k.Cap.Register("snowflake", snowflake.Allocator())

	// Register SSH capability
	k.Cap.Register("ssh", ssh.Allocator())

	// Register SSH key manager capability
	k.Cap.Register("keymgr", ssh.KeymgrAllocator())

	// Register Tor capability (uses Arti via syscall/js)
	k.Cap.Register("tor", tor.Allocator())

	// TODO: Register SSH task type
	// k.Task.Register("ssh", ssh.TaskStarter)

	// TODO: Register Tor proxy task type
	// k.Task.Register("torproxy", torproxy.TaskStarter)

	return nil
}
