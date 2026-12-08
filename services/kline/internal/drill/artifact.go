// Package drill implements the K1 backup and restore drill described by
// docs/architecture/production-postgres-compose.md §6 and §7: it takes a
// logical backup of one database, encrypts it before it leaves the database
// host, restores it into an explicitly labelled independent target, and
// reconciles the target against the source before and after the drill.
//
// Every check in this package reports pass or fail. A failed restore or a
// reconciliation mismatch is a failed drill; it is never downgraded to a
// partial pass.
package drill

import (
	"bufio"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path/filepath"
	"strings"
)

const (
	// artifactMagic marks a K1 drill backup artifact.
	artifactMagic = "TKBKD01\n"
	// trailerMagic marks the end of the encrypted chunks.
	trailerMagic = "TKBKT01\n"
	// artifactVersion is the current artifact layout version.
	artifactVersion byte = 1
	// derivationRaw means the key material was already a 32-byte key.
	derivationRaw byte = 1
	// derivationPassphrase means the key material was stretched with PBKDF2.
	derivationPassphrase byte = 2
	// keySize is the AES-256 key length in bytes.
	keySize = 32
	// nonceSize is the GCM nonce length in bytes.
	nonceSize = 12
	// saltSize is the PBKDF2 salt length in bytes.
	saltSize = 16
	// tagSize is the GCM authentication tag length in bytes.
	tagSize = 16
	// chunkPlaintextSize is the plaintext size of one encrypted chunk.
	chunkPlaintextSize = 1 << 20
	// defaultIterations is the PBKDF2 work factor for passphrase key material.
	defaultIterations = 120000
	// maxLabelLength bounds the non-secret key label kept in the header.
	maxLabelLength = 64
)

// KeyMaterial is the encryption key of one artifact. The key never leaves the
// process: the caller reads it from the environment, and it is never written
// into the artifact, into a file, or into a log. Only a non-secret label and
// the derivation parameters travel with the backup.
type KeyMaterial struct {
	raw        []byte
	passphrase []byte
	iterations int
}

// ParseKeyMaterial reads key material from a secret string. A 64-character hex
// string or a base64 string that decodes to 32 bytes is used as the AES-256
// key directly. Anything else is treated as a passphrase and stretched with
// PBKDF2-HMAC-SHA256 using a per-artifact random salt.
func ParseKeyMaterial(secret string) (KeyMaterial, error) {
	trimmed := strings.TrimSpace(secret)
	if trimmed == "" {
		return KeyMaterial{}, errors.New("backup key material is empty")
	}
	if len(trimmed) == 2*keySize {
		if decoded, err := hex.DecodeString(trimmed); err == nil {
			return KeyMaterial{raw: decoded, iterations: defaultIterations}, nil
		}
	}
	for _, encoding := range []*base64.Encoding{base64.StdEncoding, base64.RawStdEncoding} {
		if decoded, err := encoding.DecodeString(trimmed); err == nil && len(decoded) == keySize {
			return KeyMaterial{raw: decoded, iterations: defaultIterations}, nil
		}
	}
	return KeyMaterial{passphrase: []byte(trimmed), iterations: defaultIterations}, nil
}

// Raw reports whether the key material is used as an AES key without
// stretching.
func (k KeyMaterial) Raw() bool { return len(k.raw) == keySize }

// Derivation names the key derivation for the manifest. It never carries key
// material.
func (k KeyMaterial) Derivation() string {
	if k.Raw() {
		return "raw-aes-256"
	}
	return "pbkdf2-hmac-sha256"
}

// artifactHeader is the non-secret header of an encrypted artifact.
type artifactHeader struct {
	Version    byte
	KeyLabel   string
	Derivation byte
	Salt       []byte
	Iterations int
	Nonce      []byte
	ChunkSize  int
}

// ArtifactInfo describes an artifact that was written.
type ArtifactInfo struct {
	Path            string
	Bytes           int64
	SHA256          string
	PlaintextBytes  int64
	PlaintextSHA256 string
	KeyLabel        string
	Derivation      string
}

