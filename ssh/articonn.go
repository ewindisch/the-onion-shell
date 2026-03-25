//go:build js && wasm

package ssh

import (
	"fmt"
	"io"
	"net"
	"strconv"
	"syscall/js"
	"time"
)

// artiConn wraps an Arti connection exposed at window.__artiConns[connId] as a net.Conn.
// The JS object has Promise-based read/write/close matching the snowflake JS conn format:
//
//	read(size)       -> Promise<{data: Uint8Array}> | Promise<{data: null, eof: true}>
//	write(data)      -> Promise<number>
//	close()          -> Promise<void>
//
// Read-ahead buffering: we always request at least 4096 bytes from JS to avoid
// per-byte round trips over Tor (the Go SSH version exchange reads 1 byte at a time).
type artiConn struct {
	jsConn  js.Value
	rbuf    []byte // read-ahead buffer
	connKey string // key in window.__artiConns
}

// WrapArtiConnAsNetConn wraps the JS stream at window.__artiConns[connId] as a net.Conn.
// Call artiBridge.expose_connection(connId) from JS before calling this.
func WrapArtiConnAsNetConn(connId float64) (net.Conn, error) {
	registry := js.Global().Get("__artiConns")
	if registry.IsUndefined() || registry.IsNull() {
		return nil, fmt.Errorf("__artiConns not available")
	}
	key := strconv.FormatInt(int64(connId), 10)
	jsConn := registry.Get(key)
	if jsConn.IsUndefined() || jsConn.IsNull() {
		return nil, fmt.Errorf("arti conn %s not found", key)
	}
	return &artiConn{jsConn: jsConn, connKey: key}, nil
}

// awaitPromise blocks the goroutine until the JS Promise resolves or rejects.
func awaitPromise(promise js.Value) (js.Value, error) {
	ch := make(chan js.Value, 1)
	errCh := make(chan error, 1)

	var onFulfill, onReject js.Func
	onFulfill = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		onFulfill.Release()
		onReject.Release()
		var v js.Value
		if len(args) > 0 {
			v = args[0]
		}
		ch <- v
		return nil
	})
	onReject = js.FuncOf(func(this js.Value, args []js.Value) interface{} {
		onFulfill.Release()
		onReject.Release()
		msg := "promise rejected"
		if len(args) > 0 {
			v := args[0]
			// JS Error objects: extract .message instead of relying on .String()
			// which may produce "[object Object]" depending on the runtime.
			if m := v.Get("message"); !m.IsUndefined() && !m.IsNull() {
				msg = m.String()
			} else {
				msg = v.String()
			}
		}
		errCh <- fmt.Errorf("%s", msg)
		return nil
	})

	promise.Call("then", onFulfill, onReject)

	select {
	case v := <-ch:
		return v, nil
	case err := <-errCh:
		return js.Undefined(), err
	}
}

func jsLog(msg string) {
	js.Global().Get("console").Call("log", "[artiConn] "+msg)
}

func (c *artiConn) Read(b []byte) (n int, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("read: JS exception: %v", r)
			jsLog(fmt.Sprintf("Read panic: %v", r))
		}
	}()

	// Serve from read-ahead buffer if available.
	if len(c.rbuf) > 0 {
		n := copy(b, c.rbuf)
		c.rbuf = c.rbuf[n:]
		return n, nil
	}

	// Always request at least 4096 bytes to avoid one-byte Tor round trips
	// during the SSH version string exchange.
	reqSize := len(b)
	if reqSize < 4096 {
		reqSize = 4096
	}

	promise := c.jsConn.Call("read", reqSize)
	result, err := awaitPromise(promise)
	if err != nil {
		jsLog(fmt.Sprintf("Read error: %v", err))
		return 0, err
	}

	// result = {data: Uint8Array} or {data: null, eof: true}
	if result.IsNull() || result.IsUndefined() {
		jsLog("Read EOF (null result)")
		return 0, io.EOF
	}

	eof := result.Get("eof")
	if !eof.IsUndefined() && !eof.IsNull() && eof.Bool() {
		jsLog("Read EOF (eof flag)")
		return 0, io.EOF
	}

	data := result.Get("data")
	if data.IsNull() || data.IsUndefined() {
		jsLog("Read EOF (null data)")
		return 0, io.EOF
	}

	dataLen := data.Get("length").Int()
	if dataLen == 0 {
		jsLog("Read EOF (0 length)")
		return 0, io.EOF
	}

	// Copy all returned bytes; buffer any excess beyond what the caller wants.
	chunk := make([]byte, dataLen)
	js.CopyBytesToGo(chunk, data)

	copied := copy(b, chunk)
	if copied < dataLen {
		c.rbuf = chunk[copied:] // save the rest for subsequent reads
	}

	jsLog(fmt.Sprintf("Read %d bytes (caller wanted %d, buffered %d)", copied, len(b), len(c.rbuf)))
	return copied, nil
}

func (c *artiConn) Write(b []byte) (n int, err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("write: JS exception: %v", r)
			jsLog(fmt.Sprintf("Write panic: %v", r))
		}
	}()
	arr := js.Global().Get("Uint8Array").New(len(b))
	js.CopyBytesToJS(arr, b)
	promise := c.jsConn.Call("write", arr)
	result, errP := awaitPromise(promise)
	if errP != nil {
		jsLog(fmt.Sprintf("Write error: %v", errP))
		return 0, errP
	}
	n = result.Int()
	return n, nil
}

func (c *artiConn) Close() (err error) {
	defer func() {
		if r := recover(); r != nil {
			err = fmt.Errorf("close: JS exception: %v", r)
			jsLog(fmt.Sprintf("Close panic: %v", r))
		}
	}()
	promise := c.jsConn.Call("close")
	_, err = awaitPromise(promise)
	// Remove from global registry to prevent post-close access.
	registry := js.Global().Get("__artiConns")
	if !registry.IsUndefined() && !registry.IsNull() {
		js.Global().Get("Reflect").Call("deleteProperty", registry, c.connKey)
	}
	return err
}

// net.Conn deadline methods — not meaningful in WASM; no-op.
func (c *artiConn) SetDeadline(t time.Time) error      { return nil }
func (c *artiConn) SetReadDeadline(t time.Time) error  { return nil }
func (c *artiConn) SetWriteDeadline(t time.Time) error { return nil }
func (c *artiConn) LocalAddr() net.Addr                { return artiAddr{} }
func (c *artiConn) RemoteAddr() net.Addr               { return artiAddr{} }

type artiAddr struct{}

func (artiAddr) Network() string { return "tor" }
func (artiAddr) String() string  { return "arti" }
