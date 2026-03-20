package ssh

import (
	"io"

	"tractor.dev/wanix/fs"
	"tractor.dev/wanix/fs/fskit"
)

// fieldFile implements a simple read/write field backed by getter/setter functions.
type fieldFile struct {
	name   string
	buf    []byte
	getter func() string
	setter func(string)
}

func (f *fieldFile) Stat() (fs.FileInfo, error) {
	return fskit.Entry(f.name, 0644), nil
}

func (f *fieldFile) Read(p []byte) (int, error) {
	data := f.getter() + "\n"
	n := copy(p, data)
	return n, io.EOF
}

func (f *fieldFile) Write(p []byte) (int, error) {
	f.buf = append(f.buf, p...)
	return len(p), nil
}

func (f *fieldFile) Close() error {
	if len(f.buf) > 0 {
		v := string(f.buf)
		if len(v) > 0 && v[len(v)-1] == '\n' {
			v = v[:len(v)-1]
		}
		f.setter(v)
	}
	return nil
}
