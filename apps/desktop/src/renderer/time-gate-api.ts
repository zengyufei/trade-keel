/**
 * 时间禁入写通道的**窄化**宿主能力（#188 / REQ-T2-05 · 切片 B）。
 *
 * 纪律（实现契约 §2.1 / §5）：
 * - 切片 A 已合入 main：`window.tradeKeelHost.setTradeTimeGate` 存在。请求 / 返回形状
 *   直接引用切片 A 冻结的跨进程类型，renderer 不再自带重复声明。
 * - 这里仍然做**可选方法判定**：宿主未提供该方法时返回 null，由面板按「不可用」
 *   降级（关闭入口禁用并给说明），不抛未捕获异常、不静默失败。
 * - 不得在 renderer 里发明或复制 IPC 通道字面量；这里只调用已冻结的宿主方法名。
 */

import type { TimeGateSetRequest, TimeGateSetResult } from './time-gate-contract';

/** 宿主提供的写能力（与实现契约 §2.1 冻结的 preload 方法一一对应）。 */
export interface TimeGateWriter {
  setTradeTimeGate(request: TimeGateSetRequest): Promise<TimeGateSetResult>;
}

/**
 * 从宿主对象上解析写能力；宿主未提供该方法时返回 null（调用方按不可用降级）。
 */
export function resolveTimeGateWriter(host: unknown): TimeGateWriter | null {
  if (host === null || typeof host !== 'object') {
    return null;
  }
  const candidate = (host as { setTradeTimeGate?: unknown }).setTradeTimeGate;
  if (typeof candidate !== 'function') {
    return null;
  }
  return host as unknown as TimeGateWriter;
}

/** 操作人：逻辑标识（非凭证、非路径、非环境变量）。 */
export const TIME_GATE_ACTOR = 'desktop_ui';

let requestSequence = 0;

/**
 * 关闭请求的短逻辑 ID（后端按它幂等）：同一次确认只生成一次，重试复用同一个。
 */
export function createTimeGateRequestId(): string {
  requestSequence += 1;
  return `tg-disable-${Date.now().toString(36)}-${requestSequence}`;
}

/**
 * 变更发生时刻：RFC3339 UTC。
 *
 * 这是**请求字段**而不是界面上的第三种时间表达：审计事件需要操作时间，
 * 而契约把 `occurred_at` 列为必填入参，界面不显示、不换算它。
 */
export function createTimeGateOccurredAt(): string {
  return new Date().toISOString();
}
