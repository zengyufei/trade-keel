import net from 'node:net';
import tls from 'node:tls';

import { ProxyFailure, armTimeout, classifyNetworkError } from './proxy-errors';

export interface RestResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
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
      if (headers['transfer-encoding'] === 'chunked') return null;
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
