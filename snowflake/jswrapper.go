//go:build js && wasm

package snowflake

import (
	"net"
	"syscall/js"
)

// WrapConnAsJS wraps a net.Conn as a plain JS object with async read/write/close.
//
// Interface exposed to JS:
//
//	read(size int)   -> Promise<{data: Uint8Array}> on success
//	                 -> Promise<{data: null, eof: true}> on EOF
//	write(data)      -> Promise<number>  (bytes written)
//	close()          -> Promise<void>
//
// The read format matches Arti's WasmTcpStream::start_read() expectation:
// it uses Reflect.get(result, "data") to extract the bytes.
//
// The returned [3]js.Func must each be Released when the connection is torn
// down, to free Go→JS function table entries.
func WrapConnAsJS(conn net.Conn) (js.Value, [3]js.Func) {
	var funcs [3]js.Func

	// read(size) -> Promise<{data: Uint8Array}> | Promise<{data: null, eof: true}>
	readFunc := js.FuncOf(func(this js.Value, outerArgs []js.Value) interface{} {
		size := 4096
		if len(outerArgs) > 0 && !outerArgs[0].IsUndefined() && !outerArgs[0].IsNull() {
			size = outerArgs[0].Int()
		}
		var innerFunc js.Func
		innerFunc = js.FuncOf(func(this js.Value, innerArgs []js.Value) interface{} {
			if len(innerArgs) < 2 {
				innerFunc.Release()
				return nil
			}
			resolve := innerArgs[0]
			_ = innerArgs[1] // reject unused: we always resolve (Arti checks eof flag)
			go func() {
				defer func() { recover() }()
				defer innerFunc.Release()
				buf := make([]byte, size)
				n, err := conn.Read(buf)
				if n > 0 {
					// Resolve with { data: Uint8Array } — matches Arti's Reflect.get(result, "data")
					jsArr := js.Global().Get("Uint8Array").New(n)
					js.CopyBytesToJS(jsArr, buf[:n])
					result := js.Global().Get("Object").New()
					result.Set("data", jsArr)
					resolve.Invoke(result)
					return
				}
				if err != nil {
					// EOF or error: resolve with { data: null, eof: true }
					result := js.Global().Get("Object").New()
					result.Set("data", js.Null())
					result.Set("eof", true)
					resolve.Invoke(result)
					return
				}
				// n==0 and err==nil (should not happen, but handle gracefully)
				result := js.Global().Get("Object").New()
				result.Set("data", js.Null())
				result.Set("eof", true)
				resolve.Invoke(result)
			}()
			return nil
		})
		return js.Global().Get("Promise").New(innerFunc)
	})
	funcs[0] = readFunc

	// write(data Uint8Array) -> Promise<number>
	writeFunc := js.FuncOf(func(this js.Value, outerArgs []js.Value) interface{} {
		var data []byte
		if len(outerArgs) > 0 && !outerArgs[0].IsUndefined() && !outerArgs[0].IsNull() {
			jsData := outerArgs[0]
			data = make([]byte, jsData.Get("length").Int())
			js.CopyBytesToGo(data, jsData)
		}
		localData := data
		var innerFunc js.Func
		innerFunc = js.FuncOf(func(this js.Value, innerArgs []js.Value) interface{} {
			if len(innerArgs) < 2 {
				innerFunc.Release()
				return nil
			}
			resolve := innerArgs[0]
			reject := innerArgs[1]
			go func() {
				defer func() { recover() }()
				defer innerFunc.Release()
				n, err := conn.Write(localData)
				if err != nil {
					reject.Invoke(js.Global().Get("Error").New(err.Error()))
					return
				}
				resolve.Invoke(n)
			}()
			return nil
		})
		return js.Global().Get("Promise").New(innerFunc)
	})
	funcs[1] = writeFunc

	// close() -> Promise<void>
	closeFunc := js.FuncOf(func(this js.Value, outerArgs []js.Value) interface{} {
		var innerFunc js.Func
		innerFunc = js.FuncOf(func(this js.Value, innerArgs []js.Value) interface{} {
			if len(innerArgs) < 2 {
				innerFunc.Release()
				return nil
			}
			resolve := innerArgs[0]
			reject := innerArgs[1]
			go func() {
				defer func() { recover() }()
				defer innerFunc.Release()
				if err := conn.Close(); err != nil {
					reject.Invoke(js.Global().Get("Error").New(err.Error()))
					return
				}
				resolve.Invoke(js.Undefined())
			}()
			return nil
		})
		return js.Global().Get("Promise").New(innerFunc)
	})
	funcs[2] = closeFunc

	jsObj := js.Global().Get("Object").New()
	jsObj.Set("read", readFunc)
	jsObj.Set("write", writeFunc)
	jsObj.Set("close", closeFunc)
	return jsObj, funcs
}

// RegisterConnGlobally publishes jsConn at window.__sfConns[capID].
// Creates window.__sfConns if it does not yet exist.
func RegisterConnGlobally(capID string, jsConn js.Value) {
	registry := js.Global().Get("__sfConns")
	if registry.IsUndefined() || registry.IsNull() {
		registry = js.Global().Get("Object").New()
		js.Global().Set("__sfConns", registry)
	}
	registry.Set(capID, jsConn)
}

// UnregisterConnGlobally removes window.__sfConns[capID].
func UnregisterConnGlobally(capID string) {
	registry := js.Global().Get("__sfConns")
	if !registry.IsUndefined() && !registry.IsNull() {
		js.Global().Get("Reflect").Call("deleteProperty", registry, capID)
	}
}
