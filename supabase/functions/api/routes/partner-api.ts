import { Hono, type Context } from "hono";
import { db } from "../lib/db.ts";
import { badRequest, HttpError, notFound, unauthorized } from "../lib/http.ts";
import { requireAdmin } from "../lib/auth.ts";
import {
  apiAccess, forgetPartner, hmacHex, newApiKey, newWebhookSecret, type Partner, PARTNER_COLS, partnerOf, sha256Hex,
} from "../lib/apiAccess.ts";
import {
  busyVehicles, loadCatalog, loadVehicles, money, productMatches, shapeProducts, shapeVehicles, siteUrl, vehicleMatches,
} from "./public-catalog.ts";
import { rentalDaysBetween } from "./rentals.ts";

/**
 * The partner API: selling EverySub through someone else's site or app.
 *
 *   GET    /partner/v1/me                 the partner's own account
 *   POST   /partner/v1/checkout-links     a link to pay on everysub.net, credited to the partner
 *   GET    /partner/v1/sales              orders the partner's links brought  (+ /sales/:id)
 *   GET    /partner/v1/report             totals for a period
 *   GET    /partner/v1/webhook            PUT (url) · DELETE · POST /webhook/test
 *   GET    /partner/v1/events             recent webhook deliveries
 *
 * Every call needs the partner's key (X-Api-Key). The customer always signs in
 * and pays on the site: a partner cannot create an order, charge anyone, or see
 * a customer's name, email or phone. What a partner sees of an order is
 * api_partner_sale (migration 20261218120000_partner_api.sql).
 *
 * Admin (site login, admin role):  /admin/api-partners  (list, create, PATCH,
 * POST :id/rotate-key). The key is shown once, on creation or rotation.
 *
 * pg_cron → POST /cron/partner-webhooks every minute while events are due.
 */
export const partnerApi = new Hono();
partnerApi.use("/partner/*", apiAccess(true));
partnerApi.use("/partner/*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
});

