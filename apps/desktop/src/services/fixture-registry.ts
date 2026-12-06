/**
 * 离线 fixture 清单占位（fixture_registry）。
 *
 * REQ-T1-03 落地前只登记静态样本标识，不读文件、不连行情服务。
 */

export const OFFLINE_FIXTURE_IDS: readonly string[] = [
  'btc-usdt-5m-sample',
  'eth-usdt-1h-sample',
];

export class FixtureRegistry {
  private ids: string[] = [];

  load(ids: readonly string[]): void {
    this.ids = [...ids];
  }

  list(): readonly string[] {
    return [...this.ids];
  }

  count(): number {
    return this.ids.length;
  }

  clear(): void {
    this.ids = [];
  }
}
