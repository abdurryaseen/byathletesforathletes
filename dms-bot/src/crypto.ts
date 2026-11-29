const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromB64url(s: string): Uint8Array {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  const out = new Uint8Array(b.length);
  for (let i = 0; i < b.length; i++) out[i] = b.charCodeAt(i);
  return out;
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const keyCache = new Map<string, CryptoKey>();
async function hmacKey(secret: string): Promise<CryptoKey> {
  let k = keyCache.get(secret);
  if (!k) {
    k = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    keyCache.set(secret, k);
  }
  return k;
}

export async function hmac(secret: string, data: string | Uint8Array): Promise<ArrayBuffer> {
  return crypto.subtle.sign("HMAC", await hmacKey(secret), typeof data === "string" ? enc.encode(data) : data);
}

export async function hmacHex(secret: string, data: string | Uint8Array): Promise<string> {
  return hex(await hmac(secret, data));
}

/** Constant-time string comparison. */
export function safeEqual(a: string, b: string): boolean {
  const x = enc.encode(a);
  const y = enc.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i % x.length] ?? 0) ^ (y[i % y.length] ?? 0);
  return diff === 0 && x.length === y.length;
}

/** Meta's X-Hub-Signature-256: sha256=<hex HMAC of the raw body with the app secret>. */
export async function verifyMetaSignature(appSecret: string, rawBody: string, header: string | null | undefined): Promise<boolean> {
  if (!header || !header.startsWith("sha256=")) return false;
  const expected = await hmacHex(appSecret, rawBody);
  return safeEqual(header.slice(7).toLowerCase(), expected);
}

/** Derive a purpose-specific secret from the app secret so one secret covers everything. */
export async function deriveSecret(appSecret: string, purpose: string): Promise<string> {
  return hmacHex(appSecret, `ig-dms:${purpose}`);
}

export async function verifyToken(appSecret: string): Promise<string> {
  return (await deriveSecret(appSecret, "verify-token")).slice(0, 24);
}

// ---- Signed click tokens for /go/<token> ----
export interface LinkClaims {
  r: string; // run id
  i: number; // link index
  u: string; // destination url
}

export async function signLink(appSecret: string, claims: LinkClaims): Promise<string> {
  const payload = b64url(enc.encode(JSON.stringify(claims)));
  const sig = b64url(new Uint8Array(await hmac(await deriveSecret(appSecret, "go"), payload)).slice(0, 16));
  return `${payload}.${sig}`;
}

export async function verifyLink(appSecret: string, token: string): Promise<LinkClaims | null> {
  const dot = token.indexOf(".");
  if (dot < 1) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = b64url(new Uint8Array(await hmac(await deriveSecret(appSecret, "go"), payload)).slice(0, 16));
  if (!safeEqual(sig, expected)) return null;
  try {
    const claims = JSON.parse(dec.decode(fromB64url(payload))) as LinkClaims;
    if (typeof claims.r !== "string" || typeof claims.u !== "string" || !/^https?:\/\//i.test(claims.u)) return null;
    return claims;
  } catch {
    return null;
  }
}

// ---- AES-GCM for storing the refreshed Instagram token in D1 ----
async function aesKey(appSecret: string): Promise<CryptoKey> {
  const raw = await hmac(appSecret, "ig-dms:token-encryption");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptString(appSecret: string, plain: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, await aesKey(appSecret), enc.encode(plain));
  return `${b64url(iv)}.${b64url(new Uint8Array(ct))}`;
}

export async function decryptString(appSecret: string, blob: string): Promise<string | null> {
  try {
    const [iv, ct] = blob.split(".");
    const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: fromB64url(iv) }, await aesKey(appSecret), fromB64url(ct));
    return dec.decode(pt);
  } catch {
    return null;
  }
}

export function randomId(prefix = ""): string {
  return prefix + b64url(crypto.getRandomValues(new Uint8Array(9)));
}
