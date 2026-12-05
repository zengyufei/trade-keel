import crypto from 'node:crypto';
import net from 'node:net';

import { ProxyFailure, classifyNetworkError } from './proxy-errors';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

interface LengthBytes {
  lengthBytes: Buffer;
  marker: number;
}

// WebSocket frame payload length encoding (RFC 6455 §5.2): 7-bit inline, then
// 16-bit (<=0xffff) and 64-bit extended forms for larger frames.
function encodeLength(length: number): LengthBytes {
  if (length < 126) return { lengthBytes: Buffer.alloc(0), marker: length };
  if (length <= 0xffff) {
    const b = Buffer.alloc(2);
    b.writeUInt16BE(length, 0);
    return { lengthBytes: b, marker: 126 };
  }
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(length), 0);
  return { lengthBytes: b, marker: 127 };
}

export class WsSession {
  private buffer: Buffer;
  private closed = false;
  private wake: (() => void) | null = null;
  private failure: Error | null = null;
  private fragments: Buffer[] = [];
  private fragmentOpcode = 0;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly idleMs: number;

  private constructor(
    private readonly socket: net.Socket,
    leftover: Buffer,
  ) {
    this.buffer = leftover;
    const envIdle = Number(process.env.SPIKE_WS_IDLE_MS ?? '');
    this.idleMs = Number.isFinite(envIdle) && envIdle > 0 ? envIdle : 60000;
    socket.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.armIdle();
      this.wake?.();
    });
    socket.on('close', () => this.fail());
    socket.on('error', error => this.fail(classifyNetworkError(error, 'websocket')));
    this.armIdle();
  }

  private armIdle(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.closed) return;
      // Only fire when there really were no bytes for the whole idle window.
      this.fail(new ProxyFailure('timeout', `websocket idle: no bytes within ${this.idleMs}ms`));
      try {
        this.socket.destroy();
      } catch {
        // Already gone.
      }
    }, this.idleMs);
    this.idleTimer.unref?.();
  }

  private fail(error?: Error): void {
    this.closed = true;
    if (error) this.failure = error;
    this.wake?.();
  }

  static async upgrade(options: {
    socket: net.Socket;
    host: string;
    port: number;
    path: string;
    timeoutMs: number;
  }): Promise<WsSession> {
    const { socket, host, port, path, timeoutMs } = options;
    const key = crypto.randomBytes(16).toString('base64');
    socket.write(
      [
        `GET ${path || '/'} HTTP/1.1`,
        `Host: ${host}:${port}`,
        'Connection: Upgrade',
        'Upgrade: websocket',
        'Sec-WebSocket-Version: 13',
        `Sec-WebSocket-Key: ${key}`,
        '',
        '',
      ].join('\r\n'),
    );
    const { head, rest } = await readHead(socket, timeoutMs);
    const text = head.toString('latin1');
    const status = Number(text.split(' ')[1]);
    if (status !== 101) throw new ProxyFailure('error', `websocket handshake failed: ${text.split('\r\n')[0]}`);
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    if (!text.toLowerCase().includes(`sec-websocket-accept: ${accept.toLowerCase()}`)) {
      throw new ProxyFailure('error', 'websocket accept header mismatch');
    }
    return new WsSession(socket, rest);
  }

  async send(text: string): Promise<void> {
    const payload = Buffer.from(text, 'utf8');
    const mask = crypto.randomBytes(4);
    const { lengthBytes, marker } = encodeLength(payload.length);
    const header = Buffer.concat([Buffer.from([0x81, 0x80 | marker]), lengthBytes]);
    const masked = Buffer.from(payload.map((byte, index) => byte ^ mask[index % 4]));
    await new Promise<void>((resolve, reject) => {
      this.socket.write(
        Buffer.concat([header, mask, masked]),
        error => (error ? reject(classifyNetworkError(error, 'websocket send')) : resolve()),
      );
    });
  }

  async receive(): Promise<string> {
    for (;;) {
      const frame = await this.nextFrame();
      if (frame.kind === 'text') return frame.text ?? '';
      if (frame.kind === 'close') throw new ProxyFailure('disconnect', 'websocket closed by peer');
      if (frame.kind === 'ping') await this.pong(frame.payload ?? Buffer.alloc(0));
    }
  }

  close(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    try {
      this.socket.destroy();
    } catch {
      // Already gone.
    }
  }

  private async pong(payload: Buffer): Promise<void> {
    // Control frames must be <= 125 bytes (RFC 6455 §5.5); echo what fits.
    const body = payload.length > 125 ? payload.subarray(0, 125) : payload;
    const mask = crypto.randomBytes(4);
    const header = Buffer.from([0x8a, 0x80 | body.length]);
    const masked = Buffer.from(body.map((byte, index) => byte ^ mask[index % 4]));
    this.socket.write(Buffer.concat([header, mask, masked]));
  }

  private async take(count: number, what: string): Promise<Buffer> {
    while (this.buffer.length < count) {
      if (this.closed) throw this.failure ?? new ProxyFailure('disconnect', `websocket closed while waiting for ${what}`);
      await new Promise<void>(resolve => {
        this.wake = resolve;
      });
      this.wake = null;
    }
    const out = this.buffer.subarray(0, count);
    this.buffer = this.buffer.subarray(count);
    return out;
  }

  private async nextFrame(): Promise<{ kind: 'text' | 'close' | 'ping' | 'pong' | 'other'; text?: string; payload?: Buffer }> {
    for (;;) {
      const first = await this.take(2, 'frame header');
      const fin = (first[0] & 0x80) !== 0;
      const opcode = first[0] & 0x0f;
      let length = first[1] & 0x7f;
      if (length === 126) length = (await this.take(2, 'frame length')).readUInt16BE(0);
      else if (length === 127) length = Number((await this.take(8, 'frame length')).readBigUInt64BE(0));
      const mask = (first[1] & 0x80) !== 0 ? await this.take(4, 'frame mask') : null;
      const raw = length > 0 ? await this.take(length, 'frame payload') : Buffer.alloc(0);
      const payload = mask ? Buffer.from(raw.map((byte, index) => byte ^ mask[index % 4])) : raw;
      if (opcode === 0x8) return { kind: 'close', payload };
      if (opcode === 0x9) return { kind: 'ping', payload };
      if (opcode === 0xa) continue;
      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) return opcode === 0x1 ? { kind: 'text', text: payload.toString('utf8') } : { kind: 'other' };
        this.fragmentOpcode = opcode;
        this.fragments = [payload];
        continue;
      }
      if (opcode === 0x0 && this.fragmentOpcode !== 0) {
        this.fragments.push(payload);
        if (fin) {
          const whole = Buffer.concat(this.fragments);
          const text = this.fragmentOpcode === 0x1 ? whole.toString('utf8') : undefined;
          this.fragmentReset();
          return text === undefined ? { kind: 'other' } : { kind: 'text', text };
        }
      }
    }
  }

  private fragmentReset(): void {
    this.fragmentOpcode = 0;
    this.fragments = [];
  }
}

function readHead(socket: net.Socket, timeoutMs: number): Promise<{ head: Buffer; rest: Buffer }> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      cleanup();
      reject(new ProxyFailure('timeout', `websocket handshake timeout after ${timeoutMs}ms`));
    }, timeoutMs);
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return;
      cleanup();
      resolve({ head: buffer.subarray(0, end + 4), rest: buffer.subarray(end + 4) });
    };
    const onClose = (): void => {
      cleanup();
      reject(new ProxyFailure('disconnect', 'websocket closed during handshake'));
    };
    const cleanup = (): void => {
      clearTimeout(timer);
      socket.removeListener('data', onData);
      socket.removeListener('close', onClose);
    };
    socket.on('data', onData);
    socket.on('close', onClose);
  });
}
