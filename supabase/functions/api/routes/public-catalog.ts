import { Hono } from "hono";
import { db, fetchAll } from "../lib/db.ts";
import { badRequest, HttpError, notFound } from "../lib/http.ts";

/**
 * The public catalog API: what EverySub sells, for other sites, apps and
 * partners. Read-only, no key, open CORS (index.ts gives /public/* its own
 * `Access-Control-Allow-Origin: *`, without cookies).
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORDS_RE = /^(?:[a-z0-9]+(?:-[a-z0-9]+)*-)?(\d{1,12})$/;
const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 50;
// Five minutes at the browser/CDN, so a partner's page load is not a query each time.
const CACHE = "public, max-age=300, s-maxage=300, stale-while-revalidate=600";

const PROVIDER_COLS = "id,name,slug,description,category_key,archetype_key,location,avatar_url,banner_url,gallery_urls,sort_order";
const PLAN_COLS = "id,provider_id,parent_plan_id,name,description,price_cents,currency,period,features,tags,gallery_urls,option_keys,sort_order,slug,public_no";

/** Production answers with everysub.net links; the api-dev function with dev.everysub.net. */
function siteUrl(): string {
  const fromEnv = Deno.env.get("PUBLIC_SITE_URL");
  if (fromEnv) return fromEnv.replace(/\/+$/, "");
  const fn = (globalThis as { __fnName?: string }).__fnName;
  return fn === "api-dev" ? "https://dev.everysub.net" : "https://everysub.net";
}

const strings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];

const money = (cents: number | null | undefined, currency: string | null | undefined) =>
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
async function loadCatalog() {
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
function shapeProducts(catalog: Catalog, site: string) {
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

const strip = <T extends Record<string, unknown>>(row: T) => {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) if (!k.startsWith("_")) out[k] = v;
  return out;
};

const page = <T>(rows: T[], limit: number, offset: number) => ({
  data: rows.slice(offset, offset + limit),
  meta: { total: rows.length, limit, offset },
});

publicCatalog.get("/public/v1", (c) => {
  c.header("Cache-Control", CACHE);
  return c.json({
    name: "EverySub public catalog API",
    version: "v1",
    endpoints: {
      products: "/public/v1/products?category=&business=&q=&limit=50&offset=0",
      product: "/public/v1/products/{id or address, e.g. beach-club-membership-1042}",
      businesses: "/public/v1/businesses?category=&q=&limit=50&offset=0",
      business: "/public/v1/businesses/{id or slug}",
      categories: "/public/v1/categories",
    },
    notes: "Read-only, no key needed. Prices are in the plan's currency; amount is in units, cents in cents. Responses are cached for 5 minutes.",
  });
});

publicCatalog.get("/public/v1/products", async (c) => {
  const { limit, offset } = paging(c);
  const category = c.req.query("category")?.trim();
  const business = c.req.query("business")?.trim();
  const q = needle(c.req.query("q"));
  const site = siteUrl();
  const catalog = await loadCatalog();
  let rows = shapeProducts(catalog, site);
  if (category) rows = rows.filter((r) => r.category?.key === category);
  if (business) rows = rows.filter((r) => r.business.id === business || r._providerSlug === business);
  if (q) rows = rows.filter((r) => r._search.includes(q));
  c.header("Cache-Control", CACHE);
  const out = page(rows, limit, offset);
  return c.json({ ...out, data: out.data.map(strip) });
});

publicCatalog.get("/public/v1/products/:ref", async (c) => {
  const ref = c.req.param("ref").trim().toLowerCase();
  const no = UUID_RE.test(ref) ? null : WORDS_RE.exec(ref)?.[1];
  if (!UUID_RE.test(ref) && !no) throw notFound("Product not found.");
  const rows = shapeProducts(await loadCatalog(), siteUrl());
  const hit = rows.find((r) => (UUID_RE.test(ref) ? r.id === ref : String(r.number) === no))
    // A variant's id opens its plan.
    ?? (UUID_RE.test(ref) ? rows.find((r) => r.variants.some((v) => v.id === ref)) : undefined);
  if (!hit) throw notFound("Product not found.");
  c.header("Cache-Control", CACHE);
  return c.json({ data: strip(hit) });
});

publicCatalog.get("/public/v1/businesses", async (c) => {
  const { limit, offset } = paging(c);
  const category = c.req.query("category")?.trim();
  const q = needle(c.req.query("q"));
  const site = siteUrl();
  const catalog = await loadCatalog();
  const counts = new Map<string, number>();
  for (const p of catalog.plans) if (!p.parent_plan_id) counts.set(p.provider_id, (counts.get(p.provider_id) ?? 0) + 1);
  let rows = catalog.providers
    .map((p) => ({ ...shapeBusiness(p, catalog, site), productCount: counts.get(p.id) ?? 0 }));
  if (category) rows = rows.filter((r) => r.category?.key === category);
  if (q) rows = rows.filter((r) => `${r.name} ${r.description ?? ""} ${r.location ?? ""}`.toLowerCase().includes(q));
  c.header("Cache-Control", CACHE);
  return c.json(page(rows, limit, offset));
});

publicCatalog.get("/public/v1/businesses/:ref", async (c) => {
  const ref = c.req.param("ref").trim();
  const site = siteUrl();
  const catalog = await loadCatalog();
  const provider = catalog.providers.find((p) => p.id === ref || (p.slug && p.slug === ref.toLowerCase()));
  if (!provider) throw notFound("Business not found.");
  const products = shapeProducts(catalog, site).filter((r) => r.business.id === provider.id).map(strip);
  c.header("Cache-Control", CACHE);
  return c.json({ data: { ...shapeBusiness(provider, catalog, site), products } });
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
