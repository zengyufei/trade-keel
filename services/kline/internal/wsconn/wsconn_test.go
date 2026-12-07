package wsconn

import (
	"bufio"
	"bytes"
	"context"
	"net"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestAcceptKey(t *testing.T) {
	// RFC 6455 section 1.3 example.
	if got := AcceptKey("dGhlIHNhbXBsZSBub25jZQ=="); got != "s3pPLMBiTxaQ9kYGzzhZRbK+xOo=" {
		t.Fatalf("accept=%q", got)
	}
}

func TestFrameRoundTripMaskedAndUnmasked(t *testing.T) {
	for _, mask := range []bool{true, false} {
		var buffer bytes.Buffer
		frame := Frame{Final: true, Opcode: OpText, Payload: []byte("the candle frame")}
		if err := WriteFrame(&buffer, frame, mask); err != nil {
			t.Fatal(err)
		}
		if buffer.Bytes()[0] != 0x81 {
			t.Fatalf("first byte=%x, want 0x81", buffer.Bytes()[0])
		}
		if got := buffer.Bytes()[1]&0x80 != 0; got != mask {
			t.Fatalf("mask=%t, want %t", got, mask)
		}
		decoded, err := ReadFrame(bufio.NewReader(&buffer))
		if err != nil {
			t.Fatal(err)
		}
		if string(decoded.Payload) != "the candle frame" || decoded.Opcode != OpText {
			t.Fatalf("decoded=%+v", decoded)
		}
	}
}

func TestReadFrameRejectsBrokenFrames(t *testing.T) {
	cases := []struct {
		name string
		raw  []byte
	}{
		{"reserved bits", []byte{0xC1, 0x00}},
		{"control fragment", []byte{0x08, 0x00}},
		{"control too long", append([]byte{0x88, 126, 0, 126}, make([]byte, 126)...)},
		{"frame too large", []byte{0x82, 127, 0x00, 0x00, 0x00, 0x00, 0x20, 0x00, 0x00}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reader := bufio.NewReader(bytes.NewReader(tc.raw))
			if _, err := ReadFrame(reader); err == nil {
				t.Fatal("expected an error")
			}
		})
	}
}

func TestDialHandshakeAndControlFrames(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		reader := bufio.NewReader(conn)
		request, err := http.ReadRequest(reader)
		if err != nil {
			return
		}
		key := request.Header.Get("Sec-WebSocket-Key")
		response := "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
			"Sec-WebSocket-Accept: " + AcceptKey(key) + "\r\n\r\n"
		if _, err := conn.Write([]byte(response)); err != nil {
			return
		}
		// Read one masked frame and answer with a pong.
		frame, err := ReadFrame(reader)
		if err != nil {
			return
		}
		if frame.Opcode != OpPing {
			return
		}
		_ = WriteFrame(conn, Frame{Final: true, Opcode: OpPong, Payload: frame.Payload}, false)
		_ = WriteFrame(conn, Frame{Final: true, Opcode: OpText, Payload: []byte(`"pong"`)}, false)
	}()
	conn, err := Dial(context.Background(), Config{URL: "ws://" + listener.Addr().String(), Timeout: 2 * time.Second})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := conn.WritePing("keepalive"); err != nil {
		t.Fatal(err)
	}
	message, err := conn.ReadMessage()
	if err != nil || !strings.Contains(message, "pong") {
		t.Fatalf("message=%q err=%v", message, err)
	}
}
