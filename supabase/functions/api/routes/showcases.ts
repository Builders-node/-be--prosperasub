import { Hono } from "hono";
import { requireAccount, requireAdmin } from "../lib/auth.ts";
import { db } from "../lib/db.ts";
import { badRequest, HttpError, notFound } from "../lib/http.ts";

/**
 * QR showcases — our own printed QR codes (hotel rooms…) that open a small
 * storefront of hand-picked offers and businesses, and bring the orders they
 * lead to at a lower commission (migration 20261217120000_qr_showcases).
 *
 * Storefront (public):
 *   GET  /showcases/:slug                → the showcase and its items, when on
 *   POST /showcases/:id/visit            {sessionId, room?}  a scan; attaches the
 *                                         signed-in user and hands them this
 *                                         browser's earlier anonymous scans
 *   POST /showcases/claim                {sessionId} (signed in) — the same hand-over,
 *                                         from anywhere in the app after sign-in
 *
 * Admin (payments.read — the rate decides money):
 *   GET    /admin/showcases              → every showcase, its items and 30-day stats
 *   POST   /admin/showcases              {title} → slug from the title, default rate
 *   PATCH  /admin/showcases/:id          {title?, placeLabel?, welcome?, coverUrl?, slug?,
 *                                         commissionPct? (null = usual), attributionDays?, isActive?}
 *   DELETE /admin/showcases/:id
 *   PUT    /admin/showcases/:id/items    {items: [{kind:'plan'|'provider', id}]} → replaces, in order
 *
 * The browser never says "this order came from a showcase": the commission
 * trigger finds the buyer's scan (order_showcase) and stamps the order.
 */
export const showcases = new Hono();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const SESSION_RE = /^[A-Za-z0-9_-]{8,64}$/;
const PERMISSION = "payments.read";
const MAX_ITEMS = 60;
const missing = (msg: string) => /qr_showcase|does not exist/i.test(msg);

function slugify(title: string): string {
  return title.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/&/g, "-and-").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60)
    .replace(/-+$/g, "") || "stay";
}

