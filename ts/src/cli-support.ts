// Shared by the CLI process and its tests. Redaction runs on stderr only; a reply printed on
// stdout is the user's message and is left unchanged.

import { PickleApiError, PickleHostError } from "./client.ts";

export const EXIT_OK = 0;
export const EXIT_INTERNAL = 1;
export const EXIT_USAGE = 2;
export const EXIT_AUTH = 3;
export const EXIT_TIMEOUT = 4;
export const EXIT_NETWORK = 5;

export type ErrorCode = "usage" | "auth" | "timeout" | "network" | "api" | "internal";

export class CliError extends Error {
  readonly code: ErrorCode;
  readonly exitCode: number;
  readonly status: number | undefined;
  /** When true, a non-JSON failure also prints the usage text. */
  readonly showUsage: boolean;

  constructor(code: ErrorCode, message: string, exitCode: number, status?: number, showUsage = false) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
    this.status = status;
    this.showUsage = showUsage;
  }
}

export class TimeoutError extends CliError {
  constructor(seconds: number) {
    super("timeout", `Timed out after ${seconds}s waiting for a reply`, EXIT_TIMEOUT);
    this.name = "TimeoutError";
  }
}

const SECRET =
  /Bearer\s+[A-Za-z0-9\-._~+/]+=*|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}|ls_[A-Za-z0-9_-]{6,}/g;

/** Replaces bearer tokens, JWTs, and login-session tokens. Safe to run more than once. */
export function redact(text: string): string {
  return text.replace(SECRET, (match) => {
    if (match.startsWith("Bearer")) return "Bearer [redacted]";
    if (match.startsWith("ls_")) return "ls_[redacted]";
    return "[redacted]";
  });
}

/** Joins `<bubble>` parts. Text without those tags is returned unchanged. */
export function plainBubbles(raw: string): string {
  const parts: string[] = [];
  for (const match of raw.matchAll(/<bubble>([\s\S]*?)<\/bubble>/gi)) parts.push(match[1] ?? "");
  return parts.length > 0 ? parts.join("\n") : raw;
}

export function atIso(at: number | null): string | null {
  if (at === null || !Number.isFinite(at)) return null;
  return new Date(at * 1000).toISOString();
}

export function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

const NETWORK_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ETIMEDOUT",
  "EPIPE",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string") return code;
  if ("cause" in error) return errorCode((error as { cause?: unknown }).cause);
  return undefined;
}

export function isNetworkError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = errorCode(error);
  if (code !== undefined && NETWORK_CODES.has(code)) return true;
  return error instanceof TypeError && /fetch|network|connect/i.test(error.message);
}

/** Stream drops worth retrying. Auth failures and blocked hosts are not. */
export function isTransientError(error: unknown): boolean {
  if (error instanceof PickleHostError) return false;
  if (isNetworkError(error)) return true;
  return error instanceof PickleApiError && [408, 429, 500, 502, 503, 504].includes(error.status);
}

export function classifyError(error: unknown): CliError {
  if (error instanceof CliError) return error;
  if (error instanceof PickleHostError) return new CliError("network", error.message, EXIT_NETWORK);
  if (error instanceof PickleApiError) {
    const message = redact(error.message);
    if (error.status === 401 || error.status === 403) return new CliError("auth", message, EXIT_AUTH, error.status);
    return new CliError("api", message, EXIT_NETWORK, error.status);
  }
  if (isNetworkError(error)) return new CliError("network", "The Pickle API could not be reached", EXIT_NETWORK);
  const message = redact(error instanceof Error ? error.message : String(error));
  if (/login_session_token|not a JWT|signed out|PICKLE_TOKEN/i.test(message)) {
    return new CliError("auth", message, EXIT_AUTH);
  }
  return new CliError("internal", message, EXIT_INTERNAL);
}
