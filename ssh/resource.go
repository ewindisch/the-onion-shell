// Package ssh provides a Wanix capability device for SSH connections.
package ssh

import (
	"fmt"
	"io"
	"log"
	"net"
	"sync"

	gossh "golang.org/x/crypto/ssh"
	"tractor.dev/wanix/vfs/pipe"
)

// Status constants
const (
	StatusDisconnected   = "disconnected"
	StatusConnecting     = "connecting"
	StatusAuthenticating = "authenticating"
	StatusVerifyingKey   = "verifying_hostkey"
	StatusConnected      = "connected"
	StatusError          = "error"
)

// Resource represents an SSH capability instance
type Resource struct {
	user       string
	password   string
	privkeyID  string // key ID in the keymgr registry
	host       string
	status     string
	statusErr  string

	// Host key verification
	hostKeyInfo     *HostKeyInfo
	hostKeyAccepted chan bool

	// SSH connection
	client  *gossh.Client
	session *gossh.Session
	stdin   io.WriteCloser
	stdout  io.Reader

	// Terminal dimensions
	width  int
	height int

	// PTY data buffer
	ptyBuf *pipe.Buffer

	mu sync.RWMutex
}

// HostKeyInfo contains host key verification data
type HostKeyInfo struct {
	Hostname          string
	KeyType           string
	FingerprintMD5    string
	FingerprintSHA256 string
}

