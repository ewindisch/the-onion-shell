//go:build js && wasm

package ssh

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/pem"
	"fmt"
	"io"
	"strings"
	"sync"

	gossh "golang.org/x/crypto/ssh"
	"tractor.dev/wanix/cap"
	"tractor.dev/wanix/fs"
	"tractor.dev/wanix/fs/fskit"
)

// KeyMeta describes a key in the registry.
type KeyMeta struct {
	ID             string
	Comment        string
	PublicKeySSH   string // authorized_keys format
	Hardware       bool   // true for WebAuthn-backed keys
	CredentialID   []byte // WebAuthn credential ID (only for hardware keys)
}

// KeyRegistry holds SSH signers in WASM memory, keyed by a short ID derived
// from the public key fingerprint.
type KeyRegistry struct {
	mu      sync.RWMutex
	keys    map[string]gossh.Signer
	meta    map[string]KeyMeta
}

func newKeyRegistry() *KeyRegistry {
	return &KeyRegistry{
		keys: make(map[string]gossh.Signer),
		meta: make(map[string]KeyMeta),
	}
}

// registry is the process-wide key registry.
var registry = newKeyRegistry()

// keyID returns a 16-hex-char identifier derived from the public key.
func keyID(pub gossh.PublicKey) string {
	h := sha256.Sum256(pub.Marshal())
	return hex.EncodeToString(h[:8])
}

// Generate creates a new ed25519 key pair, stores the signer, and returns
// the metadata plus the raw PKCS8 PEM bytes of the private key.
func (r *KeyRegistry) Generate(comment string) (KeyMeta, []byte, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return KeyMeta{}, nil, fmt.Errorf("keygen: %w", err)
	}

	signer, err := gossh.NewSignerFromKey(priv)
	if err != nil {
		return KeyMeta{}, nil, fmt.Errorf("signer: %w", err)
	}

	pub := signer.PublicKey()
	id := keyID(pub)

	pubLine := strings.TrimSpace(string(gossh.MarshalAuthorizedKey(pub)))
	if comment != "" {
		pubLine += " " + comment
	}

	meta := KeyMeta{
		ID:           id,
		Comment:      comment,
		PublicKeySSH: pubLine,
	}

	// Marshal private key to PKCS8 PEM for optional persistent storage.
	pkcs8, err := x509.MarshalPKCS8PrivateKey(priv)
	if err != nil {
		return KeyMeta{}, nil, fmt.Errorf("marshal pkcs8: %w", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{
		Type:  "PRIVATE KEY",
		Bytes: pkcs8,
	})

	r.mu.Lock()
	r.keys[id] = signer
	r.meta[id] = meta
	r.mu.Unlock()

	return meta, pemBytes, nil
}

// Import parses a PEM private key, stores the signer, and returns metadata.
func (r *KeyRegistry) Import(pemData []byte) (KeyMeta, error) {
	rawKey, err := gossh.ParseRawPrivateKey(pemData)
	if err != nil {
		return KeyMeta{}, fmt.Errorf("parse key: %w", err)
	}

	signer, err := gossh.NewSignerFromKey(rawKey)
	if err != nil {
		return KeyMeta{}, fmt.Errorf("signer: %w", err)
	}

	pub := signer.PublicKey()
	id := keyID(pub)
	pubLine := strings.TrimSpace(string(gossh.MarshalAuthorizedKey(pub)))

	meta := KeyMeta{
		ID:           id,
		PublicKeySSH: pubLine,
	}

	r.mu.Lock()
	r.keys[id] = signer
	r.meta[id] = meta
	r.mu.Unlock()

	// Zero the input PEM bytes — best-effort defense-in-depth.
	for i := range pemData {
		pemData[i] = 0
	}

	return meta, nil
}

// GenerateWebAuthn creates a WebAuthn credential and derives an ed25519 keypair
// from the PRF extension. The user must touch their security key.
func (r *KeyRegistry) GenerateWebAuthn(comment string) (KeyMeta, error) {
	signer, credentialID, _, err := NewWebAuthnSigner()
	if err != nil {
		return KeyMeta{}, fmt.Errorf("webauthn keygen: %w", err)
	}

	pub := signer.PublicKey()
	id := keyID(pub)

	pubLine := strings.TrimSpace(string(gossh.MarshalAuthorizedKey(pub)))
	if comment != "" {
		pubLine += " " + comment
	}

	meta := KeyMeta{
		ID:           id,
		Comment:      comment,
		PublicKeySSH: pubLine,
		Hardware:     true,
		CredentialID: credentialID,
	}

	r.mu.Lock()
	r.keys[id] = signer
	r.meta[id] = meta
	r.mu.Unlock()

	return meta, nil
}

