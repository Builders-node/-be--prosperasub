# EverySub public catalog API (v1)

Read-only list of what EverySub sells, for other sites, apps and partners.
Any origin (CORS `*`, no cookies), answers cached for 5 minutes. A key is
optional here: without one, 60 requests a minute per IP; with one
(`X-Api-Key`), the partner's own limit. Selling goes through the partner API
(below). Full reference: `GET /public/v1/openapi.json`, drawn as docs on the
site at `/developers`.

Base URL

- production: `https://igbytraidldkhhamsfdo.supabase.co/functions/v1/api/public/v1`
- dev:        `https://igbytraidldkhhamsfdo.supabase.co/functions/v1/api-dev/public/v1`

| Request | What comes back |
|---|---|
| `GET /` | the list of endpoints |
| `GET /products?ids=&category=&business=&tag=&q=&fields=&limit=50&offset=0` | products (plans), variants nested |
| `GET /products/{id or address}` | one product; address = the words in its link, e.g. `beach-club-membership-1048` |
| `GET /businesses?ids=&category=&q=&fields=&limit=50&offset=0` | businesses, with `productCount` |
| `GET /businesses/{id or slug}` | one business with its products |
| `GET /categories` | categories that have at least one product |
| `GET /vehicles?ids=&business=&category=&seats=&q=&fields=&limit=50&offset=0` | rental cars |
| `GET /vehicles/{id or address}` | one car; address e.g. `jeep-wrangler-4x4-1007`, or just the number |
| `GET /vehicles/{id or address}/availability?from=&to=` | the car's taken days as ranges (default: today + 89 days, at most 366) |
| `GET /openapi.json` | the OpenAPI 3.1 description of everything here |

`q` searches name, description, business name and tags; `limit` is 1–100.

## Picking only what you need

| Parameter | Works on | What it does |
|---|---|---|
| `ids=a,b,c` | products, businesses | only these items, in this order. Products: uuid, address (`meal-plan-1060`) or number (`1060`); a variant's uuid gives its plan. Businesses: uuid or slug. Unknown ones are skipped. |
| `category=a,b` | products, businesses | any of these category keys |
| `business=a,b` | products | any of these businesses (uuid or slug) |
| `tag=a,b` | products | products with any of these tags |
| `fields=name,price,url` | every product/business answer | only these fields; `id` always comes too. An unknown field is a 400 that lists the valid ones. |

Every list parameter also works repeated (`?category=a&category=b`); at most 100 values.

Product fields: `id, number, name, description, price, fromPrice, period, features, tags, images, category, business, variants, url`.
Business fields: `id, name, slug, description, category, location, logoUrl, bannerUrl, images, url, productCount, products`
(`products` comes in a list only when named in `fields`).

Vehicle fields: `id, number, name, brand, model, year, seats, transmission, fuel, airConditioning, luggage, description, price, images, category, business, url`.
A car's `price` is `{ day, week, month }`, each `{ amount, cents, currency }` or `null` when not offered.
`seats=5` keeps cars with at least 5 seats.

**Price for a number of days.** Add `days=10`, or `from=2026-12-20&to=2026-12-29` (both days count, like the site), to `/vehicles` or `/vehicles/{ref}`. Each car then has
`quote: { days, total, perDay, withoutDiscount, discount, discountPct }`, calculated by exactly the rule checkout charges:
weeks at the weekly price (never more than 7 days), leftover days at the daily price (never more than a week), and each 30 days capped at the monthly price.
Without days, `quote` is `null`. `days` is 1–365.

**Only free cars.** With `from` and `to`, cars that are booked or blocked (service, repair) on any of those days are left out of `/vehicles`, by the same rule as the site's date picker: paid/confirmed bookings always hold, an unpaid checkout holds 24 h once it has a payment reference and 20 min without one, cancelled ones never.
Each car has `available: true`; add `include_unavailable=true` to keep the taken ones too, marked `available: false`. `/vehicles/{ref}` with dates always answers, with `available` true or false.
With `days` alone there are no dates to check, so `available` is `null`. Businesses also have `vehicleCount` and `vehicles` (in a list only when named in `fields`).

Examples:

```
/public/v1/products?ids=meal-plan-1060,beach-club-membership-1048&fields=name,fromPrice,url
/public/v1/products?category=diving&tag=beginner&fields=name,price,images
/public/v1/businesses?ids=scuba-shop,elias-cuisine&fields=name,logoUrl,products
/public/v1/vehicles?seats=5&fields=name,price,images,url
/public/v1/vehicles?days=10&fields=name,quote,url
/public/v1/vehicles?from=2026-12-20&to=2026-12-26&fields=name,quote,url
```