const me = (c: Context): Partner => {
  const p = partnerOf(c);
  if (!p) throw unauthorized("An API key is required: send it as X-Api-Key.");
  return p;
};

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const REFERENCE_RE = /^[A-Za-z0-9._:#\/-]{1,100}$/;
const todayHN = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Tegucigalpa", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());

function publicPartner(p: Partner) {
  return {
    id: p.id,
    name: p.name,
    refCode: p.ref_code,
    commissionPct: Number(p.commission_pct),
    rateLimitPerMinute: p.rate_limit_per_min,
    keyPrefix: p.key_prefix,
    webhook: { url: p.webhook_url, active: !!p.webhook_url },
    createdAt: p.created_at,
  };
}

partnerApi.get("/partner/v1/me", (c) => c.json({ data: publicPartner(me(c)) }));

// ── Checkout links ──────────────────────────────────────────────────────────

const linkWith = (base: string, params: Record<string, string | null | undefined>) => {
  const url = new URL(base);
  for (const [k, v] of Object.entries(params)) if (v) url.searchParams.set(k, v);
  return url.toString();
};

partnerApi.post("/partner/v1/checkout-links", async (c) => {
  const partner = me(c);
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  if (!body || typeof body !== "object") throw badRequest("Send a JSON body: { \"product\": \"…\" } or { \"vehicle\": \"…\", \"from\": \"YYYY-MM-DD\", \"to\": \"YYYY-MM-DD\" }.");
  const product = typeof body.product === "string" ? body.product.trim().toLowerCase() : "";
  const vehicle = typeof body.vehicle === "string" ? body.vehicle.trim().toLowerCase() : "";
  if (!!product === !!vehicle) throw badRequest("Send exactly one of product or vehicle.");
  const reference = body.reference === undefined || body.reference === null ? null : String(body.reference).trim();
  if (reference !== null && !REFERENCE_RE.test(reference)) throw badRequest("reference: 1–100 characters, letters, digits and . _ : # / - only.");
  const site = siteUrl();
  const attribution = { partner: partner.ref_code, partner_ref: reference };
  const catalog = await loadCatalog();

  if (product) {
    const rows = shapeProducts(catalog, site);
    const hit = rows.find((r) => r.id === product) ?? rows.find((r) => productMatches(r, product));
    if (!hit) throw notFound("Product not found.");
    return c.json({
      data: {
        type: "subscription",
        url: linkWith(hit.url, attribution),
        reference,
        item: { id: hit.id, number: hit.number, name: hit.name, business: hit.business.name, price: hit.price, fromPrice: hit.fromPrice, period: hit.period },
        commissionPct: Number(partner.commission_pct),
      },
    }, 201);
  }

  const from = typeof body.from === "string" ? body.from.trim() : "";
  const to = typeof body.to === "string" ? body.to.trim() : "";
  if (!ISO_DATE.test(from) || !ISO_DATE.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw badRequest("A car needs from and to, as YYYY-MM-DD.");
  }
  if (to < from) throw badRequest("to must be on or after from.");
  if (from < todayHN()) throw badRequest("from is in the past.");
  const days = rentalDaysBetween(from, to);
  if (days > 365) throw badRequest("At most 365 days.");
  const loaded = await loadVehicles(catalog);
  const target = loaded.vehicles.filter((v) => vehicleMatches({ id: v.id, number: v.public_no }, vehicle));
  if (!target.length) throw notFound("Vehicle not found.");
  const busy = await busyVehicles(target.map((v) => v.id), { from, to });
  const car = shapeVehicles({ ...loaded, vehicles: target }, catalog, site, days, busy)[0];
  if (!car.available) throw new HttpError(409, "This car is taken on some of these dates. GET /public/v1/vehicles/{id}/availability shows which.");
  if (!car.quote) throw new HttpError(409, "This car has no price yet.");
  return c.json({
    data: {
      type: "rental",
      // Straight to the booking page with the dates filled in; it asks the customer to sign in first.
      url: linkWith(`${site}/vehicles/book/${car.id}`, { from, to, ...attribution }),
      reference,
      item: { id: car.id, number: car.number, name: car.name, business: car.business?.name ?? null, url: car.url },
      from, to,
      quote: car.quote,
      commissionPct: Number(partner.commission_pct),
      // Dates are not held until the customer starts checkout; check again if the link waits long.
      available: true,
    },
  }, 201);
});

// ── Sales ───────────────────────────────────────────────────────────────────

const SUB_COLS = "id,plan_id,status,payment_status,price_cents,partner_ref,partner_commission_pct,start_date,end_date,created_at";
const RENTAL_COLS = "id,vehicle_id,status,payment_status,total_cents,offer_discount_cents,partner_ref,partner_commission_pct,start_date,end_date,created_at";

interface SaleRow {
  id: string; plan_id?: string | null; vehicle_id?: string | null; status: string | null; payment_status: string | null;
  price_cents?: number | null; total_cents?: number | null; offer_discount_cents?: number | null;
  partner_ref: string | null; partner_commission_pct: number | null; start_date: string | null; end_date: string | null; created_at: string;
}

/** Same shape as the SQL api_partner_sale (what webhooks carry), plus the item's name. */
function saleOf(type: "subscription" | "rental", r: SaleRow, names: Map<string, string>) {
  const cents = type === "rental"
    ? Math.max(0, (Number(r.total_cents) || 0) - (Number(r.offer_discount_cents) || 0))
    : Number(r.price_cents) || 0;
  const pct = r.partner_commission_pct === null ? null : Number(r.partner_commission_pct);
  const itemId = (type === "rental" ? r.vehicle_id : r.plan_id) ?? null;
  return {
    id: r.id,
    type,
    reference: r.partner_ref,
    status: r.status,
    paymentStatus: r.payment_status,
    paid: r.payment_status === "paid",
    amount: money(cents, "USD"),
    commission: { pct, ...money(Math.round(cents * (pct ?? 0) / 100), "USD")! },
    item: itemId ? { id: itemId, name: names.get(itemId) ?? null } : null,
    startDate: r.start_date,
    endDate: r.end_date,
    createdAt: r.created_at,
  };
}

type Sale = ReturnType<typeof saleOf>;

function periodOf(c: Context) {
  const from = c.req.query("from")?.trim();
  const to = c.req.query("to")?.trim();
  for (const [k, v] of [["from", from], ["to", to]] as const) {
    if (v && (!ISO_DATE.test(v) || Number.isNaN(Date.parse(v)))) throw badRequest(`${k} must be a date as YYYY-MM-DD.`);
  }
  return { from: from || null, to: to || null };
}

const MAX_SALES = 5000;

/** The partner's orders, newest first, both kinds. Small per partner; capped for safety. */
async function salesOf(partnerId: string, period: { from: string | null; to: string | null }, type: string | null) {
  const query = (table: string, cols: string) => {
    let q = db().from(table).select(cols).eq("partner_id", partnerId).order("created_at", { ascending: false }).limit(MAX_SALES);
    if (period.from) q = q.gte("created_at", `${period.from}T00:00:00Z`);
    if (period.to) q = q.lt("created_at", new Date(Date.parse(`${period.to}T00:00:00Z`) + 86_400_000).toISOString());
    return q;
  };
  const [subs, rentals] = await Promise.all([
    type === "rental" ? { data: [], error: null } : query("provider_subscriptions", SUB_COLS),
    type === "subscription" ? { data: [], error: null } : query("rental_bookings", RENTAL_COLS).is("deleted_at", null),
  ]);
  if (subs.error || rentals.error) {
    console.error("[partner-api] sales", subs.error?.message ?? rentals.error?.message);
    throw new HttpError(503, "Sales are unavailable right now.");
  }
  const subRows = (subs.data ?? []) as unknown as SaleRow[];
  const rentalRows = (rentals.data ?? []) as unknown as SaleRow[];
  const planIds = [...new Set(subRows.map((r) => r.plan_id).filter((x): x is string => !!x))];
  const carIds = [...new Set(rentalRows.map((r) => r.vehicle_id).filter((x): x is string => !!x))];
  const [plans, cars] = await Promise.all([
    planIds.length ? db().from("provider_plans").select("id,name").in("id", planIds) : { data: [] },
    carIds.length ? db().from("rental_vehicles").select("id,name").in("id", carIds) : { data: [] },
  ]);
  const names = new Map<string, string>([...(plans.data ?? []), ...(cars.data ?? [])].map((x) => [String(x.id), String(x.name)]));
  return [
    ...subRows.map((r) => saleOf("subscription", r, names)),
    ...rentalRows.map((r) => saleOf("rental", r, names)),
  ].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
}

function typeOf(c: Context): "subscription" | "rental" | null {
  const t = c.req.query("type")?.trim().toLowerCase();
  if (!t) return null;
  if (t !== "subscription" && t !== "rental") throw badRequest("type must be subscription or rental.");
  return t;
}

const STATUS_FILTERS: Record<string, (s: Sale) => boolean> = {
  paid: (s) => s.paid,
  pending: (s) => !s.paid && s.status !== "cancelled",
  cancelled: (s) => s.status === "cancelled",
};

partnerApi.get("/partner/v1/sales", async (c) => {
  const partner = me(c);
  const limit = Number(c.req.query("limit") ?? 50);
  const offset = Number(c.req.query("offset") ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw badRequest("limit must be a whole number from 1 to 100.");
  if (!Number.isInteger(offset) || offset < 0) throw badRequest("offset must be a whole number, 0 or more.");
  const status = c.req.query("status")?.trim().toLowerCase();
  if (status && !STATUS_FILTERS[status]) throw badRequest("status must be paid, pending or cancelled.");
  const reference = c.req.query("reference")?.trim();
  let rows = await salesOf(partner.id, periodOf(c), typeOf(c));
  if (status) rows = rows.filter(STATUS_FILTERS[status]);
  if (reference) rows = rows.filter((r) => r.reference === reference);
  return c.json({ data: rows.slice(offset, offset + limit), meta: { total: rows.length, limit, offset } });
});

partnerApi.get("/partner/v1/sales/:id", async (c) => {
  const partner = me(c);
  const id = c.req.param("id").trim().toLowerCase();
  const hit = (await salesOf(partner.id, { from: null, to: null }, null)).find((s) => s.id === id);
  if (!hit) throw notFound("Sale not found.");
  return c.json({ data: hit });
});

partnerApi.get("/partner/v1/report", async (c) => {
  const partner = me(c);
  const period = periodOf(c);
  const rows = await salesOf(partner.id, period, typeOf(c));
  const sum = (list: Sale[], f: (s: Sale) => number) => list.reduce((n, s) => n + f(s), 0);
  const paid = rows.filter((s) => s.paid);
  const byType = (t: string) => {
    const list = paid.filter((s) => s.type === t);
    return { paidOrders: list.length, amount: money(sum(list, (s) => s.amount?.cents ?? 0), "USD"), commission: money(sum(list, (s) => s.commission.cents ?? 0), "USD") };
  };
  return c.json({
    data: {
      from: period.from, to: period.to,
      orders: rows.length,
      paidOrders: paid.length,
      pendingOrders: rows.filter(STATUS_FILTERS.pending).length,
      cancelledOrders: rows.filter(STATUS_FILTERS.cancelled).length,
      // Commission is counted on paid orders only.
      amount: money(sum(paid, (s) => s.amount?.cents ?? 0), "USD"),
      commission: money(sum(paid, (s) => s.commission.cents ?? 0), "USD"),
      byType: { subscription: byType("subscription"), rental: byType("rental") },
    },
  });
});

// ── Webhooks ────────────────────────────────────────────────────────────────

/** https only, and never an address inside a private network. */
export function webhookUrlProblem(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return "url is not a valid URL."; }
  if (url.protocol !== "https:") return "url must start with https://.";
  if (raw.length > 500) return "url is longer than 500 characters.";
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (url.username || url.password) return "url must not carry a user or password.";
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")
    || !host.includes(".") || host.includes(":")
    || /^(0|10|127)\./.test(host) || /^169\.254\./.test(host) || /^192\.168\./.test(host) || /^172\.(1[6-9]|2\d|3[01])\./.test(host)
    || /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host)) {
    return "url must be a public address.";
  }
  return null;
}

