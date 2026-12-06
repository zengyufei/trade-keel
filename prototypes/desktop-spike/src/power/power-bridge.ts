export type PowerEvent = 'suspend' | 'resume';

/** The subset of Electron's powerMonitor the bridge needs, so tests can inject a fake. */
export interface PowerMonitorLike {
  on(event: PowerEvent, listener: () => void): unknown;
  removeListener(event: PowerEvent, listener: () => void): unknown;
}

export interface HostStdinLike {
  write: (chunk: string) => unknown;
  writable?: boolean;
  destroyed?: boolean;
}

export interface PowerHostLike {
  pid?: number;
  exitCode?: number | null;
  killed?: boolean;
  stdin?: HostStdinLike | null;
}

export interface PowerBridgeOptions {
  monitor: PowerMonitorLike;
}

/**
 * Binds powerMonitor suspend/resume to the currently running host process.
 *
 * Listeners are registered by start() and removed by stop(), so at most one
 * group exists at a time. Each start() also bumps a generation and rebinds the
 * target host; an event only writes to the newest, still-running host.
 */
export class HostPowerBridge {
  private readonly monitor: PowerMonitorLike;
  private generation = 0;
  private host: PowerHostLike | null = null;
  private listening = false;
  private readonly onSuspend = (): void => {
    this.deliver('suspend');
  };
  private readonly onResume = (): void => {
    this.deliver('resume');
  };

  constructor(options: PowerBridgeOptions) {
    this.monitor = options.monitor;
  }

  /** Bind a freshly started host. The previous host, if any, stops receiving events. */
  start(host: PowerHostLike): number {
    this.generation += 1;
    this.host = host;
    if (!this.listening) {
      this.monitor.on('suspend', this.onSuspend);
      this.monitor.on('resume', this.onResume);
      this.listening = true;
    }
    return this.generation;
  }

  /** Unbind the host and remove the listeners. Safe to call more than once. */
  stop(): void {
    this.generation += 1;
    this.host = null;
    if (!this.listening) return;
    this.monitor.removeListener('suspend', this.onSuspend);
    this.monitor.removeListener('resume', this.onResume);
    this.listening = false;
  }

  get isListening(): boolean {
    return this.listening;
  }

  get activeGeneration(): number {
    return this.generation;
  }

  private deliver(event: PowerEvent): boolean {
    const host = this.host;
    if (!host) return false;
    // A child that exited (or was killed) must never get another control write.
    if (host.exitCode !== null && host.exitCode !== undefined) return false;
    if (host.killed) return false;
    const stdin = host.stdin;
    if (!stdin || stdin.destroyed || stdin.writable === false) return false;
    try {
      stdin.write(`${event}\n`);
      return true;
    } catch {
      // A broken pipe means the host is gone; the exit handler will unbind it.
      return false;
    }
  }
}
