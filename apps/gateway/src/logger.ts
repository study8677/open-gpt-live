import { isAnyArrayBuffer } from "node:util/types";
import type { GatewayLogger } from "./gateway.js";

type LogLevel = "debug" | "info" | "warn" | "error";

const levels: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

export function createJsonLogger(minimumLevel: LogLevel): GatewayLogger {
  const write = (
    level: Exclude<LogLevel, "debug">,
    event: string,
    fields: Record<string, unknown> = {}
  ): void => {
    if (levels[level] < levels[minimumLevel]) return;
    const line = JSON.stringify({
      ...sanitize(fields),
      timestamp: new Date().toISOString(),
      level,
      event: safeMessage(event)
    });
    if (level === "error") console.error(line);
    else if (level === "warn") console.warn(line);
    else console.log(line);
  };

  return {
    info: (event, fields) => write("info", event, fields),
    warn: (event, fields) => write("warn", event, fields),
    error: (event, fields) => write("error", event, fields)
  };
}

const sensitiveKey = /authorization|api.?key|token|password|secret|cookie|audio|transcript|content|^(?:text|delta|chunk)$/i;

const credential = /\bbearer\s+|\bsk-[\w-]+|(?:authorization|api.?key|token|password|secret|cookie)(?:\\*["'])?\s*[:=]|:\/\/[^/\s]+@/i;

export function safeMessage(message: string): string {
  if (credential.test(message)) return "[redacted]";
  // Basic credentials encode a username and password separated by a colon.
  // A length check alone also matches ordinary words like "validation".
  for (const [, token] of message.matchAll(/\bbasic\s+([a-z0-9+/]+=*)/gi)) {
    if (Buffer.from(token, "base64").includes(":")) return "[redacted]";
  }
  return message.slice(0, 1000);
}

function sanitize(
  fields: Record<string, unknown>,
  depth = 0,
  ancestors = new Set<object>([fields])
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(fields).slice(0, 64).map(([key, value]) => [
      key,
      sensitiveKey.test(key) ? "[redacted]" : sanitizeValue(value, depth, ancestors)
    ])
  );
}

function sanitizeValue(value: unknown, depth: number, ancestors: Set<object>): unknown {
  if (value instanceof Error) return safeMessage(value.message);
  if (typeof value === "string") return safeMessage(value);
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "function" || ArrayBuffer.isView(value) || isAnyArrayBuffer(value)) {
    return "[redacted]";
  }
  if (typeof value !== "object" || !value) return value;
  if (ancestors.has(value)) return "[circular]";
  if (depth >= 4) return "[truncated]";
  ancestors.add(value);
  try {
    if (Array.isArray(value)) {
      return value.slice(0, 64).map((item) => sanitizeValue(item, depth + 1, ancestors));
    }
    return sanitize(value as Record<string, unknown>, depth + 1, ancestors);
  } finally {
    ancestors.delete(value);
  }
}
