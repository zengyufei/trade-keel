package pgwire

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/binary"
	"io"
	"math/big"
	"net"
	"strings"
	"testing"
	"time"
)

// unitSecret is a synthetic value used only to prove that authentication
// payloads carry it and that no error ever echoes it.
const unitSecret = "unit-secret-not-a-credential"

func startServer(t *testing.T, handle func(net.Conn)) (string, int) {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	done := make(chan struct{})
	t.Cleanup(func() { _ = listener.Close() })
	go func() {
		defer close(done)
		conn, err := listener.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		handle(conn)
	}()
	t.Cleanup(func() {
		select {
		case <-done:
		case <-time.After(2 * time.Second):
		}
	})
	address := listener.Addr().(*net.TCPAddr)
	return "127.0.0.1", address.Port
}

// readStartup returns nil when the peer disconnected, so handlers can stop
// without reporting an error after the client closed its session.
func readStartup(t *testing.T, conn net.Conn) map[string]string {
	t.Helper()
	var length uint32
	if err := binary.Read(conn, binary.BigEndian, &length); err != nil {
		return nil
	}
	body := make([]byte, length-4)
	if _, err := io.ReadFull(conn, body); err != nil {
		return nil
	}
	params := map[string]string{}
	rest := body[4:]
	for len(rest) > 0 && rest[0] != 0 {
		key := readCString(rest)
		rest = rest[len(key)+1:]
		value := readCString(rest)
		rest = rest[len(value)+1:]
		params[key] = value
	}
	return params
}

func writeMessage(t *testing.T, conn net.Conn, kind byte, payload []byte) {
	t.Helper()
	message := make([]byte, 5, len(payload)+5)
	message[0] = kind
	binary.BigEndian.PutUint32(message[1:], uint32(len(payload)+4))
	message = append(message, payload...)
	_, _ = conn.Write(message)
}

// readMessage returns a nil payload when the peer disconnected.
func readMessage(t *testing.T, conn net.Conn) (byte, []byte) {
	t.Helper()
	header := make([]byte, 5)
	if _, err := io.ReadFull(conn, header); err != nil {
		return 0, nil
	}
	payload := make([]byte, binary.BigEndian.Uint32(header[1:])-4)
	if _, err := io.ReadFull(conn, payload); err != nil {
		return 0, nil
	}
	return header[0], payload
}

func authentication(code uint32, extra ...byte) []byte {
	return append(binary.BigEndian.AppendUint32(nil, code), extra...)
}

func authText(code uint32, payload string) []byte {
	return authentication(code, []byte(payload)...)
}

func readyForQuery(t *testing.T, conn net.Conn, state byte) {
	t.Helper()
	writeMessage(t, conn, 'Z', []byte{state})
}

func rowDescription(t *testing.T, conn net.Conn, names ...string) {
	t.Helper()
	payload := binary.BigEndian.AppendUint16(nil, uint16(len(names)))
	for _, name := range names {
		payload = append(payload, name...)
		payload = append(payload, 0)
		payload = binary.BigEndian.AppendUint32(payload, 0)  // table oid
		payload = binary.BigEndian.AppendUint16(payload, 0)  // attribute number
		payload = binary.BigEndian.AppendUint32(payload, 25) // text oid
		payload = binary.BigEndian.AppendUint16(payload, 0xFFFF)
		payload = binary.BigEndian.AppendUint32(payload, 0)
		payload = binary.BigEndian.AppendUint16(payload, 0)
	}
	writeMessage(t, conn, 'T', payload)
}

func dataRow(t *testing.T, conn net.Conn, values ...*string) {
	t.Helper()
	payload := binary.BigEndian.AppendUint16(nil, uint16(len(values)))
	for _, value := range values {
		if value == nil {
			payload = binary.BigEndian.AppendUint32(payload, 0xFFFFFFFF)
			continue
		}
		payload = binary.BigEndian.AppendUint32(payload, uint32(len(*value)))
		payload = append(payload, *value...)
	}
	writeMessage(t, conn, 'D', payload)
}

func text(value string) *string { return &value }

