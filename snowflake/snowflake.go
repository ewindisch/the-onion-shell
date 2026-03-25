//go:build js && wasm

// Package snowflake provides a Wanix capability device for Tor Snowflake transport.
//
// Usage from shell:
//
//	id=$(cat #cap/new/snowflake)
//	echo "dial" > #cap/$id/ctl
//	cat #cap/$id/status  # "connected"
//	cat #cap/$id/data    # read from connection
//	echo "hello" > #cap/$id/data  # write to connection
//
// After a successful dial the raw net.Conn is also published at
// window.__sfConns[id] as a JS object { read, write, close } so that Go's
// tor capability can hand it to Rust Arti via the "snowflake:N:host.onion:22"
// target format.
package snowflake

import (
	"context"
	"fmt"
	"io"
	"net"
	"strings"
	"sync"
	"sync/atomic"
	"syscall/js"

	snowflake_client "gitlab.torproject.org/tpo/anti-censorship/pluggable-transports/snowflake/v2/client/lib"
	"tractor.dev/wanix/cap"
	"tractor.dev/wanix/fs"
	"tractor.dev/wanix/fs/fskit"
	"tractor.dev/wanix/vfs/pipe"
)

// allocationGuard, if set, is called before each new snowflake capability is
// allocated.  Returning false blocks the allocation with ErrSponsorRequired.
// Wired by the main package (sponsor.go) so the check runs inside WASM,
// independent of any JS-layer gate that could be bypassed.
var allocationGuard func() bool

// SetAllocationGuard registers a guard function that must return true for
// cap/new/snowflake to succeed.  Call once at init; not goroutine-safe after
// the first allocation.
func SetAllocationGuard(fn func() bool) { allocationGuard = fn }

// Status constants for the snowflake connection
const (
	StatusDisconnected = "disconnected"
	StatusConnecting   = "connecting"
	StatusConnected    = "connected"
	StatusError        = "error"
)

// sfCounter is a monotonically-increasing counter used to generate unique capIDs.
var sfCounter atomic.Uint64

// Resource represents a snowflake capability instance
type Resource struct {
	config    Config
	transport *snowflake_client.Transport
	conn      net.Conn
	status    string
	statusErr string
	dataBuf   *pipe.Buffer

	// capID identifies this resource in window.__sfConns.
	capID string
	// connFuncs are the three js.Funcs (read/write/close) created by WrapConnAsJS.
	// They are released when the connection is closed.
	connFuncs [3]js.Func
	// stopPump is closed to signal the VFS data pump goroutine to exit.
	stopPump chan struct{}
	// pumpStarted is 1 once the VFS data pump goroutine has been started.
	// Reset to 0 on each new dial so a re-dial can start a fresh pump.
	pumpStarted int32

	mu sync.RWMutex
}

// ErrSponsorRequired is returned when the allocation guard rejects the request.
var ErrSponsorRequired = fmt.Errorf("snowflake: sponsor element not present")

// Allocator returns a capability allocator for snowflake resources
func Allocator() cap.Allocator {
	return func(r *cap.Resource) (cap.Mounter, error) {
		if allocationGuard != nil && !allocationGuard() {
			return nil, ErrSponsorRequired
		}
		capID := fmt.Sprintf("sf%d", sfCounter.Add(1))
		sf := &Resource{
			config:   DefaultConfig(),
			status:   StatusDisconnected,
			dataBuf:  pipe.NewBuffer(true),
			capID:    capID,
			stopPump: make(chan struct{}),
		}

		// Add extra files to the capability resource
		r.Extra["status"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			sf.mu.RLock()
			status := sf.status
			if sf.statusErr != "" {
				status = fmt.Sprintf("%s: %s", status, sf.statusErr)
			}
			sf.mu.RUnlock()
			return fskit.Entry(name, 0444, []byte(status+"\n")).Open(".")
		})

		r.Extra["config"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			sf.mu.RLock()
			snapshot := []byte(renderConfig(sf.config))
			sf.mu.RUnlock()
			return &configFile{sf: sf, name: name, snapshot: snapshot}, nil
		})

		r.Extra["data"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &dataFile{sf: sf}, nil
		})

		r.Extra["ctl"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &ctlFile{sf: sf, name: name}, nil
		})

		// id file: lets the caller read back the capID so they can build the
		// "snowflake:N:host.onion:22" target string.
		r.Extra["id"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return fskit.Entry(name, 0444, []byte(sf.capID+"\n")).Open(".")
		})

		return nil, nil
	}
}

