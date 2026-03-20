package ssh

import (
	"bytes"
	"testing"
)

func TestFieldFile_SetterCalledOnClose(t *testing.T) {
	var got string
	f := &fieldFile{
		name:   "user",
		getter: func() string { return got },
		setter: func(v string) { got = v },
	}
	f.Write([]byte("alice"))
	f.Close()
	if got != "alice" {
		t.Errorf("expected setter to receive %q, got %q", "alice", got)
	}
}

func TestFieldFile_NewlineTrimmedOnClose(t *testing.T) {
	var got string
	f := &fieldFile{
		name:   "user",
		getter: func() string { return got },
		setter: func(v string) { got = v },
	}
	f.Write([]byte("alice\n"))
	f.Close()
	if got != "alice" {
		t.Errorf("expected newline stripped, got %q", got)
	}
}

func TestFieldFile_SetterNotCalledOnEmptyWrite(t *testing.T) {
	called := false
	f := &fieldFile{
		name:   "user",
		getter: func() string { return "" },
		setter: func(v string) { called = true },
	}
	f.Close()
	if called {
		t.Error("setter should not be called when nothing was written")
	}
}

func TestFieldFile_MultipleWritesAccumulate(t *testing.T) {
	var got string
	f := &fieldFile{
		name:   "user",
		getter: func() string { return got },
		setter: func(v string) { got = v },
	}
	f.Write([]byte("ali"))
	f.Write([]byte("ce"))
	f.Close()
	if got != "alice" {
		t.Errorf("expected accumulated value %q, got %q", "alice", got)
	}
}

func TestFieldFile_ReadReturnsGetterValueWithNewline(t *testing.T) {
	f := &fieldFile{
		name:   "user",
		getter: func() string { return "testuser" },
		setter: func(v string) {},
	}
	buf := make([]byte, 64)
	n, _ := f.Read(buf)
	got := string(buf[:n])
	if got != "testuser\n" {
		t.Errorf("expected %q, got %q", "testuser\n", got)
	}
}

func TestFieldFile_ReadEmptyGetter(t *testing.T) {
	f := &fieldFile{
		name:   "user",
		getter: func() string { return "" },
		setter: func(v string) {},
	}
	buf := make([]byte, 64)
	n, _ := f.Read(buf)
	got := string(buf[:n])
	if got != "\n" {
		t.Errorf("expected newline-only read, got %q", got)
	}
}

func TestFieldFile_ReadTruncatesToBuffer(t *testing.T) {
	f := &fieldFile{
		name:   "user",
		getter: func() string { return "longusername" },
		setter: func(v string) {},
	}
	buf := make([]byte, 4)
	n, _ := f.Read(buf)
	if n > 4 {
		t.Errorf("read should be capped to buffer size, got n=%d", n)
	}
}

func TestFieldFile_WriteReturnsLenAndNilError(t *testing.T) {
	f := &fieldFile{
		name:   "user",
		getter: func() string { return "" },
		setter: func(v string) {},
	}
	data := []byte("hello")
	n, err := f.Write(data)
	if n != len(data) {
		t.Errorf("expected Write to return %d, got %d", len(data), n)
	}
	if err != nil {
		t.Errorf("expected nil error, got %v", err)
	}
}

func TestFieldFile_CloseReturnsNil(t *testing.T) {
	f := &fieldFile{
		name:   "user",
		getter: func() string { return "" },
		setter: func(v string) {},
	}
	if err := f.Close(); err != nil {
		t.Errorf("expected nil error from Close, got %v", err)
	}
}

func TestFieldFile_SetterReceivesExactValue(t *testing.T) {
	var got string
	f := &fieldFile{
		name:   "password",
		getter: func() string { return "" },
		setter: func(v string) { got = v },
	}
	// Value with spaces and special chars, no newline
	f.Write([]byte("p@ssw0rd!"))
	f.Close()
	if !bytes.Equal([]byte(got), []byte("p@ssw0rd!")) {
		t.Errorf("expected %q, got %q", "p@ssw0rd!", got)
	}
}
