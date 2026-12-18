/**
 * The OpenAPI 3.1 description of the public catalog and partner API, served at
 * GET /public/v1/openapi.json and drawn as docs by the site (/developers).
 * Keep it in step with routes/public-catalog.ts and routes/partner-api.ts.
 */

type Json = Record<string, unknown>;

const q = (name: string, description: string, schema: Json = { type: "string" }, example?: unknown): Json =>
  ({ name, in: "query", required: false, description, schema, ...(example !== undefined ? { example } : {}) });
const pathRef = (description: string, example: string): Json =>
  ({ name: "ref", in: "path", required: true, description, schema: { type: "string" }, example });
const ok = (description: string, schema: Json, example?: unknown): Json =>
  ({ description, content: { "application/json": { schema, ...(example !== undefined ? { example } : {}) } } });
const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const list = (item: string): Json => ({
  type: "object",
  properties: { data: { type: "array", items: ref(item) }, meta: ref("Page") },
});
const one = (item: string): Json => ({ type: "object", properties: { data: ref(item) } });
const errors = (...codes: number[]): Json =>
  Object.fromEntries(codes.map((c) => [String(c), { $ref: `#/components/responses/E${c}` }]));

const paging = [
  q("limit", "1–100, default 50.", { type: "integer", minimum: 1, maximum: 100, default: 50 }),
  q("offset", "How many to skip.", { type: "integer", minimum: 0, default: 0 }),
];
const fields = (names: string[]) =>
  q("fields", `Only these fields (comma list; id is always included): ${names.join(", ")}.`, { type: "string" }, "name,price,url");
const dates = [
  q("from", "First day, YYYY-MM-DD (with to).", { type: "string", format: "date" }, "2027-01-10"),
  q("to", "Last day, YYYY-MM-DD, both days counted.", { type: "string", format: "date" }, "2027-01-16"),
];

const PRODUCT_FIELDS = ["number", "name", "description", "price", "fromPrice", "period", "features", "tags", "images", "category", "business", "variants", "url"];
const BUSINESS_FIELDS = ["name", "slug", "description", "category", "location", "logoUrl", "bannerUrl", "images", "url", "productCount", "products", "vehicleCount", "vehicles"];
const VEHICLE_FIELDS = ["number", "name", "brand", "model", "year", "seats", "transmission", "fuel", "airConditioning", "luggage", "description", "price", "quote", "available", "images", "category", "business", "url"];

const Money: Json = {
  type: ["object", "null"],
  properties: { amount: { type: "number", example: 50 }, cents: { type: "integer", example: 5000 }, currency: { type: "string", example: "USD" } },
};