// dial establishes the snowflake connection
func (sf *Resource) dial() error {
	sf.mu.Lock()
	if sf.status == StatusConnecting || sf.status == StatusConnected {
		sf.mu.Unlock()
		return fmt.Errorf("already connecting or connected")
	}
	sf.status = StatusConnecting
	sf.statusErr = ""
	// Reset stopPump and pumpStarted so the new pump can run on demand.
	sf.stopPump = make(chan struct{})
	atomic.StoreInt32(&sf.pumpStarted, 0)
	sf.mu.Unlock()

	// Create snowflake transport
	clientConfig := snowflake_client.ClientConfig{
		BrokerURL:          sf.config.BrokerURL,
		FrontDomains:       sf.config.FrontDomains,
		ICEAddresses:       sf.config.ICEAddresses,
		KeepLocalAddresses: sf.config.KeepLocalAddresses,
		Max:                sf.config.Max,
		UTLSClientID:       sf.config.UTLSClientID,
	}
	switch sf.config.RendezvousType {
	case RendezvousAMP:
		ampURL := AmpCacheURL
		if sf.config.AmpProxyURL != "" {
			proxy := strings.TrimRight(sf.config.AmpProxyURL, "/")
			ampURL = proxy + "/" + AmpCacheURL
		}
		clientConfig.AmpCacheURL = ampURL
	case RendezvousSQS:
		// The upstream library treats BrokerURL + SQSQueueURL as a fatal
		// configuration conflict (log.Fatalln).  Zero it for SQS rendezvous.
		clientConfig.BrokerURL = ""
		clientConfig.FrontDomains = nil
		clientConfig.SQSQueueURL = sf.config.SQSQueueURL
		clientConfig.SQSCredsStr = sf.config.SQSCredsStr
	// RendezvousDirect and "": use direct HTTPS (no additional fields needed)
	}

	transport, err := snowflake_client.NewSnowflakeClient(clientConfig)
	if err != nil {
		sf.mu.Lock()
		sf.status = StatusError
		sf.statusErr = err.Error()
		sf.mu.Unlock()
		return fmt.Errorf("failed to create snowflake client: %w", err)
	}

	conn, err := transport.Dial()
	if err != nil {
		sf.mu.Lock()
		sf.status = StatusError
		sf.statusErr = err.Error()
		sf.mu.Unlock()
		return fmt.Errorf("snowflake dial failed: %w", err)
	}

	// Publish the raw conn as a JS object for Arti use before the pump starts,
	// so Arti can use it without racing against the pump goroutine.
	jsConn, funcs := WrapConnAsJS(conn)

	sf.mu.Lock()
	sf.transport = transport
	sf.conn = conn
	sf.connFuncs = funcs
	sf.status = StatusConnected
	sf.mu.Unlock()

	RegisterConnGlobally(sf.capID, jsConn)
	// The VFS data pump is NOT started here. It starts lazily on the first
	// read of #cap/$id/data (see startPump / dataFile.Read). This ensures the
	// raw conn is not consumed before Arti can use it for a Tor circuit.
	return nil
}

// startPump starts the VFS data pump goroutine exactly once per dial.
// Called lazily by dataFile.Read so that connections consumed by Arti
// (via connectToOnionViaJsConn) never have a competing reader.
func (sf *Resource) startPump() {
	if !atomic.CompareAndSwapInt32(&sf.pumpStarted, 0, 1) {
		return
	}
	sf.mu.RLock()
	conn := sf.conn
	stopPump := sf.stopPump
	sf.mu.RUnlock()
	if conn == nil {
		return
	}
	go func() {
		defer func() { recover() }() // prevent data pump panic from killing the kernel
		buf := make([]byte, 32*1024)
		for {
			select {
			case <-stopPump:
				return
			default:
			}
			n, err := conn.Read(buf)
			if n > 0 {
				sf.dataBuf.Write(buf[:n])
			}
			if err != nil {
				if err != io.EOF {
					sf.mu.Lock()
					if sf.conn != nil {
						sf.status = StatusError
						sf.statusErr = err.Error()
					}
					sf.mu.Unlock()
				}
				return
			}
		}
	}()
}

