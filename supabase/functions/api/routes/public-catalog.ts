import { Hono } from "hono";
import { db, fetchAll } from "../lib/db.ts";
import { badRequest, HttpError, notFound } from "../lib/http.ts";
import { calcRentalPrice, rentalDaysBetween } from "./rentals.ts";
import { apiAccess } from "../lib/apiAccess.ts";
import { openApiSpec } from "./openapi.ts";

/**
 * The public catalog API: what EverySub sells, for other sites, apps and
 * partners. Read-only, open CORS (index.ts gives /public/* its own
 * `Access-Control-Allow-Origin: *`, without cookies). A key is optional: without
 * one, 60 requests a minute per IP; with one (X-Api-Key), the partner's own
 * limit (lib/apiAccess.ts). Selling goes through routes/partner-api.ts.
 *
 *   GET /public/v1                     → what is here, in one JSON page
 *   GET /public/v1/products            ?category=&business=&q=&limit=&offset=
 *   GET /public/v1/products/:ref       ref = uuid or the address in words (beach-club-membership-1042)
 *   GET /public/v1/businesses          ?category=&q=&limit=&offset=
 *   GET /public/v1/businesses/:ref     ref = uuid or slug, with its products
 *   GET /public/v1/categories
 *
 * Only what the site itself shows to a signed-out visitor goes out: businesses
 * with status "active", their plans with status "active" and visibility
 * "public". Variants (a plan's sizes/frequencies) are nested in their plan.
 * Never: contact details, commission, the business's own price before markup,
 * owners, customers.
 */
export const publicCatalog = new Hono();
publicCatalog.use("/public/*", apiAccess(false));

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORDS_RE = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?(\d{1,12})$/;
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 50;
// Five minutes at the browser/CDN, so a partner's page load is not a query each time.
const CACHE = "public, max-age=300, s-maxage=300, stale-while-revalidate=600";

const PROVIDER_COLS = "id,name,slug,description,category_key,archetype_key,location,avatar_url,banner_url,gallery_urls,sort_order";
const PLAN_COLS = "id,provider_id,parent_plan_id,name,description,price_cents,currency,period,features,tags,gallery_urls,option_keys,sort_order,slug,public_no";

/** Production answers with everysub.net links; the api-dev function with dev.everysub.net. */
export function siteUrl(): string {
  const fromEnv = Deno.env.get("PUBLIC_SITE_URL");
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  const fn = (globalThis as { __fnName?: string }).__fnName;
  return fn === "api-dev" ? "https://dev.everysub.net" : "https://everysub.net";
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];

export const money = (cents: number | null | undefined, currency: string | null | undefined) =>
  cents === null || cents === undefined ? null : { amount: Math.round(Number(cents)) / 100, cents: Number(cents), currency: currency || "USD" };

function paging(c: { req: { query: (k: string) => string | undefined } }) {
  const rawLimit = c.req.query("limit");
  const rawOffset = c.req.query("offset");
  const limit = rawLimit === undefined ? DEFAULT_LIMIT : Number(rawLimit);
  const offset = rawOffset === undefined ? 0 : Number(rawOffset);
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw badRequest(`limit must be a whole number from 1 to ${MAX_LIMIT}.`);
  if (!Number.isInteger(offset) || offset < 0) throw badRequest("offset must be a whole number, 0 or more.");
  return { limit, offset };
}

const needle = (q: string | undefined) => (q ?? "").trim().toLowerCase().slice(0, 100);

interface Provider {
  id: string; name: string; slug: string | null; description: string | null; category_key: string | null;
  archetype_key: string | null; location: string | null; avatar_url: string | null; banner_url: string | null;
  gallery_urls: unknown; sort_order: number | null;
}
interface Plan {
  id: string; provider_id: string; parent_plan_id: string | null; name: string; description: string | null;
  price_cents: number | null; currency: string | null; period: string | null; features: unknown; tags: string[] | null;
  gallery_urls: unknown; option_keys: Record<string, unknown> | null; sort_order: number | null; slug: string | null; public_no: number | null;
}
interface Category { key: string; label: string; icon: string | null; image_url: string | null; sort_order: number | null }

async function must<T>(p: PromiseLike<{ data: T | null; error: { message: string } | null }>): Promise<T> {
  const { data, error } = await p;
  if (error) {
    console.error("[public-catalog]", error.message);
    throw new HttpError(503, "The catalog is unavailable right now.");
  }
  return data as T;
}