// WriteArtifact encrypts the plaintext stream into the writer and returns the
// artifact metadata. The plaintext never touches the disk: it is streamed
// through the cipher into the artifact and only its length and digest are
// recorded.
func WriteArtifact(w io.Writer, plaintext io.Reader, material KeyMaterial, label string) (ArtifactInfo, error) {
	if len(label) == 0 || len(label) > maxLabelLength {
		return ArtifactInfo{}, fmt.Errorf("backup key label must be between 1 and %d characters", maxLabelLength)
	}
	header := artifactHeader{
		Version:    artifactVersion,
		KeyLabel:   label,
		Derivation: derivationPassphrase,
		Salt:       make([]byte, saltSize),
		Iterations: material.iterations,
		Nonce:      make([]byte, nonceSize),
		ChunkSize:  chunkPlaintextSize,
	}
	if material.Raw() {
		header.Derivation = derivationRaw
	}
	if _, err := rand.Read(header.Salt); err != nil {
		return ArtifactInfo{}, fmt.Errorf("backup artifact: unable to draw a salt: %w", err)
	}
	if _, err := rand.Read(header.Nonce); err != nil {
		return ArtifactInfo{}, fmt.Errorf("backup artifact: unable to draw a nonce: %w", err)
	}
	key, err := material.derive(header.Salt)
	if err != nil {
		return ArtifactInfo{}, err
	}
	headerBytes, err := encodeHeader(header)
	if err != nil {
		return ArtifactInfo{}, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return ArtifactInfo{}, fmt.Errorf("backup artifact: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return ArtifactInfo{}, fmt.Errorf("backup artifact: %w", err)
	}
	sink := &countingWriter{writer: w}
	if _, err := sink.Write(headerBytes); err != nil {
		return ArtifactInfo{}, fmt.Errorf("backup artifact: unable to write the header: %w", err)
	}
	digest := sha256.New()
	plaintextBytes := int64(0)
	chunks := uint32(0)
	buffer := make([]byte, header.ChunkSize)
	for {
		read, readErr := plaintext.Read(buffer)
		if read > 0 {
			if chunks == ^uint32(0) {
				return ArtifactInfo{}, errors.New("backup artifact: too many chunks")
			}
			plaintextBytes += int64(read)
			digest.Write(buffer[:read])
			nonce := chunkNonce(header.Nonce, chunks)
			length := read + tagSize
			sealed := gcm.Seal(nil, nonce, buffer[:read], chunkAdditionalData(headerBytes, chunks, length))
			lengthField := make([]byte, 4)
			binary.BigEndian.PutUint32(lengthField, uint32(length))
			if _, err := sink.Write(lengthField); err != nil {
				return ArtifactInfo{}, fmt.Errorf("backup artifact: unable to write a chunk length: %w", err)
			}
			if _, err := sink.Write(sealed); err != nil {
				return ArtifactInfo{}, fmt.Errorf("backup artifact: unable to write a chunk: %w", err)
			}
			chunks++
		}
		if errors.Is(readErr, io.EOF) {
			break
		}
		if readErr != nil {
			return ArtifactInfo{}, fmt.Errorf("backup artifact: unable to read the plaintext: %w", readErr)
		}
	}
	trailer := make([]byte, 0, len(trailerMagic)+8+4+sha256.Size)
	trailer = append(trailer, trailerMagic...)
	lengthField := make([]byte, 8)
	binary.BigEndian.PutUint64(lengthField, uint64(plaintextBytes))
	trailer = append(trailer, lengthField...)
	chunkField := make([]byte, 4)
	binary.BigEndian.PutUint32(chunkField, chunks)
	trailer = append(trailer, chunkField...)
	trailer = append(trailer, digest.Sum(nil)...)
	trailer = append(trailer, gcm.Seal(nil, chunkNonce(header.Nonce, chunks), nil, append(append([]byte{}, headerBytes...), trailer...))...)
	if _, err := sink.Write(trailer); err != nil {
		return ArtifactInfo{}, fmt.Errorf("backup artifact: unable to write the trailer: %w", err)
	}
	return ArtifactInfo{
		Bytes:           sink.written,
		PlaintextBytes:  plaintextBytes,
		PlaintextSHA256: hex.EncodeToString(digest.Sum(nil)),
		KeyLabel:        header.KeyLabel,
		Derivation:      material.Derivation(),
	}, nil
}

// ArtifactReader decrypts an artifact and verifies the plaintext digest
// before the last byte is handed out.
type ArtifactReader struct {
	source    *bufio.Reader
	gcm       cipher.AEAD
	header    artifactHeader
	headerRaw []byte
	digest    hash.Hash
	buffer    []byte
	offset    int
	chunks    uint32
	plain     int64
	done      bool
}

// OpenArtifact reads the artifact header and prepares the decryptor. The
// plaintext is only released after the recorded digest matches.
func OpenArtifact(r io.Reader, material KeyMaterial) (*ArtifactReader, error) {
	reader := bufio.NewReaderSize(r, 64*1024)
	header, headerRaw, err := decodeHeader(reader)
	if err != nil {
		return nil, err
	}
	key, err := material.derive(header.Salt)
	if err != nil {
		return nil, err
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, fmt.Errorf("backup artifact: %w", err)
	}
	gcm, err := cipher.NewGCM(block)
	if err != nil {
		return nil, fmt.Errorf("backup artifact: %w", err)
	}
	return &ArtifactReader{
		source:    reader,
		gcm:       gcm,
		header:    header,
		headerRaw: headerRaw,
		digest:    sha256.New(),
	}, nil
}

// Read returns the decrypted plaintext.
func (a *ArtifactReader) Read(p []byte) (int, error) {
	if a.done {
		return 0, io.EOF
	}
	if a.offset >= len(a.buffer) {
		if err := a.nextChunk(); err != nil {
			return 0, err
		}
	}
	n := copy(p, a.buffer[a.offset:])
	a.offset += n
	return n, nil
}

// PlaintextBytes reports how many plaintext bytes were released so far.
func (a *ArtifactReader) PlaintextBytes() int64 { return a.plain }

// nextChunk decrypts the next chunk and stops at the trailer.
func (a *ArtifactReader) nextChunk() error {
	peek, err := a.source.Peek(len(trailerMagic))
	if err == nil && string(peek) == trailerMagic {
		return a.finish()
	}
	lengthField := make([]byte, 4)
	if _, err := io.ReadFull(a.source, lengthField); err != nil {
		return fmt.Errorf("backup artifact: the encrypted stream is truncated: %w", err)
	}
	length := int(binary.BigEndian.Uint32(lengthField))
	if length <= tagSize || length > a.header.ChunkSize+tagSize {
		return fmt.Errorf("backup artifact: the chunk length %d is outside the artifact bounds", length)
	}
	sealed := make([]byte, length)
	if _, err := io.ReadFull(a.source, sealed); err != nil {
		return fmt.Errorf("backup artifact: the encrypted stream is truncated: %w", err)
	}
	nonce := chunkNonce(a.header.Nonce, a.chunks)
	plaintext, err := a.gcm.Open(nil, nonce, sealed, chunkAdditionalData(a.headerRaw, a.chunks, length))
	if err != nil {
		return fmt.Errorf("backup artifact: the chunk does not authenticate: %w", err)
	}
	a.digest.Write(plaintext)
	a.plain += int64(len(plaintext))
	a.buffer = plaintext
	a.offset = 0
	a.chunks++
	return nil
}

// finish reads the trailer and verifies the plaintext digest.
func (a *ArtifactReader) finish() error {
	if _, err := a.source.Discard(len(trailerMagic)); err != nil {
		return fmt.Errorf("backup artifact: unable to read the trailer: %w", err)
	}
	lengthField := make([]byte, 8)
	if _, err := io.ReadFull(a.source, lengthField); err != nil {
		return fmt.Errorf("backup artifact: unable to read the trailer: %w", err)
	}
	expected := int64(binary.BigEndian.Uint64(lengthField))
	chunkField := make([]byte, 4)
	if _, err := io.ReadFull(a.source, chunkField); err != nil {
		return fmt.Errorf("backup artifact: unable to read the trailer: %w", err)
	}
	expectedChunks := binary.BigEndian.Uint32(chunkField)
	digestField := make([]byte, sha256.Size)
	if _, err := io.ReadFull(a.source, digestField); err != nil {
		return fmt.Errorf("backup artifact: unable to read the trailer: %w", err)
	}
	if a.plain != expected {
		return fmt.Errorf("backup artifact: the plaintext is %d bytes but the trailer records %d", a.plain, expected)
	}
	if a.chunks != expectedChunks {
		return fmt.Errorf("backup artifact: the artifact holds %d chunks but the trailer records %d", a.chunks, expectedChunks)
	}
	if !hmac.Equal(a.digest.Sum(nil), digestField) {
		return errors.New("backup artifact: the plaintext digest does not match the recorded digest")
	}
	tag := make([]byte, tagSize)
	if _, err := io.ReadFull(a.source, tag); err != nil {
		return fmt.Errorf("backup artifact: missing trailer authentication: %w", err)
	}
	trailerData := append(append([]byte{}, a.headerRaw...), trailerMagic...)
	trailerData = append(trailerData, lengthField...)
	trailerData = append(trailerData, chunkField...)
	trailerData = append(trailerData, digestField...)
	if _, err := a.gcm.Open(nil, chunkNonce(a.header.Nonce, a.chunks), tag, trailerData); err != nil {
		return errors.New("backup artifact: the trailer does not authenticate")
	}
	if _, err := a.source.ReadByte(); !errors.Is(err, io.EOF) {
		return errors.New("backup artifact: expected end of file after trailer")
	}
	a.done = true
	return io.EOF
}

// derive returns the AES key for the artifact header.
func (k KeyMaterial) derive(salt []byte) ([]byte, error) {
	if k.Raw() {
		return k.raw, nil
	}
	iterations := k.iterations
	if iterations <= 0 {
		iterations = defaultIterations
	}
	derived := pbkdf2SHA256(k.passphrase, salt, iterations, keySize)
	if len(derived) != keySize {
		return nil, errors.New("backup artifact: the derived key has the wrong length")
	}
	return derived, nil
}

// chunkNonce derives the nonce of one chunk from the artifact nonce.
func chunkNonce(base []byte, index uint32) []byte {
	nonce := make([]byte, len(base))
	copy(nonce, base)
	counter := make([]byte, 4)
	binary.BigEndian.PutUint32(counter, index)
	for i := 0; i < 4; i++ {
		nonce[len(nonce)-4+i] ^= counter[i]
	}
	return nonce
}

// chunkAdditionalData binds the header, the chunk index and the chunk length
// to the ciphertext, so a chunk can never be reordered or resized.
func chunkAdditionalData(header []byte, index uint32, length int) []byte {
	data := make([]byte, 0, len(header)+8)
	data = append(data, header...)
	counter := make([]byte, 4)
	binary.BigEndian.PutUint32(counter, index)
	data = append(data, counter...)
	size := make([]byte, 4)
	binary.BigEndian.PutUint32(size, uint32(length))
	return append(data, size...)
}

// encodeHeader serialises the artifact header.
func encodeHeader(header artifactHeader) ([]byte, error) {
	if len(header.KeyLabel) == 0 || len(header.KeyLabel) > maxLabelLength {
		return nil, fmt.Errorf("backup key label must be between 1 and %d characters", maxLabelLength)
	}
	if len(header.Salt) > 255 || len(header.Nonce) != nonceSize {
		return nil, errors.New("backup artifact: the header is malformed")
	}
	encoded := make([]byte, 0, 64+len(header.KeyLabel)+len(header.Salt))
	encoded = append(encoded, artifactMagic...)
	encoded = append(encoded, header.Version)
	encoded = append(encoded, byte(len(header.KeyLabel)))
	encoded = append(encoded, header.KeyLabel...)
	encoded = append(encoded, header.Derivation)
	encoded = append(encoded, byte(len(header.Salt)))
	encoded = append(encoded, header.Salt...)
	iterations := make([]byte, 4)
	binary.BigEndian.PutUint32(iterations, uint32(header.Iterations))
	encoded = append(encoded, iterations...)
	encoded = append(encoded, header.Nonce...)
	chunkSize := make([]byte, 4)
	binary.BigEndian.PutUint32(chunkSize, uint32(header.ChunkSize))
	encoded = append(encoded, chunkSize...)
	return encoded, nil
}

// decodeHeader reads the artifact header from the stream.
func decodeHeader(reader *bufio.Reader) (artifactHeader, []byte, error) {
	prefix := make([]byte, len(artifactMagic)+2)
	if _, err := io.ReadFull(reader, prefix); err != nil {
		return artifactHeader{}, nil, fmt.Errorf("backup artifact: unable to read the header: %w", err)
	}
	if string(prefix[:len(artifactMagic)]) != artifactMagic {
		return artifactHeader{}, nil, errors.New("backup artifact: the file is not a K1 drill backup artifact")
	}
	header := artifactHeader{Version: prefix[len(artifactMagic)]}
	if header.Version != artifactVersion {
		return artifactHeader{}, nil, fmt.Errorf("backup artifact: unsupported artifact version %d", header.Version)
	}
	labelLength := int(prefix[len(artifactMagic)+1])
	label := make([]byte, labelLength)
	if _, err := io.ReadFull(reader, label); err != nil {
		return artifactHeader{}, nil, fmt.Errorf("backup artifact: unable to read the header: %w", err)
	}
	header.KeyLabel = string(label)
	tail := make([]byte, 2)
	if _, err := io.ReadFull(reader, tail); err != nil {
		return artifactHeader{}, nil, fmt.Errorf("backup artifact: unable to read the header: %w", err)
	}
	header.Derivation = tail[0]
	saltLength := int(tail[1])
	salt := make([]byte, saltLength)
	if _, err := io.ReadFull(reader, salt); err != nil {
		return artifactHeader{}, nil, fmt.Errorf("backup artifact: unable to read the header: %w", err)
	}
	header.Salt = salt
	fixed := make([]byte, 4+nonceSize+4)
	if _, err := io.ReadFull(reader, fixed); err != nil {
		return artifactHeader{}, nil, fmt.Errorf("backup artifact: unable to read the header: %w", err)
	}
	header.Iterations = int(binary.BigEndian.Uint32(fixed[:4]))
	header.Nonce = fixed[4 : 4+nonceSize]
	header.ChunkSize = int(binary.BigEndian.Uint32(fixed[4+nonceSize:]))
	if header.ChunkSize != chunkPlaintextSize || saltLength != saltSize || labelLength == 0 || labelLength > maxLabelLength {
		return artifactHeader{}, nil, errors.New("backup artifact: the header records an invalid chunk size")
	}
	raw := make([]byte, 0, len(prefix)+labelLength+2+saltLength+len(fixed))
	raw = append(raw, prefix...)
	raw = append(raw, label...)
	raw = append(raw, tail...)
	raw = append(raw, salt...)
	raw = append(raw, fixed...)
	return header, raw, nil
}

// pbkdf2SHA256 derives a key with PBKDF2-HMAC-SHA256. The standard library
// has no PBKDF2 before Go 1.24 and this module targets Go 1.23, so the
// function is implemented here with the standard library only.
func pbkdf2SHA256(password, salt []byte, iterations, keyLength int) []byte {
	prf := hmac.New(sha256.New, password)
	hashLength := prf.Size()
	blocks := (keyLength + hashLength - 1) / hashLength
	output := make([]byte, 0, blocks*hashLength)
	counter := make([]byte, 4)
	previous := make([]byte, hashLength)
	current := make([]byte, hashLength)
	for block := 1; block <= blocks; block++ {
		prf.Reset()
		prf.Write(salt)
		binary.BigEndian.PutUint32(counter, uint32(block))
		prf.Write(counter)
		previous = prf.Sum(previous[:0])
		copy(current, previous)
		for iteration := 2; iteration <= iterations; iteration++ {
			prf.Reset()
			prf.Write(previous)
			previous = prf.Sum(previous[:0])
			for i := range current {
				current[i] ^= previous[i]
			}
		}
		output = append(output, current...)
	}
	return output[:keyLength]
}

// WriteArtifactFile writes the encrypted artifact to a file and records its
// checksum in a sidecar file next to it. The sidecar uses the sha256sum
// format, so an operator can re-check the artifact with sha256sum -c.
func WriteArtifactFile(path string, plaintext io.Reader, material KeyMaterial, label string) (ArtifactInfo, error) {
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return ArtifactInfo{}, fmt.Errorf("backup artifact: unable to create %s: %w", filepath.Base(path), err)
	}
	info, err := WriteArtifact(file, plaintext, material, label)
	closeErr := file.Close()
	if err != nil {
		_ = os.Remove(path)
		return ArtifactInfo{}, err
	}
	if closeErr != nil {
		_ = os.Remove(path)
		return ArtifactInfo{}, fmt.Errorf("backup artifact: unable to close the artifact: %w", closeErr)
	}
	checksum, err := FileChecksum(path)
	if err != nil {
		return ArtifactInfo{}, err
	}
	info.Path = path
	info.SHA256 = checksum
	sidecar := path + ".sha256"
	entry := fmt.Sprintf("%s  %s\n", checksum, filepath.Base(path))
	if err := os.WriteFile(sidecar, []byte(entry), 0o600); err != nil {
		return ArtifactInfo{}, fmt.Errorf("backup artifact: unable to write the checksum file: %w", err)
	}
	return info, nil
}

