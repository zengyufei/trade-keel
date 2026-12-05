import { ProxyFailure, classifyNetworkError } from '../proxy/proxy-errors';
import { openTargetStream, parseProxy } from '../proxy/proxy-connect';
import { WsSession } from '../proxy/ws-socket';

const DEFAULT_TIMEOUT_MS = 10000;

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

function toWsError(error: unknown, phase: string): WsConnectError {
  if (error instanceof WsConnectError) return error;
  if (error instanceof ProxyFailure) return new WsConnectError(error.failureClass, error.message);
  const failure = classifyNetworkError(error, phase);
  return new WsConnectError(failure.failureClass, failure.message);
}

export interface WsMessage {
  data: string;
}

/**
 * Minimal RFC6455 client used by the host to prove the proxied path in the spike.
 * It reuses the shared src/proxy stack so http/https CONNECT and socks5 all work,
 * and target TLS is decoupled from the proxy scheme.
 */
export async function connectWsThroughProxy(
  target: ProxyTarget,
  onMessage: (message: WsMessage) => void,
  onError?: (error: Error) => void,
): Promise<{ close: () => void }> {
  let session: WsSession;
  try {
    const proxy = parseProxy(target.proxyUrl);
    const socket = await openTargetStream({
      proxy,
      host: target.host,
      port: target.port,
      targetTls: false,
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
    session = await WsSession.upgrade({
      socket,
      host: target.host,
      port: target.port,
      path: target.path ?? '/',
      timeoutMs: DEFAULT_TIMEOUT_MS,
    });
  } catch (error) {
    throw toWsError(error, 'ws connect');
  }

  let closed = false;
  const pump = async (): Promise<void> => {
    try {
      while (!closed) {
        const text = await session.receive();
        onMessage({ data: text });
      }
    } catch (error) {
      if (!closed && onError) onError(toWsError(error, 'websocket'));
    }
  };
  void pump();

  return {
    close: () => {
      closed = true;
      session.close();
    },
  };
}
