//go:build js && wasm

// Wanix shell with Tor capabilities built-in.
// This provides #cap/snowflake, #cap/ssh, and #cap/tor capabilities.
package main

import (
	"archive/tar"
	"bytes"
	"log"
	"syscall/js"

	"github.com/hugelgupf/p9/p9"
	"tractor.dev/toolkit-go/duplex/mux"
	"tractor.dev/wanix"
	"tractor.dev/wanix/fs"
	"tractor.dev/wanix/fs/memfs"
	"tractor.dev/wanix/fs/p9kit"
	"tractor.dev/wanix/fs/tarfs"
	"tractor.dev/wanix/vfs/pipe"
	"tractor.dev/wanix/vfs/ramfs"
	"tractor.dev/wanix/vm"
	"tractor.dev/wanix/vm/v86/virtio9p"
	"tractor.dev/wanix/web"
	"tractor.dev/wanix/web/api"
	"tractor.dev/wanix/web/jsutil"
	"tractor.dev/wanix/web/runtime"

	// Import wanix-tor for Tor capabilities
	wanixtor "github.com/user/wanix-tor"
)

func main() {
	log.SetFlags(log.Lshortfile)
	sponsorReady := make(chan struct{})
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[sponsor] InitSponsor panic (recovered): %v", r)
			}
			close(sponsorReady)
		}()
		InitSponsor()
	}()

	inst := runtime.Instance()

	k := wanix.New()
	k.AddModule("#web", web.New(k))
	k.AddModule("#vm", vm.New())
	k.AddModule("#pipe", &pipe.Allocator{})
	k.AddModule("#|", &pipe.Allocator{}) // alias for #pipe
	k.AddModule("#ramfs", &ramfs.Allocator{})

	// Register Tor capabilities: #cap/snowflake, #cap/ssh, #cap/tor
	if err := wanixtor.Register(k); err != nil {
		log.Printf("Warning: failed to register tor capabilities: %v", err)
	}

	root, err := k.NewRoot()
	if err != nil {
		log.Fatal(err)
	}

	// Bind standard Wanix namespaces
	root.Bind("#task", "task")
	root.Bind("#cap", "cap")
	root.Bind("#web", "web")
	root.Bind("#vm", "vm")
	root.Bind("#|", "#console")

	// Load bundle if provided
	bundleBytes := inst.Get("_bundle")
	if !bundleBytes.IsUndefined() {
		jsBuf := js.Global().Get("Uint8Array").New(bundleBytes)
		b := make([]byte, jsBuf.Length())
		js.CopyBytesToGo(b, jsBuf)
		buf := bytes.NewBuffer(b)
		bundleFS := tarfs.From(tar.NewReader(buf))

		rw := memfs.New()
		if err := fs.CopyFS(bundleFS, ".", rw, "."); err != nil {
			log.Fatal(err)
		}
		root.Namespace().Bind(rw, ".", "#bundle")
	}

	// Create port for API communication
	inst.Set("createPort", js.FuncOf(func(this js.Value, args []js.Value) any {
		ch := js.Global().Get("MessageChannel").New()
		go func() {
			defer func() {
				if r := recover(); r != nil {
					log.Printf("[main] PortResponder (createPort) panic (recovered): %v", r)
				}
			}()
			api.PortResponder(inst.Call("_portConn", ch.Get("port1")), root)
		}()
		return ch.Get("port2")
	}))

	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[main] PortResponder (sys) panic (recovered): %v", r)
			}
		}()
		api.PortResponder(inst.Call("_portConn", inst.Get("_sys").Get("port1")), root)
	}()

	// Optional 9p export
	export9p := inst.Get("config").Get("export9p")
	if export9p.IsUndefined() {
		export9p = js.ValueOf(false)
	}
	if export9p.Bool() {
		log.Println("exporting 9p")
		ws := js.Global().Get("WanixSocket").New("ws://localhost:7654/.well-known/export9p")
		sess := mux.New(&jsutil.ReadWriter{
			ReadCloser:  &jsutil.Reader{Value: ws},
			WriteCloser: &jsutil.Writer{Value: ws},
		})
		go func() {
			for {
				ch, err := sess.Accept()
				if err != nil {
					log.Println("9p export accept:", err)
					break
				}
				go func() {
					defer func() {
						if r := recover(); r != nil {
							log.Printf("9p export panic (recovered): %v", r)
						}
						ch.Close()
					}()
					srv := p9.NewServer(p9kit.Attacher(root.Namespace(), p9kit.WithMemAttrStore()))
					if err := srv.Handle(ch, ch); err != nil {
						log.Println("9p export:", err)
					}
				}()
			}
		}()
	}

	// Export Argon2id key derivation and zxcvbn password scoring to JS.
	initArgon2()
	initZxcvbn()

	// Wait for InitSponsor to complete before signalling readiness to JS.
	// Without this, boot.js can call assertSponsorPresent before sponsorLive
	// is true, causing a spurious "sponsor element not present" error.
	<-sponsorReady
	inst.Call("_wasmReady")

	debug := inst.Get("config").Get("debug9p")
	if debug.IsUndefined() {
		debug = js.ValueOf(false)
	}

	virtio9p.Serve(root.Namespace(), inst, debug.Bool())
}
