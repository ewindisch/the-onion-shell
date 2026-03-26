//go:build js && wasm

package main

import (
	"encoding/json"
	"syscall/js"

	zxcvbn "github.com/nbutton23/zxcvbn-go"
)

// initZxcvbn registers window.__zxcvbnScore as a synchronous JS function.
// Returns a JSON string: { "score": 0-4, "crackTime": "centuries", "warning": "..." }
//
// JS signature: __zxcvbnScore(password: string) → string (JSON)
func initZxcvbn() {
	js.Global().Set("__zxcvbnScore", js.FuncOf(func(this js.Value, args []js.Value) any {
		if len(args) < 1 {
			return js.ValueOf(`{"score":0,"crackTime":"","warning":"no input"}`)
		}

		password := args[0].String()
		result := zxcvbn.PasswordStrength(password, nil)

		out := map[string]any{
			"score":     result.Score,
			"crackTime": result.CrackTimeDisplay,
		}

		b, _ := json.Marshal(out)
		return js.ValueOf(string(b))
	}))
}