func TestSimpleQueryParsesRowsNullsAndTag(t *testing.T) {
	host, port := startServer(t, func(conn net.Conn) {
		params := readStartup(t, conn)
		if params == nil {
			return
		}
		if params["user"] != "kline" || params["database"] != "tk_test_unit" || params["application_name"] != "trade-keel-kline" {
			t.Errorf("unexpected startup params: %v", params)
		}
		writeMessage(t, conn, 'R', authentication(0))
		status := append([]byte("server_version"), 0)
		status = append(status, []byte("18.0")...)
		status = append(status, 0)
		writeMessage(t, conn, 'S', status)
		readyForQuery(t, conn, 'I')
		kind, payload := readMessage(t, conn)
		if payload == nil {
			return
		}
		if kind != 'Q' || readCString(payload) != "SELECT 1" {
			t.Errorf("unexpected query message %q %q", kind, payload)
		}
		rowDescription(t, conn, "id", "note")
		dataRow(t, conn, text("1"), nil)
		dataRow(t, conn, text("2"), text("kept"))
		writeMessage(t, conn, 'C', append([]byte("SELECT 2"), 0))
		readyForQuery(t, conn, 'I')
	})
	conn, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", SSLMode: "disable"})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if conn.Parameter("server_version") != "18.0" {
		t.Fatalf("parameter status not recorded: %q", conn.Parameter("server_version"))
	}
	result, err := conn.SimpleQuery(context.Background(), "SELECT 1")
	if err != nil {
		t.Fatal(err)
	}
	if len(result.Columns) != 2 || result.Columns[0].Name != "id" || result.Columns[1].Name != "note" {
		t.Fatalf("columns=%+v", result.Columns)
	}
	if result.Tag != "SELECT 2" || len(result.Rows) != 2 {
		t.Fatalf("tag=%q rows=%d", result.Tag, len(result.Rows))
	}
	if value, ok := result.Value(0, 0); !ok || value != "1" {
		t.Fatalf("row0 id=%q ok=%v", value, ok)
	}
	if value, ok := result.Value(0, 1); ok || value != "" {
		t.Fatalf("NULL must not read as a value: %q ok=%v", value, ok)
	}
	if value, ok := result.Value(1, 1); !ok || value != "kept" {
		t.Fatalf("row1 note=%q ok=%v", value, ok)
	}
	if _, ok := result.Value(9, 0); ok {
		t.Fatal("out-of-range row must not return a value")
	}
	if conn.TransactionStatus() != 'I' {
		t.Fatalf("transaction status=%q", conn.TransactionStatus())
	}
}

func TestErrorResponseIsReturnedAsTypedError(t *testing.T) {
	host, port := startServer(t, func(conn net.Conn) {
		if readStartup(t, conn) == nil {
			return
		}
		writeMessage(t, conn, 'R', authentication(0))
		readyForQuery(t, conn, 'I')
		if _, payload := readMessage(t, conn); payload == nil {
			return
		}
		payload := []byte("SERROR\x00C42P01\x00Mrelation \"candle\" does not exist\x00Dmissing table\x00Hcreate it first\x00\x00")
		writeMessage(t, conn, 'E', payload)
		readyForQuery(t, conn, 'I')
	})
	conn, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", SSLMode: "disable"})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_, err = conn.SimpleQuery(context.Background(), "SELECT 1")
	failure, ok := err.(*Error)
	if !ok {
		t.Fatalf("expected *Error, got %T (%v)", err, err)
	}
	if failure.Code != "42P01" || failure.Severity != "ERROR" || !strings.Contains(failure.Message, "does not exist") || failure.Detail != "missing table" || failure.Hint != "create it first" {
		t.Fatalf("unexpected error fields: %+v", failure)
	}
}

func TestCleartextSecretAuthentication(t *testing.T) {
	host, port := startServer(t, func(conn net.Conn) {
		if readStartup(t, conn) == nil {
			return
		}
		writeMessage(t, conn, 'R', authentication(3))
		kind, payload := readMessage(t, conn)
		if payload == nil {
			return
		}
		if kind != 'p' || readCString(payload) != unitSecret {
			t.Errorf("unexpected secret message %q %q", kind, payload)
		}
		writeMessage(t, conn, 'R', authentication(0))
		readyForQuery(t, conn, 'I')
	})
	conn, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", Secret: unitSecret, SSLMode: "disable"})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
}