/** Everything that is live, in the order the site shows it. Small enough (hundreds of rows) to read whole. */
export async function loadCatalog() {
  const [providers, categories] = await Promise.all([
    must<Provider[]>(db().from("providers").select(PROVIDER_COLS).eq("status", "active")
      .order("sort_order", { ascending: true }).order("name", { ascending: true })),
    must<Category[]>(db().from("service_categories").select("key,label,icon,image_url,sort_order").eq("is_active", true)
      .order("sort_order", { ascending: true })),
  ]);
  const providerIds = providers.map((p) => p.id);
  const plans = providerIds.length
    ? await fetchAll<Plan>(() => db().from("provider_plans").select(PLAN_COLS)
      .in("provider_id", providerIds).eq("status", "active").eq("visibility", "public")
      .order("sort_order", { ascending: true }).order("id", { ascending: true }))
      .catch((e) => { console.error("[public-catalog]", e); throw new HttpError(503, "The catalog is unavailable right now."); })
    : [];
  return { providers, categories, plans };
}

type Catalog = Awaited<ReturnType<typeof loadCatalog>>;

function shapeCategory(cat: Category | undefined, key: string | null) {
  if (!key) return null;
  return { key, label: cat?.label ?? key };
}

function shapeBusiness(p: Provider, catalog: Catalog, site: string) {
  const cat = catalog.categories.find((c) => c.key === p.category_key);
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    description: p.description,
    category: shapeCategory(cat, p.category_key),
    location: p.location,
    logoUrl: p.avatar_url,
    bannerUrl: p.banner_url,
    images: strings(p.gallery_urls),
    url: `${site}/businesses/${p.slug || p.id}`,
  };
}

function addressOf(plan: Plan): string {
  if (plan.public_no === null || plan.public_no === undefined) return plan.id;
  return plan.slug ? `${plan.slug}-${plan.public_no}` : String(plan.public_no);
}

/** Top-level plans (an offer or a standalone plan) with their variants inside. */
export function shapeProducts(catalog: Catalog, site: string) {
  const providers = new Map(catalog.providers.map((p) => [p.id, p]));
  const children = new Map<string, Plan[]>();
  for (const plan of catalog.plans) {
    if (!plan.parent_plan_id) continue;
    const list = children.get(plan.parent_plan_id) ?? [];
    list.push(plan);
    children.set(plan.parent_plan_id, list);
  }
  return catalog.plans
    // A variant whose parent is hidden is not shown on the site either.
    .filter((plan) => !plan.parent_plan_id && providers.has(plan.provider_id))
    .map((plan) => {
      const provider = providers.get(plan.provider_id)!;
      const variants = (children.get(plan.id) ?? []).map((v) => ({
        id: v.id,
        name: v.name,
        price: money(v.price_cents, v.currency ?? plan.currency),
        period: v.period ?? plan.period,
        options: Object.fromEntries(Object.entries(v.option_keys ?? {}).map(([k, x]) => [k, String(x)])),
      }));
      // "From $40": the cheapest variant when there are variants, else the plan's own price.
      const prices = (variants.length ? variants.map((v) => v.price?.cents) : [plan.price_cents])
        .filter((x): x is number => typeof x === "number" && x > 0);
      const fromCents = prices.length ? Math.min(...prices) : null;
      const cat = catalog.categories.find((c) => c.key === provider.category_key);
      const images = strings(plan.gallery_urls);
      return {
        id: plan.id,
        number: plan.public_no,
        name: plan.name,
        description: plan.description,
        price: money(plan.price_cents, plan.currency),
        fromPrice: money(fromCents, plan.currency),
        period: plan.period,
        features: strings(plan.features),
        tags: strings(plan.tags),
        images: images.length ? images : strings(provider.gallery_urls).slice(0, 1),
        category: shapeCategory(cat, provider.category_key),
        business: { id: provider.id, name: provider.name, slug: provider.slug, url: `${site}/businesses/${provider.slug || provider.id}` },
        variants,
        url: `${site}/plans/${addressOf(plan)}`,
        _search: `${plan.name} ${plan.description ?? ""} ${provider.name} ${strings(plan.tags).join(" ")}`.toLowerCase(),
        _providerSlug: provider.slug,
      };
    });
}

export const strip = <T extends Record<string, unknown>>(row: T) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) if (!k.startsWith("_")) out[k] = v;
  return out;
};

