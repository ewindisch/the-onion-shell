//go:build js && wasm

// Package tor provides a Wanix capability device for Tor connections via Arti.
//
// Usage from shell:
//
//	id=$(cat #cap/new/tor)
//	echo "host.onion:22" > #cap/$id/target
//	echo "connect" > #cap/$id/ctl
//	cat #cap/$id/status  # "connected"
//	cat #cap/$id/data    # read from Tor stream
//	echo "hello" > #cap/$id/data  # write to Tor stream
//
// This capability bridges Go → JavaScript TorBridge → Rust Arti WASM
// to provide full Tor protocol support including hidden service resolution.
package tor

import (
	"context"
	"fmt"
	"io"
	"log"
	"strings"
	"sync"
	"syscall/js"

	"tractor.dev/wanix/cap"
	"tractor.dev/wanix/fs"
	"tractor.dev/wanix/fs/fskit"
	"tractor.dev/wanix/vfs/pipe"
)

// Status constants for the Tor connection
const (
	StatusDisconnected = "disconnected"
	StatusConnecting   = "connecting"
	StatusConnected    = "connected"
	StatusError        = "error"
)

// Resource represents a Tor stream capability instance
type Resource struct {
	target    string       // e.g., "host.onion:22"
	status    string       // connection status
	statusErr string       // error message if status == StatusError
	connID    int          // Arti connection ID (-1 if not connected)
	torBridge js.Value     // window.torBridge JavaScript object
	dataBuf   *pipe.Buffer // buffered data from Tor stream
	mu        sync.RWMutex
}

// Allocator returns a capability allocator for Tor resources
func Allocator() cap.Allocator {
	return func(r *cap.Resource) (cap.Mounter, error) {
		res := &Resource{
			status:    StatusDisconnected,
			connID:    -1,
			torBridge: js.Global().Get("torBridge"),
			dataBuf:   pipe.NewBuffer(true),
		}

		// Check if torBridge is available
		if res.torBridge.IsUndefined() || res.torBridge.IsNull() {
			return nil, fmt.Errorf("window.torBridge not available - ensure Arti WASM is loaded")
		}

		// target field (write the .onion address or host:port)
		r.Extra["target"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &fieldFile{
				name: name,
				getter: func() string {
					res.mu.RLock()
					defer res.mu.RUnlock()
					return res.target
				},
				setter: func(v string) {
					res.mu.Lock()
					res.target = v
					res.mu.Unlock()
				},
			}, nil
		})

		// status file (read-only)
		r.Extra["status"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			res.mu.RLock()
			status := res.status
			if res.statusErr != "" {
				status = fmt.Sprintf("%s: %s", status, res.statusErr)
			}
			res.mu.RUnlock()
			return fskit.Entry(name, 0444, []byte(status+"\n")).Open(".")
		})

		// data file (read/write to Tor stream)
		r.Extra["data"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &dataFile{res: res}, nil
		})

		// ctl file (connect/close commands)
		r.Extra["ctl"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &ctlFile{res: res, name: name}, nil
		})

		return nil, nil
	}
}

// connect establishes Tor circuit to hidden service via Arti
func (res *Resource) connect() error {
	res.mu.Lock()
	if res.status == StatusConnecting || res.status == StatusConnected {
		res.mu.Unlock()
		return fmt.Errorf("already connecting or connected")
	}
	target := res.target
	res.status = StatusConnecting
	res.statusErr = ""
	res.mu.Unlock()

	if target == "" {
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = "target not set"
		res.mu.Unlock()
		return fmt.Errorf("target not set")
	}

	// Detect "snowflake:N:host.onion:22" — route via JS conn already in window.__sfConns.
	if parts := strings.SplitN(target, ":", 3); len(parts) == 3 && parts[0] == "snowflake" {
		return res.connectViaJsConn(parts[1], parts[2])
	}

	// Call window.torBridge.connectToOnion(target) via syscall/js
	promise := res.torBridge.Call("connectToOnion", target)

	// Handle promise resolution
	done := make(chan struct{}, 1)
	var connID int
	var connErr error

	// Create callbacks for promise resolution
	thenFunc := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			connID = args[0].Int()
		}
		select {
		case done <- struct{}{}:
		default:
		}
		return nil
	})
	defer thenFunc.Release()

	catchFunc := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			connErr = fmt.Errorf("%s", args[0].String())
		} else {
			connErr = fmt.Errorf("unknown connection error")
		}
		select {
		case done <- struct{}{}:
		default:
		}
		return nil
	})
	defer catchFunc.Release()

	promise.Call("then", thenFunc).Call("catch", catchFunc)

	// Wait for promise to resolve
	<-done

	if connErr != nil {
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = connErr.Error()
		res.mu.Unlock()
		return connErr
	}

	res.mu.Lock()
	res.connID = connID
	res.status = StatusConnected
	res.mu.Unlock()

	// Start read pump goroutine to continuously read from Arti
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[tor] readPump panic (recovered): %v", r)
			}
		}()
		res.readPump()
	}()

	return nil
}

