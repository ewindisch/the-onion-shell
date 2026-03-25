//go:build js && wasm

package ssh

import (
	"crypto/ed25519"
	"encoding/base64"
	"fmt"
	"io"
	"syscall/js"

	gossh "golang.org/x/crypto/ssh"
)

// WebAuthnSigner implements gossh.Signer using a WebAuthn PRF-derived ed25519 key.
// The private key never persists in Go memory — it is derived on the hardware
// security key each time Sign() is called, used transiently in JS to produce a
// signature, then zeroed.
type WebAuthnSigner struct {
	pubKey       gossh.PublicKey
	credentialID []byte
}

func (s *WebAuthnSigner) PublicKey() gossh.PublicKey {
	return s.pubKey
}

func (s *WebAuthnSigner) Sign(rand io.Reader, data []byte) (*gossh.Signature, error) {
	signFn := js.Global().Get("__webauthnSign")
	if signFn.IsUndefined() || signFn.IsNull() {
		return nil, fmt.Errorf("window.__webauthnSign not available")
	}

	credB64 := base64.StdEncoding.EncodeToString(s.credentialID)

	jsData := js.Global().Get("Uint8Array").New(len(data))
	js.CopyBytesToJS(jsData, data)

	// Blocks this goroutine while the user touches the security key.
	// The WASM event loop continues running — only this goroutine sleeps.
	promise := signFn.Invoke(credB64, jsData)
	result, err := awaitPromise(promise)
	if err != nil {
		return nil, fmt.Errorf("webauthn sign: %w", err)
	}

	sigLen := result.Get("length").Int()
	if sigLen != ed25519.SignatureSize {
		return nil, fmt.Errorf("webauthn: expected %d-byte signature, got %d", ed25519.SignatureSize, sigLen)
	}

	sig := make([]byte, sigLen)
	js.CopyBytesToGo(sig, result)

	return &gossh.Signature{
		Format: s.pubKey.Type(),
		Blob:   sig,
	}, nil
}

// NewWebAuthnSigner creates a WebAuthn credential and derives an ed25519 keypair
// from the PRF extension. Requires the user to touch their security key.
// Returns the signer, raw credentialId (for persistence), and the ed25519 public key.
func NewWebAuthnSigner() (*WebAuthnSigner, []byte, ed25519.PublicKey, error) {
	createFn := js.Global().Get("__webauthnCreate")
	if createFn.IsUndefined() || createFn.IsNull() {
		return nil, nil, nil, fmt.Errorf("window.__webauthnCreate not available")
	}

	promise := createFn.Invoke()
	result, err := awaitPromise(promise)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("webauthn create: %w", err)
	}

	// result = { credentialId: Uint8Array, publicKey: Uint8Array(32) }
	jsCredID := result.Get("credentialId")
	jsPubKey := result.Get("publicKey")

	credentialID := make([]byte, jsCredID.Get("length").Int())
	js.CopyBytesToGo(credentialID, jsCredID)

	pubKeyBytes := make([]byte, jsPubKey.Get("length").Int())
	js.CopyBytesToGo(pubKeyBytes, jsPubKey)

	if len(pubKeyBytes) != ed25519.PublicKeySize {
		return nil, nil, nil, fmt.Errorf("webauthn: expected %d-byte public key, got %d",
			ed25519.PublicKeySize, len(pubKeyBytes))
	}

	edPub := ed25519.PublicKey(pubKeyBytes)
	sshPub, err := gossh.NewPublicKey(edPub)
	if err != nil {
		return nil, nil, nil, fmt.Errorf("webauthn: ssh public key: %w", err)
	}

	return &WebAuthnSigner{
		pubKey:       sshPub,
		credentialID: credentialID,
	}, credentialID, edPub, nil
}
