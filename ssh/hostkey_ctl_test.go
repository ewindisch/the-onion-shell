package ssh

import (
	"testing"
)

func newTestResource() *Resource {
	return &Resource{
		status:          StatusDisconnected,
		hostKeyAccepted: make(chan bool, 1),
	}
}

func TestHostKeyCtl_Accept(t *testing.T) {
	res := newTestResource()
	f := &hostKeyCtlFile{res: res, name: "hostkey_ctl"}
	f.Write([]byte("accept"))
	f.Close()

	select {
	case accepted := <-res.hostKeyAccepted:
		if !accepted {
			t.Error("expected true for accept")
		}
	default:
		t.Error("expected value in hostKeyAccepted channel")
	}
}

func TestHostKeyCtl_AcceptWithNewline(t *testing.T) {
	res := newTestResource()
	f := &hostKeyCtlFile{res: res, name: "hostkey_ctl"}
	f.Write([]byte("accept\n"))
	f.Close()

	select {
	case accepted := <-res.hostKeyAccepted:
		if !accepted {
			t.Error("expected true for accept\\n")
		}
	default:
		t.Error("expected value in hostKeyAccepted channel")
	}
}

func TestHostKeyCtl_Reject(t *testing.T) {
	res := newTestResource()
	f := &hostKeyCtlFile{res: res, name: "hostkey_ctl"}
	f.Write([]byte("reject"))
	f.Close()

	select {
	case accepted := <-res.hostKeyAccepted:
		if accepted {
			t.Error("expected false for reject")
		}
	default:
		t.Error("expected value in hostKeyAccepted channel")
	}
}

func TestHostKeyCtl_RejectWithNewline(t *testing.T) {
	res := newTestResource()
	f := &hostKeyCtlFile{res: res, name: "hostkey_ctl"}
	f.Write([]byte("reject\n"))
	f.Close()

	select {
	case accepted := <-res.hostKeyAccepted:
		if accepted {
			t.Error("expected false for reject\\n")
		}
	default:
		t.Error("expected value in hostKeyAccepted channel")
	}
}

func TestHostKeyCtl_UnknownCommandIsNoOp(t *testing.T) {
	res := newTestResource()
	f := &hostKeyCtlFile{res: res, name: "hostkey_ctl"}
	f.Write([]byte("yolo"))
	if err := f.Close(); err != nil {
		t.Errorf("expected no error for unknown command, got %v", err)
	}
	select {
	case v := <-res.hostKeyAccepted:
		t.Errorf("expected no send for unknown command, got %v", v)
	default:
		// correct: channel is empty
	}
}

func TestHostKeyCtl_ChannelNotDoubleWritten(t *testing.T) {
	res := newTestResource()
	// Channel is buffered with size 1; second write should be dropped (select default)
	f1 := &hostKeyCtlFile{res: res, name: "hostkey_ctl"}
	f1.Write([]byte("accept"))
	f1.Close()

	f2 := &hostKeyCtlFile{res: res, name: "hostkey_ctl"}
	f2.Write([]byte("reject"))
	f2.Close() // should be dropped since channel already has a value

	// Only the first value should be in the channel
	select {
	case v := <-res.hostKeyAccepted:
		if !v {
			t.Error("expected first write (true) to be in channel")
		}
	default:
		t.Error("expected value in channel")
	}
}

func TestHostKeyCtl_ReadReturnsEOF(t *testing.T) {
	res := newTestResource()
	f := &hostKeyCtlFile{res: res, name: "hostkey_ctl"}
	buf := make([]byte, 16)
	n, err := f.Read(buf)
	if n != 0 {
		t.Errorf("expected 0 bytes read, got %d", n)
	}
	if err == nil {
		t.Error("expected io.EOF from Read")
	}
}
