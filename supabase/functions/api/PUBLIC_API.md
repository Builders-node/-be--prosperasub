# EverySub public catalog API (v1)

Read-only list of what EverySub sells, for other sites, apps and partners.
No key, any origin (CORS `*`, no cookies), answers cached for 5 minutes.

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
