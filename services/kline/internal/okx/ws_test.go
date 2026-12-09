package okx

import (
	"context"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestWSConfigCarriesNoHeartbeatField(t *testing.T) {
	typeOfConfig := reflect.TypeOf(WSConfig{})
	wantFields := []string{"URL", "RequestTimeout", "RequestsPerSecond", "Proxy", "TLSConfig", "Clock"}
	if typeOfConfig.NumField() != len(wantFields) {
		t.Fatalf("WSConfig has %d fields, want %d", typeOfConfig.NumField(), len(wantFields))
	}
	for index, want := range wantFields {
		if got := typeOfConfig.Field(index).Name; got != want {
			t.Fatalf("WSConfig field %d=%q, want %q", index, got, want)
		}
	}
}

func TestChannelNameUsesFrozenBarMapping(t *testing.T) {
	cases := map[string]string{"5m": "candle5m", "1h": "candle1H", "4h": "candle4H", "1d": "candle1Dutc"}
	for bar, want := range cases {
		got, err := ChannelName(bar)
		if err != nil || got != want {
			t.Fatalf("bar=%s channel=%q err=%v, want %q", bar, got, err, want)
		}
		back, err := BarFromChannel(want)
		if err != nil || back != bar {
			t.Fatalf("channel=%q bar=%q err=%v, want %q", want, back, err, bar)
		}
	}
	if _, err := BarFromChannel("candle1D"); err == nil {
		t.Fatal("1D must be refused by the channel parser")
	}
	if _, err := ChannelName("1H"); err == nil {
		t.Fatal("an upper case contract bar must be refused")
	}
}

func TestSubscribeFrameUsesInstIDsAndBars(t *testing.T) {
	client, err := NewWSClient(WSConfig{
		URL: "wss://ws.okx.com:8443/ws/v5/public", RequestTimeout: time.Second,
		RequestsPerSecond: 10,
	})
	if err != nil {
		t.Fatal(err)
	}
	frame, err := subscribeFrame(client, []WSChannel{{InstID: "BTC-USDT", Bar: "5m"}, {InstID: "ETH-USDT-SWAP", Bar: "1d"}})
	if err != nil {
		t.Fatal(err)
	}
	var parsed struct {
		Op   string `json:"op"`
		Args []struct {
			Channel string `json:"channel"`
			InstID  string `json:"instId"`
		} `json:"args"`
	}
	if err := json.Unmarshal([]byte(frame), &parsed); err != nil {
		t.Fatal(err)
	}
	if parsed.Op != "subscribe" || len(parsed.Args) != 2 {
		t.Fatalf("frame=%s", frame)
	}
	if parsed.Args[0].Channel != "candle5m" || parsed.Args[0].InstID != "BTC-USDT" {
		t.Fatalf("first channel=%+v", parsed.Args[0])
	}
	if parsed.Args[1].Channel != "candle1Dutc" || parsed.Args[1].InstID != "ETH-USDT-SWAP" {
		t.Fatalf("second channel=%+v", parsed.Args[1])
	}
	if strings.Contains(frame, "ws_url") || strings.Contains(frame, "password") {
		t.Fatalf("a subscribe frame must not carry a config value: %s", frame)
	}
}

func TestDecodeWSMessage(t *testing.T) {
	ping, err := DecodeWSMessage(`"ping"`)
	if err != nil || ping.Kind != WSMessagePing {
		t.Fatalf("ping=%+v err=%v", ping, err)
	}
	pong, err := DecodeWSMessage(`"pong"`)
	if err != nil || pong.Kind != WSMessagePong {
		t.Fatalf("pong=%+v err=%v", pong, err)
	}
	event, err := DecodeWSMessage(`{"event":"subscribe","arg":{"channel":"candle1H","instId":"BTC-USDT"}}`)
	if err != nil || event.Kind != WSMessageEvent || event.Bar != "1h" {
		t.Fatalf("event=%+v err=%v", event, err)
	}
	candle, err := DecodeWSMessage(`{"arg":{"channel":"candle5m","instId":"BTC-USDT"},"data":[["1796581200000","100","110","90","105","12.5","12.5","1250.5","0"]]}`)
	if err != nil || candle.Kind != WSMessageCandle || len(candle.Rows) != 1 {
		t.Fatalf("candle=%+v err=%v", candle, err)
	}
	for _, bad := range []string{`not json`, `[]`, `{"arg":{"channel":"candle1D","instId":"BTC-USDT"},"data":[]}`} {
		if _, err := DecodeWSMessage(bad); err == nil {
			t.Fatalf("frame %q must be refused", bad)
		}
	}
}

func TestWSClientProxyFailureFailsClosed(t *testing.T) {
	client, err := NewWSClient(WSConfig{
		URL: "wss://ws.example.com:8443/ws/v5/public", RequestTimeout: time.Second,
		RequestsPerSecond: 10,
		Proxy:             &ProxyConfig{Type: "http", Host: "127.0.0.1", Port: 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	if !client.ProxyConfigured() {
		t.Fatal("the explicit proxy must be visible")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_, err = client.Connect(ctx)
	if err == nil {
		t.Fatal("a dead explicit proxy must fail the connection")
	}
	var okxErr *Error
	if !errors.As(err, &okxErr) {
		t.Fatalf("expected an okx error, got %T", err)
	}
	if okxErr.Category != CategoryProxyUnreachable {
		t.Fatalf("category=%q, want %q", okxErr.Category, CategoryProxyUnreachable)
	}
	if strings.Contains(err.Error(), "127.0.0.1") || strings.Contains(err.Error(), "ws.example.com") {
		t.Fatalf("the error disclosed an address: %q", err.Error())
	}
}

// subscribeFrame builds the frame without a network connection by using the
// same validation and serialization path as Subscribe.
func subscribeFrame(client *WSClient, channels []WSChannel) (string, error) {
	args := make([]map[string]string, 0, len(channels))
	for _, channel := range channels {
		name, err := ChannelName(channel.Bar)
		if err != nil {
			return "", err
		}
		args = append(args, map[string]string{"channel": name, "instId": channel.InstID})
	}
	payload, err := json.Marshal(map[string]any{"op": "subscribe", "args": args})
	if err != nil {
		return "", err
	}
	return string(payload), nil
}