func TestMD5Authentication(t *testing.T) {
	salt := []byte{1, 2, 3, 4}
	host, port := startServer(t, func(conn net.Conn) {
		if readStartup(t, conn) == nil {
			return
		}
		writeMessage(t, conn, 'R', authentication(5, salt...))
		kind, payload := readMessage(t, conn)
		if payload == nil {
			return
		}
		response := readCString(payload)
		if kind != 'p' || !strings.HasPrefix(response, "md5") || len(response) != 35 {
			t.Errorf("unexpected md5 response %q %q", kind, payload)
		}
		writeMessage(t, conn, 'R', authentication(0))
		readyForQuery(t, conn, 'I')
	})
	conn, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", Secret: unitSecret, SSLMode: "disable"})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
}

func TestSCRAMHandshakeAgainstIndependentServer(t *testing.T) {
	salt := []byte("unit-salt")
	const iterations = 4096
	host, port := startServer(t, func(conn net.Conn) {
		if readStartup(t, conn) == nil {
			return
		}
		writeMessage(t, conn, 'R', authentication(10, append([]byte("SCRAM-SHA-256"), 0, 0)...))
		kind, payload := readMessage(t, conn)
		if payload == nil {
			return
		}
		if kind != 'p' {
			t.Errorf("expected SASL initial response, got %q", kind)
			return
		}
		mechanism := readCString(payload)
		rest := payload[len(mechanism)+1:]
		length := binary.BigEndian.Uint32(rest[:4])
		clientFirst := string(rest[4 : 4+length])
		if mechanism != "SCRAM-SHA-256" || !strings.HasPrefix(clientFirst, "n,,n=,r=") {
			t.Errorf("unexpected client first: %q %q", mechanism, clientFirst)
			return
		}
		clientFirstBare := clientFirst[3:]
		clientNonce := strings.TrimPrefix(clientFirstBare, "n=,r=")
		serverNonce := clientNonce + "serverpart"
		serverFirst := "r=" + serverNonce + ",s=" + base64.StdEncoding.EncodeToString(salt) + ",i=4096"
		writeMessage(t, conn, 'R', authText(11, serverFirst))
		kind, payload = readMessage(t, conn)
		if payload == nil {
			return
		}
		if kind != 'p' {
			t.Errorf("expected SASL final response, got %q", kind)
			return
		}
		clientFinal := string(payload)
		prefix := "c=biws,r=" + serverNonce + ",p="
		if !strings.HasPrefix(clientFinal, prefix) {
			t.Errorf("unexpected client final: %q", clientFinal)
			return
		}
		proofText := strings.TrimPrefix(clientFinal, prefix)
		finalWithoutProof := strings.TrimSuffix(clientFinal, ",p="+proofText)
		authMessage := clientFirstBare + "," + serverFirst + "," + finalWithoutProof
		proof, err := base64.StdEncoding.DecodeString(proofText)
		if err != nil {
			t.Errorf("proof decode: %v", err)
			return
		}
		if !hmac.Equal(proof, independentProof(unitSecret, salt, iterations, authMessage)) {
			t.Errorf("client proof mismatch")
			return
		}
		signature := independentServerSignature(unitSecret, salt, iterations, authMessage)
		writeMessage(t, conn, 'R', authText(12, "v="+base64.StdEncoding.EncodeToString(signature)))
		writeMessage(t, conn, 'R', authentication(0))
		readyForQuery(t, conn, 'I')
	})
	conn, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", Secret: unitSecret, SSLMode: "disable"})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
}

