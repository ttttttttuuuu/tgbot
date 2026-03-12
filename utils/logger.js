/**
 * 结构化日志：统一输出时间戳 + level + message + context(JSON)
 * 目的：线上排障更容易（按 chatId/userId/command 聚合检索）
 */

function ts() {
  return new Date().toISOString();
}

function safeJson(x) {
  try {
    return JSON.stringify(x);
  } catch {
    return '"[unserializable]"';
  }
}

function emit(level, message, context) {
  const ctx = context && Object.keys(context).length ? ` ${safeJson(context)}` : '';
  // eslint-disable-next-line no-console
  console[level](`[${ts()}] [${level.toUpperCase()}] ${message}${ctx}`);
}

export function logInfo(message, context = {}) {
  emit('log', message, context);
}

export function logWarn(message, context = {}) {
  emit('warn', message, context);
}

export function logError(message, context = {}) {
  emit('error', message, context);
}