const EVENT_TYPES = ["subscription.created", "subscription.paid", "subscription.cancelled", "booking.created", "booking.paid", "booking.cancelled", "ping"];

partnerApi.get("/partner/v1/webhook", (c) => {
  const p = me(c);
  return c.json({ data: { url: p.webhook_url, active: !!p.webhook_url, events: EVENT_TYPES } });
});

partnerApi.put("/partner/v1/webhook", async (c) => {
  const p = me(c);
  const body = await c.req.json().catch(() => null) as { url?: unknown; rotateSecret?: unknown } | null;
  const url = typeof body?.url === "string" ? body.url.trim() : "";
  const problem = webhookUrlProblem(url);
  if (problem) throw badRequest(problem);
  // The secret is shown when it is made (first time, or rotateSecret: true) — keep it.
  const fresh = !p.webhook_secret || body?.rotateSecret === true;
  const secret = fresh ? newWebhookSecret() : p.webhook_secret!;
  const { error } = await db().from("api_partners").update({ webhook_url: url, webhook_secret: secret, updated_at: new Date().toISOString() }).eq("id", p.id);
  if (error) throw new HttpError(503, "Could not save the webhook.");
  forgetPartner(p.id);
  return c.json({ data: { url, active: true, events: EVENT_TYPES, ...(fresh ? { secret } : {}) } });
});

