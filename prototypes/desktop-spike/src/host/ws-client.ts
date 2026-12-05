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

  get buffered(): Buffer {
    return this.buffer;
  }

  consume(count: number): void {
    this.buffer = this.buffer.subarray(count);
  }
}

export interface ProxyTarget {
  proxyUrl: string;
  host: string;
  port: number;
  path?: string;
}

function connect(host: string, port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    socket.once('connect', () => resolve(socket));
    socket.once('error', reject);
  });
}

/** Establish a TCP tunnel through an HTTP CONNECT proxy (no third-party proxy code). */
async function openTunnel(proxyUrl: string, host: string, port: number): Promise<net.Socket> {
  const proxy = new URL(proxyUrl);
  if (proxy.protocol !== 'http:') throw new Error('spike proxy must be http://');
  const socket = await connect(proxy.hostname, Number(proxy.port || 80));
  const reader = new SocketReader(socket);
  socket.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`);
  const head = (await reader.takeUntil('\r\n\r\n')).toString('latin1');
  const status = Number(head.split(' ')[1]);
  if (status !== 200) throw new Error(`proxy CONNECT rejected: ${head.split('\r\n')[0]}`);
  if (reader.buffered.length > 0) socket.unshift(reader.buffered);
  return socket;
}

export interface WsMessage {
  data: string;
}

/** Minimal RFC6455 client (text frames only) used to prove the proxy path in the spike. */
export async function connectWsThroughProxy(
  target: ProxyTarget,
  onMessage: (message: WsMessage) => void,
): Promise<{ close: () => void }> {
  const socket = await openTunnel(target.proxyUrl, target.host, target.port);
  const reader = new SocketReader(socket);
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
  if (reader.buffered.length > 0) socket.unshift(reader.buffered);

  let closed = false;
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
        if (opcode === 0x1) onMessage({ data: data.toString('utf8') });
        if (opcode === 0x9) socket.write(maskFrame(0x0a, data));
        if (opcode === 0x8) break;
      }
    } catch {
      // Peer closed; the host treats missing messages as an observable failure.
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