const page = <T>(rows: T[], limit: number, offset: number) => ({
  data: rows.slice(offset, offset + limit),
  meta: { total: rows.length, limit, offset },
});

// ── Picking only what is needed ─────────────────────────────────────────────
//   ?ids=a,b,c        these items only, in this order (product: uuid, address or number; business: uuid or slug)
//   ?category=a,b     any of these categories   ?business=a,b   any of these businesses
//   ?tag=a,b          products with any of these tags
//   ?fields=name,price,url   only these fields (id is always there)
const MAX_LIST = 100;

/** A comma list from the query; `?x=a,b` and `?x=a&x=b` both work. Lower-cased, de-duplicated. */
function list(c: { req: { queries: (k: string) => string[] | undefined } }, key: string): string[] {
  const raw = (c.req.queries(key) ?? []).flatMap((v) => v.split(",")).map((v) => v.trim().toLowerCase()).filter(Boolean);
  const out = [...new Set(raw)];
  if (out.length > MAX_LIST) throw badRequest(`${key}: at most ${MAX_LIST} values.`);
  return out;
}

const PRODUCT_FIELDS = ["id", "number", "name", "description", "price", "fromPrice", "period", "features", "tags", "images", "category", "business", "variants", "url"] as const;
const BUSINESS_FIELDS = ["id", "name", "slug", "description", "category", "location", "logoUrl", "bannerUrl", "images", "url", "productCount", "products", "vehicleCount", "vehicles"] as const;

/** The fields asked for (id always included), or null for all. Unknown names are a 400 that lists the valid ones. */
function fieldsOf(c: Parameters<typeof list>[0], allowed: readonly string[]): string[] | null {
  const asked = (c.req.queries("fields") ?? []).flatMap((v) => v.split(",")).map((v) => v.trim()).filter(Boolean);
  if (!asked.length) return null;
  const byLower = new Map(allowed.map((f) => [f.toLowerCase(), f]));
  const bad = asked.filter((f) => !byLower.has(f.toLowerCase()));
  if (bad.length) throw badRequest(`Unknown field(s): ${bad.join(", ")}. Available: ${allowed.join(", ")}.`);
  return ["id", ...asked.map((f) => byLower.get(f.toLowerCase())!).filter((f) => f !== "id")];
}

function pick(row: Record<string, unknown>, fields: string[] | null): Record<string, unknown> {
  const clean = strip(row);
  if (!fields) return clean;
  const out: Record<string, unknown> = {};
  for (const f of fields) if (f in clean) out[f] = clean[f];
  return out;
}

type Product = ReturnType<typeof shapeProducts>[number];

/** Does a product answer to this reference: its uuid, a variant's uuid, its address in words, or its number? */
export function productMatches(r: Product, ref: string): boolean {
  if (UUID_RE.test(ref)) return r.id === ref || r.variants.some((v) => v.id === ref);
  const no = WORDS_RE.exec(ref)?.[1];
  return !!no && String(r.number) === no;
}

publicCatalog.get("/public/v1", (c) => {
  c.header("Cache-Control", CACHE);
  return c.json({
    name: "EverySub public catalog API",
    version: "v1",
    endpoints: {
      products: "/public/v1/products?ids=&category=&business=&tag=&q=&fields=&limit=50&offset=0",
      product: "/public/v1/products/{id or address, e.g. beach-club-membership-1042}?fields=",
      businesses: "/public/v1/businesses?ids=&category=&q=&fields=&limit=50&offset=0",
      business: "/public/v1/businesses/{id or slug}?fields=",
      categories: "/public/v1/categories",
      vehicles: "/public/v1/vehicles?ids=&business=&category=&seats=&q=&days=&from=&to=&include_unavailable=&fields=&limit=50&offset=0",
      vehicle: "/public/v1/vehicles/{id or address, e.g. jeep-wrangler-4x4-1007}?days=&from=&to=&fields=",
      vehicleAvailability: "/public/v1/vehicles/{id or address}/availability?from=&to=",
      openapi: "/public/v1/openapi.json",
      partner: "/partner/v1 (API key required): me, checkout-links, sales, report, webhook",
    },
    docs: `${siteUrl()}/developers`,
    selecting: {
      ids: "comma list: only these items, in this order",
      category: "comma list of category keys",
      business: "comma list of business ids or slugs",
      tag: "comma list: products with any of these tags",
      fields: { products: PRODUCT_FIELDS, businesses: BUSINESS_FIELDS, vehicles: VEHICLE_FIELDS },
    },
    notes: "Read-only. A key is optional here (X-Api-Key): without one, 60 requests a minute per IP. Prices are in the plan's currency; amount is in units, cents in cents. Responses are cached for 5 minutes.",
  });
});

