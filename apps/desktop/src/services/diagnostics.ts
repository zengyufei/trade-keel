/**
 * 诊断收集占位（diagnostics_collector）。
 *
 * 只保留已脱敏的短文本，便于后续诊断包复用；不写文件、不含凭证。
 */

import { redact } from '../host/redact';

const MAX_LINES = 200;

export class DiagnosticsCollector {
  private lines: string[] = [];

  record(line: string): void {
    this.lines.push(redact(line));
    if (this.lines.length > MAX_LINES) {
      this.lines.shift();
    }
  }

  count(): number {
    return this.lines.length;
  }

  drain(): string[] {
    const output = [...this.lines];
    this.lines = [];
    return output;
  }

  clear(): void {
    this.lines = [];
  }
}
