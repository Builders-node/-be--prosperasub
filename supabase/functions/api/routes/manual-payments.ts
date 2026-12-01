import { Hono } from "hono";
import { requireAccount } from "../lib/auth.ts";
import { db } from "../lib/db.ts";
import { badRequest, forbidden, notFound } from "../lib/http.ts";
import { escapeHtml, sendMail } from "../lib/mail.ts";
import { notifyUser } from "../lib/notify.ts";
import { appUrl, superAdminIds, usd } from "../lib/providerAudience.ts";
import { sendAdminTelegram } from "../lib/telegram.ts";

/**
 * Bank transfer / Tigo Money — the customer's "I've sent the payment".
 *
 * Nothing can verify a local transfer, so the order sits as pending until an
 * admin sees the money and approves it in the Dashboard's "Awaiting payment"
 * queue (frontend lib/subscriptionApprove.ts tells the business then). This
 * route only makes sure somebody looks: Telegram, email and an in-app
 * notification for every super admin.
 *
 * Only the order's own customer can ring the bell, only for a pending
 * bank_transfer order, and only once per order (a second call is a no-op),
 * so it can't be used to spam the admins.
 */
export const manualPayments = new Hono();

const TABLES: Record<string, { amount: (r: any) => number; title: (r: any) => string }> = {
  provider_subscriptions: {
    amount: (r) => Number(r.price_cents) || 0,
    title: (r) => r.metadata?.plan_name || "Subscription",
  },
  food_subscriptions: {
    amount: (r) => (Number(r.weekly_price_cents) || 0) * Math.max(Number(r.commitment_weeks) || 1, 1),
    title: () => "Meal plan",
  },
  cleaning_subscriptions: {
    amount: (r) => Number(r.total_price_cents) || Number(r.monthly_price_cents) || 0,
    title: () => "Cleaning plan",
  },
};

const ID_RE = /^[0-9a-zA-Z-]{1,64}$/;

manualPayments.post("/payments/manual/notify", async (c) => {
  const user = await requireAccount(c);
  const body = await c.req.json().catch(() => ({})) as { table?: string; orderId?: string; reference?: string };
  const table = String(body.table ?? "");
  const orderId = String(body.orderId ?? "");
  const src = TABLES[table];
  if (!src || !ID_RE.test(orderId)) throw badRequest("table and orderId are required");
  const reference = String(body.reference ?? "").replace(/[^\p{L}\p{N} ._\-#/]/gu, "").slice(0, 80);

  const { data: row } = await db().from(table).select("*").eq("id", orderId).maybeSingle();
  if (!row) throw notFound("Order not found.");
  const r = row as any;
  if (String(r.user_id ?? "") !== user.id && String(r.user_id ?? "") !== user.sub) throw forbidden("Not your order.");
  if (r.payment_method !== "bank_transfer") throw badRequest("This order is not a bank transfer.");
  if (r.payment_status === "paid") return c.json({ sent: false, reason: "already-paid" });

  // Once per order: the metadata stamp is the ledger.
  const meta = (r.metadata && typeof r.metadata === "object") ? r.metadata : null;
  if (meta?.manual_payment_notified_at) return c.json({ sent: false, reason: "already-sent" });
  if (meta) {
    await db().from(table).update({ metadata: { ...meta, manual_payment_notified_at: new Date().toISOString() } })
      .eq("id", orderId).then(() => undefined, () => undefined);
  }

  let providerName = "";
  if (r.provider_id) {
    const { data: p } = await db().from("providers").select("name").eq("id", r.provider_id).maybeSingle();
    providerName = p?.name ? String(p.name) : "";
  }
  const title = src.title(r);
  const amount = usd(src.amount(r));
  const who = user.email || r.metadata?.customer_name || "A customer";
  const url = `${appUrl()}/admin`;
  const line = `${title}${providerName ? ` · ${providerName}` : ""} — ${amount}`;

  await sendAdminTelegram(
    `🏦 <b>Bank / Tigo Money payment to check</b>\n${escapeHtml(line)}\n` +
    `Customer: ${escapeHtml(String(who))}\n` +
    (reference ? `Reference: <code>${escapeHtml(reference)}</code>\n` : "") +
    `Order: <code>${escapeHtml(orderId)}</code>\n<a href="${escapeHtml(url)}">Approve in the Dashboard</a>`,
  );

  const inbox = Deno.env.get("ADMIN_PAYMENT_NOTIFICATION_EMAIL")?.trim() || Deno.env.get("SUPPORT_INBOX_EMAIL")?.trim();
  if (inbox) {
    await sendMail({
      to: inbox,
      subject: `Check a bank transfer · ${amount} · ${title}`,
      text: `${line}\nCustomer: ${who}\n${reference ? `Reference: ${reference}\n` : ""}Order: ${orderId}\nApprove: ${url}`,
      html: `<p><strong>${escapeHtml(line)}</strong></p><p>Customer: ${escapeHtml(String(who))}<br/>` +
        (reference ? `Reference: <code>${escapeHtml(reference)}</code><br/>` : "") +
        `Order: <code>${escapeHtml(orderId)}</code></p><p><a href="${escapeHtml(url)}">Approve in the Dashboard</a> once the money is in the account.</p>`,
    }).catch((e) => console.warn(`[manual-payment] mail failed: ${(e as Error).message}`));
  }

  const admins = await superAdminIds();
  await Promise.all(admins.map((id) => notifyUser({
    recipientUserId: id,
    category: "payments",
    type: "manual_payment_to_confirm",
    title: `Bank transfer to check · ${amount}`,
    body: `${line}. ${reference ? `Ref ${reference}. ` : ""}Approve it once the money is in.`,
    relatedEntityType: table,
    relatedEntityId: orderId,
    actionUrl: "/admin",
  })));

  return c.json({ sent: true }, 201);
});
