package pgwire

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"errors"
	"fmt"
	"strconv"
	"strings"
)

// scramState carries one SCRAM-SHA-256 exchange.
type scramState struct {
	clientFirstBare string
	clientNonce     string
	serverSignature []byte
}

func newSCRAM(mechanism string) (*scramState, string, error) {
	if mechanism != "SCRAM-SHA-256" {
		return nil, "", fmt.Errorf("postgres: unsupported SASL mechanism %q", mechanism)
	}
	raw := make([]byte, 18)
	if _, err := rand.Read(raw); err != nil {
		return nil, "", fmt.Errorf("postgres: unable to generate SCRAM nonce: %w", err)
	}
	nonce := base64.StdEncoding.EncodeToString(raw)
	state := &scramState{clientFirstBare: "n=,r=" + nonce, clientNonce: nonce}
	return state, "n,," + state.clientFirstBare, nil
}

func (s *scramState) clientFinal(serverFirst, secret string) (string, error) {
	var (
		serverNonce string
		salt        []byte
		iterations  int
	)
	for _, part := range strings.Split(serverFirst, ",") {
		switch {
		case strings.HasPrefix(part, "r="):
			serverNonce = part[2:]
		case strings.HasPrefix(part, "s="):
			decoded, err := base64.StdEncoding.DecodeString(part[2:])
			if err != nil {
				return "", fmt.Errorf("postgres: malformed SCRAM salt: %w", err)
			}
			salt = decoded
		case strings.HasPrefix(part, "i="):
			value, err := strconv.Atoi(part[2:])
			if err != nil {
				return "", fmt.Errorf("postgres: malformed SCRAM iteration count: %w", err)
			}
			iterations = value
		}
	}
	if !strings.HasPrefix(serverNonce, s.clientNonce) {
		return "", errors.New("postgres: SCRAM server nonce does not extend the client nonce")
	}
	if len(salt) == 0 || iterations < 1 {
		return "", errors.New("postgres: malformed SCRAM server-first message")
	}
	finalWithoutProof := "c=biws,r=" + serverNonce
	authMessage := s.clientFirstBare + "," + serverFirst + "," + finalWithoutProof
	proof, serverSignature, err := scramProof(secret, salt, iterations, authMessage)
	if err != nil {
		return "", err
	}
	s.serverSignature = serverSignature
	return finalWithoutProof + ",p=" + base64.StdEncoding.EncodeToString(proof), nil
}

func (s *scramState) verifyServerFinal(serverFinal string) error {
	if !strings.HasPrefix(serverFinal, "v=") {
		return errors.New("postgres: malformed SCRAM server-final message")
	}
	signature, err := base64.StdEncoding.DecodeString(serverFinal[2:])
	if err != nil {
		return fmt.Errorf("postgres: malformed SCRAM server signature: %w", err)
	}
	if !hmac.Equal(signature, s.serverSignature) {
		return errors.New("postgres: SCRAM server signature mismatch")
	}
	return nil
}

// scramProof derives the client proof and the expected server signature for an
// authentication message, as defined by RFC 5802 / RFC 7677.
func scramProof(secret string, salt []byte, iterations int, authMessage string) ([]byte, []byte, error) {
	if iterations < 1 {
		return nil, nil, errors.New("postgres: invalid SCRAM iteration count")
	}
	saltedSecret := pbkdf2SHA256([]byte(secret), salt, iterations, sha256.Size)
	clientKey := hmacSHA256(saltedSecret, []byte("Client Key"))
	storedKey := sha256.Sum256(clientKey)
	clientSignature := hmacSHA256(storedKey[:], []byte(authMessage))
	proof := make([]byte, len(clientKey))
	for index := range clientKey {
		proof[index] = clientKey[index] ^ clientSignature[index]
	}
	serverKey := hmacSHA256(saltedSecret, []byte("Server Key"))
	return proof, hmacSHA256(serverKey, []byte(authMessage)), nil
}

func hmacSHA256(key, message []byte) []byte {
	mac := hmac.New(sha256.New, key)
	mac.Write(message)
	return mac.Sum(nil)
}

// pbkdf2SHA256 is PBKDF2 with HMAC-SHA-256, kept local so the module needs no
// dependency outside the standard library.
func pbkdf2SHA256(secret, salt []byte, iterations, length int) []byte {
	blocks := (length + sha256.Size - 1) / sha256.Size
	derived := make([]byte, 0, blocks*sha256.Size)
	for block := 1; block <= blocks; block++ {
		mac := hmac.New(sha256.New, secret)
		mac.Write(salt)
		var index [4]byte
		binary.BigEndian.PutUint32(index[:], uint32(block))
		mac.Write(index[:])
		current := mac.Sum(nil)
		accumulated := make([]byte, len(current))
		copy(accumulated, current)
		for round := 1; round < iterations; round++ {
			mac.Reset()
			mac.Write(current)
			current = mac.Sum(current[:0])
			for position := range accumulated {
				accumulated[position] ^= current[position]
			}
		}
		derived = append(derived, accumulated...)
	}
	return derived[:length]
}