// RegisterWebAuthn registers a previously-created WebAuthn credential from
// a persisted credentialId and authorized_keys public key line.
func (r *KeyRegistry) RegisterWebAuthn(credentialID []byte, authorizedKey string) (KeyMeta, error) {
	pub, comment, _, _, err := gossh.ParseAuthorizedKey([]byte(authorizedKey))
	if err != nil {
		return KeyMeta{}, fmt.Errorf("parse public key: %w", err)
	}

	signer := &WebAuthnSigner{
		pubKey:       pub,
		credentialID: credentialID,
	}

	id := keyID(pub)
	pubLine := strings.TrimSpace(authorizedKey)

	meta := KeyMeta{
		ID:           id,
		Comment:      comment,
		PublicKeySSH: pubLine,
		Hardware:     true,
		CredentialID: credentialID,
	}

	r.mu.Lock()
	r.keys[id] = signer
	r.meta[id] = meta
	r.mu.Unlock()

	return meta, nil
}

// Get returns the signer for the given key ID.
func (r *KeyRegistry) Get(id string) (gossh.Signer, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	s, ok := r.keys[id]
	return s, ok
}

// Delete removes a key from the registry.
func (r *KeyRegistry) Delete(id string) {
	r.mu.Lock()
	delete(r.keys, id)
	delete(r.meta, id)
	r.mu.Unlock()
}

// List returns metadata for all keys in the registry.
func (r *KeyRegistry) List() []KeyMeta {
	r.mu.RLock()
	defer r.mu.RUnlock()
	out := make([]KeyMeta, 0, len(r.meta))
	for _, m := range r.meta {
		out = append(out, m)
	}
	return out
}

// ── keymgr capability ────────────────────────────────────────────────────────

// keymgrState holds per-cap-instance state for the most recent generate/import.
type keymgrState struct {
	lastMeta KeyMeta
	lastPEM  []byte // cleared after first read
	mu       sync.Mutex
}

// KeymgrAllocator returns a capability allocator for the key manager.
func KeymgrAllocator() cap.Allocator {
	return func(r *cap.Resource) (cap.Mounter, error) {
		st := &keymgrState{}

		// ctl — write "generate [comment]", "delete <id>"
		r.Extra["ctl"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &keymgrCtlFile{st: st, name: name}, nil
		})

		// import — write PEM bytes to import a private key
		r.Extra["import"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &keymgrImportFile{st: st, name: name}, nil
		})

		// id — read the key ID of the last generate/import
		r.Extra["id"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			st.mu.Lock()
			id := st.lastMeta.ID
			st.mu.Unlock()
			return fskit.Entry(name, 0444, []byte(id+"\n")).Open(".")
		})

		// pubkey — read the authorized_keys line of the last generate/import
		r.Extra["pubkey"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			st.mu.Lock()
			pub := st.lastMeta.PublicKeySSH
			st.mu.Unlock()
			if pub == "" {
				pub = "error: no key generated or imported"
			}
			return fskit.Entry(name, 0444, []byte(pub+"\n")).Open(".")
		})

		// pubkey_pem — read the PKCS8 PEM of the private key.
		// PEM stays available until the next generate/import replaces it.
		// Cleared by keymgrCtlFile (generate) and keymgrImportFile (import).
		r.Extra["pubkey_pem"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			st.mu.Lock()
			data := st.lastPEM
			st.mu.Unlock()
			if data == nil {
				return fskit.Entry(name, 0400, []byte("error: no PEM available\n")).Open(".")
			}
			return fskit.Entry(name, 0400, data).Open(".")
		})

		// list — read all keys in the registry
		r.Extra["list"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			keys := registry.List()
			var sb strings.Builder
			for _, k := range keys {
				sb.WriteString(k.ID)
				if k.Hardware {
					sb.WriteString(" [hardware]")
				}
				sb.WriteString(" ")
				sb.WriteString(k.PublicKeySSH)
				sb.WriteString("\n")
			}
			return fskit.Entry(name, 0444, []byte(sb.String())).Open(".")
		})

		// credential_id — read base64-encoded credential ID of the last generated hardware key
		r.Extra["credential_id"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			st.mu.Lock()
			cred := st.lastMeta.CredentialID
			st.mu.Unlock()
			if cred == nil {
				return fskit.Entry(name, 0444, []byte("error: no credential ID\n")).Open(".")
			}
			encoded := base64.StdEncoding.EncodeToString(cred)
			return fskit.Entry(name, 0444, []byte(encoded+"\n")).Open(".")
		})

		// hardware — read whether the last generated key is hardware-backed
		r.Extra["hardware"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			st.mu.Lock()
			hw := st.lastMeta.Hardware
			st.mu.Unlock()
			val := "false"
			if hw {
				val = "true"
			}
			return fskit.Entry(name, 0444, []byte(val+"\n")).Open(".")
		})

		// import_webauthn — write "base64-credentialId\nauthorized-keys-line\n" to register a hardware key
		r.Extra["import_webauthn"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &keymgrImportWebAuthnFile{st: st, name: name}, nil
		})

		return nil, nil
	}
}