async function freeSlug(base: string, exceptId?: string): Promise<string> {
  const { data, error } = await db().from("qr_showcases").select("id,slug").like("slug", `${base}%`);
  if (error) throw error;
  const taken = new Set((data ?? []).filter((r: any) => r.id !== exceptId).map((r: any) => r.slug));
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

function text(v: unknown, max: number, field: string): string | null {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (s.length > max) throw badRequest(`${field} is too long.`);
  return s || null;
}

/** A room/table label off the QR: short, plain. */
function room(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const s = v.trim().slice(0, 24);
  return /^[\p{L}\p{N} ._#-]{1,24}$/u.test(s) ? s : null;
}

async function defaultPct(): Promise<number> {
  const { data } = await db().from("global_settings").select("value").eq("key", "showcase_default_commission_pct").maybeSingle();
  const n = Number(data?.value);
  return Number.isFinite(n) && n >= 0 && n <= 50 ? n : 7;
}

const ITEM_COLS = "id,plan_id,provider_id,sort_order";
const SHOWCASE_COLS = "id,slug,title,place_label,welcome,cover_url,commission_pct,attribution_days,is_active,created_at,updated_at";

// deno-lint-ignore no-explicit-any
const shape = (r: any) => ({
  id: r.id, slug: r.slug, title: r.title, placeLabel: r.place_label, welcome: r.welcome, coverUrl: r.cover_url,
  commissionPct: r.commission_pct == null ? null : Number(r.commission_pct),
  attributionDays: r.attribution_days, isActive: r.is_active,
  items: [...(r.qr_showcase_items ?? [])]
    .sort((a: any, b: any) => a.sort_order - b.sort_order)
    .map((i: any) => (i.plan_id ? { kind: "plan" as const, id: String(i.plan_id) } : { kind: "provider" as const, id: String(i.provider_id) })),
});

// ── Storefront ───────────────────────────────────────────────────────────────

showcases.get("/showcases/:slug", async (c) => {
  const slug = c.req.param("slug").toLowerCase();
  if (!SLUG_RE.test(slug) && !UUID_RE.test(slug)) throw notFound("Not found.");
  const col = UUID_RE.test(slug) ? "id" : "slug";
  const { data, error } = await db().from("qr_showcases")
    .select(`id,slug,title,place_label,welcome,cover_url,is_active,qr_showcase_items(${ITEM_COLS})`)
    .eq(col, slug).maybeSingle();
  if (error) {
    if (missing(error.message)) throw notFound("Not found.");
    throw new HttpError(503, "Could not read it.");
  }
  if (!data || !data.is_active) throw notFound("Not found.");
  const s = shape(data);
  // Whole businesses on it: what a card needs, for live ones only.
  const providerIds = s.items.filter((i) => i.kind === "provider").map((i) => i.id);
  const { data: provs } = providerIds.length
    ? await db().from("providers")
      .select("id,name,description,avatar_url,banner_url,gallery_urls,archetype_key,slug,status")
      .in("id", providerIds).in("status", ["active", "approved"])
    : { data: [] as any[] };
  c.header("Cache-Control", "public, max-age=60");
  return c.json({
    id: s.id, slug: s.slug, title: s.title, placeLabel: s.placeLabel, welcome: s.welcome, coverUrl: s.coverUrl,
    items: s.items,
    providers: (provs ?? []).map((p: any) => ({
      id: p.id, name: p.name, description: p.description, avatarUrl: p.avatar_url, bannerUrl: p.banner_url,
      galleryUrls: Array.isArray(p.gallery_urls) ? p.gallery_urls : [], archetypeKey: p.archetype_key, slug: p.slug ?? null,
    })),
  });
});

async function claimSession(userId: string, sessionId: string) {
  await db().from("qr_showcase_visits").update({ user_id: userId })
    .eq("session_id", sessionId).is("user_id", null);
}

showcases.post("/showcases/:id/visit", async (c) => {
  const id = c.req.param("id");
  if (!UUID_RE.test(id)) return c.json({ ok: false }, 400);
  const b = await c.req.json().catch(() => ({})) as { sessionId?: unknown; room?: unknown };
  const sessionId = typeof b.sessionId === "string" && SESSION_RE.test(b.sessionId) ? b.sessionId : null;
  let userId: string | null = null;
  if (c.req.header("authorization")) {
    try { userId = (await requireAccount(c)).id; } catch { userId = null; }
  }
  const { data: s } = await db().from("qr_showcases").select("id,is_active").eq("id", id).maybeSingle();
  if (!s || !s.is_active) return c.json({ ok: false }, 404);
  const r = room(b.room);

  // One scan per browser per showcase per hour is plenty; a newer room wins.
  if (sessionId) {
    const since = new Date(Date.now() - 3_600_000).toISOString();
    const { data: seen } = await db().from("qr_showcase_visits").select("id,room")
      .eq("showcase_id", id).eq("session_id", sessionId).gte("created_at", since).limit(1);
    if (seen?.length && (seen[0].room ?? null) === r) {
      if (userId) await claimSession(userId, sessionId);
      return c.json({ ok: true, dup: true });
    }
  }
  await db().from("qr_showcase_visits").insert({ showcase_id: id, session_id: sessionId, user_id: userId, room: r });
  if (userId && sessionId) await claimSession(userId, sessionId);
  return c.json({ ok: true });
});

showcases.post("/showcases/claim", async (c) => {
  const user = await requireAccount(c);
  const b = await c.req.json().catch(() => ({})) as { sessionId?: unknown };
  if (typeof b.sessionId !== "string" || !SESSION_RE.test(b.sessionId)) throw badRequest("Bad session.");
  const { error } = await db().from("qr_showcase_visits").update({ user_id: user.id })
    .eq("session_id", b.sessionId).is("user_id", null);
  if (error && !missing(error.message)) throw new HttpError(503, "Could not save it.");
  return c.json({ ok: true });
});

// ── Admin ────────────────────────────────────────────────────────────────────

const ORDER_TABLES: Array<[string, string, (r: any) => number]> = [
  ["provider_subscriptions", "price_cents,periods_paid", (r) => Number(r.price_cents || 0) * Math.max(1, Number(r.periods_paid || 1))],
  ["food_subscriptions", "weekly_price_cents,commitment_weeks", (r) => Number(r.weekly_price_cents || 0) * Math.max(1, Number(r.commitment_weeks || 1))],
  ["cleaning_subscriptions", "total_price_cents", (r) => Number(r.total_price_cents || 0)],
  ["rental_bookings", "total_cents", (r) => Number(r.total_cents || 0)],
];

interface Stats { scans: number; orders: number; revenueCents: number; commissionCents: number; rooms: Array<{ room: string; scans: number; orders: number }> }

async function statsFor(ids: string[], sinceIso: string): Promise<Map<string, Stats>> {
  const out = new Map<string, Stats>();
  for (const id of ids) out.set(id, { scans: 0, orders: 0, revenueCents: 0, commissionCents: 0, rooms: [] });
  if (!ids.length) return out;
  const rooms = new Map<string, Map<string, { scans: number; orders: number }>>();
  const bump = (id: string, rm: string | null, k: "scans" | "orders") => {
    if (!rm) return;
    const m = rooms.get(id) ?? new Map();
    rooms.set(id, m);
    const e = m.get(rm) ?? { scans: 0, orders: 0 };
    e[k] += 1;
    m.set(rm, e);
  };
  const { data: visits } = await db().from("qr_showcase_visits").select("showcase_id,room")
    .in("showcase_id", ids).gte("created_at", sinceIso).limit(20000);
  for (const v of (visits ?? []) as any[]) {
    const s = out.get(String(v.showcase_id));
    if (!s) continue;
    s.scans += 1;
    bump(String(v.showcase_id), v.room, "scans");
  }
  for (const [t, cols, value] of ORDER_TABLES) {
    const { data, error } = await db().from(t).select(`showcase_id,showcase_room,commission_pct,${cols}`)
      .in("showcase_id", ids).eq("payment_status", "paid").gte("created_at", sinceIso);
    if (error) continue;
    for (const r of (data ?? []) as any[]) {
      const s = out.get(String(r.showcase_id));
      if (!s) continue;
      const v = value(r) || 0;
      s.orders += 1;
      s.revenueCents += v;
      s.commissionCents += Math.round(v * (Number(r.commission_pct) || 0) / 100);
      bump(String(r.showcase_id), r.showcase_room, "orders");
    }
  }
  for (const [id, m] of rooms) {
    out.get(id)!.rooms = [...m.entries()].map(([room, e]) => ({ room, ...e }))
      .sort((a, b) => b.orders - a.orders || b.scans - a.scans).slice(0, 50);
  }
  return out;
}

showcases.get("/admin/showcases", async (c) => {
  await requireAdmin(c, PERMISSION);
  const { data, error } = await db().from("qr_showcases")
    .select(`${SHOWCASE_COLS},qr_showcase_items(${ITEM_COLS})`)
    .order("created_at", { ascending: false });
  if (error) {
    if (missing(error.message)) return c.json({ enabled: false, defaultPct: 7, rows: [] });
    throw new HttpError(503, "Could not read the QR showcases.");
  }
  const since = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const stats = await statsFor((data ?? []).map((r: any) => r.id), since);
  return c.json({
    enabled: true,
    defaultPct: await defaultPct(),
    rows: (data ?? []).map((r: any) => ({ ...shape(r), stats: stats.get(r.id) })),
  });
});

showcases.post("/admin/showcases", async (c) => {
  const admin = await requireAdmin(c, PERMISSION);
  const b = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  const title = text(b.title, 80, "Title");
  if (!title) throw badRequest("A showcase needs a title.");
  const slug = await freeSlug(slugify(title));
  const { data, error } = await db().from("qr_showcases").insert({
    title, slug, place_label: text(b.placeLabel, 120, "Place"),
    commission_pct: await defaultPct(), is_active: false, created_by: admin.id,
  }).select("id").single();
  if (error || !data) {
    if (error && missing(error.message)) throw new HttpError(503, "QR showcases are not switched on in the database yet.");
    throw new HttpError(503, "Could not create the showcase.");
  }
  return c.json({ ok: true, id: data.id, slug }, 201);
});

showcases.patch("/admin/showcases/:id", async (c) => {
  await requireAdmin(c, PERMISSION);
  const id = c.req.param("id");
  if (!UUID_RE.test(id)) throw notFound("Showcase not found.");
  const b = await c.req.json().catch(() => ({})) as Record<string, unknown>;
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() };
  if (b.title !== undefined) {
    const title = text(b.title, 80, "Title");
    if (!title) throw badRequest("A showcase needs a title.");
    patch.title = title;
  }
  if (b.placeLabel !== undefined) patch.place_label = text(b.placeLabel, 120, "Place");
  if (b.welcome !== undefined) patch.welcome = text(b.welcome, 600, "Welcome text");
  if (b.coverUrl !== undefined) {
    const u = text(b.coverUrl, 1000, "Cover");
    if (u !== null && !/^https:\/\//i.test(u)) throw badRequest("The cover must be an https:// link.");
    patch.cover_url = u;
  }
  if (b.slug !== undefined) {
    const s = slugify(String(b.slug ?? ""));
    if (!SLUG_RE.test(s)) throw badRequest("The address can only have letters, numbers and dashes.");
    if ((await freeSlug(s, id)) !== s) throw badRequest("Another showcase already uses that address.");
    patch.slug = s;
  }
  if (b.commissionPct !== undefined) {
    if (b.commissionPct === null || b.commissionPct === "") patch.commission_pct = null;
    else {
      const n = Number(b.commissionPct);
      if (!Number.isFinite(n) || n < 0 || n > 50) throw badRequest("Commission must be between 0 and 50%.");
      patch.commission_pct = Math.round(n * 100) / 100;
    }
  }
  if (b.attributionDays !== undefined) {
    const n = Number(b.attributionDays);
    if (!Number.isInteger(n) || n < 1 || n > 90) throw badRequest("Days must be a whole number from 1 to 90.");
    patch.attribution_days = n;
  }
  if (b.isActive !== undefined) patch.is_active = !!b.isActive;
  const { data, error } = await db().from("qr_showcases").update(patch).eq("id", id).select("id");
  if (error) throw new HttpError(503, "Could not save the showcase.");
  if (!data?.length) throw notFound("Showcase not found.");
  return c.json({ ok: true });
});

showcases.delete("/admin/showcases/:id", async (c) => {
  await requireAdmin(c, PERMISSION);
  const id = c.req.param("id");
  if (!UUID_RE.test(id)) throw notFound("Showcase not found.");
  // Orders keep their showcase_id (no foreign key): the history stays.
  const { error } = await db().from("qr_showcases").delete().eq("id", id);
  if (error) throw new HttpError(503, "Could not delete the showcase.");
  return c.json({ ok: true });
});

showcases.put("/admin/showcases/:id/items", async (c) => {
  await requireAdmin(c, PERMISSION);
  const id = c.req.param("id");
  if (!UUID_RE.test(id)) throw notFound("Showcase not found.");
  const b = await c.req.json().catch(() => ({})) as { items?: unknown };
  if (!Array.isArray(b.items)) throw badRequest("items must be a list.");
  const seen = new Set<string>();
  const items: Array<{ kind: "plan" | "provider"; id: string }> = [];
  for (const raw of b.items as any[]) {
    const kind = raw?.kind === "provider" ? "provider" : raw?.kind === "plan" ? "plan" : null;
    const itemId = String(raw?.id ?? "");
    if (!kind || !UUID_RE.test(itemId)) throw badRequest("Bad item.");
    const key = `${kind}:${itemId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ kind, id: itemId });
  }
  if (items.length > MAX_ITEMS) throw badRequest(`At most ${MAX_ITEMS} items on one showcase.`);

  const { data: s } = await db().from("qr_showcases").select("id").eq("id", id).maybeSingle();
  if (!s) throw notFound("Showcase not found.");
  const planIds = items.filter((i) => i.kind === "plan").map((i) => i.id);
  const provIds = items.filter((i) => i.kind === "provider").map((i) => i.id);
  if (planIds.length) {
    const { data } = await db().from("provider_plans").select("id").in("id", planIds);
    if ((data ?? []).length !== planIds.length) throw badRequest("Some of those offers no longer exist.");
  }
  if (provIds.length) {
    const { data } = await db().from("providers").select("id").in("id", provIds);
    if ((data ?? []).length !== provIds.length) throw badRequest("Some of those businesses no longer exist.");
  }

  const { error: delErr } = await db().from("qr_showcase_items").delete().eq("showcase_id", id);
  if (delErr) throw new HttpError(503, "Could not save the items.");
  if (items.length) {
    const { error } = await db().from("qr_showcase_items").insert(items.map((i, n) => ({
      showcase_id: id, sort_order: n,
      plan_id: i.kind === "plan" ? i.id : null,
      provider_id: i.kind === "provider" ? i.id : null,
    })));
    if (error) throw new HttpError(503, "Could not save the items.");
  }
  await db().from("qr_showcases").update({ updated_at: new Date().toISOString() }).eq("id", id);
  return c.json({ ok: true });
});