// connectViaJsConn handles the "snowflake:N:host.onion:22" target format.
// It fetches the JS conn object from window.__sfConns[sfCapID] and passes it
// directly to window.torBridge.connectToOnionViaJsConn, bypassing the
// window.torterm dependency entirely.
func (res *Resource) connectViaJsConn(sfCapID, onionAddr string) error {
	sfConns := js.Global().Get("__sfConns")
	if sfConns.IsUndefined() || sfConns.IsNull() {
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = "window.__sfConns not available — snowflake cap not loaded?"
		res.mu.Unlock()
		return fmt.Errorf("window.__sfConns not available")
	}

	jsConn := sfConns.Get(sfCapID)
	if jsConn.IsUndefined() || jsConn.IsNull() {
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = fmt.Sprintf("snowflake conn %q not found — dial snowflake first", sfCapID)
		res.mu.Unlock()
		return fmt.Errorf("snowflake connection %q not found in window.__sfConns", sfCapID)
	}

	bridge := res.torBridge
	promise := bridge.Call("connectToOnionViaJsConn", jsConn, onionAddr)

	done := make(chan struct{}, 1)
	var connID int
	var connErr error

	thenFunc := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			connID = args[0].Int()
		}
		select {
		case done <- struct{}{}:
		default:
		}
		return nil
	})
	defer thenFunc.Release()

	catchFunc := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			connErr = fmt.Errorf("%s", args[0].String())
		} else {
			connErr = fmt.Errorf("unknown connection error")
		}
		select {
		case done <- struct{}{}:
		default:
		}
		return nil
	})
	defer catchFunc.Release()

	promise.Call("then", thenFunc).Call("catch", catchFunc)
	<-done

	if connErr != nil {
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = connErr.Error()
		res.mu.Unlock()
		return connErr
	}

	res.mu.Lock()
	res.connID = connID
	res.status = StatusConnected
	res.mu.Unlock()

	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[tor] readPump panic (recovered): %v", r)
			}
		}()
		res.readPump()
	}()
	return nil
}

// readPump continuously reads from Arti and buffers data
func (res *Resource) readPump() {
	// Allocate the signalling channel and js.Funcs once for the loop to avoid
	// per-read GC pressure on this hot path.
	done := make(chan struct{}, 1)
	var data []byte
	var readErr error

	thenFunc := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			uint8Array := args[0]
			length := uint8Array.Get("length").Int()
			if length > 0 {
				data = make([]byte, length)
				js.CopyBytesToGo(data, uint8Array)
			}
		}
		select {
		case done <- struct{}{}:
		default:
		}
		return nil
	})
	defer thenFunc.Release()

	catchFunc := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			readErr = fmt.Errorf("%s", args[0].String())
		} else {
			readErr = fmt.Errorf("read error")
		}
		select {
		case done <- struct{}{}:
		default:
		}
		return nil
	})
	defer catchFunc.Release()

	for {
		res.mu.RLock()
		connID := res.connID
		bridge := res.torBridge
		status := res.status
		res.mu.RUnlock()

		// Stop if disconnected or error
		if connID < 0 || status != StatusConnected {
			return
		}

		// Reset per-iteration state
		data = nil
		readErr = nil

		// Call torBridge.read(connID, 4096)
		promise := bridge.Call("read", connID, 4096)
		promise.Call("then", thenFunc).Call("catch", catchFunc)

		<-done

		if readErr != nil {
			res.mu.Lock()
			res.status = StatusError
			res.statusErr = readErr.Error()
			res.mu.Unlock()
			return
		}

		if len(data) > 0 {
			res.dataBuf.Write(data)
		}
	}
}

