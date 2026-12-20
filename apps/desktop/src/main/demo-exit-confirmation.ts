/**
 * 虚拟盘（demo）风险退出的原生二次确认适配器（#63 / REQ-T6-05）。
 *
 * 契约要点：
 *
 * - 退出时若存在撤单状态未知的挂单，必须二次确认：用户明确选择退出才放行，
 *   其余一切情况（取消、Esc、关闭对话框、弹窗失败）都留在应用内。
 * - 本模块只负责「显示固定警告 → 回答 stay/force」：不读数据库、不调用宿主、
 *   不读凭证、不执行网络、不写审计。
 * - 纯 TypeScript，不 import Electron、不 import Node API：警告框由主进程注入，
 *   本模块只依赖注入进来的回调。
 */

/** Electron `dialog.showMessageBox` 需要的警告框选项（可展开后直接使用）。 */
export interface DemoExitWarningOptions {
  readonly type: 'warning';
  readonly message: string;
  readonly detail: string;
  readonly buttons: readonly string[];
  readonly defaultId: number;
  readonly cancelId: number;
}

/** Electron `dialog.showMessageBox` 的返回值中，本模块只关心 `response`。 */
export interface DemoExitWarningResponse {
  readonly response: number;
}

/** 注入的警告框回调：主进程负责真正弹窗，本模块只消费结果。 */
export type ShowDemoExitWarning = (
  options: DemoExitWarningOptions,
) => Promise<DemoExitWarningResponse>;

/** 按钮索引：0 = 继续运行（默认、高亮、取消），1 = 仍要退出。 */
export const DEMO_EXIT_BUTTON_STAY = 0;
export const DEMO_EXIT_BUTTON_FORCE = 1;

/** 固定文案：标题。 */
export const DEMO_EXIT_WARNING_MESSAGE = '仍要退出虚拟盘交易应用？';

/**
 * 固定文案：正文，必须同时说明三件事——
 *
 * 1. 虚拟盘挂单可能在应用离线时成交、成交后无人管理；
 * 2. 退出不会自动撤销挂单，也不会自动平仓；
 * 3. 本地模拟保护不等于交易所确认。
 */
export const DEMO_EXIT_WARNING_DETAIL =
  '虚拟盘挂单可能在应用离线时成交，且成交后无人管理。' +
  '退出不会自动撤销挂单，也不会自动平仓。' +
  '本地模拟保护不等于交易所确认，未获交易所确认的保护在离线期间不会执行。';

/** 固定文案：按钮。 */
export const DEMO_EXIT_WARNING_BUTTONS: readonly ['继续运行', '仍要退出'] = [
  '继续运行',
  '仍要退出',
];

/** 固定文案：完整的警告框选项。 */
export const DEMO_EXIT_WARNING_OPTIONS: DemoExitWarningOptions = {
  type: 'warning',
  message: DEMO_EXIT_WARNING_MESSAGE,
  detail: DEMO_EXIT_WARNING_DETAIL,
  buttons: DEMO_EXIT_WARNING_BUTTONS,
  defaultId: DEMO_EXIT_BUTTON_STAY,
  cancelId: DEMO_EXIT_BUTTON_STAY,
};

/**
 * 确认虚拟盘风险退出。
 *
 * 只有用户明确点了「仍要退出」（按钮索引 1）才返回 `'force'`；其余情况
 * （取消、Esc、关闭对话框、响应结构失效、弹窗抛错或 Promise 被拒绝）一律
 * 返回 `'stay'`：弹窗失败也留宿，不放行退出。
 */
export async function confirmDemoRiskExit(
  showWarning: ShowDemoExitWarning,
): Promise<'stay' | 'force'> {
  let result: unknown;
  try {
    result = await showWarning(DEMO_EXIT_WARNING_OPTIONS);
  } catch {
    // 弹窗失败不构成「用户选择退出」的证据，留在应用内。
    return 'stay';
  }

  if (typeof result !== 'object' || result === null) {
    return 'stay';
  }
  const response = (result as { readonly response?: unknown }).response;
  if (typeof response !== 'number') {
    return 'stay';
  }
  return response === DEMO_EXIT_BUTTON_FORCE ? 'force' : 'stay';
}
