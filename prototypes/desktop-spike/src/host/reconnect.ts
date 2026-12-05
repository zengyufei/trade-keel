import { redact } from './logic';

export interface WsMessage {
  data: string;
}

export interface Connection {
  close: () => void;
}

export interface ConnectHandlers {
  onMessage: (message: WsMessage) => void;
  onError: (error: Error) => void;
}

export type Connector = (handlers: ConnectHandlers) => Promise<Connection>;

export interface ReconnectOptions {
  connect: Connector;
  onMessage: (message: WsMessage) => void;
  log: (event: string, detail?: Record<string, unknown>) => void;
  backoffMs?: number[];
  /** Injected for tests; defaults to a live setTimeout that keeps the host alive. */
  schedule?: (fn: () => void, delayMs: number) => unknown;
  cancel?: (handle: unknown) => void;
}

const DEFAULT_BACKOFF_MS = [500, 1000, 2000, 5000, 10000];

/**
 * Keeps a single WebSocket alive through a bounded backoff and can force an
 * immediate reconnect (sleep/wake resume). Every connection attempt gets a
 * generation number so callbacks from a closed socket are ignored.
 */
export class ReconnectController {
  private readonly backoff: number[];
  private readonly schedule: (fn: () => void, delayMs: number) => unknown;
  private readonly cancel: (handle: unknown) => void;
  private generation = 0;
  private connection: Connection | null = null;
  private timer: unknown = null;
  private attempt = 0;
  private everConnected = false;
  private stopped = false;

  constructor(private readonly options: ReconnectOptions) {
    this.backoff = options.backoffMs && options.backoffMs.length > 0 ? options.backoffMs : DEFAULT_BACKOFF_MS;
    this.schedule = options.schedule ?? ((fn, delayMs) => setTimeout(fn, delayMs));
    this.cancel = options.cancel ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>));
  }

  start(): void {
    if (this.stopped) return;
    this.connectOnce();
  }

  /** Drop the current socket and reconnect at once, bypassing the backoff (resume path). */
  reconnectNow(): void {
    if (this.stopped) return;
    this.generation += 1;
    if (this.timer !== null) {
      this.cancel(this.timer);
      this.timer = null;
    }
    this.attempt = 0;
    const current = this.connection;
    this.connection = null;
    try {
      current?.close();
    } catch {
      // The old socket is being replaced; a close error changes nothing.
    }
    this.connectOnce();
  }

  stop(): void {
    this.stopped = true;
    this.generation += 1;
    if (this.timer !== null) {
      this.cancel(this.timer);
      this.timer = null;
    }
    const current = this.connection;
    this.connection = null;
    try {
      current?.close();
    } catch {
      // Shutting down anyway.
    }
  }

  private connectOnce(): void {
    if (this.stopped) return;
    const generation = ++this.generation;
    this.options
      .connect({
        onMessage: message => {
          if (generation === this.generation && !this.stopped) this.options.onMessage(message);
        },
        onError: error => this.handleError(generation, error),
      })
      .then(
        connection => {
          if (generation !== this.generation || this.stopped) {
            try {
              connection.close();
            } catch {
              // Stale connection, nothing to recover.
            }
            return;
          }
          this.connection = connection;
          this.attempt = 0;
          this.options.log(this.everConnected ? 'ws-reconnected' : 'ws-connected');
          this.everConnected = true;
        },
        error => this.handleError(generation, error),
      );
  }

  private handleError(generation: number, error: unknown): void {
    if (generation !== this.generation || this.stopped) return;
    this.generation += 1;
    const current = this.connection;
    this.connection = null;
    try {
      current?.close();
    } catch {
      // The socket is already failing; the reconnect path continues regardless.
    }
    this.scheduleReconnect(error);
  }

  private scheduleReconnect(error: unknown): void {
    const delayMs = this.backoff[Math.min(this.attempt, this.backoff.length - 1)];
    const attempt = this.attempt + 1;
    this.attempt = attempt;
    this.options.log('ws-disconnected', {
      attempt,
      delayMs,
      error: redact(error instanceof Error ? error.message : String(error)),
      ...(error && typeof (error as { failureClass?: string }).failureClass === 'string'
        ? { class: (error as { failureClass: string }).failureClass }
        : {}),
    });
    this.timer = this.schedule(() => {
      this.timer = null;
      this.connectOnce();
    }, delayMs);
  }
}