export function openApiSpec(server: string, site: string): Json {
  return {
    openapi: "3.1.0",
    info: {
      title: "EverySub API",
      version: "1.0.0",
      description: [
        "What EverySub sells — memberships, plans and rental cars — for other sites, apps and partners, and a way to sell them.",
        "",
        "**Catalog** (`/public/v1`): read-only, open to any site (CORS `*`). No key needed: 60 requests a minute per IP. With a key, your own limit.",
        "",
        "**Partner** (`/partner/v1`): needs your key. Make checkout links credited to you, follow your sales and commission, get webhooks.",
        "The customer always signs in and pays on everysub.net; you never handle payment or customer details.",
        "",
        "**Key**: send `X-Api-Key: es_live_…` (or `Authorization: Bearer es_live_…`). Keep it on your server. Ask EverySub for one.",
        "",
        "**Limits**: every answer carries `X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset` (unix seconds). Over the limit: `429` with `Retry-After`.",
        "",
        "**Errors**: `{ \"statusCode\": 400, \"message\": \"…\", \"error\": \"Bad Request\" }`.",
        "",
        "**Webhooks**: POST to your https URL with `X-EverySub-Event`, `X-EverySub-Delivery` (event id; the same id may come twice — ignore repeats) and `X-EverySub-Signature: t=<unix>,v1=<hex>`, where v1 = HMAC-SHA256(your webhook secret, `<t>.<raw body>`). Answer 2xx within 10 s.",
        "A failed delivery is retried after 1, 5, 15, 60, 180, 720 and 1440 minutes.",
        "Events: subscription.created, subscription.paid, subscription.cancelled, booking.created, booking.paid, booking.cancelled, ping.",
      ].join("\n"),
    },
    servers: [{ url: server }],
    externalDocs: { url: `${site}/developers` },
    tags: [
      { name: "Catalog", description: "Products, businesses, categories." },
      { name: "Cars", description: "Rental cars: prices for your dates, what is free." },
      { name: "Partner", description: "Selling: checkout links, sales, commission. Key required." },
      { name: "Webhooks", description: "Hear about your sales as they happen. Key required." },
    ],
    components: {
      securitySchemes: { apiKey: { type: "apiKey", in: "header", name: "X-Api-Key" } },
      responses: Object.fromEntries([400, 401, 404, 409, 429, 503].map((code) => [`E${code}`, {
        description: ({ 400: "Bad request", 401: "Missing or invalid key", 404: "Not found", 409: "Conflict (e.g. dates taken)", 429: "Rate limit reached", 503: "Temporarily unavailable" } as Record<number, string>)[code],
        content: { "application/json": { schema: ref("Error") } },
      }])),
      schemas: {
        Error: { type: "object", properties: { statusCode: { type: "integer" }, message: { type: "string" }, error: { type: "string" } } },
        Page: { type: "object", properties: { total: { type: "integer" }, limit: { type: "integer" }, offset: { type: "integer" } } },
        Money,
        Category: { type: "object", properties: { key: { type: "string", example: "beach_membership" }, label: { type: "string", example: "Beach Club" } } },
        BusinessRef: { type: "object", properties: { id: { type: "string", format: "uuid" }, name: { type: "string" }, slug: { type: "string" }, url: { type: "string" } } },
        Product: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" }, number: { type: "integer", example: 1042 }, name: { type: "string" },
            description: { type: ["string", "null"] }, price: ref("Money"), fromPrice: ref("Money"),
            period: { type: ["string", "null"], example: "monthly" }, features: { type: "array", items: { type: "string" } },
            tags: { type: "array", items: { type: "string" } }, images: { type: "array", items: { type: "string" } },
            category: ref("Category"), business: ref("BusinessRef"),
            variants: { type: "array", items: { type: "object", properties: { id: { type: "string" }, name: { type: "string" }, price: ref("Money"), period: { type: "string" }, options: { type: "object" } } } },
            url: { type: "string", example: `${site}/plans/beach-club-membership-1042` },
          },
        },
        Business: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" }, name: { type: "string" }, slug: { type: "string" }, description: { type: ["string", "null"] },
            category: ref("Category"), location: { type: ["string", "null"] }, logoUrl: { type: ["string", "null"] }, bannerUrl: { type: ["string", "null"] },
            images: { type: "array", items: { type: "string" } }, url: { type: "string" },
            productCount: { type: "integer" }, products: { type: "array", items: ref("Product") },
            vehicleCount: { type: "integer" }, vehicles: { type: "array", items: ref("Vehicle") },
          },
        },
        Quote: {
          type: ["object", "null"],
          description: "The price for the days asked, the same as checkout charges.",
          properties: { days: { type: "integer" }, total: ref("Money"), perDay: ref("Money"), withoutDiscount: ref("Money"), discount: ref("Money"), discountPct: { type: "number" } },
        },
        Vehicle: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" }, number: { type: "integer", example: 1001 }, name: { type: "string" },
            brand: { type: ["string", "null"] }, model: { type: ["string", "null"] }, year: { type: ["integer", "null"] },
            seats: { type: ["integer", "null"] }, transmission: { type: ["string", "null"] }, fuel: { type: ["string", "null"] },
            airConditioning: { type: ["boolean", "null"] }, luggage: { type: ["integer", "null"] }, description: { type: ["string", "null"] },
            price: { type: "object", properties: { day: ref("Money"), week: ref("Money"), month: ref("Money") } },
            quote: ref("Quote"),
            available: { type: ["boolean", "null"], description: "Free on the dates asked; null without dates." },
            images: { type: "array", items: { type: "string" } }, category: ref("Category"), business: ref("BusinessRef"), url: { type: "string" },
          },
        },
        Availability: {
          type: "object",
          properties: {
            id: { type: "string" }, number: { type: "integer" }, from: { type: "string", format: "date" }, to: { type: "string", format: "date" },
            busy: { type: "array", description: "Taken days as ranges, both ends included.", items: { type: "object", properties: { from: { type: "string", format: "date" }, to: { type: "string", format: "date" } } } },
            free: { type: "boolean", description: "No taken day in the window." },
          },
        },
        Partner: {
          type: "object",
          properties: {
            id: { type: "string" }, name: { type: "string" }, refCode: { type: "string", example: "sunset-hotel" },
            commissionPct: { type: "number", example: 8 }, rateLimitPerMinute: { type: "integer" }, keyPrefix: { type: "string" },
            webhook: { type: "object", properties: { url: { type: ["string", "null"] }, active: { type: "boolean" } } },
          },
        },
        CheckoutLinkRequest: {
          type: "object",
          description: "Exactly one of product or vehicle. A car needs from and to.",
          properties: {
            product: { type: "string", description: "Product id, address or number.", example: "beach-club-membership-1042" },
            vehicle: { type: "string", description: "Car id, address or number.", example: "1001" },
            from: { type: "string", format: "date" }, to: { type: "string", format: "date" },
            reference: { type: "string", description: "Your own order id (1–100 of A-Z a-z 0-9 . _ : # / -). Comes back on the sale and in webhooks.", example: "ORDER-5531" },
          },
        },
        CheckoutLink: {
          type: "object",
          properties: {
            type: { type: "string", enum: ["subscription", "rental"] },
            url: { type: "string", description: "Send the customer here. They sign in and pay on EverySub; the sale is credited to you for 30 days.", example: `${site}/vehicles/book/…?from=2027-01-10&to=2027-01-16&partner=sunset-hotel&partner_ref=ORDER-5531` },
            reference: { type: ["string", "null"] },
            item: { type: "object" }, from: { type: "string" }, to: { type: "string" }, quote: ref("Quote"),
            commissionPct: { type: "number" }, available: { type: "boolean" },
          },
        },
        Sale: {
          type: "object",
          properties: {
            id: { type: "string", format: "uuid" }, type: { type: "string", enum: ["subscription", "rental"] },
            reference: { type: ["string", "null"], description: "Your reference from the checkout link." },
            status: { type: "string" }, paymentStatus: { type: "string" }, paid: { type: "boolean" },
            amount: ref("Money"),
            commission: { type: "object", description: "Yours on this order (counted once it is paid).", properties: { pct: { type: ["number", "null"] }, amount: { type: "number" }, cents: { type: "integer" }, currency: { type: "string" } } },
            item: { type: ["object", "null"], properties: { id: { type: "string" }, name: { type: ["string", "null"] } } },
            startDate: { type: ["string", "null"] }, endDate: { type: ["string", "null"] }, createdAt: { type: "string", format: "date-time" },
          },
        },
        Report: {
          type: "object",
          properties: {
            from: { type: ["string", "null"] }, to: { type: ["string", "null"] }, orders: { type: "integer" }, paidOrders: { type: "integer" },
            pendingOrders: { type: "integer" }, cancelledOrders: { type: "integer" }, amount: ref("Money"), commission: ref("Money"), byType: { type: "object" },
          },
        },
        WebhookEvent: {
          type: "object",
          description: "The body POSTed to your webhook.",
          properties: { id: { type: "string" }, type: { type: "string", example: "booking.paid" }, createdAt: { type: "string" }, data: ref("Sale") },
        },
      },
    },
    paths: {
      "/public/v1/products": {
        get: {
          tags: ["Catalog"], summary: "List products", operationId: "listProducts",
          parameters: [
            q("ids", "Only these (comma list of ids, addresses or numbers), in this order."),
            q("category", "Comma list of category keys.", { type: "string" }, "beach_membership"),
            q("business", "Comma list of business ids or slugs."),
            q("tag", "Products with any of these tags (comma list)."),
            q("q", "Search in name, description, business and tags."),
            fields(PRODUCT_FIELDS), ...paging,
          ],
          responses: { 200: ok("Products", list("Product")), ...errors(400, 429, 503) },
        },
      },
      "/public/v1/products/{ref}": {
        get: {
          tags: ["Catalog"], summary: "One product", operationId: "getProduct",
          parameters: [pathRef("Id, address (beach-club-membership-1042), number, or a variant's id.", "1042"), fields(PRODUCT_FIELDS)],
          responses: { 200: ok("The product", one("Product")), ...errors(404, 429) },
        },
      },
      "/public/v1/businesses": {
        get: {
          tags: ["Catalog"], summary: "List businesses", operationId: "listBusinesses",
          parameters: [q("ids", "Only these (ids or slugs)."), q("category", "Comma list of category keys."), q("q", "Search."), fields(BUSINESS_FIELDS), ...paging],
          responses: { 200: ok("Businesses (products and vehicles only when named in fields)", list("Business")), ...errors(400, 429) },
        },
      },
      "/public/v1/businesses/{ref}": {
        get: {
          tags: ["Catalog"], summary: "One business, with its products and cars", operationId: "getBusiness",
          parameters: [pathRef("Id or slug.", "atlantis"), fields(BUSINESS_FIELDS)],
          responses: { 200: ok("The business", one("Business")), ...errors(404, 429) },
        },
      },
      "/public/v1/categories": {
        get: {
          tags: ["Catalog"], summary: "Categories that have products", operationId: "listCategories",
          responses: { 200: ok("Categories", { type: "object", properties: { data: { type: "array", items: { type: "object", properties: { key: { type: "string" }, label: { type: "string" }, icon: { type: ["string", "null"] }, imageUrl: { type: ["string", "null"] }, productCount: { type: "integer" } } } } } }) },
        },
      },
      "/public/v1/vehicles": {
        get: {
          tags: ["Cars"], summary: "List rental cars, priced and filtered for your dates", operationId: "listVehicles",
          parameters: [
            q("ids", "Only these (ids, addresses or numbers)."), q("business", "Comma list of business ids or slugs."),
            q("category", "Comma list of car type keys."), q("seats", "At least this many seats.", { type: "integer", minimum: 1 }),
            q("q", "Search."), q("days", "Price for this many days (or use from/to).", { type: "integer", minimum: 1, maximum: 365 }),
            ...dates,
            q("include_unavailable", "With dates, cars taken on them are left out; true keeps them with available:false.", { type: "boolean" }),
            fields(VEHICLE_FIELDS), ...paging,
          ],
          responses: { 200: ok("Cars", list("Vehicle")), ...errors(400, 429, 503) },
        },
      },
      "/public/v1/vehicles/{ref}": {
        get: {
          tags: ["Cars"], summary: "One car", operationId: "getVehicle",
          parameters: [pathRef("Id, address (toyota-raize-1004) or number.", "1001"), q("days", "Price for this many days.", { type: "integer" }), ...dates, fields(VEHICLE_FIELDS)],
          responses: { 200: ok("The car", one("Vehicle")), ...errors(400, 404, 429, 503) },
        },
      },
      "/public/v1/vehicles/{ref}/availability": {
        get: {
          tags: ["Cars"], summary: "A car's taken days", operationId: "getVehicleAvailability",
          description: "Taken days only, as ranges — never who booked. Default window: today and the next 89 days; at most 366 days.",
          parameters: [pathRef("Id, address or number.", "1001"), ...dates],
          responses: { 200: ok("Calendar", one("Availability"), { data: { id: "…", number: 1001, from: "2027-01-01", to: "2027-01-31", busy: [{ from: "2027-01-10", to: "2027-01-16" }], free: false } }), ...errors(400, 404, 429, 503) },
        },
      },
      "/partner/v1/me": {
        get: { tags: ["Partner"], summary: "Your account", operationId: "getMe", security: [{ apiKey: [] }], responses: { 200: ok("You", one("Partner")), ...errors(401, 429) } },
      },
      "/partner/v1/checkout-links": {
        post: {
          tags: ["Partner"], summary: "Make a checkout link credited to you", operationId: "createCheckoutLink", security: [{ apiKey: [] }],
          description: "For a car, the dates are checked and priced now; they are held only once the customer starts checkout.",
          requestBody: { required: true, content: { "application/json": { schema: ref("CheckoutLinkRequest"), examples: {
            car: { value: { vehicle: "1001", from: "2027-01-10", to: "2027-01-16", reference: "ORDER-5531" } },
            product: { value: { product: "beach-club-membership-1042", reference: "ORDER-5532" } },
          } } } },
          responses: { 201: ok("The link", one("CheckoutLink")), ...errors(400, 401, 404, 409, 429, 503) },
        },
      },
      "/partner/v1/sales": {
        get: {
          tags: ["Partner"], summary: "Orders your links brought", operationId: "listSales", security: [{ apiKey: [] }],
          parameters: [
            q("from", "Created on or after (YYYY-MM-DD).", { type: "string", format: "date" }), q("to", "Created on or before (YYYY-MM-DD).", { type: "string", format: "date" }),
            q("type", "subscription or rental.", { type: "string", enum: ["subscription", "rental"] }),
            q("status", "paid, pending or cancelled.", { type: "string", enum: ["paid", "pending", "cancelled"] }),
            q("reference", "Your reference."), ...paging,
          ],
          responses: { 200: ok("Sales, newest first", list("Sale")), ...errors(400, 401, 429, 503) },
        },
      },
      "/partner/v1/sales/{id}": {
        get: {
          tags: ["Partner"], summary: "One sale", operationId: "getSale", security: [{ apiKey: [] }],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string", format: "uuid" } }],
          responses: { 200: ok("The sale", one("Sale")), ...errors(401, 404, 429) },
        },
      },
      "/partner/v1/report": {
        get: {
          tags: ["Partner"], summary: "Totals and commission for a period", operationId: "getReport", security: [{ apiKey: [] }],
          parameters: [q("from", "YYYY-MM-DD", { type: "string", format: "date" }), q("to", "YYYY-MM-DD", { type: "string", format: "date" }), q("type", "subscription or rental.")],
          responses: { 200: ok("Report", one("Report")), ...errors(400, 401, 429) },
        },
      },
      "/partner/v1/webhook": {
        get: { tags: ["Webhooks"], summary: "Your webhook", operationId: "getWebhook", security: [{ apiKey: [] }], responses: { 200: ok("Webhook", { type: "object" }) } },
        put: {
          tags: ["Webhooks"], summary: "Set your webhook URL", operationId: "setWebhook", security: [{ apiKey: [] }],
          description: "The signing secret is returned the first time (and with rotateSecret: true). Store it.",
          requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["url"], properties: { url: { type: "string", example: "https://example.com/everysub/webhook" }, rotateSecret: { type: "boolean" } } } } } },
          responses: { 200: ok("Saved", { type: "object" }), ...errors(400, 401) },
        },
        delete: { tags: ["Webhooks"], summary: "Turn webhooks off", operationId: "deleteWebhook", security: [{ apiKey: [] }], responses: { 200: ok("Off", { type: "object" }) } },
      },
      "/partner/v1/webhook/test": {
        post: { tags: ["Webhooks"], summary: "Send a ping event now", operationId: "testWebhook", security: [{ apiKey: [] }], responses: { 200: ok("Result of the delivery", { type: "object" }), ...errors(400, 401) } },
      },
      "/partner/v1/events": {
        get: {
          tags: ["Webhooks"], summary: "Recent webhook events and their delivery", operationId: "listEvents", security: [{ apiKey: [] }],
          parameters: [q("limit", "1–100, default 20.", { type: "integer" })],
          responses: { 200: ok("Events", { type: "object" }), ...errors(401) },
        },
      },
    },
    webhooks: {
      sale: { post: { summary: "A sale was created, paid or cancelled", requestBody: { content: { "application/json": { schema: ref("WebhookEvent") } } }, responses: { 200: { description: "Received" } } } },
    },
  };
}