publicCatalog.get("/public/v1/products", async (c) => {
  const { limit, offset } = paging(c);
  const ids = list(c, "ids");
  const categories = list(c, "category");
  const businesses = list(c, "business");
  const tags = list(c, "tag");
  const fields = fieldsOf(c, PRODUCT_FIELDS);
  const q = needle(c.req.query("q"));
  const catalog = await loadCatalog();
  let rows = shapeProducts(catalog, siteUrl());
  if (ids.length) {
    // In the order asked; a reference that matches nothing is simply absent.
    const picked: Product[] = [];
    for (const ref of ids) {
      const hit = rows.find((r) => productMatches(r, ref));
      if (hit && !picked.includes(hit)) picked.push(hit);
    }
    rows = picked;
  }
  if (categories.length) rows = rows.filter((r) => !!r.category && categories.includes(r.category.key.toLowerCase()));
  if (businesses.length) rows = rows.filter((r) => businesses.includes(r.business.id) || (!!r._providerSlug && businesses.includes(r._providerSlug)));
  if (tags.length) rows = rows.filter((r) => r.tags.some((t) => tags.includes(t.toLowerCase())));
  if (q) rows = rows.filter((r) => r._search.includes(q));
  c.header("Cache-Control", CACHE);
  const out = page(rows, limit, offset);
  return c.json({ ...out, data: out.data.map((r) => pick(r, fields)) });
});

publicCatalog.get("/public/v1/products/:ref", async (c) => {
  const ref = c.req.param("ref").trim().toLowerCase();
  const fields = fieldsOf(c, PRODUCT_FIELDS);
  const rows = shapeProducts(await loadCatalog(), siteUrl());
  // Its own id or address first; a variant's id opens its plan.
  const hit = rows.find((r) => r.id === ref) ?? rows.find((r) => productMatches(r, ref));
  if (!hit) throw notFound("Product not found.");
  c.header("Cache-Control", CACHE);
  return c.json({ data: pick(hit, fields) });
});

publicCatalog.get("/public/v1/businesses", async (c) => {
  const { limit, offset } = paging(c);
  const ids = list(c, "ids");
  const categories = list(c, "category");
  const fields = fieldsOf(c, BUSINESS_FIELDS);
  const q = needle(c.req.query("q"));
  const site = siteUrl();
  const catalog = await loadCatalog();
  const counts = new Map<string, number>();
  for (const p of catalog.plans) if (!p.parent_plan_id) counts.set(p.provider_id, (counts.get(p.provider_id) ?? 0) + 1);
  let providers = catalog.providers;
  if (ids.length) {
    providers = ids.map((ref) => catalog.providers.find((p) => p.id === ref || p.slug?.toLowerCase() === ref))
      .filter((p, i, all): p is Provider => !!p && all.indexOf(p) === i);
  }
  const cars = shapeVehicles(await loadVehicles(catalog), catalog, site);
  const carCount = new Map<string, number>();
  for (const v of cars) if (v.business) carCount.set(v.business.id, (carCount.get(v.business.id) ?? 0) + 1);
  let rows: Record<string, unknown>[] = providers
    .map((p) => ({ ...shapeBusiness(p, catalog, site), productCount: counts.get(p.id) ?? 0, vehicleCount: carCount.get(p.id) ?? 0 }))
    .filter((r) => !categories.length || (!!r.category && categories.includes(r.category.key.toLowerCase())))
    .filter((r) => !q || `${r.name} ${r.description ?? ""} ${r.location ?? ""}`.toLowerCase().includes(q));
  // Products inside a list only when asked for by name — they make the answer much bigger.
  if (fields?.includes("products")) {
    const all = shapeProducts(catalog, site);
    rows = rows.map((r) => ({ ...r, products: all.filter((x) => x.business.id === r.id).map(strip) }));
  }
  if (fields?.includes("vehicles")) {
    rows = rows.map((r) => ({ ...r, vehicles: cars.filter((v) => v.business?.id === r.id).map(strip) }));
  }
  c.header("Cache-Control", CACHE);
  const out = page(rows, limit, offset);
  return c.json({ ...out, data: out.data.map((r) => pick(r, fields)) });
});

