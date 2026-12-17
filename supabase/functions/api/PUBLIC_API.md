# EverySub public catalog API (v1)

Read-only list of what EverySub sells, for other sites, apps and partners.
No key, any origin (CORS `*`, no cookies), answers cached for 5 minutes.

Base URL

- production: `https://igbytraidldkhhamsfdo.supabase.co/functions/v1/api/public/v1`
- dev:        `https://igbytraidldkhhamsfdo.supabase.co/functions/v1/api-dev/public/v1`

| Request | What comes back |
|---|---|
| `GET /` | the list of endpoints |
| `GET /products?category=&business=&q=&limit=50&offset=0` | products (plans), variants nested |
| `GET /products/{id or address}` | one product; address = the words in its link, e.g. `beach-club-membership-1048` |
| `GET /businesses?category=&q=&limit=50&offset=0` | businesses, with `productCount` |
| `GET /businesses/{id or slug}` | one business with its products |
| `GET /categories` | categories that have at least one product |

`business` takes a business id or slug; `q` searches name, description, business
name and tags; `limit` is 1–100.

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
