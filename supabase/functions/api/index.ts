import { Hono } from "hono";
import { cors } from "npm:hono@4.6.14/cors";
import { isAllowedOrigin } from "./lib/cors.ts";
import { HttpError, STATUS_NAME } from "./lib/http.ts";
import { db } from "./lib/db.ts";
import { analytics } from "./routes/analytics.ts";
import { support } from "./routes/support.ts";
import { verify } from "./routes/verify.ts";
import { locations } from "./routes/locations.ts";
import { paypalSubscriptions } from "./routes/paypal-subscriptions.ts";
import { cancellation } from "./routes/cancellation.ts";
import { payouts } from "./routes/payouts.ts";
import { ownerInvites } from "./routes/owner-invites.ts";
import { providerAlerts } from "./routes/provider-alerts.ts";
import { providerCustomers } from "./routes/provider-customers.ts";
import { providerGrowth } from "./routes/provider-growth.ts";
import { rentals } from "./routes/rentals.ts";
import { promotions } from "./routes/promotions.ts";
import { providerApplications } from "./routes/provider-applications.ts";
import { favorites } from "./routes/favorites.ts";
import { collections } from "./routes/collections.ts";
import { delivery } from "./routes/delivery.ts";
import { reminders } from "./routes/reminders.ts";
import { tags } from "./routes/tags.ts";
import { funnel } from "./routes/funnel.ts";
import { wallet } from "./routes/wallet.ts";
import { redeem } from "./routes/redeem.ts";
import { howItWorks } from "./routes/how-it-works.ts";
import { discounts } from "./routes/discounts.ts";
import { manualPayments } from "./routes/manual-payments.ts";
import { lifecycle } from "./routes/lifecycle.ts";
import { push } from "./routes/push.ts";
import { publicCatalog } from "./routes/public-catalog.ts";
import { showcases } from "./routes/showcases.ts";
import { partnerApi } from "./routes/partner-api.ts";

/**
 * The Supabase home of what used to be the NestJS API (api.prosperasub.com).
 *
 * One function, many routes, under the same paths the Nest controllers used, so
 * the frontend moves an endpoint by adding its path to EDGE_ROUTES in
 * frontend/src/integrations/supabase/config.ts — nothing else changes. Deployed
 * with verify_jwt = false: these routes check our own access tokens
 * (lib/auth.ts), not Supabase Auth ones.
 */
const app = new Hono().basePath("/api");

const siteCors = cors({
  origin: (origin) => (isAllowedOrigin(origin) ? origin : null),
  credentials: true,
  allowHeaders: ["Content-Type", "Authorization", "Idempotency-Key"],
  allowMethods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
});
// The public catalog (routes/public-catalog.ts) and the partner API
// (routes/partner-api.ts) are called by any site or server: every origin,
// never cookies — an API key in X-Api-Key, not a login.
const RATE_HEADERS = ["X-RateLimit-Limit", "X-RateLimit-Remaining", "X-RateLimit-Reset", "Retry-After"];
const openCors = cors({
  origin: "*", allowMethods: ["GET", "OPTIONS"], allowHeaders: ["X-Api-Key", "Authorization", "Content-Type"],
  exposeHeaders: RATE_HEADERS, maxAge: 86400,
});
const partnerCors = cors({
  origin: "*", allowMethods: ["GET", "POST", "PUT", "DELETE", "OPTIONS"], allowHeaders: ["X-Api-Key", "Authorization", "Content-Type"],
  exposeHeaders: RATE_HEADERS, maxAge: 86400,
});
app.use("*", (c, next) =>
  c.req.path.startsWith("/api/public/") ? openCors(c, next)
  : c.req.path.startsWith("/api/partner/") ? partnerCors(c, next)
  : siteCors(c, next));

app.onError((err, c) => {
  if (err instanceof HttpError) {
    const details = (err as HttpError & { details?: string[] }).details;
    return c.json({ message: details ?? err.message, error: STATUS_NAME[err.status] ?? "Error", statusCode: err.status }, err.status as 400);
  }
  console.error("[api] unhandled", err);
  return c.json({ statusCode: 500, message: "Internal server error" }, 500);
});

app.notFound((c) => c.json({ statusCode: 404, message: `Cannot ${c.req.method} ${c.req.path}` }, 404));

// Health: no error text leaks out (the Nest one returned dbError to anyone).
app.get("/health", async (c) => {
  const { error } = await db().from("global_settings").select("key").limit(1);
  return c.json({ status: error ? "degraded" : "ok", service: "everysub-edge-api", database: error ? "error" : "connected" });
});

app.route("/", analytics);
app.route("/", support);
app.route("/", verify);
app.route("/", locations);
app.route("/", paypalSubscriptions);
app.route("/", cancellation);
app.route("/", payouts);
app.route("/", ownerInvites);
app.route("/", providerAlerts);
app.route("/", providerCustomers);
app.route("/", providerGrowth);
app.route("/", rentals);
app.route("/", promotions);
app.route("/", discounts);
app.route("/", manualPayments);
app.route("/", lifecycle);
app.route("/", push);
app.route("/", providerApplications);
app.route("/", favorites);
app.route("/", collections);
app.route("/", delivery);
app.route("/", reminders);
app.route("/", tags);
app.route("/", funnel);
app.route("/", wallet);
app.route("/", redeem);
app.route("/", howItWorks);
app.route("/", publicCatalog);
app.route("/", showcases);
app.route("/", partnerApi);

// Supabase prefixes every path with the function's name. The same code runs as
// `api` (production) and `api-dev` (the dev branch), so the first segment is
// normalised to /api before routing instead of being baked into basePath.
Deno.serve((req) => {
  const url = new URL(req.url);
  (globalThis as { __fnName?: string }).__fnName = url.pathname.split("/")[1] || "api";
  url.pathname = url.pathname.replace(/^\/[^/]+/, "/api");
  return app.fetch(new Request(url.toString(), req));
});