// StopPump signals the VFS data pump goroutine to exit. Call this before
// handing the connection to Arti so that only one goroutine reads from conn.
func (sf *Resource) StopPump() {
	sf.mu.Lock()
	defer sf.mu.Unlock()
	if sf.stopPump == nil {
		return
	}
	select {
	case <-sf.stopPump:
		// already closed
	default:
		close(sf.stopPump)
	}
}

// close closes the snowflake connection
func (sf *Resource) close() error {
	sf.mu.Lock()
	defer sf.mu.Unlock()

	// Signal and unblock the pump goroutine.
	if sf.stopPump != nil {
		select {
		case <-sf.stopPump:
		default:
			close(sf.stopPump)
		}
	}

	if sf.conn != nil {
		sf.conn.Close()
		sf.conn = nil
	}
	sf.transport = nil
	sf.status = StatusDisconnected
	sf.statusErr = ""

	// Clean up JS resources.
	if sf.capID != "" {
		UnregisterConnGlobally(sf.capID)
	}
	for i := range sf.connFuncs {
		sf.connFuncs[i].Release()
	}
	sf.connFuncs = [3]js.Func{}

	return nil
}

// dataFile implements fs.File for reading/writing to the snowflake connection
type dataFile struct {
	sf   *Resource
	name string
}

func (f *dataFile) Stat() (fs.FileInfo, error) {
	return fskit.Entry("data", 0644), nil
}

func (f *dataFile) Read(p []byte) (int, error) {
	f.sf.startPump() // no-op if already started; starts it lazily on first VFS read
	return f.sf.dataBuf.Read(p)
}

func (f *dataFile) Write(p []byte) (int, error) {
	f.sf.mu.RLock()
	conn := f.sf.conn
	f.sf.mu.RUnlock()

	if conn == nil {
		return 0, fmt.Errorf("not connected")
	}
	return conn.Write(p)
}

func (f *dataFile) Close() error {
	return nil
}

// configFile implements fs.File for reading/writing the Snowflake configuration.
// A snapshot of the rendered config is taken at open time for reads.
// Writes accumulate in a buffer; Close() parses and applies the new config.
type configFile struct {
	sf       *Resource
	name     string
	buf      []byte // write buffer
	snapshot []byte // rendered config at open time, for reads
	offset   int    // read position in snapshot
}

func (f *configFile) Stat() (fs.FileInfo, error) {
	return fskit.Entry(f.name, 0644), nil
}

func (f *configFile) Read(p []byte) (int, error) {
	if f.offset >= len(f.snapshot) {
		return 0, io.EOF
	}
	n := copy(p, f.snapshot[f.offset:])
	f.offset += n
	return n, nil
}

func (f *configFile) Write(p []byte) (int, error) {
	f.buf = append(f.buf, p...)
	return len(p), nil
}

func (f *configFile) Close() error {
	if len(f.buf) == 0 {
		return nil // read-only open; nothing to apply
	}
	return applyConfigText(f.sf, string(f.buf))
}

// applyConfigText parses text and atomically applies the result to sf.config.
func applyConfigText(sf *Resource, text string) error {
	c, err := parseConfigText(text)
	if err != nil {
		return err
	}
	if c.RendezvousType == RendezvousAMP && c.AmpProxyURL == "" {
		return fmt.Errorf("rendezvous=amp requires ampproxy=<url> in browser WASM (cdn.ampproject.org blocks cross-origin fetch)")
	}
	if c.RendezvousType == RendezvousSQS {
		if c.SQSQueueURL == "" {
			return fmt.Errorf("rendezvous=sqs requires sqs=<queue-url>")
		}
		if c.SQSCredsStr == "" {
			return fmt.Errorf("rendezvous=sqs requires sqscreds=<base64-credentials>")
		}
	}
	sf.mu.Lock()
	sf.config = c
	sf.mu.Unlock()
	return nil
}

// ctlFile implements fs.File for the control file
type ctlFile struct {
	sf   *Resource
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
	switch cmd {
	case "dial", "dial\n":
		go func() { defer func() { recover() }(); f.sf.dial() }()
	case "close", "close\n":
		return f.sf.close()
	default:
		return fmt.Errorf("unknown command: %s", cmd)
	}
	return nil
}
