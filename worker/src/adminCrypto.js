// Password hashing and session tokens for the admin API. Shared by the Worker and worker/tools/set-admin-password.mjs,
// so both always use the same PBKDF2 parameters. Uses WebCrypto only (native, fast) and node:buffer for hex/base64.
//
// Password: PBKDF2-HMAC-SHA256, 100000 iterations (the most Workers allow), 32-byte output, hex salt and hex hash.
// Token:    base64url(JSON {v,iat,exp}) + "." + base64url(HMAC-SHA256(secret, first part)), valid 2 hours.

import { Buffer } from 'node:buffer';

export const PBKDF2_ITERATIONS = 100000;
export const HASH_BYTES = 32;
export const TOKEN_TTL_SEC = 2 * 60 * 60;

const enc = new TextEncoder();
const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const fromB64url = (s) => Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/'), 'base64');

export const toHex = (bytes) => Buffer.from(bytes).toString('hex');
export const HEX_HASH_RE = /^[0-9a-f]{64}$/;
export const HEX_SALT_RE = /^[0-9a-f]{16,128}$/;

/** Hex PBKDF2 derivation of `password` with a hex salt. */
export async function derivePasswordHash(password, saltHex, iterations = PBKDF2_ITERATIONS) {
  const key = await crypto.subtle.importKey('raw', enc.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: Buffer.from(saltHex, 'hex'), iterations }, key, HASH_BYTES * 8);
  return toHex(new Uint8Array(bits));
}

/** Constant-time string comparison (length is not secret here: both sides are fixed-length hex). */
export function timingSafeEqualStr(a, b) {
  const x = enc.encode(String(a));
  const y = enc.encode(String(b));
  let diff = x.length ^ y.length;
  const n = Math.max(x.length, y.length);
  for (let i = 0; i < n; i++) diff |= (x[i] || 0) ^ (y[i] || 0);
  return diff === 0;
}

const hmacKey = (secret, usage) => crypto.subtle.importKey('raw', enc.encode(String(secret)), { name: 'HMAC', hash: 'SHA-256' }, false, [usage]);

/** Returns { token, expiresAt } (expiresAt in epoch milliseconds). */
export async function signToken(secret, nowMs = Date.now(), ttlSec = TOKEN_TTL_SEC) {
  const iat = Math.floor(nowMs / 1000);
  const exp = iat + ttlSec;
  const head = b64url(enc.encode(JSON.stringify({ v: 1, iat, exp })));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret, 'sign'), enc.encode(head));
  return { token: `${head}.${b64url(new Uint8Array(sig))}`, expiresAt: exp * 1000 };
}

/** True only for an untampered, unexpired token made with this secret. Never throws. */
export async function verifyToken(secret, token, nowMs = Date.now()) {
  try {
    if (typeof token !== 'string' || token.length > 400) return false;
    const parts = token.split('.');
    if (parts.length !== 2 || !/^[A-Za-z0-9_-]+$/.test(parts[0]) || !/^[A-Za-z0-9_-]+$/.test(parts[1])) return false;
    const ok = await crypto.subtle.verify('HMAC', await hmacKey(secret, 'verify'), fromB64url(parts[1]), enc.encode(parts[0]));
    if (!ok) return false;
    const p = JSON.parse(fromB64url(parts[0]).toString('utf8'));
    const now = Math.floor(nowMs / 1000);
    return p && p.v === 1 && Number.isInteger(p.iat) && Number.isInteger(p.exp) && p.exp > now && p.exp - p.iat <= TOKEN_TTL_SEC && p.iat <= now + 60;
  } catch {
    return false;
  }
}
