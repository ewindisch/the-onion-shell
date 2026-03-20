package ssh

import (
	"io"

	"tractor.dev/wanix/fs"
	"tractor.dev/wanix/fs/fskit"
)

// hostKeyCtlFile handles host key accept/reject commands.
type hostKeyCtlFile struct {
	res  *Resource
	name string
	buf  []byte
}

func (f *hostKeyCtlFile) Stat() (fs.FileInfo, error) {
	return fskit.Entry(f.name, 0644), nil
}

func (f *hostKeyCtlFile) Read(p []byte) (int, error) {
	return 0, io.EOF
}

func (f *hostKeyCtlFile) Write(p []byte) (int, error) {
	f.buf = append(f.buf, p...)
	return len(p), nil
}

func (f *hostKeyCtlFile) Close() error {
	cmd := string(f.buf)
	switch cmd {
	case "accept", "accept\n":
		select {
		case f.res.hostKeyAccepted <- true:
		default:
		}
	case "reject", "reject\n":
		select {
		case f.res.hostKeyAccepted <- false:
		default:
		}
	}
	return nil
}