partnerApi.delete("/partner/v1/webhook", async (c) => {
  const p = me(c);
  const { error } = await db().from("api_partners").update({ webhook_url: null, updated_at: new Date().toISOString() }).eq("id", p.id);
  if (error) throw new HttpError(503, "Could not remove the webhook.");
  forgetPartner(p.id);
  return c.json({ data: { url: null, active: false } });
});

partnerApi.post("/partner/v1/webhook/test", async (c) => {
  const p = me(c);
  const { data: fresh } = await db().from("api_partners").select(PARTNER_COLS).eq("id", p.id).maybeSingle();
  const partner = (fresh ?? p) as Partner;
  if (!partner.webhook_url || !partner.webhook_secret) throw badRequest("Set a webhook first: PUT /partner/v1/webhook.");
  const { data: event, error } = await db().from("api_partner_events")
    .insert({ partner_id: partner.id, type: "ping", payload: { message: "Test event from EverySub." }, next_attempt_at: new Date(Date.now() + 3_600_000).toISOString() })
    .select("*").single();
  if (error || !event) throw new HttpError(503, "Could not create the test event.");
  const result = await deliver(event as PartnerEvent, partner);
  return c.json({ data: { eventId: event.id, delivered: result.ok, status: result.status, error: result.error } });
});

