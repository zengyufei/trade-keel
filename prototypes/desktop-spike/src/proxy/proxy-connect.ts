import fs from 'node:fs';
import net from 'node:net';
import tls from 'node:tls';
import { URL } from 'node:url';

import { ProxyFailure, armTimeout, classifyNetworkError } from './proxy-errors';

export interface ProxyCredentials {
  username: string;
  password: string;
}

export interface ProxyConfig {
  kind: 'http' | 'https' | 'socks5';
  host: string;
  port: number;
  credentials?: ProxyCredentials;
  ca?: string;
}

export function parseProxy(url: string, credentials?: ProxyCredentials): ProxyConfig {
  const parsed = new URL(url);
  const kind = parsed.protocol.replace(':', '');
  if (kind !== 'http' && kind !== 'https' && kind !== 'socks5') {
    throw new ProxyFailure('error', `unsupported proxy scheme: ${parsed.protocol}`);
  }
  const fromUrl = parsed.username
    ? { username: decodeURIComponent(parsed.username), password: decodeURIComponent(parsed.password) }
    : undefined;
  return {
    kind,
    host: parsed.hostname,
    port: Number(parsed.port || (kind === 'https' ? 443 : kind === 'socks5' ? 1080 : 80)),
    credentials: fromUrl ?? credentials,
    ca: process.env.NODE_EXTRA_CA_CERTS,
  };
}

interface Reader {
  take: (predicate: (buffer: Buffer) => number, what: string) => Promise<Buffer>;
  buffered: () => Buffer;
  detach: () => Buffer;
}

/** Single consumer for a socket: buffered reads with one overall deadline. */
function readerFor(socket: net.Socket, timeoutMs: number, phase: string): Reader {
  let buffer = Buffer.alloc(0);
  let wake: (() => void) | null = null;
  let closed = false;
  let failure: Error | null = null;
  let detached = false;
  const disarm = armTimeout(socket, timeoutMs, phase);
  const onData = (chunk: Buffer): void => {
    buffer = Buffer.concat([buffer, chunk]);
    wake?.();
  };
  // Keep the underlying error (e.g. armTimeout's ProxyFailure('timeout'), an RST
  // or ECONNREFUSED) instead of collapsing everything into "socket closed".
  const onEnd = (error?: Error): void => {
    if (error) failure = classifyNetworkError(error, phase);
    closed = true;
    wake?.();
  };
  const onClose = (): void => onEnd();
  const onError = (error: Error): void => onEnd(error);
  socket.on('data', onData);
  socket.on('close', onClose);
  socket.on('error', onError);
  return {
    async take(predicate, what) {
      for (;;) {
        const at = predicate(buffer);
        if (at >= 0) {
          const out = buffer.subarray(0, at);
          buffer = buffer.subarray(at);
          return out;
        }
        if (closed) throw failure ?? new ProxyFailure('disconnect', `${phase}: socket closed while waiting for ${what}`);
        await new Promise<void>(resolve => {
          wake = resolve;
        });
        wake = null;
      }
    },
    buffered: () => buffer,
    detach: () => {
      if (detached) return Buffer.alloc(0);
      detached = true;
      disarm();
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
      socket.removeListener('error', onError);
      return buffer;
    },
  };
}

function connectSocket(host: string, port: number, timeoutMs: number, phase: string): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new ProxyFailure('timeout', `${phase}: connect timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', error => {
      clearTimeout(timer);
      reject(classifyNetworkError(error, phase));
    });
  });
}

function secure(socket: net.Socket, host: string, ca: string | undefined, timeoutMs: number, phase: string): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const options: tls.ConnectionOptions = { socket, host, servername: net.isIP(host) ? undefined : host };
    if (ca) options.ca = fs.readFileSync(ca);
    const secureSocket = tls.connect(options);
    const timer = setTimeout(() => {
      secureSocket.destroy();
      reject(new ProxyFailure('timeout', `${phase}: TLS handshake timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    secureSocket.once('secureConnect', () => {
      clearTimeout(timer);
      resolve(secureSocket);
    });
    secureSocket.once('error', error => {
      clearTimeout(timer);
      reject(classifyNetworkError(error, phase));
    });
  });
}

function basicAuth(credentials: ProxyCredentials): string {
  return Buffer.from(`${credentials.username}:${credentials.password}`, 'utf8').toString('base64');
}

