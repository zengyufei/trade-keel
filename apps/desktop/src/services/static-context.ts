/**
 * 静态宿主上下文（Context）：REQ-T1-02 要求 Context 与静态注入可供后续离线功能接入。
 *
 * 首版只承载应用标识与「本阶段不做什么」的能力位，不含任何凭证、账户或网络端点。
 */

export type LaunchMode = 'normal' | 'login';

export interface StaticHostContext {
  readonly appName: string;
  readonly appVersion: string;
  readonly platform: string;
  readonly arch: string;
  readonly launchMode: LaunchMode;
  /** 本阶段能力位：全部为 false，防止后续误把占位当已实现。 */
  readonly capabilities: {
    readonly trading: false;
    readonly aiCustody: false;
    readonly klineService: false;
    readonly okx: false;
  };
}

export const STATIC_CAPABILITIES: StaticHostContext['capabilities'] = {
  trading: false,
  aiCustody: false,
  klineService: false,
  okx: false,
};

/** 静态注入用的上下文容器：host_context 服务写入，依赖它的服务只读。 */
export class StaticContextHolder {
  private value: StaticHostContext | null = null;

  set(value: StaticHostContext): void {
    this.value = value;
  }

  get(): StaticHostContext | null {
    return this.value;
  }

  require(): StaticHostContext {
    if (!this.value) {
      throw new Error('静态宿主上下文尚未就绪');
    }
    return this.value;
  }

  clear(): void {
    this.value = null;
  }
}
