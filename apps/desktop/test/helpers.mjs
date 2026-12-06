/**
 * 测试辅助：可注入的假 host_service 与事件记录器。
 * 全部测试都不依赖真实 Electron 窗口。
 */

export function createEventLog() {
  const events = [];
  return {
    events,
    push(event) {
      events.push(event);
    },
  };
}

/**
 * @param {Array<{id: string, title?: string, required?: boolean, dependsOn?: string[], failStart?: string, failStop?: string}>} specs
 * @param {{push: (event: string) => void}} log
 */
export function createTrackingServices(specs, log) {
  return specs.map(spec => ({
    id: spec.id,
    title: spec.title ?? spec.id,
    required: spec.required ?? true,
    dependsOn: spec.dependsOn ?? [],
    async start() {
      log.push(`start:${spec.id}`);
      if (spec.failStart) {
        throw new Error(spec.failStart);
      }
    },
    async stop() {
      log.push(`stop:${spec.id}`);
      if (spec.failStop) {
        throw new Error(spec.failStop);
      }
    },
  }));
}

export function createCapturingLogger() {
  const lines = [];
  return {
    lines,
    log(level, message, fields) {
      lines.push(JSON.stringify({ level, message, ...(fields ?? {}) }));
    },
  };
}

export function serviceById(snapshot, id) {
  const service = snapshot.services.find(entry => entry.id === id);
  if (!service) {
    throw new Error(`快照中缺少 host_service ${id}`);
  }
  return service;
}
