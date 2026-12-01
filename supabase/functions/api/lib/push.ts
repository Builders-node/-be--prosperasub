import webpush from "web-push";
import { db } from "./db.ts";

/**
 * Web push (VAPID). Secrets: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY and
 * VAPID_SUBJECT (a mailto: or https: contact). Unset keys mean push is off:
 * every call here becomes a no-op and nothing else notices.
 *
 * Subscriptions live in push_subscriptions (one per browser). A 404/410 from
 * the push service means the browser dropped it, so the row is deleted.
 */
let configured: boolean | null = null;

export function vapidPublicKey(): string | null {
  return Deno.env.get("VAPID_PUBLIC_KEY")?.trim() || null;
}

function ready(): boolean {
  if (configured !== null) return configured;
  const pub = vapidPublicKey();
  const priv = Deno.env.get("VAPID_PRIVATE_KEY")?.trim();
  const subject = Deno.env.get("VAPID_SUBJECT")?.trim() || "https://everysub.net";
  configured = !!(pub && priv);
  if (configured) webpush.setVapidDetails(subject, pub!, priv!);
  return configured;
}

export interface PushMessage {
  title: string;
  body: string;
  /** Path inside the app, e.g. /my-subscriptions. */
  url?: string | null;
  tag?: string;
}

/** Best-effort: never throws. Returns how many browsers took it. */
export async function pushToUser(userId: string, msg: PushMessage): Promise<number> {
  if (!ready() || !userId) return 0;
  const { data: subs } = await db().from("push_subscriptions").select("id,endpoint,p256dh,auth").eq("user_id", userId).limit(10);
  if (!subs?.length) return 0;
  const payload = JSON.stringify({ title: msg.title, body: msg.body, url: msg.url || "/", tag: msg.tag });
  let ok = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: 86_400 });
      ok++;
      await db().from("push_subscriptions").update({ last_ok_at: new Date().toISOString() }).eq("id", s.id);
    } catch (e) {
      const code = (e as { statusCode?: number }).statusCode;
      if (code === 404 || code === 410) await db().from("push_subscriptions").delete().eq("id", s.id);
      else console.warn(`[push] ${code ?? ""} ${(e as Error).message}`);
    }
  }));
  return ok;
}