// FileChecksum returns the lowercase SHA-256 hex digest of a file.
func FileChecksum(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", fmt.Errorf("backup artifact: unable to read %s: %w", filepath.Base(path), err)
	}
	defer file.Close()
	digest := sha256.New()
	if _, err := io.Copy(digest, file); err != nil {
		return "", fmt.Errorf("backup artifact: unable to read %s: %w", filepath.Base(path), err)
	}
	return hex.EncodeToString(digest.Sum(nil)), nil
}

// VerifyArtifactChecksum re-reads the artifact and compares its digest with
// the recorded sidecar. A restore must run this check first.
func VerifyArtifactChecksum(path string) (string, string, error) {
	recorded, err := ReadChecksumFile(path + ".sha256")
	if err != nil {
		return "", "", err
	}
	actual, err := FileChecksum(path)
	if err != nil {
		return "", "", err
	}
	if recorded != actual {
		return recorded, actual, fmt.Errorf("backup artifact: the checksum does not match: recorded %s, actual %s", recorded, actual)
	}
	return recorded, actual, nil
}

// ReadChecksumFile reads the digest recorded in a checksum sidecar.
func ReadChecksumFile(path string) (string, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return "", fmt.Errorf("backup artifact: unable to read the checksum file: %w", err)
	}
	fields := strings.Fields(string(data))
	if len(fields) == 0 {
		return "", errors.New("backup artifact: the checksum file is empty")
	}
	checksum := strings.ToLower(fields[0])
	if len(checksum) != 2*sha256.Size {
		return "", errors.New("backup artifact: the checksum file does not hold a SHA-256 digest")
	}
	if _, err := hex.DecodeString(checksum); err != nil {
		return "", errors.New("backup artifact: the checksum file does not hold a SHA-256 digest")
	}
	return checksum, nil
}
