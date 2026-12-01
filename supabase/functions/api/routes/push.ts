import { Hono } from "hono";
import { requireAccount } from "../lib/auth.ts";
import { db } from "../lib/db.ts";
import { badRequest } from "../lib/http.ts";
import { pushToUser, vapidPublicKey } from "../lib/push.ts";

/**
 * Web push opt-in (frontend asks after a customer's first purchase).
 *
 *   GET    /push/config        {enabled, publicKey}            public
 *   POST   /push/subscribe     {endpoint, keys:{p256dh,auth}}  signed in
 *   POST   /push/unsubscribe   {endpoint}                      signed in
 *   POST   /push/test          sends "Notifications are on"    signed in
 */
export const push = new Hono();

push.get("/push/config", (c) => {
  const key = vapidPublicKey();
  return c.json({ enabled: !!key, publicKey: key });
});

push.post("/push/subscribe", async (c) => {
  const user = await requireAccount(c);
  const b = await c.req.json().catch(() => ({})) as { endpoint?: string; keys?: { p256dh?: string; auth?: string } };
  const endpoint = String(b.endpoint ?? "");
  const p256dh = String(b.keys?.p256dh ?? "");
  const auth = String(b.keys?.auth ?? "");
  if (!/^https:\/\/[^\s]{10,1000}$/.test(endpoint) || !/^[A-Za-z0-9_-]{20,200}$/.test(p256dh) || !/^[A-Za-z0-9_-]{8,100}$/.test(auth)) {
    throw badRequest("Bad push subscription.");
  }
  const { error } = await db().from("push_subscriptions").upsert(
    { user_id: user.id, endpoint, p256dh, auth, user_agent: (c.req.header("user-agent") ?? "").slice(0, 300) },
    { onConflict: "endpoint" },
  );
  if (error) throw badRequest(error.message);
  return c.json({ ok: true }, 201);
});

push.post("/push/unsubscribe", async (c) => {
  const user = await requireAccount(c);
  const b = await c.req.json().catch(() => ({})) as { endpoint?: string };
  if (b.endpoint) await db().from("push_subscriptions").delete().eq("user_id", user.id).eq("endpoint", String(b.endpoint));
  return c.json({ ok: true });
});

push.post("/push/test", async (c) => {
  const user = await requireAccount(c);
  const sent = await pushToUser(user.id, {
    title: "Notifications are on",
    body: "We'll let you know about your orders, visits and renewals here.",
    url: "/my-subscriptions",
    tag: "push-test",
  });
  return c.json({ sent });
});