func TestSCRAMRejectsForgedServerSignature(t *testing.T) {
	host, port := startServer(t, func(conn net.Conn) {
		if readStartup(t, conn) == nil {
			return
		}
		writeMessage(t, conn, 'R', authentication(10, append([]byte("SCRAM-SHA-256"), 0, 0)...))
		_, payload := readMessage(t, conn)
		if payload == nil {
			return
		}
		mechanism := readCString(payload)
		rest := payload[len(mechanism)+1:]
		length := binary.BigEndian.Uint32(rest[:4])
		clientFirst := string(rest[4 : 4+length])
		clientNonce := strings.TrimPrefix(clientFirst[3:], "n=,r=")
		serverFirst := "r=" + clientNonce + "server,s=" + base64.StdEncoding.EncodeToString([]byte("salt")) + ",i=4096"
		writeMessage(t, conn, 'R', authText(11, serverFirst))
		if _, payload := readMessage(t, conn); payload == nil {
			return
		}
		writeMessage(t, conn, 'R', authText(12, "v="+base64.StdEncoding.EncodeToString(make([]byte, 32))))
		readyForQuery(t, conn, 'I')
	})
	_, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", Secret: unitSecret, SSLMode: "disable"})
	if err == nil || !strings.Contains(err.Error(), "server signature mismatch") {
		t.Fatalf("expected signature mismatch, got %v", err)
	}
	if strings.Contains(err.Error(), unitSecret) {
		t.Fatal("secret disclosed")
	}
}

func TestSCRAMRejectsNonceThatDoesNotExtendClientNonce(t *testing.T) {
	host, port := startServer(t, func(conn net.Conn) {
		if readStartup(t, conn) == nil {
			return
		}
		writeMessage(t, conn, 'R', authentication(10, append([]byte("SCRAM-SHA-256"), 0, 0)...))
		if _, payload := readMessage(t, conn); payload == nil {
			return
		}
		writeMessage(t, conn, 'R', authText(11, "r=unrelated,s="+base64.StdEncoding.EncodeToString([]byte("salt"))+",i=4096"))
		readyForQuery(t, conn, 'I')
	})
	_, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", Secret: unitSecret, SSLMode: "disable"})
	if err == nil || !strings.Contains(err.Error(), "does not extend") {
		t.Fatalf("expected nonce rejection, got %v", err)
	}
}

func TestUnsupportedAuthenticationMethodFails(t *testing.T) {
	host, port := startServer(t, func(conn net.Conn) {
		if readStartup(t, conn) == nil {
			return
		}
		writeMessage(t, conn, 'R', authentication(7))
		readyForQuery(t, conn, 'I')
	})
	_, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", Secret: unitSecret, SSLMode: "disable"})
	if err == nil || !strings.Contains(err.Error(), "unsupported authentication method") {
		t.Fatalf("expected unsupported method error, got %v", err)
	}
	if strings.Contains(err.Error(), unitSecret) {
		t.Fatal("secret disclosed")
	}
}

func TestTLSRequireHandshake(t *testing.T) {
	certificate := selfSigned(t)
	host, port := startServer(t, func(raw net.Conn) {
		request := make([]byte, 8)
		if _, err := io.ReadFull(raw, request); err != nil {
			return
		}
		if binary.BigEndian.Uint32(request[4:]) != 80877103 {
			t.Errorf("unexpected negotiation code")
			return
		}
		if _, err := raw.Write([]byte{'S'}); err != nil {
			return
		}
		conn := tls.Server(raw, &tls.Config{Certificates: []tls.Certificate{certificate}})
		if err := conn.Handshake(); err != nil {
			return
		}
		if readStartup(t, conn) == nil {
			return
		}
		writeMessage(t, conn, 'R', authentication(0))
		readyForQuery(t, conn, 'I')
		if _, payload := readMessage(t, conn); payload == nil {
			return
		}
		rowDescription(t, conn, "value")
		dataRow(t, conn, text("tls"))
		writeMessage(t, conn, 'C', append([]byte("SELECT 1"), 0))
		readyForQuery(t, conn, 'I')
	})
	conn, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", SSLMode: "require"})
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.Close()
	result, err := conn.SimpleQuery(context.Background(), "SELECT 1")
	if err != nil {
		t.Fatal(err)
	}
	if value, ok := result.Value(0, 0); !ok || value != "tls" {
		t.Fatalf("value=%q ok=%v", value, ok)
	}
}

func TestServerWithoutSSLSupportIsRejected(t *testing.T) {
	host, port := startServer(t, func(conn net.Conn) {
		request := make([]byte, 8)
		if _, err := io.ReadFull(conn, request); err != nil {
			return
		}
		_, _ = conn.Write([]byte{'N'})
	})
	_, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", SSLMode: "require"})
	if err == nil || !strings.Contains(err.Error(), "does not support SSL") {
		t.Fatalf("expected SSL rejection, got %v", err)
	}
}

