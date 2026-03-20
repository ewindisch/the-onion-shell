//go:build !js

package ssh

import (
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"testing"
	"time"

	gossh "golang.org/x/crypto/ssh"
	"tractor.dev/wanix/vfs/pipe"
)

// testSSHServer is a minimal in-process SSH server for testing.
type testSSHServer struct {
	config *gossh.ServerConfig
}

func newTestSSHServer(password string) (*testSSHServer, error) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate key: %w", err)
	}
	signer, err := gossh.NewSignerFromKey(priv)
	if err != nil {
		return nil, fmt.Errorf("create signer: %w", err)
	}

	config := &gossh.ServerConfig{
		PasswordCallback: func(c gossh.ConnMetadata, p []byte) (*gossh.Permissions, error) {
			if string(p) == password {
				return nil, nil
			}
			return nil, fmt.Errorf("bad password")
		},
	}
	config.AddHostKey(signer)

	return &testSSHServer{config: config}, nil
}

// newConnPair creates a buffered client/server connection pair via loopback TCP.
// net.Pipe() is synchronous and deadlocks SSH version exchange; TCP has OS buffering.
func newConnPair(t *testing.T) (client, server net.Conn) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen: %v", err)
	}

	serverCh := make(chan net.Conn, 1)
	go func() {
		defer ln.Close()
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		serverCh <- conn
	}()

	client, err = net.Dial("tcp", ln.Addr().String())
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	server = <-serverCh
	return
}

func (s *testSSHServer) serve(conn net.Conn) {
	srvConn, chans, reqs, err := gossh.NewServerConn(conn, s.config)
	if err != nil {
		return
	}
	defer srvConn.Close()
	go gossh.DiscardRequests(reqs)

	for newChan := range chans {
		if newChan.ChannelType() != "session" {
			newChan.Reject(gossh.UnknownChannelType, "unknown channel type")
			continue
		}
		ch, chReqs, err := newChan.Accept()
		if err != nil {
			return
		}
		go handleTestSession(ch, chReqs)
	}
}

func handleTestSession(ch gossh.Channel, reqs <-chan *gossh.Request) {
	defer ch.Close()
	for req := range reqs {
		switch req.Type {
		case "pty-req":
			req.Reply(true, nil)
		case "shell":
			req.Reply(true, nil)
			ch.Write([]byte("$ "))
			io.Copy(io.Discard, ch)
			return
		default:
			if req.WantReply {
				req.Reply(false, nil)
			}
		}
	}
}

// newResourceForTest creates a Resource suitable for unit testing.
func newResourceForTest() *Resource {
	return &Resource{
		status:          StatusDisconnected,
		width:           80,
		height:          24,
		ptyBuf:          pipe.NewBuffer(true),
		hostKeyAccepted: make(chan bool, 1),
	}
}

// waitForStatus polls res.status until it matches or timeout expires.
func waitForStatus(res *Resource, want string, timeout time.Duration) bool {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		res.mu.RLock()
		got := res.status
		res.mu.RUnlock()
		if got == want {
			return true
		}
		time.Sleep(5 * time.Millisecond)
	}
	return false
}

func TestConnect_AlreadyConnected(t *testing.T) {
	res := newResourceForTest()
	res.status = StatusConnected
	err := res.ConnectWithConn(nil)
	if err == nil {
		t.Fatal("expected error when already connected")
	}
	if err.Error() != "already connecting or connected" {
		t.Errorf("unexpected error: %v", err)
	}
}

func TestConnect_AlreadyConnecting(t *testing.T) {
	res := newResourceForTest()
	res.status = StatusConnecting
	err := res.ConnectWithConn(nil)
	if err == nil {
		t.Fatal("expected error when already connecting")
	}
}

func TestConnect_ConnProviderError(t *testing.T) {
	res := newResourceForTest()
	providerErr := fmt.Errorf("no network")
	err := res.connect(func() (net.Conn, error) {
		return nil, providerErr
	})
	if err == nil {
		t.Fatal("expected error from provider")
	}
	res.mu.RLock()
	status := res.status
	res.mu.RUnlock()
	if status != StatusError {
		t.Errorf("expected StatusError, got %q", status)
	}
}

