import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const GATE_COOKIE = "__sites_gate";
export const GATE_COOKIE_MAX_AGE_SECONDS = 7 * 24 * 3600;

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const KEY_LEN = 32;
const SALT_BYTES = 16;
const MIN_CODE = 4;
const MAX_CODE = 128;

export interface GateSecret {
  salt: string;
  hash: string;
  token: string;
  setAt: string;
}

/** Returns an error string when the code is unusable, otherwise null. */
export function validateAccessCode(code: unknown): string | null {
  if (typeof code !== "string") return "access code must be a string";
  if (code.length < MIN_CODE || code.length > MAX_CODE) {
    return `access code must be ${MIN_CODE}-${MAX_CODE} characters`;
  }
  if (!code.trim()) return "access code cannot be blank";
  if (/[\x00-\x1f\x7f]/.test(code)) return "access code cannot contain control characters";
  return null;
}

function derive(code: string, salt: Buffer): Buffer {
  return scryptSync(code, salt, KEY_LEN, { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P });
}

export function newGateSecret(code: string, nowIso: string): GateSecret {
  const salt = randomBytes(SALT_BYTES);
  const hash = derive(code, salt);
  return {
    salt: salt.toString("base64url"),
    hash: hash.toString("base64url"),
    token: randomBytes(24).toString("base64url"),
    setAt: nowIso,
  };
}

export function verifyAccessCode(code: unknown, gate: GateSecret): boolean {
  if (typeof code !== "string" || code.length < MIN_CODE || code.length > MAX_CODE) return false;
  let salt: Buffer;
  let expected: Buffer;
  try {
    salt = Buffer.from(gate.salt, "base64url");
    expected = Buffer.from(gate.hash, "base64url");
  } catch {
    return false;
  }
  if (salt.length !== SALT_BYTES || expected.length !== KEY_LEN) return false;
  const actual = derive(code, salt);
  return timingSafeEqual(actual, expected);
}

export function gateCookieHeader(token: string, maxAgeSeconds = GATE_COOKIE_MAX_AGE_SECONDS): string {
  return [
    `${GATE_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "Secure",
    "SameSite=Lax",
    `Max-Age=${maxAgeSeconds}`,
  ].join("; ");
}

/** Validates the shape of a gate token read from a cookie. */
export function validGateToken(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{32}$/.test(value);
}