Lists answer `{ data: [...], meta: { total, limit, offset } }`; single items `{ data }`;
errors `{ statusCode, message }`.

A product:

```json
{
  "id": "7028a414-…", "number": 1060, "name": "Meal Plan", "description": "…",
  "price": { "amount": 45, "cents": 4500, "currency": "USD" },
  "fromPrice": { "amount": 45, "cents": 4500, "currency": "USD" },
  "period": "weekly", "features": ["…"], "tags": ["balanced"], "images": ["https://…"],
  "category": { "key": "meal_subscription", "label": "Meal Subscription" },
  "business": { "id": "…", "name": "Elias Cuisine", "slug": "elias-cuisine", "url": "https://everysub.net/businesses/elias-cuisine" },
  "variants": [{ "id": "…", "name": "Mon-Fri: 1 Time", "price": { … }, "period": "weekly", "options": { "days": "5", "meals_per_day": "1" } }],
  "url": "https://everysub.net/plans/meal-plan-1060"
}
```

`period` is `monthly`, `weekly`, `yearly` or `one_time`. `fromPrice` is the
cheapest variant ("from $45"), or the plan's own price when it has none.

What goes out: only active businesses, and their active plans marked public —
exactly what a signed-out visitor sees on the site. Never contact details,
commission, the business's price before markup, owners or customers.

Example:

```js
const r = await fetch("https://igbytraidldkhhamsfdo.supabase.co/functions/v1/api/public/v1/products?category=diving");
const { data } = await r.json();
```

Code: `routes/public-catalog.ts`.

## Keys and limits

Send `X-Api-Key: es_live_…` (or `Authorization: Bearer es_live_…`). Keys are
made by an admin at `/admin/api-partners` and shown once; the database keeps
only their SHA-256 (`api_partners`, migration `20261218120000_partner_api.sql`).
Every answer carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and
`X-RateLimit-Reset`; over the limit: `429` with `Retry-After`. No key: 60 a
minute per IP (`PUBLIC_API_ANON_PER_MIN`). A revoked or replaced key stops
working within a minute (lookups are cached per isolate for 60 s).

## Partner API (`/partner/v1`, key required) — routes/partner-api.ts

| Request | What it does |
|---|---|
| `GET /me` | the partner's account: ref code, commission, limit, webhook |
| `POST /checkout-links` | `{ product }` or `{ vehicle, from, to }`, plus `reference` (the partner's own order id). Returns a link to everysub.net that carries `?partner=<ref code>&partner_ref=<reference>`. A car is priced and checked for the dates (409 if taken). |
| `GET /sales?from=&to=&type=&status=&reference=` | orders the partner's links brought, newest first. Never customer details. |
| `GET /sales/{id}` | one of them |
| `GET /report?from=&to=` | counts, paid amount and commission (paid orders only) |
| `GET /webhook` · `PUT /webhook {url}` · `DELETE /webhook` · `POST /webhook/test` | the webhook; the signing secret is returned once |
| `GET /events` | the last webhook events and how their delivery went |

How a sale is credited: the site keeps `partner` and `partner_ref` from the link
for 30 days (frontend `lib/attribution.ts`). A subscription carries them in
`metadata.attribution`; a car booking sends them to `POST /rentals/bookings`.
The trigger `stamp_api_partner` sets `partner_id`, `partner_ref` and
`partner_commission_pct` (the rate at that moment) — a browser can never set
them itself.

Webhooks: the triggers `queue_api_partner_event` put `subscription.*` /
`booking.*` `created`, `paid` and `cancelled` into `api_partner_events`; pg_cron
calls `POST /cron/partner-webhooks` every minute while any is due (key
`partner_webhooks_key` in Vault). Each POST is signed:
`X-EverySub-Signature: t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`.
Retries after 1, 5, 15, 60, 180, 720, 1440 minutes, then given up.

## Admin (`/admin/api-partners`, site login with an admin role)

`GET` list with sales totals · `POST {name, commissionPct, rateLimitPerMinute, contactEmail, refCode, notes}` (returns `apiKey` once) ·
`PATCH /{id}` (same fields, `status: active|revoked`) · `POST /{id}/rotate-key` (new `apiKey`, old one stops).