partnerApi.get("/partner/v1/events", async (c) => {
  const p = me(c);
  const limit = Math.min(100, Math.max(1, Number(c.req.query("limit") ?? 20) || 20));
  const { data, error } = await db().from("api_partner_events")
    .select("id,type,payload,created_at,attempts,next_attempt_at,delivered_at,failed_at,last_status,last_error")
    .eq("partner_id", p.id).order("created_at", { ascending: false }).limit(limit);
  if (error) throw new HttpError(503, "Events are unavailable right now.");
  return c.json({
    data: (data ?? []).map((e) => ({
      id: e.id, type: e.type, data: e.payload, createdAt: e.created_at, attempts: e.attempts,
      state: e.delivered_at ? "delivered" : e.failed_at ? "failed" : "pending",
      deliveredAt: e.delivered_at, nextAttemptAt: e.delivered_at || e.failed_at ? null : e.next_attempt_at,
      lastStatus: e.last_status, lastError: e.last_error,
    })),
  });
});

interface PartnerEvent {
  id: string; partner_id: string; type: string; payload: unknown; created_at: string; attempts: number;
}

/** Minutes to wait after the 1st, 2nd… failed attempt. After the last, the event is given up. */
const BACKOFF_MIN = [1, 5, 15, 60, 180, 720, 1440];

/** One POST, signed: X-EverySub-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>. */
async function deliver(event: PartnerEvent, partner: Partner): Promise<{ ok: boolean; status: number | null; error: string | null }> {
  const attempts = event.attempts + 1;
  let status: number | null = null;
  let error: string | null = null;
  const problem = partner.webhook_url ? webhookUrlProblem(partner.webhook_url) : "no webhook set";
  if (problem || !partner.webhook_secret || partner.status !== "active") {
    error = problem ?? (partner.status !== "active" ? "partner revoked" : "no webhook secret");
  } else {
    const body = JSON.stringify({ id: event.id, type: event.type, createdAt: event.created_at, data: event.payload });
    const t = Math.floor(Date.now() / 1000);
    try {
      const res = await fetch(partner.webhook_url!, {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
        headers: {
          "Content-Type": "application/json",
          "User-Agent": "EverySub-Webhooks/1",
          "X-EverySub-Event": event.type,
          "X-EverySub-Delivery": event.id,
          "X-EverySub-Signature": `t=${t},v1=${await hmacHex(partner.webhook_secret, `${t}.${body}`)}`,
        },
        body,
      });
      status = res.status;
      await res.body?.cancel().catch(() => undefined);
      if (!res.ok) error = `HTTP ${res.status}`;
    } catch (e) {
      error = e instanceof Error ? e.message.slice(0, 200) : "request failed";
    }
  }
  const ok = !error;
  const now = new Date();
  const giveUp = !ok && (attempts > BACKOFF_MIN.length || !partner.webhook_url || partner.status !== "active");
  await db().from("api_partner_events").update({
    attempts,
    last_status: status,
    last_error: error,
    delivered_at: ok ? now.toISOString() : null,
    failed_at: giveUp ? now.toISOString() : null,
    next_attempt_at: new Date(now.getTime() + (BACKOFF_MIN[Math.min(attempts, BACKOFF_MIN.length) - 1] ?? 1) * 60_000).toISOString(),
  }).eq("id", event.id);
  return { ok, status, error };
}