// keymgrCtlFile handles "generate [comment]" and "delete <id>" commands.
type keymgrCtlFile struct {
	st   *keymgrState
	name string
	buf  []byte
}

func (f *keymgrCtlFile) Stat() (fs.FileInfo, error) { return fskit.Entry(f.name, 0755), nil }
func (f *keymgrCtlFile) Read(p []byte) (int, error)  { return 0, io.EOF }
func (f *keymgrCtlFile) Write(p []byte) (int, error) {
	f.buf = append(f.buf, p...)
	return len(p), nil
}

func (f *keymgrCtlFile) Close() error {
	cmd := strings.TrimRight(string(f.buf), "\n")
	switch {
	case cmd == "generate" || strings.HasPrefix(cmd, "generate "):
		comment := ""
		if len(cmd) > 9 {
			comment = cmd[9:]
		}
		meta, pemBytes, err := registry.Generate(comment)
		if err != nil {
			return err
		}
		f.st.mu.Lock()
		f.st.lastMeta = meta
		f.st.lastPEM = pemBytes
		f.st.mu.Unlock()

	case cmd == "generate-webauthn" || strings.HasPrefix(cmd, "generate-webauthn "):
		comment := ""
		if len(cmd) > len("generate-webauthn ") {
			comment = cmd[len("generate-webauthn "):]
		}
		meta, err := registry.GenerateWebAuthn(comment)
		if err != nil {
			return err
		}
		f.st.mu.Lock()
		f.st.lastMeta = meta
		f.st.lastPEM = nil
		f.st.mu.Unlock()

	case strings.HasPrefix(cmd, "delete "):
		id := strings.TrimSpace(cmd[7:])
		registry.Delete(id)

	default:
		return fmt.Errorf("keymgr: unknown command: %s", cmd)
	}
	return nil
}

// keymgrImportFile accepts PEM bytes, imports the key into the registry.
type keymgrImportFile struct {
	st   *keymgrState
	name string
	buf  []byte
}

func (f *keymgrImportFile) Stat() (fs.FileInfo, error) { return fskit.Entry(f.name, 0200), nil }
func (f *keymgrImportFile) Read(p []byte) (int, error)  { return 0, io.EOF }
func (f *keymgrImportFile) Write(p []byte) (int, error) {
	f.buf = append(f.buf, p...)
	return len(p), nil
}

func (f *keymgrImportFile) Close() error {
	if len(f.buf) == 0 {
		return nil
	}
	meta, err := registry.Import(f.buf)
	if err != nil {
		f.st.mu.Lock()
		f.st.lastMeta = KeyMeta{}
		f.st.lastPEM = nil
		f.st.mu.Unlock()
		return err
	}
	f.st.mu.Lock()
	f.st.lastMeta = meta
	f.st.lastPEM = nil // import doesn't produce PEM output
	f.st.mu.Unlock()
	return nil
}

// keymgrImportWebAuthnFile accepts "base64-credentialId\nauthorized-keys-line\n"
// and registers a WebAuthn hardware key signer in the registry.
type keymgrImportWebAuthnFile struct {
	st   *keymgrState
	name string
	buf  []byte
}

func (f *keymgrImportWebAuthnFile) Stat() (fs.FileInfo, error) { return fskit.Entry(f.name, 0200), nil }
func (f *keymgrImportWebAuthnFile) Read(p []byte) (int, error)  { return 0, io.EOF }
func (f *keymgrImportWebAuthnFile) Write(p []byte) (int, error) {
	f.buf = append(f.buf, p...)
	return len(p), nil
}

func (f *keymgrImportWebAuthnFile) Close() error {
	if len(f.buf) == 0 {
		return nil
	}
	lines := strings.SplitN(strings.TrimRight(string(f.buf), "\n"), "\n", 2)
	if len(lines) < 2 {
		return fmt.Errorf("import_webauthn: expected credentialId and public key lines")
	}

	credentialID, err := base64.StdEncoding.DecodeString(strings.TrimSpace(lines[0]))
	if err != nil {
		return fmt.Errorf("import_webauthn: decode credential ID: %w", err)
	}

	authorizedKey := strings.TrimSpace(lines[1])
	meta, err := registry.RegisterWebAuthn(credentialID, authorizedKey)
	if err != nil {
		f.st.mu.Lock()
		f.st.lastMeta = KeyMeta{}
		f.st.lastPEM = nil
		f.st.mu.Unlock()
		return err
	}

	f.st.mu.Lock()
	f.st.lastMeta = meta
	f.st.lastPEM = nil
	f.st.mu.Unlock()
	return nil
}
