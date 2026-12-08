package drill

import (
	"bytes"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// samplePlaintext is larger than one chunk, so the round trip exercises the
// chunked framing and the trailer digest.
func samplePlaintext() []byte {
	return bytes.Repeat([]byte("k1 drill plaintext block "), 120000)
}

func TestWriteArtifactRoundTrip(t *testing.T) {
	plaintext := samplePlaintext()
	key, err := ParseKeyMaterial("drill-passphrase-2026-12")
	if err != nil {
		t.Fatalf("parse key material: %v", err)
	}
	var artifact bytes.Buffer
	info, err := WriteArtifact(&artifact, bytes.NewReader(plaintext), key, "k1-drill-2026-12")
	if err != nil {
		t.Fatalf("write artifact: %v", err)
	}
	if info.PlaintextBytes != int64(len(plaintext)) {
		t.Fatalf("plaintext bytes = %d, want %d", info.PlaintextBytes, len(plaintext))
	}
	if info.Derivation != "pbkdf2-hmac-sha256" {
		t.Fatalf("derivation = %q, want pbkdf2-hmac-sha256", info.Derivation)
	}
	if bytes.Contains(artifact.Bytes(), []byte("k1 drill plaintext block")) {
		t.Fatal("the artifact carries the plaintext in the clear")
	}
	reader, err := OpenArtifact(bytes.NewReader(artifact.Bytes()), key)
	if err != nil {
		t.Fatalf("open artifact: %v", err)
	}
	decrypted, err := io.ReadAll(reader)
	if err != nil {
		t.Fatalf("read artifact: %v", err)
	}
	if !bytes.Equal(decrypted, plaintext) {
		t.Fatal("the decrypted plaintext differs from the source plaintext")
	}
	if reader.PlaintextBytes() != int64(len(plaintext)) {
		t.Fatalf("released plaintext bytes = %d, want %d", reader.PlaintextBytes(), len(plaintext))
	}
}

func TestOpenArtifactRejectsWrongKey(t *testing.T) {
	plaintext := samplePlaintext()
	key, err := ParseKeyMaterial("drill-passphrase-2026-12")
	if err != nil {
		t.Fatalf("parse key material: %v", err)
	}
	var artifact bytes.Buffer
	if _, err := WriteArtifact(&artifact, bytes.NewReader(plaintext), key, "k1-drill-2026-12"); err != nil {
		t.Fatalf("write artifact: %v", err)
	}
	wrong, err := ParseKeyMaterial("another-passphrase-2026-12")
	if err != nil {
		t.Fatalf("parse key material: %v", err)
	}
	reader, err := OpenArtifact(bytes.NewReader(artifact.Bytes()), wrong)
	if err != nil {
		t.Fatalf("open artifact: %v", err)
	}
	if _, err := io.ReadAll(reader); err == nil {
		t.Fatal("a wrong key released the plaintext")
	}
}

func TestOpenArtifactRejectsTamperedAndTruncatedArtifacts(t *testing.T) {
	plaintext := samplePlaintext()
	key, err := ParseKeyMaterial("drill-passphrase-2026-12")
	if err != nil {
		t.Fatalf("parse key material: %v", err)
	}
	var artifact bytes.Buffer
	if _, err := WriteArtifact(&artifact, bytes.NewReader(plaintext), key, "k1-drill-2026-12"); err != nil {
		t.Fatalf("write artifact: %v", err)
	}
	encoded := artifact.Bytes()
	tampered := make([]byte, len(encoded))
	copy(tampered, encoded)
	tampered[len(tampered)/2] ^= 0x40
	reader, err := OpenArtifact(bytes.NewReader(tampered), key)
	if err != nil {
		t.Fatalf("open artifact: %v", err)
	}
	if _, err := io.ReadAll(reader); err == nil {
		t.Fatal("a tampered artifact released the plaintext")
	}
	truncated := encoded[:len(encoded)/2]
	reader, err = OpenArtifact(bytes.NewReader(truncated), key)
	if err != nil {
		t.Fatalf("open artifact: %v", err)
	}
	if _, err := io.ReadAll(reader); err == nil {
		t.Fatal("a truncated artifact released the plaintext")
	}
	if _, err := OpenArtifact(bytes.NewReader([]byte("not an artifact at all")), key); err == nil {
		t.Fatal("a foreign file was accepted as an artifact")
	}
}

func TestWriteArtifactFileAndVerifyChecksum(t *testing.T) {
	directory := t.TempDir()
	path := filepath.Join(directory, "source-20260101T000000Z.tkbk")
	key, err := ParseKeyMaterial("drill-passphrase-2026-12")
	if err != nil {
		t.Fatalf("parse key material: %v", err)
	}
	info, err := WriteArtifactFile(path, bytes.NewReader(samplePlaintext()), key, "k1-drill-2026-12")
	if err != nil {
		t.Fatalf("write artifact file: %v", err)
	}
	if info.SHA256 == "" {
		t.Fatal("the artifact checksum was not recorded")
	}
	recorded, actual, err := VerifyArtifactChecksum(path)
	if err != nil {
		t.Fatalf("verify checksum: %v", err)
	}
	if recorded != actual || recorded != info.SHA256 {
		t.Fatalf("checksum mismatch: recorded=%s actual=%s info=%s", recorded, actual, info.SHA256)
	}
	sidecar, err := os.ReadFile(path + ".sha256")
	if err != nil {
		t.Fatalf("read the checksum file: %v", err)
	}
	if !strings.Contains(string(sidecar), info.SHA256) {
		t.Fatalf("the checksum file does not carry the artifact digest: %q", string(sidecar))
	}
	// A restore must never run against an artifact whose checksum changed.
	handle, err := os.OpenFile(path, os.O_WRONLY, 0o600)
	if err != nil {
		t.Fatalf("open the artifact: %v", err)
	}
	if _, err := handle.WriteAt([]byte{0x00}, 0); err != nil {
		t.Fatalf("tamper with the artifact: %v", err)
	}
	if err := handle.Close(); err != nil {
		t.Fatalf("close the artifact: %v", err)
	}
	if _, _, err := VerifyArtifactChecksum(path); err == nil {
		t.Fatal("a modified artifact passed the checksum verification")
	}
}

func TestParseKeyMaterialForms(t *testing.T) {
	raw := strings.Repeat("ab", keySize)
	material, err := ParseKeyMaterial(raw)
	if err != nil {
		t.Fatalf("parse hex key: %v", err)
	}
	if !material.Raw() || material.Derivation() != "raw-aes-256" {
		t.Fatal("a 64-character hex string was not used as a raw key")
	}
	material, err = ParseKeyMaterial("drill-passphrase")
	if err != nil {
		t.Fatalf("parse passphrase: %v", err)
	}
	if material.Raw() || material.Derivation() != "pbkdf2-hmac-sha256" {
		t.Fatal("a passphrase was not stretched with PBKDF2")
	}
	if _, err := ParseKeyMaterial("   "); err == nil {
		t.Fatal("empty key material was accepted")
	}
}

func TestPBKDF2SHA256MatchesPublishedVectors(t *testing.T) {
	vectors := []struct {
		password   string
		salt       string
		iterations int
		length     int
		expected   string
	}{
		{"passwd", "salt", 1, 64, "55ac046e56e3089fec1691c22544b605f94185216dde0465e68b9d57c20dacbc49ca9cccf179b645991664b39d77ef317c71b845b1e30bd509112041d3a19783"},
		{"password", "salt", 1, 32, "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"},
		{"password", "salt", 4096, 32, "c5e478d59288c841aa530db6845c4c8d962893a001ce4e11a4963873aa98134a"},
	}
	for _, vector := range vectors {
		derived := pbkdf2SHA256([]byte(vector.password), []byte(vector.salt), vector.iterations, vector.length)
		if hex.EncodeToString(derived) != vector.expected {
			t.Fatalf("pbkdf2(%q, %q, %d, %d) = %s, want %s", vector.password, vector.salt, vector.iterations, vector.length, hex.EncodeToString(derived), vector.expected)
		}
	}
}