partnerApi.post("/cron/partner-webhooks", async (c) => {
  const key = c.req.header("x-cron-key");
  if (!key) throw unauthorized("Cron key required");
  const { data: okKey, error: keyError } = await db().rpc("cron_key_matches", { p_name: "partner_webhooks_key", p_key: key });
  if (keyError || okKey !== true) throw unauthorized("Bad cron key");

  const nowIso = new Date().toISOString();
  const { data: due, error } = await db().from("api_partner_events")
    .select("id,partner_id,type,payload,created_at,attempts,next_attempt_at")
    .is("delivered_at", null).is("failed_at", null).lte("next_attempt_at", nowIso)
    .order("created_at", { ascending: true }).limit(200);
  if (error) throw new HttpError(503, error.message);
  const stats = { due: due?.length ?? 0, delivered: 0, failed: 0, skipped: 0 };
  if (!due?.length) return c.json(stats);

  const partnerIds = [...new Set(due.map((e) => e.partner_id as string))];
  const { data: partners } = await db().from("api_partners").select(PARTNER_COLS).in("id", partnerIds);
  const byId = new Map(((partners ?? []) as Partner[]).map((p) => [p.id, p]));
  const started = Date.now();
  for (const e of due) {
    if (Date.now() - started > 45_000) break; // the next minute picks up the rest
    // Claim it: a run that overlaps this one sees the new time and leaves it.
    const { data: claimed } = await db().from("api_partner_events")
      .update({ next_attempt_at: new Date(Date.now() + 5 * 60_000).toISOString() })
      .eq("id", e.id).eq("next_attempt_at", e.next_attempt_at).is("delivered_at", null).select("id");
    if (!claimed?.length) { stats.skipped++; continue; }
    const partner = byId.get(e.partner_id as string);
    if (!partner) { stats.skipped++; continue; }
    const r = await deliver(e as PartnerEvent, partner);
    if (r.ok) stats.delivered++; else stats.failed++;
  }
  return c.json(stats);
});

// ── Admin: partners and their keys ──────────────────────────────────────────

const REF_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

function slugOf(name: string) {
  return name.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 30) || "partner";
}

function adminPartner(p: Partner, stats?: { orders: number; paidOrders: number; paidCents: number; commissionCents: number }) {
  return {
    ...publicPartner(p),
    contactEmail: p.contact_email,
    status: p.status,
    lastUsedAt: p.last_used_at,
    notes: (p as Partner & { notes?: string | null }).notes ?? null,
    ...(stats ? {
      orders: stats.orders, paidOrders: stats.paidOrders,
      paidAmount: money(stats.paidCents, "USD"), commission: money(stats.commissionCents, "USD"),
    } : {}),
  };
}

interface PartnerInput { name?: unknown; contactEmail?: unknown; refCode?: unknown; commissionPct?: unknown; rateLimitPerMinute?: unknown; notes?: unknown; status?: unknown }

function partnerPatch(b: PartnerInput, creating: boolean) {
  const row: Record<string, unknown> = {};
  if (b.name !== undefined || creating) {
    const name = typeof b.name === "string" ? b.name.trim() : "";
    if (!name || name.length > 120) throw badRequest("name: 1–120 characters.");
    row.name = name;
  }
  if (b.contactEmail !== undefined) {
    const email = b.contactEmail === null ? "" : String(b.contactEmail).trim();
    if (email && (email.length > 200 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email))) throw badRequest("contactEmail is not an email address.");
    row.contact_email = email || null;
  }
  if (b.refCode !== undefined) {
    const ref = String(b.refCode).trim().toLowerCase();
    if (!REF_RE.test(ref) || ref.length < 2 || ref.length > 40) throw badRequest("refCode: 2–40 characters, a-z, 0-9 and dashes.");
    row.ref_code = ref;
  }
  if (b.commissionPct !== undefined) {
    const n = Number(b.commissionPct);
    if (!Number.isFinite(n) || n < 0 || n > 50) throw badRequest("commissionPct: a number from 0 to 50.");
    row.commission_pct = Math.round(n * 100) / 100;
  }
  if (b.rateLimitPerMinute !== undefined) {
    const n = Number(b.rateLimitPerMinute);
    if (!Number.isInteger(n) || n < 1 || n > 100000) throw badRequest("rateLimitPerMinute: a whole number from 1 to 100000.");
    row.rate_limit_per_min = n;
  }
  if (b.notes !== undefined) {
    const notes = b.notes === null ? "" : String(b.notes).trim();
    if (notes.length > 1000) throw badRequest("notes: at most 1000 characters.");
    row.notes = notes || null;
  }
  if (b.status !== undefined && !creating) {
    if (b.status !== "active" && b.status !== "revoked") throw badRequest("status must be active or revoked.");
    row.status = b.status;
  }
  return row;
}