publicCatalog.get("/public/v1/businesses/:ref", async (c) => {
  const ref = c.req.param("ref").trim().toLowerCase();
  const fields = fieldsOf(c, BUSINESS_FIELDS);
  const site = siteUrl();
  const catalog = await loadCatalog();
  const provider = catalog.providers.find((p) => p.id === ref || p.slug?.toLowerCase() === ref);
  if (!provider) throw notFound("Business not found.");
  const products = shapeProducts(catalog, site).filter((r) => r.business.id === provider.id).map(strip);
  c.header("Cache-Control", CACHE);
  const vehicles = shapeVehicles(await loadVehicles(catalog), catalog, site).filter((v) => v.business?.id === provider.id).map(strip);
  return c.json({ data: pick({ ...shapeBusiness(provider, catalog, site), productCount: products.length, products, vehicleCount: vehicles.length, vehicles }, fields) });
});

publicCatalog.get("/public/v1/categories", async (c) => {
  const catalog = await loadCatalog();
  const counts = new Map<string, number>();
  const providerCat = new Map(catalog.providers.map((p) => [p.id, p.category_key]));
  for (const p of catalog.plans) {
    if (p.parent_plan_id) continue;
    const key = providerCat.get(p.provider_id);
    if (key) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  c.header("Cache-Control", CACHE);
  return c.json({
    data: catalog.categories
      .filter((cat) => (counts.get(cat.key) ?? 0) > 0)
      .map((cat) => ({ key: cat.key, label: cat.label, icon: cat.icon, imageUrl: cat.image_url, productCount: counts.get(cat.key) ?? 0 })),
  });
});

// ── Rental cars ─────────────────────────────────────────────────────────────
//   GET /public/v1/vehicles        ?ids=&business=&category=&q=&seats=&days=&from=&to=&fields=&limit=&offset=
//   GET /public/v1/vehicles/:ref   ref = uuid, address in words (jeep-wrangler-4x4-1007) or number
// Same rule as the site: status "public", from a business that is active (or
// from no business at all — platform-owned cars). Prices are per day/week/month.

const VEHICLE_COLS = "id,provider_id,name,brand,model,year,seats,transmission,fuel_type,air_conditioning,luggage_capacity,description,daily_price_cents,weekly_price_cents,monthly_price_cents,image_url,gallery_urls,category_key,sort_order,slug,public_no";
const VEHICLE_FIELDS = ["id", "number", "name", "brand", "model", "year", "seats", "transmission", "fuel", "airConditioning", "luggage", "description", "price", "quote", "available", "images", "category", "business", "url"] as const;

interface Vehicle {
  id: string; provider_id: string | null; name: string; brand: string | null; model: string | null; year: number | null;
  seats: number | null; transmission: string | null; fuel_type: string | null; air_conditioning: boolean | null;
  luggage_capacity: number | null; description: string | null; daily_price_cents: number | null; weekly_price_cents: number | null;
  monthly_price_cents: number | null; image_url: string | null; gallery_urls: unknown; category_key: string | null;
  sort_order: number | null; slug: string | null; public_no: number | null;
}

/** The cars on show, and the transport unit's own types (Cars, Motorbikes, Boats — `rental_categories`). */
export async function loadVehicles(catalog: Catalog): Promise<{ vehicles: Vehicle[]; types: Map<string, string> }> {
  const [rows, types] = await Promise.all([
    must<Vehicle[]>(db().from("rental_vehicles").select(VEHICLE_COLS).eq("status", "public")
      .order("sort_order", { ascending: true }).order("name", { ascending: true })),
    // The labels are a nicety: without the table, the key stands in.
    db().from("rental_categories").select("key,label").then(({ data }) => (data ?? []) as { key: string; label: string }[]),
  ]);
  const live = new Set(catalog.providers.map((p) => p.id));
  return {
    vehicles: rows.filter((v) => !v.provider_id || live.has(v.provider_id)),
    types: new Map(types.map((t) => [t.key, t.label])),
  };
}

export function shapeVehicles(loaded: { vehicles: Vehicle[]; types: Map<string, string> }, catalog: Catalog, site: string, days: number | null = null, busy: Set<string> | null = null) {
  const { vehicles, types } = loaded;
  const providers = new Map(catalog.providers.map((p) => [p.id, p]));
  return vehicles.map((v) => {
    const provider = v.provider_id ? providers.get(v.provider_id) : undefined;
    const images = [...new Set([v.image_url, ...strings(v.gallery_urls)].filter((x): x is string => !!x))];
    const address = v.public_no === null || v.public_no === undefined ? v.id : (v.slug ? `${v.slug}-${v.public_no}` : String(v.public_no));
    return {
      id: v.id,
      number: v.public_no,
      name: v.name,
      brand: v.brand,
      model: v.model,
      year: v.year,
      seats: v.seats,
      transmission: v.transmission,
      fuel: v.fuel_type,
      airConditioning: v.air_conditioning,
      luggage: v.luggage_capacity,
      description: v.description,
      price: {
        day: money(v.daily_price_cents, "USD"),
        // What the site and checkout charge: a week never costs more than seven days.
        week: money(v.weekly_price_cents && v.daily_price_cents ? Math.min(v.weekly_price_cents, v.daily_price_cents * 7) : v.weekly_price_cents, "USD"),
        month: money(v.monthly_price_cents, "USD"),
      },
      // The price for the days asked (?days= or ?from=&to=), by the same rule
      // checkout charges (routes/rentals.ts calcRentalPrice). null when no days were given.
      quote: days ? quoteFor(v, days) : null,
      // Free on the dates asked (?from=&to=)? null when no dates were given.
      available: busy ? !busy.has(v.id) : null,
      images,
      category: v.category_key ? { key: v.category_key, label: types.get(v.category_key) ?? v.category_key } : null,
      business: provider ? { id: provider.id, name: provider.name, slug: provider.slug, url: `${site}/businesses/${provider.slug || provider.id}` } : null,
      url: `${site}/cars/${address}`,
      _search: `${v.name} ${v.brand ?? ""} ${v.model ?? ""} ${v.description ?? ""} ${provider?.name ?? ""}`.toLowerCase(),
      _providerSlug: provider?.slug ?? null,
    };
  });
}

type CarRow = ReturnType<typeof shapeVehicles>[number];

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DAYS = 365;

/** ?days=N, or ?from=YYYY-MM-DD&to=YYYY-MM-DD (both days counted, like the site), or null. */
function daysOf(c: { req: { query: (k: string) => string | undefined } }): number | null {
  const raw = c.req.query("days");
  const from = c.req.query("from")?.trim();
  const to = c.req.query("to")?.trim();
  if (raw !== undefined && (from || to)) throw badRequest("Send either days, or from and to — not both.");
  if (raw !== undefined) {
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 1 || n > MAX_DAYS) throw badRequest(`days must be a whole number from 1 to ${MAX_DAYS}.`);
    return n;
  }
  if (!from && !to) return null;
  if (!from || !to || !ISO_DATE.test(from) || !ISO_DATE.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw badRequest("from and to must both be dates as YYYY-MM-DD.");
  }
  if (to < from) throw badRequest("to must be on or after from.");
  const n = rentalDaysBetween(from, to);
  if (n > MAX_DAYS) throw badRequest(`At most ${MAX_DAYS} days.`);
  return n;
}

