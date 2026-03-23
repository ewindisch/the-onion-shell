//go:build js && wasm

package ssh

import (
	"context"
	"fmt"
	"io"
	"log"
	"net"

	"tractor.dev/wanix/cap"
	"tractor.dev/wanix/fs"
	"tractor.dev/wanix/fs/fskit"
	"tractor.dev/wanix/vfs/pipe"
)

// Allocator returns a capability allocator for SSH resources.
func Allocator() cap.Allocator {
	return func(r *cap.Resource) (cap.Mounter, error) {
		res := &Resource{
			status:          StatusDisconnected,
			width:           80,
			height:          24,
			ptyBuf:          pipe.NewBuffer(true),
			hostKeyAccepted: make(chan bool, 1),
		}

		r.Extra["user"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &fieldFile{
				name: name,
				getter: func() string {
					res.mu.RLock()
					defer res.mu.RUnlock()
					return res.user
				},
				setter: func(v string) {
					res.mu.Lock()
					res.user = v
					res.mu.Unlock()
				},
			}, nil
		})

		r.Extra["password"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &fieldFile{
				name: name,
				getter: func() string {
					return "" // Don't expose password
				},
				setter: func(v string) {
					res.mu.Lock()
					res.password = v
					res.mu.Unlock()
				},
			}, nil
		})

		r.Extra["privkey_id"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &fieldFile{
				name:   name,
				getter: func() string { return "" }, // write-only
				setter: func(v string) {
					res.mu.Lock()
					res.privkeyID = v
					res.mu.Unlock()
				},
			}, nil
		})

		r.Extra["host"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &fieldFile{
				name: name,
				getter: func() string {
					res.mu.RLock()
					defer res.mu.RUnlock()
					return res.host
				},
				setter: func(v string) {
					res.mu.Lock()
					res.host = v
					res.mu.Unlock()
				},
			}, nil
		})

		r.Extra["status"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			res.mu.RLock()
			status := res.status
			if res.statusErr != "" {
				status = fmt.Sprintf("%s: %s", status, res.statusErr)
			}
			res.mu.RUnlock()
			return fskit.Entry(name, 0444, []byte(status+"\n")).Open(".")
		})

		r.Extra["hostkey"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			res.mu.RLock()
			info := res.hostKeyInfo
			res.mu.RUnlock()

			if info == nil {
				return fskit.Entry(name, 0444, []byte("no host key yet\n")).Open(".")
			}

			content := fmt.Sprintf("hostname=%s\ntype=%s\nmd5=%s\nsha256=%s\n",
				info.Hostname, info.KeyType, info.FingerprintMD5, info.FingerprintSHA256)
			return fskit.Entry(name, 0444, []byte(content)).Open(".")
		})

		r.Extra["hostkey_ctl"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &hostKeyCtlFile{res: res, name: name}, nil
		})

		r.Extra["pty"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &ptyFile{res: res}, nil
		})

		r.Extra["ctl"] = fskit.OpenFunc(func(ctx context.Context, name string) (fs.File, error) {
			return &ctlFile{res: res, name: name}, nil
		})

		return nil, nil
	}
}

// ptyFile handles PTY I/O
type ptyFile struct {
	res *Resource
}

func (f *ptyFile) Stat() (fs.FileInfo, error) {
	return fskit.Entry("pty", 0644), nil
}

func (f *ptyFile) Read(p []byte) (int, error) {
	return f.res.ptyBuf.Read(p)
}

func (f *ptyFile) Write(p []byte) (int, error) {
	f.res.mu.RLock()
	stdin := f.res.stdin
	f.res.mu.RUnlock()

	if stdin == nil {
		return 0, fmt.Errorf("not connected")
	}
	return stdin.Write(p)
}

func (f *ptyFile) Close() error { return nil }

// ctlFile handles control commands
type ctlFile struct {
	res  *Resource
	name string
	buf  []byte
}

func (f *ctlFile) Stat() (fs.FileInfo, error) {
	return fskit.Entry(f.name, 0755), nil
}

func (f *ctlFile) Read(p []byte) (int, error) {
	return 0, io.EOF
}

func (f *ctlFile) Write(p []byte) (int, error) {
	f.buf = append(f.buf, p...)
	return len(p), nil
}

func (f *ctlFile) Close() error {
	cmd := string(f.buf)
	if len(cmd) > 0 && cmd[len(cmd)-1] == '\n' {
		cmd = cmd[:len(cmd)-1]
	}

	switch {
	case cmd == "connect":
		go func() {
			defer func() {
				if r := recover(); r != nil {
					log.Printf("[ssh] connect panic (recovered): %v", r)
				}
			}()
			f.res.connect(func() (net.Conn, error) {
				return nil, fmt.Errorf("direct TCP not supported in WASM, use snowflake capability")
			})
		}()

	case cmd == "close":
		return f.res.close()

	case len(cmd) > 12 && cmd[:12] == "connect-arti":
		// "connect-arti <connId>" — connect SSH over an Arti Tor stream.
		// connId is the numeric connection ID from artiBridge.expose_connection().
		var connId float64
		if _, err := fmt.Sscanf(cmd, "connect-arti %f", &connId); err != nil {
			return fmt.Errorf("connect-arti: bad connId: %w", err)
		}
		conn, err := WrapArtiConnAsNetConn(connId)
		if err != nil {
			return fmt.Errorf("connect-arti: %w", err)
		}
		go func() {
			defer func() {
				if r := recover(); r != nil {
					log.Printf("[ssh] ConnectWithConn panic (recovered): %v", r)
				}
			}()
			f.res.ConnectWithConn(conn)
		}()

	case len(cmd) > 7 && cmd[:7] == "resize ":
		var w, h int
		_, err := fmt.Sscanf(cmd, "resize %d %d", &w, &h)
		if err != nil {
			return err
		}
		return f.res.resize(w, h)
	}

	return nil
}
