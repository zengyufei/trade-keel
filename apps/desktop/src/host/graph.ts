/**
 * host_service 依赖图校验与启动拓扑序。
 *
 * ADR-0008 §6：启动按依赖拓扑序；**缺依赖或循环依赖必须在启动任何服务之前失败**，
 * 不得部分启动后再发现。因此本模块是纯函数，desktop_host 在启动任何服务前先调用它。
 */

import type { HostService, HostStartupErrorCode } from './types';

export class HostConfigError extends Error {
  readonly code: HostStartupErrorCode;
  readonly serviceIds: readonly string[];

  constructor(code: HostStartupErrorCode, message: string, serviceIds: readonly string[]) {
    super(message);
    this.name = 'HostConfigError';
    this.code = code;
    this.serviceIds = [...serviceIds];
  }
}

/**
 * 返回按依赖拓扑排序的启动顺序（同层按声明顺序，保持确定性）。
 * 任何配置错误都以 HostConfigError 抛出，调用方必须一个服务都不启动。
 */
export function planStartupOrder(services: readonly HostService[]): string[] {
  const byId = new Map<string, HostService>();
  const declarationOrder: string[] = [];

  for (const service of services) {
    if (byId.has(service.id)) {
      throw new HostConfigError('duplicate_service', `host_service 标识重复：${service.id}`, [service.id]);
    }
    byId.set(service.id, service);
    declarationOrder.push(service.id);
  }

  const missing: string[] = [];
  const affected = new Set<string>();
  for (const service of services) {
    for (const dependency of service.dependsOn) {
      if (!byId.has(dependency)) {
        missing.push(`${service.id} → ${dependency}`);
        affected.add(service.id);
      }
    }
  }
  if (missing.length > 0) {
    throw new HostConfigError(
      'missing_dependency',
      `host_service 声明了不存在的依赖：${missing.join('；')}`,
      [...affected],
    );
  }

  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  for (const id of declarationOrder) {
    const service = byId.get(id);
    if (!service) {
      continue;
    }
    indegree.set(id, service.dependsOn.length);
    dependents.set(id, []);
  }
  for (const service of services) {
    for (const dependency of service.dependsOn) {
      dependents.get(dependency)?.push(service.id);
    }
  }

  const queue: string[] = declarationOrder.filter(id => indegree.get(id) === 0);
  const order: string[] = [];
  while (queue.length > 0) {
    const id = queue.shift();
    if (id === undefined) {
      break;
    }
    order.push(id);
    for (const dependent of dependents.get(id) ?? []) {
      const next = (indegree.get(dependent) ?? 0) - 1;
      indegree.set(dependent, next);
      if (next === 0) {
        queue.push(dependent);
      }
    }
  }

  if (order.length !== declarationOrder.length) {
    const remaining = declarationOrder.filter(id => !order.includes(id));
    const cycle = findCycle(remaining, byId);
    throw new HostConfigError(
      'dependency_cycle',
      `host_service 依赖存在循环：${cycle.join(' → ')}`,
      remaining,
    );
  }

  return order;
}

function findCycle(candidates: readonly string[], byId: ReadonlyMap<string, HostService>): string[] {
  const candidateSet = new Set(candidates);
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];
  let found: string[] | null = null;

  const visit = (id: string): boolean => {
    if (found) {
      return true;
    }
    const current = state.get(id);
    if (current === 'done') {
      return false;
    }
    if (current === 'visiting') {
      const start = stack.indexOf(id);
      found = [...stack.slice(start), id];
      return true;
    }
    state.set(id, 'visiting');
    stack.push(id);
    for (const dependency of byId.get(id)?.dependsOn ?? []) {
      if (!candidateSet.has(dependency)) {
        continue;
      }
      if (visit(dependency)) {
        return true;
      }
    }
    stack.pop();
    state.set(id, 'done');
    return false;
  };

  for (const id of candidates) {
    if (visit(id)) {
      break;
    }
  }

  return found ?? [...candidates];
}