async function keyRow() {
  const key = newApiKey();
  return { key, key_hash: await sha256Hex(key), key_prefix: key.slice(0, 12) };
}

const ADMIN_COLS = `${PARTNER_COLS},notes`;

partnerApi.get("/admin/api-partners", async (c) => {
  await requireAdmin(c);
  const { data, error } = await db().from("api_partners").select(ADMIN_COLS).order("created_at", { ascending: false });
  if (error) throw new HttpError(503, error.message);
  const [subs, rentals] = await Promise.all([
    db().from("provider_subscriptions").select("partner_id,payment_status,price_cents,partner_commission_pct").not("partner_id", "is", null).limit(10000),
    db().from("rental_bookings").select("partner_id,payment_status,total_cents,offer_discount_cents,partner_commission_pct").not("partner_id", "is", null).is("deleted_at", null).limit(10000),
  ]);
  const stats = new Map<string, { orders: number; paidOrders: number; paidCents: number; commissionCents: number }>();
  const add = (pid: string, paid: boolean, cents: number, pct: number | null) => {
    const s = stats.get(pid) ?? { orders: 0, paidOrders: 0, paidCents: 0, commissionCents: 0 };
    s.orders++;
    if (paid) { s.paidOrders++; s.paidCents += cents; s.commissionCents += Math.round(cents * (Number(pct) || 0) / 100); }
    stats.set(pid, s);
  };
  for (const r of subs.data ?? []) add(String(r.partner_id), r.payment_status === "paid", Number(r.price_cents) || 0, r.partner_commission_pct);
  for (const r of rentals.data ?? []) add(String(r.partner_id), r.payment_status === "paid", Math.max(0, (Number(r.total_cents) || 0) - (Number(r.offer_discount_cents) || 0)), r.partner_commission_pct);
  const empty = { orders: 0, paidOrders: 0, paidCents: 0, commissionCents: 0 };
  return c.json({ data: ((data ?? []) as Partner[]).map((p) => adminPartner(p, stats.get(p.id) ?? empty)) });
});

partnerApi.post("/admin/api-partners", async (c) => {
  const admin = await requireAdmin(c);
  const body = await c.req.json().catch(() => ({})) as PartnerInput;
  const row = partnerPatch(body, true);
  if (!row.ref_code) row.ref_code = `${slugOf(String(row.name))}-${Math.random().toString(36).slice(2, 6)}`;
  const { key, ...keyCols } = await keyRow();
  const { data, error } = await db().from("api_partners")
    .insert({ ...row, ...keyCols, created_by: admin.id }).select(ADMIN_COLS).single();
  if (error) {
    if (/duplicate|unique/i.test(error.message)) throw new HttpError(409, "This refCode is taken.");
    throw new HttpError(503, error.message);
  }
  // The only time the key is shown.
  return c.json({ data: { ...adminPartner(data as Partner), apiKey: key } }, 201);
});

partnerApi.patch("/admin/api-partners/:id", async (c) => {
  await requireAdmin(c);
  const id = c.req.param("id");
  const row = partnerPatch(await c.req.json().catch(() => ({})) as PartnerInput, false);
  if (!Object.keys(row).length) throw badRequest("Nothing to change.");
  const { data, error } = await db().from("api_partners").update({ ...row, updated_at: new Date().toISOString() })
    .eq("id", id).select(ADMIN_COLS).maybeSingle();
  if (error) {
    if (/duplicate|unique/i.test(error.message)) throw new HttpError(409, "This refCode is taken.");
    throw new HttpError(503, error.message);
  }
  if (!data) throw notFound("Partner not found.");
  forgetPartner(id);
  return c.json({ data: adminPartner(data as Partner) });
});

partnerApi.post("/admin/api-partners/:id/rotate-key", async (c) => {
  await requireAdmin(c);
  const id = c.req.param("id");
  const { key, ...keyCols } = await keyRow();
  const { data, error } = await db().from("api_partners").update({ ...keyCols, updated_at: new Date().toISOString() })
    .eq("id", id).select(ADMIN_COLS).maybeSingle();
  if (error) throw new HttpError(503, error.message);
  if (!data) throw notFound("Partner not found.");
  forgetPartner(id);
  return c.json({ data: { ...adminPartner(data as Partner), apiKey: key } });
});
