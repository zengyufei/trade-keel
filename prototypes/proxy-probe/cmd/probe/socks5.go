package main

import (
	"context"
	"encoding/binary"
	"fmt"
	"io"
	"net"
)

type socksAuth struct {
	User     string
	Password string
}

// socks5Dial is a minimal RFC 1928 / RFC 1929 client so the probe depends on
// nothing beyond the standard library for SOCKS.
func socks5Dial(ctx context.Context, proxyAddr, network, target string, auth *socksAuth, d *net.Dialer) (net.Conn, error) {
	if network != "tcp" {
		return nil, fmt.Errorf("socks5 supports tcp only, got %q", network)
	}
	c, err := d.DialContext(ctx, "tcp", proxyAddr)
	if err != nil {
		return nil, err
	}
	if _, err := c.Write([]byte{5, 1, 2}); err != nil {
		c.Close()
		return nil, err
	}
	reply := make([]byte, 2)
	if _, err := io.ReadFull(c, reply); err != nil {
		c.Close()
		return nil, err
	}
	if reply[0] != 5 || reply[1] != 2 {
		c.Close()
		return nil, fmt.Errorf("proxy does not accept username/password auth")
	}
	ub, pb := []byte(auth.User), []byte(auth.Password)
	msg := append([]byte{1, byte(len(ub))}, ub...)
	msg = append(msg, byte(len(pb)))
	msg = append(msg, pb...)
	if _, err := c.Write(msg); err != nil {
		c.Close()
		return nil, err
	}
	ar := make([]byte, 2)
	if _, err := io.ReadFull(c, ar); err != nil {
		c.Close()
		return nil, err
	}
	if ar[1] != 0 {
		c.Close()
		return nil, fmt.Errorf("socks5 authentication failed")
	}

	host, portStr, err := net.SplitHostPort(target)
	if err != nil {
		c.Close()
		return nil, err
	}
	port, err := net.LookupPort("tcp", portStr)
	if err != nil {
		c.Close()
		return nil, err
	}
	req := []byte{5, 1, 0}
	if ip := net.ParseIP(host); ip != nil && ip.To4() != nil {
		req = append(req, 1)
		req = append(req, ip.To4()...)
	} else {
		req = append(req, 3, byte(len(host)))
		req = append(req, []byte(host)...)
	}
	req = binary.BigEndian.AppendUint16(req, uint16(port))
	if _, err := c.Write(req); err != nil {
		c.Close()
		return nil, err
	}
	head := make([]byte, 4)
	if _, err := io.ReadFull(c, head); err != nil {
		c.Close()
		return nil, err
	}
	if head[1] != 0 {
		c.Close()
		return nil, fmt.Errorf("socks5 connect failed with code %d", head[1])
	}
	var skip int
	switch head[3] {
	case 1:
		skip = 4
	case 4:
		skip = 16
	case 3:
		l := make([]byte, 1)
		if _, err := io.ReadFull(c, l); err != nil {
			c.Close()
			return nil, err
		}
		skip = int(l[0])
	}
	if _, err := io.CopyN(io.Discard, c, int64(skip+2)); err != nil {
		c.Close()
		return nil, err
	}
	return c, nil
}