async function httpConnect(
  socket: net.Socket,
  host: string,
  port: number,
  credentials: ProxyCredentials | undefined,
  timeoutMs: number,
  scheme: string,
): Promise<void> {
  const lines = [`CONNECT ${host}:${port} HTTP/1.1`, `Host: ${host}:${port}`];
  if (credentials) lines.push(`Proxy-Authorization: Basic ${basicAuth(credentials)}`);
  socket.write(`${lines.join('\r\n')}\r\n\r\n`);
  const reader = readerFor(socket, timeoutMs, `${scheme} CONNECT`);
  let leftover: Buffer = Buffer.alloc(0);
  try {
    const head = (await reader.take(b => (b.includes('\r\n\r\n') ? b.indexOf('\r\n\r\n') + 4 : -1), 'CONNECT response')).toString('latin1');
    const status = Number(head.split(' ')[1]);
    leftover = reader.detach();
    if (status === 407) throw new ProxyFailure('auth', `${scheme} proxy rejected credentials (407)`);
    if (status !== 200) throw new ProxyFailure('error', `${scheme} proxy CONNECT failed with status ${status}`);
  } finally {
    reader.detach();
  }
  // Bytes that arrived alongside the CONNECT response belong to the next phase
  // (websocket handshake or REST request); hand them back to that reader.
  if (leftover.length > 0) socket.unshift(leftover);
}

async function socks5Connect(
  socket: net.Socket,
  host: string,
  port: number,
  credentials: ProxyCredentials | undefined,
  timeoutMs: number,
): Promise<void> {
  const reader = readerFor(socket, timeoutMs, 'socks5 handshake');
  let leftover: Buffer = Buffer.alloc(0);
  try {
    // Offer username/password (0x02) and no-auth (0x00); handle whichever the server selects.
    socket.write(Buffer.from([5, 2, 2, 0]));
    const greeting = await reader.take(b => (b.length >= 2 ? 2 : -1), 'socks5 greeting');
    if (greeting[0] !== 5) throw new ProxyFailure('error', `socks5 unexpected version ${greeting[0]}`);
    const method = greeting[1];
    if (method === 0xff) throw new ProxyFailure('auth', 'socks5 proxy offered no acceptable auth method');
    if (method === 2) {
      const username = Buffer.from(credentials?.username ?? '', 'utf8');
      const password = Buffer.from(credentials?.password ?? '', 'utf8');
      socket.write(Buffer.concat([Buffer.from([1, username.length]), username, Buffer.from([password.length]), password]));
      const auth = await reader.take(b => (b.length >= 2 ? 2 : -1), 'socks5 auth reply');
      if (auth[1] !== 0) throw new ProxyFailure('auth', 'socks5 authentication failed');
    } else if (method !== 0) {
      throw new ProxyFailure('error', `socks5 unexpected auth method ${method}`);
    }

    const address = Buffer.from(host, 'utf8');
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, address.length]), address, Buffer.from([port >> 8, port & 0xff])]));
    const reply = await reader.take(b => (b.length >= 10 ? 10 : -1), 'socks5 connect reply');
    leftover = reader.detach();
    if (reply[1] !== 0) {
      const why = reply[1] === 4 ? 'target unreachable' : `status ${reply[1]}`;
      throw new ProxyFailure('unreachable', `socks5 connect failed: ${why}`);
    }
  } finally {
    reader.detach();
  }
  if (leftover.length > 0) socket.unshift(leftover);
}

/**
 * Open a TCP (or TLS) byte stream to the target. The proxy scheme and the
 * target TLS setting are independent: http/https proxies use CONNECT for both
 * plain and TLS targets, socks5 tunnels both ws and wss.
 */
export async function openTargetStream(options: {
  proxy: ProxyConfig;
  host: string;
  port: number;
  targetTls: boolean;
  timeoutMs: number;
}): Promise<net.Socket> {
  const { proxy, host, port, targetTls, timeoutMs } = options;
  let socket = await connectSocket(proxy.host, proxy.port, timeoutMs, `${proxy.kind} proxy connect`);
  if (proxy.kind === 'https') {
    socket = await secure(socket, proxy.host, proxy.ca, timeoutMs, 'https proxy TLS');
  }
  if (proxy.kind === 'socks5') {
    await socks5Connect(socket, host, port, proxy.credentials, timeoutMs);
  } else {
    await httpConnect(socket, host, port, proxy.credentials, timeoutMs, proxy.kind);
  }
  if (targetTls) {
    socket = await secure(socket, host, proxy.ca, timeoutMs, 'target TLS');
  }
  return socket;
}