func TestUnreachableServerErrorHidesSecret(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := listener.Addr().(*net.TCPAddr).Port
	_ = listener.Close()
	_, err = Dial(context.Background(), Config{Host: "127.0.0.1", Port: port, User: "kline", Database: "tk_test_unit", Secret: unitSecret, SSLMode: "disable", ConnectTimeout: time.Second})
	if err == nil {
		t.Fatal("expected connection error")
	}
	if strings.Contains(err.Error(), unitSecret) {
		t.Fatalf("secret disclosed: %v", err)
	}
}

func TestUnsupportedSSLModeIsRejected(t *testing.T) {
	host, port := startServer(t, func(conn net.Conn) {
		request := make([]byte, 8)
		if _, err := io.ReadFull(conn, request); err != nil {
			return
		}
		_, _ = conn.Write([]byte{'S'})
	})
	_, err := Dial(context.Background(), Config{Host: host, Port: port, User: "kline", Database: "tk_test_unit", SSLMode: "prefer"})
	if err == nil || !strings.Contains(err.Error(), "unsupported sslmode") {
		t.Fatalf("expected sslmode rejection, got %v", err)
	}
}

func TestSCRAMProofMatchesIndependentImplementation(t *testing.T) {
	salt := []byte("known-salt")
	const (
		iterations  = 4096
		authMessage = "n=,r=clientnonce,r=clientnonceserver,s=c2FsdA==,i=4096,c=biws,r=clientnonceserver"
	)
	proof, serverSignature, err := scramProof(unitSecret, salt, iterations, authMessage)
	if err != nil {
		t.Fatal(err)
	}
	if !hmac.Equal(proof, independentProof(unitSecret, salt, iterations, authMessage)) {
		t.Fatal("client proof disagrees with the independent implementation")
	}
	if !hmac.Equal(serverSignature, independentServerSignature(unitSecret, salt, iterations, authMessage)) {
		t.Fatal("server signature disagrees with the independent implementation")
	}
	if _, _, err := scramProof(unitSecret, salt, 0, authMessage); err == nil {
		t.Fatal("expected iteration validation error")
	}
}

// independentProof and independentServerSignature recompute the SCRAM-SHA-256
// values with a separate implementation so the package code is cross-checked.
func independentProof(secret string, salt []byte, iterations int, authMessage string) []byte {
	salted := independentPBKDF2([]byte(secret), salt, iterations)
	clientKey := independentHMAC(salted, "Client Key")
	storedKey := sha256.Sum256(clientKey)
	signature := independentHMAC(storedKey[:], authMessage)
	proof := make([]byte, len(clientKey))
	for index := range clientKey {
		proof[index] = clientKey[index] ^ signature[index]
	}
	return proof
}

func independentServerSignature(secret string, salt []byte, iterations int, authMessage string) []byte {
	salted := independentPBKDF2([]byte(secret), salt, iterations)
	return independentHMAC(independentHMAC(salted, "Server Key"), authMessage)
}

func independentHMAC(key []byte, message string) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(message))
	return mac.Sum(nil)
}

func independentPBKDF2(secret, salt []byte, iterations int) []byte {
	result := make([]byte, 0, sha256.Size)
	previous := hmac.New(sha256.New, secret)
	previous.Write(salt)
	previous.Write([]byte{0, 0, 0, 1})
	block := previous.Sum(nil)
	result = append(result, block...)
	for round := 1; round < iterations; round++ {
		next := hmac.New(sha256.New, secret)
		next.Write(block)
		block = next.Sum(nil)
		for index := range result {
			result[index] ^= block[index]
		}
	}
	return result
}

func selfSigned(t *testing.T) tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "127.0.0.1"},
		NotBefore:             time.Now().Add(-time.Hour),
		NotAfter:              time.Now().Add(time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature | x509.KeyUsageCertSign,
		ExtKeyUsage:           []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		IPAddresses:           []net.IP{net.ParseIP("127.0.0.1")},
		IsCA:                  true,
		BasicConstraintsValid: true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}
