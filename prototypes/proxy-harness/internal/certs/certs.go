// Package certs creates a throwaway test CA plus leaf certificates for the
// proxy harness. Private keys are written only under the caller-provided
// directory (a git-ignored raw evidence dir or the system temp dir).
package certs

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"fmt"
	"math/big"
	"net"
	"os"
	"path/filepath"
	"time"
)

// Bundle is the on-disk result of Generate.
type Bundle struct {
	CADir    string
	CACert   string
	CAKey    string
	LeafCert string
	LeafKey  string
}

// Generate writes ca.pem, ca-key.pem, leaf.pem and leaf-key.pem under dir.
// The leaf covers the loopback aliases used by the harness.
func Generate(dir string) (*Bundle, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	now := time.Now().Add(-time.Hour)
	caTmpl := &x509.Certificate{
		SerialNumber:          big.NewInt(1),
		Subject:               pkix.Name{CommonName: "proxy-harness-test-ca"},
		NotBefore:             now,
		NotAfter:              now.Add(24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, &caKey.PublicKey, caKey)
	if err != nil {
		return nil, err
	}
	caCert, err := x509.ParseCertificate(caDER)
	if err != nil {
		return nil, err
	}

	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, err
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject:      pkix.Name{CommonName: "proxy-harness-leaf"},
		NotBefore:    now,
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature | x509.KeyUsageKeyEncipherment,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		DNSNames:     []string{"localhost"},
		IPAddresses:  []net.IP{net.ParseIP("127.0.0.1"), net.ParseIP("127.0.0.2"), net.ParseIP("127.0.0.3")},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, caCert, &leafKey.PublicKey, caKey)
	if err != nil {
		return nil, err
	}

	b := &Bundle{
		CADir:    dir,
		CACert:   filepath.Join(dir, "ca.pem"),
		CAKey:    filepath.Join(dir, "ca-key.pem"),
		LeafCert: filepath.Join(dir, "leaf.pem"),
		LeafKey:  filepath.Join(dir, "leaf-key.pem"),
	}
	if err := writePEM(b.CACert, "CERTIFICATE", caDER); err != nil {
		return nil, err
	}
	if err := writeKey(b.CAKey, caKey); err != nil {
		return nil, err
	}
	if err := writePEM(b.LeafCert, "CERTIFICATE", leafDER); err != nil {
		return nil, err
	}
	if err := writeKey(b.LeafKey, leafKey); err != nil {
		return nil, err
	}
	return b, nil
}

func writePEM(path, blockType string, der []byte) error {
	return os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: blockType, Bytes: der}), 0o600)
}

func writeKey(path string, key *ecdsa.PrivateKey) error {
	der, err := x509.MarshalECPrivateKey(key)
	if err != nil {
		return err
	}
	return writePEM(path, "EC PRIVATE KEY", der)
}

// TLSConfigFiles exists so callers never need to know the file names.
func (b *Bundle) TLSConfigFiles() (certFile, keyFile string) {
	return b.LeafCert, b.LeafKey
}

// String keeps log output free of absolute key paths.
func (b *Bundle) String() string { return fmt.Sprintf("certs(dir=%s)", filepath.Base(b.CADir)) }
