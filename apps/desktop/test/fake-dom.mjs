/**
 * 最小 DOM 替身：只实现渲染进程实际用到的 API，用来在 Node 里跑渲染进程产物。
 *
 * 目的不是「模拟浏览器」，而是让渲染进程的真实代码路径（dist/renderer/renderer.js）
 * 在单测里跑一遍，从而断言「DOM 文本不含敏感值」不是空断言。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function readProjectFile(relativePath) {
  return fs.readFileSync(path.join(projectRoot, relativePath), 'utf8');
}

function createElement(tagName) {
  const element = {
    tagName,
    className: '',
    dataset: {},
    hidden: false,
    checked: false,
    childNodes: [],
    listeners: {},
    _text: '',
    append(...nodes) {
      for (const node of nodes) {
        if (typeof node === 'string') {
          element._text += node;
        } else {
          element.childNodes.push(node);
        }
      }
    },
    replaceChildren(...nodes) {
      element.childNodes = [];
      element._text = '';
      element.append(...nodes);
    },
    addEventListener(type, handler) {
      if (!element.listeners[type]) {
        element.listeners[type] = [];
      }
      element.listeners[type].push(handler);
    },
    dispatch(type, event = {}) {
      for (const handler of element.listeners[type] ?? []) {
        handler(event);
      }
    },
    get textContent() {
      return element._text + element.childNodes.map(child => child.textContent).join('');
    },
    set textContent(value) {
      element._text = String(value);
      element.childNodes = [];
    },
  };
  return element;
}

export function createFakeDom(html) {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map(match => match[1]);
  const registry = new Map();
  for (const id of ids) {
    registry.set(id, createElement('div'));
  }
  const document = {
    getElementById(id) {
      return registry.get(id) ?? null;
    },
    createElement(tagName) {
      return createElement(tagName);
    },
    textOf(id) {
      return registry.get(id)?.textContent ?? '';
    },
    allText() {
      return [...registry.values()].map(element => element.textContent).join('\n');
    },
  };
  return { document, registry, ids };
}
