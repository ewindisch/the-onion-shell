package ssh

import (
	"crypto/md5"
	"crypto/sha256"
	"encoding/base64"
	"fmt"

	gossh "golang.org/x/crypto/ssh"
)

func formatMD5(key gossh.PublicKey) string {
	sum := md5.Sum(key.Marshal())
	fp := ""
	for i, b := range sum {
		if i > 0 {
			fp += ":"
		}
		fp += fmt.Sprintf("%02x", b)
	}
	return fp
}

func formatSHA256(key gossh.PublicKey) string {
	sum := sha256.Sum256(key.Marshal())
	return "SHA256:" + base64.RawStdEncoding.EncodeToString(sum[:])
}
