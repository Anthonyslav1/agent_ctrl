import { randomUUID } from "node:crypto";

export function id(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

export function now(): string {
  return new Date().toISOString();
}

export function assertNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new InputError(`${field} is required`);
  }

  return value.trim();
}

export function compactTitle(prompt: string): string {
  const firstLine = prompt.trim().split(/\r?\n/)[0] ?? "New task";
  return firstLine.length > 72 ? `${firstLine.slice(0, 69)}...` : firstLine;
}

export class InputError extends Error {
  constructor(
    message: string,
    public readonly code = "INVALID_REQUEST",
    public readonly statusCode = 400,
    public readonly recoveryAction?: string,
  ) {
    super(message);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
