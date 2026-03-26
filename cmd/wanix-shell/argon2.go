//go:build js && wasm

package main

import (
	"encoding/base64"
	"fmt"
	"syscall/js"

	"golang.org/x/crypto/argon2"
)

// Default Argon2id parameters — tuned for browser WASM.
// m=19456 (19 MiB), t=2 iterations, p=1 parallelism.
// Produces ~300-500ms derivation on modern hardware.
const (
	argon2Time    = 2
	argon2Memory  = 19 * 1024 // 19 MiB in KiB
	argon2Threads = 1
	argon2KeyLen  = 32
)

// initArgon2 registers window.__argon2Derive as a synchronous JS function.
// It runs Argon2id in the calling goroutine and returns base64-encoded key bytes.
//
// JS signature: __argon2Derive(passwordB64: string, saltB64: string) → string (base64 key)
//
// Both arguments are base64-encoded to avoid UTF-16/UTF-8 encoding issues
// when crossing the JS/Go boundary.
func initArgon2() {
	js.Global().Set("__argon2Derive", js.FuncOf(func(this js.Value, args []js.Value) any {
		if len(args) < 2 {
			return js.ValueOf("error:missing arguments")
		}

		passwordB64 := args[0].String()
		saltB64 := args[1].String()

		password, err := base64.StdEncoding.DecodeString(passwordB64)
		if err != nil {
			return js.ValueOf(fmt.Sprintf("error:bad password encoding: %v", err))
		}
		salt, err := base64.StdEncoding.DecodeString(saltB64)
		if err != nil {
			return js.ValueOf(fmt.Sprintf("error:bad salt encoding: %v", err))
		}

		key := argon2.IDKey(password, salt, argon2Time, argon2Memory, argon2Threads, argon2KeyLen)

		// Zero sensitive material in Go memory.
		for i := range password {
			password[i] = 0
		}
		result := base64.StdEncoding.EncodeToString(key)
		for i := range key {
			key[i] = 0
		}

		return js.ValueOf(result)
	}))
}
