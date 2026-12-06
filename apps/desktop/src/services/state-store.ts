/**
 * 本地状态存储占位（state_store）。
 *
 * REQ-T1-05 落地前只提供内存实现：不落盘、不含 schema、不接受任何凭证类键名。
 */

export class LocalStateStore {
  private readonly entries = new Map<string, string>();

  set(key: string, value: string): void {
    this.entries.set(key, value);
  }

  get(key: string): string | undefined {
    return this.entries.get(key);
  }

  size(): number {
    return this.entries.size;
  }

  clear(): void {
    this.entries.clear();
  }
}
