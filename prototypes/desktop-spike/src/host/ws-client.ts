import crypto from 'node:crypto';
import net from 'node:net';
import { URL } from 'node:url';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

class SocketReader {
  private buffer = Buffer.alloc(0);
  private waiting: (() => void) | null = null;
  private closed = false;

  constructor(private readonly socket: net.Socket) {
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.waiting?.();
    });
    socket.on('close', () => {
      this.closed = true;
      this.waiting?.();
    });
    socket.on('error', () => {
      this.closed = true;
      this.waiting?.();
    });
  }

  async until(predicate: () => boolean, what: string): Promise<void> {
    while (!predicate()) {
      if (this.closed) throw new Error(`socket closed while waiting for ${what}`);
      await new Promise<void>(resolve => {
        this.waiting = resolve;
        setTimeout(resolve, 5000);
      });
      this.waiting = null;
    }
  }

  async take(count: number): Promise<Buffer> {
    await this.until(() => this.buffer.length >= count, `${count} bytes`);
    const out = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  async takeUntil(marker: string): Promise<Buffer> {
    await this.until(() => this.buffer.includes(marker), marker);
    const index = this.buffer.indexOf(marker);
    const out = this.buffer.subarray(0, index + marker.length);
    this.buffer = this.buffer.subarray(index + marker.length);
    return out;
  }
}

export interface ProxyTarget {
  proxyUrl: string;
  host: string;
  port: number;
  path?: string;
}

export type WsConnectFailure = 'auth' | 'disconnect' | 'unreachable' | 'timeout' | 'error';

export class WsConnectError extends Error {
  constructor(
    readonly failureClass: WsConnectFailure,
    message: string,
  ) {
    super(message);
    this.name = 'WsConnectError';
  }
}

function classify(error: unknown, phase: string): WsConnectError {
  if (error instanceof WsConnectError) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'ETIMEDOUT' || /timeout/i.test(message)) return new WsConnectError('timeout', `${phase}: timeout`);
  if (code === 'ECONNREFUSED') return new WsConnectError('unreachable', `${phase}: connection refused`);
  if (code === 'ECONNRESET' || code === 'EPIPE') return new WsConnectError('disconnect', `${phase}: connection closed`);
  return new WsConnectError('error', `${phase}: ${message}`);
}

function connect(host: string, port: number, timeoutMs = 10000): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new WsConnectError('timeout', `proxy connect: no connection within ${timeoutMs}ms`));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });
    socket.once('error', error => {
      clearTimeout(timer);
      reject(classify(error, 'proxy connect'));
    });
  });
}

/**
 * Establish a TCP tunnel through an HTTP CONNECT proxy (no third-party proxy code).
 * Returns the single reader that owns the socket: any bytes that arrive together with
 * the CONNECT response stay in that reader's buffer, so the caller must keep using it
 * instead of attaching another 'data' consumer.
 */
async function openTunnel(
  proxyUrl: string,
  host: string,
  port: number,
): Promise<{ socket: net.Socket; reader: SocketReader }> {
  const proxy = new URL(proxyUrl);
  if (proxy.protocol !== 'http:') throw new Error('spike proxy must be http://');
  const socket = await connect(proxy.hostname, Number(proxy.port || 80));
  const reader = new SocketReader(socket);
  socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
  const head = (await reader.takeUntil('\r\n\r\n')).toString('latin1');
  const status = Number(head.split(' ')[1]);
  if (status === 407) throw new WsConnectError('auth', 'proxy CONNECT rejected credentials (407)');
  if (status !== 200) throw new WsConnectError('error', `proxy CONNECT rejected: ${head.split('\r\n')[0]}`);
  return { socket, reader };
}

export interface WsMessage {
  data: string;
}

/** Minimal RFC6455 client (text frames only) used to prove the proxy path in the spike. */
export async function connectWsThroughProxy(
  target: ProxyTarget,
  onMessage: (message: WsMessage) => void,
  onError?: (error: Error) => void,
): Promise<{ close: () => void }> {
  const { socket, reader } = await openTunnel(target.proxyUrl, target.host, target.port);
  const key = crypto.randomBytes(16).toString('base64');
  socket.write(
    [
      `GET ${target.path || '/'} HTTP/1.1`,
      `Host: ${target.host}:${target.port}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      `Sec-WebSocket-Key: ${key}`,
      '',
      '',
    ].join('\r\n'),
  );
  const head = (await reader.takeUntil('\r\n\r\n')).toString('latin1');
  if (!head.startsWith('HTTP/1.1 101')) throw new Error(`websocket handshake failed: ${head.split('\r\n')[0]}`);
  const accept = crypto
    .createHash('sha1')
    .update(key + GUID)
    .digest('base64');
  if (!head.toLowerCase().includes(`sec-websocket-accept: ${accept.toLowerCase()}`)) {
    throw new Error('websocket accept header mismatch');
  }

  let closed = false;
  let fragmentOpcode = 0;
  let fragments: Buffer[] = [];
  const maskFrame = (opcode: number, payload: Buffer): Buffer => {
    const mask = crypto.randomBytes(4);
    const header = payload.length < 126
      ? Buffer.from([0x80 | opcode, 0x80 | payload.length])
      : Buffer.from([0x80 | opcode, 0x80 | 126, payload.length >> 8, payload.length & 0xff]);
    const masked = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
    return Buffer.concat([header, mask, masked]);
  };

  const pump = async (): Promise<void> => {
    try {
      while (!closed) {
        const first = await reader.take(2);
        const fin = (first[0] & 0x80) !== 0;
        let length = first[1] & 0x7f;
        if (length === 126) {
          const extra = await reader.take(2);
          length = extra.readUInt16BE(0);
        } else if (length === 127) {
          const extra = await reader.take(8);
          length = Number(extra.readBigUInt64BE(0));
        }
        const opcode = first[0] & 0x0f;
        const masked = (first[1] & 0x80) !== 0;
        let mask: Buffer | null = null;
        if (masked) mask = await reader.take(4);
        const payload = length > 0 ? await reader.take(length) : Buffer.alloc(0);
        const data = mask
          ? Buffer.from(payload.map((byte, index) => byte ^ mask![index % 4]))
          : payload;
        if (opcode === 0x1 || opcode === 0x2) {
          if (!fin) {
            fragmentOpcode = opcode;
            fragments = [data];
          } else if (opcode === 0x1) {
            onMessage({ data: data.toString('utf8') });
          }
        } else if (opcode === 0x0 && fragmentOpcode !== 0) {
          fragments.push(data);
          if (fin) {
            const whole = Buffer.concat(fragments);
            if (fragmentOpcode === 0x1) onMessage({ data: whole.toString('utf8') });
            fragmentOpcode = 0;
            fragments = [];
          }
        }
        if (opcode === 0x9) socket.write(maskFrame(0x0a, data));
        if (opcode === 0x8) {
          socket.destroy();
          break;
        }
      }
    } catch (error) {
      // Report so reconnect failures (AC-5) are distinguishable; a local close() is expected.
      if (!closed) onError?.(error instanceof Error ? error : new Error(String(error)));
    }
  };
  void pump();

  return {
    close: () => {
      if (closed) return;
      closed = true;
      try {
        socket.write(maskFrame(0x08, Buffer.alloc(0)));
      } catch {
        // ignore
      }
      socket.destroy();
    },
  };
}
