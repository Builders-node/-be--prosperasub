import type { Context, MiddlewareHandler } from "hono";
import { db } from "./db.ts";
import { HttpError, unauthorized } from "./http.ts";

/**
 * Who is calling the public and partner API, and how often.
 *
 *   X-Api-Key: es_live_…            (or Authorization: Bearer es_live_…)
 *
 * The public catalog works without a key, under a per-IP limit; a key lifts
 * the limit to the partner's own and is required on /partner/v1/*. Keys are
 * stored as their SHA-256 only (api_partners.key_hash, migration
 * 20261218120000_partner_api.sql).
 */

export interface Partner {
  id: string;
  name: string;
  contact_email: string | null;
  ref_code: string;
  key_prefix: string;
  commission_pct: number;
  rate_limit_per_min: number;
  status: string;
  webhook_url: string | null;
  webhook_secret: string | null;
  last_used_at: string | null;
  created_at: string;
}

export const PARTNER_COLS = "id,name,contact_email,ref_code,key_prefix,commission_pct,rate_limit_per_min,status,webhook_url,webhook_secret,last_used_at,created_at";

const KEY_RE = /^es_(live|test)_[A-Za-z0-9]{20,64}$/;
const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** Random text from a CSPRNG, without modulo bias. */
export function randomToken(length: number): string {
  let out = "";
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b < 248 && out.length < length) out += ALPHABET[b % 62];
    }
  }
  return out;
}

export const newApiKey = () => `es_live_${randomToken(32)}`;
export const newWebhookSecret = () => `whsec_${randomToken(40)}`;

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(text));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The key on the request, if any. A site login token in Authorization is not a key and is ignored. */
export function keyOf(c: Context): string | null {
  const header = c.req.header("x-api-key")?.trim();
  if (header) return header;
  const [scheme, token] = (c.req.header("authorization") ?? "").split(" ");
  return scheme?.toLowerCase() === "bearer" && token?.startsWith("es_") ? token.trim() : null;
}

// A key is looked up once a minute per isolate, not on every request.
const cache = new Map<string, { partner: Partner | null; at: number }>();
const CACHE_MS = 60_000;

export function forgetPartner(id: string) {
  for (const [k, v] of cache) if (v.partner?.id === id) cache.delete(k);
}

async function partnerByKey(key: string): Promise<Partner | null> {
  if (!KEY_RE.test(key)) return null;
  const hash = await sha256Hex(key);
  const hit = cache.get(hash);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.partner;
  const { data, error } = await db().from("api_partners").select(PARTNER_COLS).eq("key_hash", hash).maybeSingle();
  if (error) {
    console.error("[api-access] key lookup", error.message);
    throw new HttpError(503, "The API is unavailable right now.");
  }
  const partner = data && (data as Partner).status === "active" ? (data as Partner) : null;
  cache.set(hash, { partner, at: Date.now() });
  if (partner && (!partner.last_used_at || Date.now() - Date.parse(partner.last_used_at) > 10 * 60_000)) {
    const now = new Date().toISOString();
    partner.last_used_at = now;
    void db().from("api_partners").update({ last_used_at: now }).eq("id", partner.id).then(() => undefined, () => undefined);
  }
  return partner;
}

export function clientIp(c: Context): string {
  const fwd = c.req.header("x-forwarded-for")?.split(",")[0]?.trim();
  return fwd || c.req.header("cf-connecting-ip") || c.req.header("x-real-ip") || "unknown";
}

const anonLimit = () => {
  const n = Number(Deno.env.get("PUBLIC_API_ANON_PER_MIN"));
  return Number.isInteger(n) && n > 0 ? n : 60;
};

/** One request against a per-minute bucket. Fails open: a counter outage must not take the catalog down. */
async function countHit(c: Context, bucket: string, limit: number) {
  const { data, error } = await db().rpc("api_rate_hit", { p_bucket: bucket, p_limit: limit, p_window: 60 });
  if (error || !data) return;
  const r = data as { allowed: boolean; remaining: number; reset: number };
  c.header("X-RateLimit-Limit", String(limit));
  c.header("X-RateLimit-Remaining", String(r.remaining));
  c.header("X-RateLimit-Reset", String(r.reset));
  if (!r.allowed) {
    const wait = Math.max(1, r.reset - Math.floor(Date.now() / 1000));
    c.header("Retry-After", String(wait));
    throw new HttpError(429, `Rate limit reached (${limit} requests a minute). Try again in ${wait} s${bucket.startsWith("ip:") ? ", or use an API key for a higher limit" : ""}.`);
  }
}

const PARTNERS = new WeakMap<Request, Partner>();

/** The calling partner, once apiAccess has run; null for a call without a key. */
export const partnerOf = (c: Context): Partner | null => PARTNERS.get(c.req.raw) ?? null;

/** Key check and rate limit. `required`: no key → 401 (the partner API); else the public per-IP limit. */
export function apiAccess(required: boolean): MiddlewareHandler {
  return async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const key = keyOf(c);
    if (!key) {
      if (required) throw unauthorized("An API key is required: send it as X-Api-Key.");
      await countHit(c, `ip:${clientIp(c)}`, anonLimit());
      return next();
    }
    const partner = await partnerByKey(key);
    if (!partner) throw unauthorized("This API key is not valid, or it was revoked.");
    PARTNERS.set(c.req.raw, partner);
    await countHit(c, `partner:${partner.id}`, partner.rate_limit_per_min);
    return next();
  };
}
