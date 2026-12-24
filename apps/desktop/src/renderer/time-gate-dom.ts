/**
 * 时间禁入组件族的最小 DOM 工具（#188 / REQ-T2-05 · 切片 B）。
 *
 * 只封装「真实 DOM 与单测 fake DOM 都能用」的最小集合：
 * - fake DOM 的 createElement 没有 setAttribute / classList / focus，
 *   所以属性写入走 setAttribute → 属性回退，焦点用 data 标记兜底。
 */

/** 可选属性宿主（真实 DOM 有 setAttribute，fake DOM 没有）。 */
type AttrHost = {
  setAttribute?: (name: string, value: string) => void;
};

export function setAttr(element: HTMLElement, name: string, value: string): void {
  const host = element as unknown as AttrHost;
  if (typeof host.setAttribute === 'function') {
    host.setAttribute(name, value);
    return;
  }
  (element as unknown as Record<string, string>)[name] = value;
}

export function create(tagName: string, className?: string, text?: string): HTMLElement {
  const element = document.createElement(tagName) as unknown as HTMLElement;
  if (className !== undefined) {
    element.className = className;
  }
  if (text !== undefined) {
    element.textContent = text;
  }
  return element;
}

export function append(parent: HTMLElement, child: HTMLElement): void {
  parent.append(child as unknown as Node);
}

export function setDisabled(button: HTMLElement, disabled: boolean): void {
  (button as unknown as { disabled?: boolean }).disabled = disabled;
  setAttr(button, 'aria-disabled', disabled ? 'true' : 'false');
}

export function setButtonType(button: HTMLElement): void {
  (button as unknown as { type?: string }).type = 'button';
}

/**
 * 焦点标记：真实 DOM 调 focus()，fake DOM 用 `data-time-gate-focus` 标记，
 * 便于单测断言「默认焦点在取消」「关闭后焦点回到触发按钮」。
 */
let lastFocused: HTMLElement | null = null;

export function markFocus(element: HTMLElement | null): void {
  if (element === null) {
    return;
  }
  clearFocus(lastFocused);
  const focusable = element as unknown as { focus?: () => void; isConnected?: boolean };
  if (typeof focusable.focus === 'function') {
    if (focusable.isConnected === false) {
      // 对话框先渲染后挂载：真实 DOM 里对游离节点 focus() 无效，挂载后补一次。
      queueMicrotask(() => {
        focusable.focus?.();
      });
    } else {
      focusable.focus();
    }
  }
  element.dataset.timeGateFocus = 'true';
  lastFocused = element;
}

export function clearFocus(element: HTMLElement | null): void {
  if (element === null) {
    return;
  }
  element.dataset.timeGateFocus = 'false';
}

/** 在子树里按 id 找元素（fake DOM 没有 querySelector）。 */
export function findById(root: HTMLElement, id: string): HTMLElement | null {
  const seen = new Set<unknown>();
  const walk = (node: unknown): HTMLElement | null => {
    if (node === null || typeof node !== 'object' || seen.has(node)) {
      return null;
    }
    seen.add(node);
    const element = node as { id?: unknown; childNodes?: unknown[] };
    if (element.id === id) {
      return node as HTMLElement;
    }
    for (const child of element.childNodes ?? []) {
      const found = walk(child);
      if (found !== null) {
        return found;
      }
    }
    return null;
  };
  return walk(root);
}