func TestConnect_HostKeyRejection(t *testing.T) {
	srv, err := newTestSSHServer("pw")
	if err != nil {
		t.Fatalf("create test server: %v", err)
	}

	client, server := newConnPair(t)
	go srv.serve(server)

	res := newResourceForTest()
	res.user = "user"
	res.password = "pw"

	// Reject the host key as soon as verifying starts
	go func() {
		if !waitForStatus(res, StatusVerifyingKey, 5*time.Second) {
			return
		}
		res.hostKeyAccepted <- false
	}()

	err = res.ConnectWithConn(client)
	if err == nil {
		t.Fatal("expected error on host key rejection")
	}

	res.mu.RLock()
	status := res.status
	res.mu.RUnlock()
	if status != StatusError {
		t.Errorf("expected StatusError after rejection, got %q", status)
	}
}

func TestConnect_HostKeyAcceptance(t *testing.T) {
	srv, err := newTestSSHServer("pw")
	if err != nil {
		t.Fatalf("create test server: %v", err)
	}

	client, server := newConnPair(t)
	go srv.serve(server)

	res := newResourceForTest()
	res.user = "user"
	res.password = "pw"

	// Accept the host key as soon as verifying starts
	go func() {
		if !waitForStatus(res, StatusVerifyingKey, 5*time.Second) {
			return
		}
		res.hostKeyAccepted <- true
	}()

	if err := res.ConnectWithConn(client); err != nil {
		t.Fatalf("connect failed: %v", err)
	}

	res.mu.RLock()
	status := res.status
	res.mu.RUnlock()
	if status != StatusConnected {
		t.Errorf("expected StatusConnected, got %q", status)
	}
}

func TestConnect_AuthFailure(t *testing.T) {
	srv, err := newTestSSHServer("correctpassword")
	if err != nil {
		t.Fatalf("create test server: %v", err)
	}

	client, server := newConnPair(t)
	go srv.serve(server)

	res := newResourceForTest()
	res.user = "user"
	res.password = "wrongpassword"

	go func() {
		if !waitForStatus(res, StatusVerifyingKey, 5*time.Second) {
			return
		}
		res.hostKeyAccepted <- true
	}()

	err = res.ConnectWithConn(client)
	if err == nil {
		t.Fatal("expected auth error")
	}

	res.mu.RLock()
	status := res.status
	res.mu.RUnlock()
	if status != StatusError {
		t.Errorf("expected StatusError after auth failure, got %q", status)
	}
}

func TestClose_NilFields(t *testing.T) {
	res := newResourceForTest()
	if err := res.close(); err != nil {
		t.Errorf("close on unconnected resource should not error: %v", err)
	}
	if res.status != StatusDisconnected {
		t.Errorf("expected StatusDisconnected, got %q", res.status)
	}
}

func TestClose_ClearsStatus(t *testing.T) {
	srv, err := newTestSSHServer("pw")
	if err != nil {
		t.Fatalf("create test server: %v", err)
	}

	client, server := newConnPair(t)
	go srv.serve(server)

	res := newResourceForTest()
	res.user = "user"
	res.password = "pw"

	go func() {
		if !waitForStatus(res, StatusVerifyingKey, 5*time.Second) {
			return
		}
		res.hostKeyAccepted <- true
	}()

	if err := res.ConnectWithConn(client); err != nil {
		t.Fatalf("connect failed: %v", err)
	}

	if err := res.close(); err != nil {
		t.Fatalf("close failed: %v", err)
	}

	res.mu.RLock()
	status, statusErr := res.status, res.statusErr
	res.mu.RUnlock()

	if status != StatusDisconnected {
		t.Errorf("expected StatusDisconnected after close, got %q", status)
	}
	if statusErr != "" {
		t.Errorf("expected empty statusErr after close, got %q", statusErr)
	}
}