// write sends data to the Tor stream via Arti
func (res *Resource) write(data []byte) (int, error) {
	res.mu.RLock()
	connID := res.connID
	bridge := res.torBridge
	status := res.status
	res.mu.RUnlock()

	if status != StatusConnected {
		return 0, fmt.Errorf("not connected")
	}
	if connID < 0 {
		return 0, fmt.Errorf("invalid connection")
	}

	// Convert Go bytes to JS Uint8Array
	jsArray := js.Global().Get("Uint8Array").New(len(data))
	js.CopyBytesToJS(jsArray, data)

	// Call torBridge.write(connID, data)
	promise := bridge.Call("write", connID, jsArray)

	done := make(chan struct{}, 1)
	var written int
	var writeErr error

	thenFunc := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			written = args[0].Int()
		}
		select {
		case done <- struct{}{}:
		default:
		}
		return nil
	})
	defer thenFunc.Release()

	catchFunc := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		if len(args) > 0 {
			writeErr = fmt.Errorf("%s", args[0].String())
		} else {
			writeErr = fmt.Errorf("write error")
		}
		select {
		case done <- struct{}{}:
		default:
		}
		return nil
	})
	defer catchFunc.Release()

	promise.Call("then", thenFunc).Call("catch", catchFunc)

	<-done

	if writeErr != nil {
		return 0, writeErr
	}

	return written, nil
}

// close closes the Tor connection
func (res *Resource) close() error {
	res.mu.Lock()
	connID := res.connID
	bridge := res.torBridge
	res.mu.Unlock()

	if connID >= 0 {
		// Call torBridge.close(connID)
		promise := bridge.Call("close", connID)

		done := make(chan struct{}, 1)
		var closeErr error

		thenFunc := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
			select {
			case done <- struct{}{}:
			default:
			}
			return nil
		})
		defer thenFunc.Release()

		catchFunc := js.FuncOf(func(this js.Value, args []js.Value) interface{} {
			if len(args) > 0 {
				closeErr = fmt.Errorf("%s", args[0].String())
			}
			select {
			case done <- struct{}{}:
			default:
			}
			return nil
		})
		defer catchFunc.Release()

		promise.Call("then", thenFunc).Call("catch", catchFunc)

		<-done

		if closeErr != nil {
			return closeErr
		}
	}

	res.dataBuf.Close()

	res.mu.Lock()
	res.connID = -1
	res.status = StatusDisconnected
	res.statusErr = ""
	res.mu.Unlock()

	return nil
}

// fieldFile implements a simple read/write field file
type fieldFile struct {
	name   string
	buf    []byte
	getter func() string
	setter func(string)
}

func (f *fieldFile) Stat() (fs.FileInfo, error) {
	return fskit.Entry(f.name, 0644), nil
}

func (f *fieldFile) Read(p []byte) (int, error) {
	data := f.getter() + "\n"
	n := copy(p, data)
	return n, io.EOF
}

func (f *fieldFile) Write(p []byte) (int, error) {
	f.buf = append(f.buf, p...)
	return len(p), nil
}

func (f *fieldFile) Close() error {
	if len(f.buf) > 0 {
		// Trim newline
		v := string(f.buf)
		if len(v) > 0 && v[len(v)-1] == '\n' {
			v = v[:len(v)-1]
		}
		f.setter(v)
	}
	return nil
}

// dataFile implements fs.File for reading/writing to the Tor stream
type dataFile struct {
	res *Resource
}

func (f *dataFile) Stat() (fs.FileInfo, error) {
	return fskit.Entry("data", 0644), nil
}

func (f *dataFile) Read(p []byte) (int, error) {
	return f.res.dataBuf.Read(p)
}

func (f *dataFile) Write(p []byte) (int, error) {
	return f.res.write(p)
}

func (f *dataFile) Close() error {
	return nil
}

// ctlFile handles control commands
type ctlFile struct {
	res  *Resource
	name string
	buf  []byte
}

func (f *ctlFile) Stat() (fs.FileInfo, error) {
	return fskit.Entry(f.name, 0755), nil
}

func (f *ctlFile) Read(p []byte) (int, error) {
	return 0, io.EOF
}

func (f *ctlFile) Write(p []byte) (int, error) {
	f.buf = append(f.buf, p...)
	return len(p), nil
}

func (f *ctlFile) Close() error {
	cmd := string(f.buf)
	// Trim newline
	if len(cmd) > 0 && cmd[len(cmd)-1] == '\n' {
		cmd = cmd[:len(cmd)-1]
	}

	switch cmd {
	case "connect":
		go func() {
			defer func() {
				if r := recover(); r != nil {
					log.Printf("[tor] connect panic (recovered): %v", r)
				}
			}()
			if err := f.res.connect(); err != nil {
				log.Printf("[tor] connect error: %v", err)
			}
		}() // Run connect in background
	case "close":
		return f.res.close()
	default:
		return fmt.Errorf("unknown command: %s", cmd)
	}
	return nil
}