/** ?from=&to= as a range, or null (days alone have no dates to check). Validation is daysOf's. */
function rangeOf(c: { req: { query: (k: string) => string | undefined } }): { from: string; to: string } | null {
  const from = c.req.query("from")?.trim();
  const to = c.req.query("to")?.trim();
  return from && to ? { from, to } : null;
}

// Same hold rule as the site's date picker (frontend features/vehicles/lib/availability.ts):
// paid or confirmed bookings hold for good; an unpaid checkout holds 24 h once it
// has a payment reference, 20 min without one; cancelled and deleted ones never.
const HELD_STATUSES = new Set(["paid", "confirmed", "active", "completed"]);
function stillHolds(b: { status: string | null; payment_status: string | null; payment_reference: string | null; created_at: string | null }, now: number) {
  if (b.payment_status === "paid") return true;
  if (b.status && HELD_STATUSES.has(b.status)) return true;
  const created = b.created_at ? Date.parse(b.created_at) : NaN;
  if (Number.isNaN(created)) return true;
  const age = now - created;
  return b.payment_reference ? age < 24 * 3_600_000 : age < 20 * 60_000;
}

/** The ids of cars booked or blocked (service, repair) on any day of the range, both ends included. */
export async function busyVehicles(ids: string[], range: { from: string; to: string }): Promise<Set<string>> {
  const busy = new Set<string>();
  if (!ids.length) return busy;
  const [bookings, blocks] = await Promise.all([
    db().from("rental_bookings").select("vehicle_id,status,payment_status,payment_reference,created_at")
      .in("vehicle_id", ids).neq("status", "cancelled").is("deleted_at", null)
      .lte("start_date", range.to).gte("end_date", range.from),
    db().from("rental_blocks").select("vehicle_id")
      .in("vehicle_id", ids).lte("start_date", range.to).gte("end_date", range.from),
  ]);
  // Without the bookings we cannot promise a car is free: fail rather than offer a taken one.
  if (bookings.error) {
    console.error("[public-catalog] bookings", bookings.error.message);
    throw new HttpError(503, "Availability is unavailable right now.");
  }
  const now = Date.now();
  for (const b of bookings.data ?? []) if (stillHolds(b, now)) busy.add(String(b.vehicle_id));
  // rental_blocks is missing before the operations migration: then there are none.
  for (const b of blocks.data ?? []) busy.add(String(b.vehicle_id));
  return busy;
}