// connect establishes the SSH connection
func (res *Resource) connect(connProvider func() (net.Conn, error)) error {
	res.mu.Lock()
	if res.status == StatusConnecting || res.status == StatusConnected {
		res.mu.Unlock()
		return fmt.Errorf("already connecting or connected")
	}
	res.status = StatusConnecting
	res.statusErr = ""
	user := res.user
	password := res.password
	privkeyID := res.privkeyID
	res.mu.Unlock()

	// Drain any stale host key decision from a previous session.
	select {
	case <-res.hostKeyAccepted:
	default:
	}

	conn, err := connProvider()
	if err != nil {
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = err.Error()
		res.mu.Unlock()
		return err
	}

	res.mu.Lock()
	res.status = StatusAuthenticating
	res.mu.Unlock()

	authMethods := []gossh.AuthMethod{}
	// Public key auth first (if a key is configured).
	if privkeyID != "" {
		if signer, ok := registry.Get(privkeyID); ok {
			authMethods = append(authMethods, gossh.PublicKeys(signer))
		} else {
			log.Printf("[ssh] key %q not found in registry — falling back to other auth", privkeyID)
		}
	}
	if password != "" {
		authMethods = append(authMethods, gossh.Password(password))
	}
	// Add keyboard-interactive auth that auto-responds to any challenge.
	// Required by servers (like ontological.observer) that accept keyboard-interactive
	// with no real credentials (guest/public access servers).
	authMethods = append(authMethods, gossh.KeyboardInteractive(
		func(user, instruction string, questions []string, echos []bool) ([]string, error) {
			answers := make([]string, len(questions))
			return answers, nil
		},
	))

	hostKeyCallback := func(hostname string, remote net.Addr, key gossh.PublicKey) error {
		md5fp := formatMD5(key)
		sha256fp := formatSHA256(key)

		res.mu.Lock()
		res.hostKeyInfo = &HostKeyInfo{
			Hostname:          hostname,
			KeyType:           key.Type(),
			FingerprintMD5:    md5fp,
			FingerprintSHA256: sha256fp,
		}
		res.status = StatusVerifyingKey
		res.mu.Unlock()

		accepted := <-res.hostKeyAccepted
		if !accepted {
			return fmt.Errorf("host key rejected by user")
		}
		return nil
	}

	clientConfig := &gossh.ClientConfig{
		User:            user,
		Auth:            authMethods,
		HostKeyCallback: hostKeyCallback,
	}

	c, chans, reqs, err := gossh.NewClientConn(conn, "", clientConfig)
	if err != nil {
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = err.Error()
		res.mu.Unlock()
		return fmt.Errorf("SSH handshake failed: %w", err)
	}

	client := gossh.NewClient(c, chans, reqs)

	session, err := client.NewSession()
	if err != nil {
		client.Close()
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = err.Error()
		res.mu.Unlock()
		return fmt.Errorf("failed to create session: %w", err)
	}

	res.mu.RLock()
	width, height := res.width, res.height
	res.mu.RUnlock()

	if err := session.RequestPty("xterm", height, width, gossh.TerminalModes{
		gossh.ECHO:          1,
		gossh.TTY_OP_ISPEED: 14400,
		gossh.TTY_OP_OSPEED: 14400,
	}); err != nil {
		session.Close()
		client.Close()
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = err.Error()
		res.mu.Unlock()
		return fmt.Errorf("failed to request PTY: %w", err)
	}

	stdin, err := session.StdinPipe()
	if err != nil {
		session.Close()
		client.Close()
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = err.Error()
		res.mu.Unlock()
		return fmt.Errorf("failed to get stdin: %w", err)
	}

	stdout, err := session.StdoutPipe()
	if err != nil {
		stdin.Close()
		session.Close()
		client.Close()
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = err.Error()
		res.mu.Unlock()
		return fmt.Errorf("failed to get stdout: %w", err)
	}

	if err := session.Shell(); err != nil {
		stdin.Close()
		session.Close()
		client.Close()
		res.mu.Lock()
		res.status = StatusError
		res.statusErr = err.Error()
		res.mu.Unlock()
		return fmt.Errorf("failed to start shell: %w", err)
	}

	// Allocate a fresh ptyBuf for this session. The previous buffer may have
	// been closed by ptyFile.Close() during the last session's teardown, and
	// pipe.Buffer has no reset mechanism — a closed buffer rejects all writes.
	newBuf := pipe.NewBuffer(true)

	res.mu.Lock()
	res.client = client
	res.session = session
	res.stdin = stdin
	res.stdout = stdout
	res.ptyBuf = newBuf
	res.status = StatusConnected
	res.mu.Unlock()

	pumpBuf := newBuf // A4: capture locally so reconnect can't swap the buffer
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("[ssh] stdout pump panic (recovered): %v", r)
			}
		}()
		buf := make([]byte, 32*1024)
		for {
			n, err := stdout.Read(buf)
			if n > 0 {
				if _, werr := pumpBuf.Write(buf[:n]); werr != nil {
					break // ptyBuf closed externally — stop pumping
				}
			}
			if err != nil {
				break
			}
		}
		// stdout is exhausted (server closed, session ended, or ptyBuf closed).
		// Close pumpBuf so any blocked Read() caller gets io.EOF, and
		// transition status so the JS status poll exits cleanly.
		pumpBuf.Close()
		res.mu.Lock()
		if res.status == StatusConnected {
			res.status = StatusDisconnected
		}
		res.mu.Unlock()
	}()

	return nil
}

// close closes the SSH connection
func (res *Resource) close() error {
	res.mu.Lock()
	defer res.mu.Unlock()

	if res.stdin != nil {
		res.stdin.Close()
		res.stdin = nil
	}
	if res.session != nil {
		res.session.Close()
		res.session = nil
	}
	if res.client != nil {
		res.client.Close()
		res.client = nil
	}
	// Close ptyBuf so any goroutine blocked in ptyBuf.Read() gets io.EOF.
	if res.ptyBuf != nil {
		res.ptyBuf.Close()
	}
	res.status = StatusDisconnected
	res.statusErr = ""
	return nil
}

// resize changes terminal dimensions
func (res *Resource) resize(width, height int) error {
	res.mu.Lock()
	session := res.session
	res.width = width
	res.height = height
	res.mu.Unlock()

	if session != nil {
		return session.WindowChange(height, width)
	}
	return nil
}

// ConnectWithConn allows external code to provide a connection.
// Used when connecting via snowflake capability.
func (res *Resource) ConnectWithConn(conn net.Conn) error {
	return res.connect(func() (net.Conn, error) {
		return conn, nil
	})
}
