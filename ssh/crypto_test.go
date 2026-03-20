package ssh

import (
	"crypto/ed25519"
	"crypto/rand"
	"strings"
	"testing"

	gossh "golang.org/x/crypto/ssh"
)

func generateTestKey(t *testing.T) gossh.PublicKey {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("failed to generate key: %v", err)
	}
	signer, err := gossh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatalf("failed to create signer: %v", err)
	}
	return signer.PublicKey()
}

func TestFormatMD5_Format(t *testing.T) {
	key := generateTestKey(t)
	fp := formatMD5(key)

	parts := strings.Split(fp, ":")
	if len(parts) != 16 {
		t.Errorf("expected 16 colon-separated groups, got %d: %q", len(parts), fp)
	}
	for _, p := range parts {
		if len(p) != 2 {
			t.Errorf("each group should be 2 hex chars, got %q", p)
		}
	}
}

func TestFormatMD5_Deterministic(t *testing.T) {
	key := generateTestKey(t)
	if formatMD5(key) != formatMD5(key) {
		t.Error("formatMD5 is not deterministic")
	}
}

func TestFormatSHA256_Prefix(t *testing.T) {
	key := generateTestKey(t)
	fp := formatSHA256(key)
	if !strings.HasPrefix(fp, "SHA256:") {
		t.Errorf("expected SHA256: prefix, got %q", fp)
	}
}

func TestFormatSHA256_ValidBase64(t *testing.T) {
	key := generateTestKey(t)
	fp := formatSHA256(key)
	b64 := strings.TrimPrefix(fp, "SHA256:")
	if len(b64) == 0 {
		t.Error("base64 portion is empty")
	}
	// Raw base64 (no padding) should not contain =
	if strings.Contains(b64, "=") {
		t.Errorf("expected raw base64 (no padding), got %q", b64)
	}
}

func TestFormatSHA256_Deterministic(t *testing.T) {
	key := generateTestKey(t)
	if formatSHA256(key) != formatSHA256(key) {
		t.Error("formatSHA256 is not deterministic")
	}
}

func TestFormatMD5_DifferentKeys(t *testing.T) {
	k1 := generateTestKey(t)
	k2 := generateTestKey(t)
	if formatMD5(k1) == formatMD5(k2) {
		t.Error("different keys produced identical MD5 fingerprints")
	}
}