function quoteFor(v: Vehicle, days: number) {
  if (!v.daily_price_cents && !v.weekly_price_cents && !v.monthly_price_cents) return null;
  const p = calcRentalPrice(v, days);
  return {
    days,
    total: money(p.totalCents, "USD"),
    perDay: money(p.effectiveDailyRate, "USD"),
    // By days and weeks, before the monthly cap; discount is what the cap saves.
    withoutDiscount: money(p.subtotalCents, "USD"),
    discount: money(p.discountCents, "USD"),
    discountPct: p.discountPct,
  };
}

export function vehicleMatches(r: { id: string; number: number | null }, ref: string): boolean {
  if (UUID_RE.test(ref)) return r.id === ref;
  const no = WORDS_RE.exec(ref)?.[1];
  return !!no && String(r.number) === no;
}

publicCatalog.get("/public/v1/vehicles", async (c) => {
  const { limit, offset } = paging(c);
  const ids = list(c, "ids");
  const businesses = list(c, "business");
  const categories = list(c, "category");
  const fields = fieldsOf(c, VEHICLE_FIELDS);
  const q = needle(c.req.query("q"));
  const rawSeats = c.req.query("seats");
  const minSeats = rawSeats === undefined ? null : Number(rawSeats);
  if (minSeats !== null && (!Number.isInteger(minSeats) || minSeats < 1)) throw badRequest("seats must be a whole number, 1 or more.");
  const days = daysOf(c);
  const range = rangeOf(c);
  // With dates, cars taken on any of those days are left out; ?include_unavailable=true keeps them, marked available:false.
  const keepTaken = c.req.query("include_unavailable") === "true";
  const catalog = await loadCatalog();
  const loaded = await loadVehicles(catalog);
  const busy = range ? await busyVehicles(loaded.vehicles.map((v) => v.id), range) : null;
  let rows = shapeVehicles(loaded, catalog, siteUrl(), days, busy);
  if (busy && !keepTaken) rows = rows.filter((r) => r.available !== false);
  if (ids.length) {
    const picked: CarRow[] = [];
    for (const ref of ids) {
      const hit = rows.find((r) => vehicleMatches(r, ref));
      if (hit && !picked.includes(hit)) picked.push(hit);
    }
    rows = picked;
  }
  if (businesses.length) rows = rows.filter((r) => !!r.business && (businesses.includes(r.business.id) || (!!r._providerSlug && businesses.includes(r._providerSlug))));
  if (categories.length) rows = rows.filter((r) => !!r.category && categories.includes(r.category.key.toLowerCase()));
  if (minSeats !== null) rows = rows.filter((r) => (r.seats ?? 0) >= minSeats);
  if (q) rows = rows.filter((r) => r._search.includes(q));
  c.header("Cache-Control", CACHE);
  const out = page(rows, limit, offset);
  return c.json({ ...out, data: out.data.map((r) => pick(r, fields)) });
});

