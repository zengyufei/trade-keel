import net from 'node:net';
import tls from 'node:tls';

import { ProxyFailure, armTimeout, classifyNetworkError } from './proxy-errors';

export interface RestResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

// Decode an HTTP/1.1 chunked body (RFC 7230 §4.1). Returns done=false until the
// terminating zero-length chunk (and its trailing CRLF) has fully arrived.
function decodeChunked(buf: Buffer): { done: boolean; body?: Buffer } {
  const parts: Buffer[] = [];
  let offset = 0;
  for (;;) {
    const lineEnd = buf.indexOf('\r\n', offset);
    if (lineEnd === -1) return { done: false };
    const sizeText = buf.subarray(offset, lineEnd).toString('latin1').split(';')[0].trim();
    const size = Number.parseInt(sizeText, 16);
    if (Number.isNaN(size)) return { done: false };
    if (size === 0) {
      const trailerEnd = buf.indexOf('\r\n', lineEnd + 2);
      if (trailerEnd === -1) return { done: false };
      return { done: true, body: Buffer.concat(parts) };
    }
    const dataStart = lineEnd + 2;
    const dataEnd = dataStart + size;
    if (buf.length < dataEnd + 2) return { done: false };
    parts.push(buf.subarray(dataStart, dataEnd));
    offset = dataEnd + 2;
  }
}

export function httpGet(
  socket: net.Socket,
  host: string,
  port: number,
  path: string,
  timeoutMs: number,
): Promise<RestResponse> {
  return new Promise((resolve, reject) => {
    let buffer = Buffer.alloc(0);
    const disarm = armTimeout(socket, timeoutMs, 'rest');
    const finish = (fn: () => void): void => {
      disarm();
      socket.removeListener('data', onData);
      socket.removeListener('close', onClosed);
      socket.removeListener('error', onError);
      fn();
    };
    const parse = (): RestResponse | null => {
      const end = buffer.indexOf('\r\n\r\n');
      if (end === -1) return null;
      const head = buffer.subarray(0, end).toString('latin1').split('\r\n');
      const status = Number(head[0].split(' ')[1]);
      const headers: Record<string, string> = {};
      for (const line of head.slice(1)) {
        const at = line.indexOf(':');
        if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
      }
      const body = buffer.subarray(end + 4);
      const length = headers['content-length'];
      if (length !== undefined) {
        if (body.length < Number(length)) return null;
        return { status, headers, body: body.subarray(0, Number(length)).toString('utf8') };
      }
      if (headers['transfer-encoding'] === 'chunked') {
        const decoded = decodeChunked(body);
        if (!decoded.done) return null;
        return { status, headers, body: (decoded.body ?? Buffer.alloc(0)).toString('utf8') };
      }
      return null;
    };
    const onData = (chunk: Buffer): void => {
      buffer = Buffer.concat([buffer, chunk]);
      const response = parse();
      if (response) finish(() => resolve(response));
    };
    const onClosed = (): void => {
      const response = parse();
      finish(() =>
        response ? resolve(response) : reject(new ProxyFailure('disconnect', 'rest connection closed before a response')),
      );
    };
    const onError = (error: Error): void => {
      finish(() => reject(classifyNetworkError(error, 'rest')));
    };
    socket.on('data', onData);
    socket.on('close', onClosed);
    socket.on('error', onError);
    socket.write([`GET ${path} HTTP/1.1`, `Host: ${host}:${port}`, 'Connection: close', '', ''].join('\r\n'));
  });
}

export function isTlsSocket(socket: net.Socket): socket is tls.TLSSocket {
  return typeof (socket as tls.TLSSocket).encrypted === 'boolean' && (socket as tls.TLSSocket).encrypted;
}
