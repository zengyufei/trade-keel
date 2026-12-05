import net from 'node:net';

export type ProxyFailureClass = 'auth' | 'disconnect' | 'unreachable' | 'timeout' | 'error';

export class ProxyFailure extends Error {
  constructor(
    readonly failureClass: ProxyFailureClass,
    message: string,
  ) {
    super(message);
    this.name = 'ProxyFailure';
  }
}

export function classifyNetworkError(error: unknown, phase: string): ProxyFailure {
  if (error instanceof ProxyFailure) return error;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : String(error);
  if (code === 'ETIMEDOUT' || /timed? ?out|timeout/i.test(message)) {
    return new ProxyFailure('timeout', `${phase}: timeout`);
  }
  if (code === 'ECONNREFUSED') return new ProxyFailure('unreachable', `${phase}: connection refused`);
  if (code === 'ECONNRESET') return new ProxyFailure('disconnect', `${phase}: connection reset`);
  if (code === 'EPIPE' || code === 'ECONNABORTED') return new ProxyFailure('disconnect', `${phase}: connection closed`);
  if (/socket closed|unexpected eof|closed before/i.test(message)) {
    return new ProxyFailure('disconnect', `${phase}: ${message}`);
  }
  return new ProxyFailure('error', `${phase}: ${message}`);
}

export function isConnectionRefused(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ECONNREFUSED';
}

/** Attach a hard deadline to a socket so hangs surface as class=timeout, not as a stuck probe. */
export function armTimeout(socket: net.Socket, timeoutMs: number, phase: string): () => void {
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    socket.destroy(new ProxyFailure('timeout', `${phase}: no bytes within ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref();
  return () => clearTimeout(timer);
}