publicCatalog.get("/public/v1/vehicles/:ref", async (c) => {
  const ref = c.req.param("ref").trim().toLowerCase();
  const fields = fieldsOf(c, VEHICLE_FIELDS);
  const days = daysOf(c);
  const range = rangeOf(c);
  const catalog = await loadCatalog();
  const loaded = await loadVehicles(catalog);
  const target = loaded.vehicles.filter((v) => vehicleMatches({ id: v.id, number: v.public_no }, ref));
  const busy = range ? await busyVehicles(target.map((v) => v.id), range) : null;
  // One car asked for by name: answered with available:false rather than hidden.
  const hit = shapeVehicles({ ...loaded, vehicles: target }, catalog, siteUrl(), days, busy)[0];
  if (!hit) throw notFound("Vehicle not found.");
  c.header("Cache-Control", CACHE);
  return c.json({ data: pick(hit, fields) });
});

// ── A car's calendar ────────────────────────────────────────────────────────
//   GET /public/v1/vehicles/:ref/availability?from=YYYY-MM-DD&to=YYYY-MM-DD
// The taken days only, as ranges (both ends included) — never who booked or
// why. Default: today and the next 89 days; at most 366 days at a time.

const MAX_CALENDAR_DAYS = 366;

const todayHN = () => new Intl.DateTimeFormat("en-CA", { timeZone: "America/Tegucigalpa", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
const addDays = (iso: string, n: number) => new Date(Date.parse(`${iso}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Ranges that touch or overlap become one; clipped to the window asked for. */
export function mergeRanges(ranges: { from: string; to: string }[], window: { from: string; to: string }) {
  const clipped = ranges
    .map((r) => ({ from: r.from < window.from ? window.from : r.from, to: r.to > window.to ? window.to : r.to }))
    .filter((r) => r.from <= r.to)
    .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0));
  const out: { from: string; to: string }[] = [];
  for (const r of clipped) {
    const last = out[out.length - 1];
    if (last && r.from <= addDays(last.to, 1)) { if (r.to > last.to) last.to = r.to; } else out.push({ ...r });
  }
  return out;
}

publicCatalog.get("/public/v1/vehicles/:ref/availability", async (c) => {
  const ref = c.req.param("ref").trim().toLowerCase();
  const from = c.req.query("from")?.trim() || todayHN();
  const to = c.req.query("to")?.trim() || addDays(from, 89);
  if (!ISO_DATE.test(from) || !ISO_DATE.test(to) || Number.isNaN(Date.parse(from)) || Number.isNaN(Date.parse(to))) {
    throw badRequest("from and to must be dates as YYYY-MM-DD.");
  }
  if (to < from) throw badRequest("to must be on or after from.");
  if (rentalDaysBetween(from, to) > MAX_CALENDAR_DAYS) throw badRequest(`At most ${MAX_CALENDAR_DAYS} days at a time.`);
  const catalog = await loadCatalog();
  const loaded = await loadVehicles(catalog);
  const car = loaded.vehicles.find((v) => vehicleMatches({ id: v.id, number: v.public_no }, ref));
  if (!car) throw notFound("Vehicle not found.");
  const [bookings, blocks] = await Promise.all([
    db().from("rental_bookings").select("start_date,end_date,status,payment_status,payment_reference,created_at")
      .eq("vehicle_id", car.id).neq("status", "cancelled").is("deleted_at", null)
      .lte("start_date", to).gte("end_date", from),
    db().from("rental_blocks").select("start_date,end_date").eq("vehicle_id", car.id).lte("start_date", to).gte("end_date", from),
  ]);
  if (bookings.error) {
    console.error("[public-catalog] calendar", bookings.error.message);
    throw new HttpError(503, "Availability is unavailable right now.");
  }
  const now = Date.now();
  const taken = [
    ...(bookings.data ?? []).filter((b) => stillHolds(b, now)),
    ...(blocks.data ?? []),
  ].map((r) => ({ from: String(r.start_date), to: String(r.end_date) }));
  const busy = mergeRanges(taken, { from, to });
  // Short: a booking made a minute ago must show up soon.
  c.header("Cache-Control", "public, max-age=60");
  return c.json({ data: { id: car.id, number: car.public_no, from, to, busy, free: busy.length === 0 } });
});

publicCatalog.get("/public/v1/openapi.json", (c) => {
  c.header("Cache-Control", CACHE);
  const fn = (globalThis as { __fnName?: string }).__fnName || "api";
  return c.json(openApiSpec(`https://igbytraidldkhhamsfdo.supabase.co/functions/v1/${fn}`, siteUrl()));
});
