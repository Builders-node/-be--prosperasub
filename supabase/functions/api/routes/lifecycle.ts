import { Hono } from "hono";
import type { Context } from "hono";
import { db } from "../lib/db.ts";
import { badRequest, unauthorized } from "../lib/http.ts";
import { escapeHtml, sendMail } from "../lib/mail.ts";
import { appUrl, usd } from "../lib/providerAudience.ts";

/**
 * Lifecycle emails the renewal ladder doesn't cover.
 *
 *   POST /cron/lifecycle-emails     pg_cron, hourly (migration 20261214120000)
 *
 *   abandoned_1   1 hour after a checkout was started and not paid
 *   abandoned_24  a day later, if still not paid
 *   welcome       30 minutes after an account is created
 *
 * Renewal reminders (2 days, 1 day, expired) and win-backs (7 and 21 days)
 * already run daily from the Nest SubscriptionExpirationService; this does
 * not repeat them.
 *
 * Each email is claimed in lifecycle_email_log before it is sent, so two
 * overlapping runs never send it twice. Bilingual (English, then Spanish),
 * because the account has no language setting yet.
 */
export const lifecycle = new Hono();

const HOUR = 3_600_000;

async function requireCronKey(c: Context) {
  const key = c.req.header("x-cron-key");
  if (!key) throw unauthorized("Cron key required");
  const { data, error } = await db().rpc("cron_key_matches", { p_name: "lifecycle_key", p_key: key });
  if (error || data !== true) throw unauthorized("Bad cron key");
}

async function claim(kind: string, subjectId: string, userId: string | null): Promise<boolean> {
  const { data, error } = await db().from("lifecycle_email_log")
    .upsert({ kind, subject_id: subjectId, user_id: userId }, { onConflict: "kind,subject_id", ignoreDuplicates: true })
    .select("kind");
  if (error) { console.warn(`[lifecycle] claim ${kind}:${subjectId}: ${error.message}`); return false; }
  return !!data?.length;
}

async function release(kind: string, subjectId: string) {
  await db().from("lifecycle_email_log").delete().eq("kind", kind).eq("subject_id", subjectId).then(() => undefined, () => undefined);
}

const button = (href: string, label: string) =>
  `<p style="margin:20px 0"><a href="${escapeHtml(href)}" style="background:#ff5a1f;color:#fff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">${escapeHtml(label)}</a></p>`;
const wrap = (inner: string) =>
  `<div style="font-family:-apple-system,Segoe UI,Roboto,Arial,sans-serif;font-size:15px;line-height:1.5;color:#111;max-width:520px">${inner}` +
  `<p style="color:#888;font-size:12px;margin-top:28px">EverySub · Roatán, Honduras</p></div>`;

interface Sent { abandoned_1: number; abandoned_24: number; welcome: number; skipped: number; failed: number }

async function abandoned(stats: Sent, now: number) {
  // Started 1–48 hours ago, still unpaid. A bank transfer waits on us, not on
  // the customer, so it is never "abandoned".
  const { data: rows, error } = await db().from("provider_subscriptions")
    .select("id,user_id,plan_id,provider_id,price_cents,payment_status,payment_method,created_at,metadata")
    .neq("payment_status", "paid")
    .gte("created_at", new Date(now - 48 * HOUR).toISOString())
    .lte("created_at", new Date(now - 1 * HOUR).toISOString())
    .not("user_id", "is", null)
    .limit(500);
  if (error) throw badRequest(error.message);

  const seen = new Set<string>();
  for (const r of rows ?? []) {
    if (r.payment_method === "bank_transfer" || r.payment_status === "refunded") continue;
    const key = `${r.user_id}:${r.plan_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const age = now - Date.parse(r.created_at);
    const kind = age >= 24 * HOUR ? "abandoned_24" : "abandoned_1";

    // Bought it since (another row for the same plan, paid)? Then nothing to say.
    const { data: later } = await db().from("provider_subscriptions").select("id")
      .eq("user_id", r.user_id).eq("plan_id", r.plan_id).eq("payment_status", "paid")
      .gte("created_at", r.created_at).limit(1);
    if (later?.length) { stats.skipped++; continue; }

    const [{ data: user }, { data: plan }, { data: prov }] = await Promise.all([
      db().from("users").select("email,name,display_name,deleted_at").eq("id", r.user_id).maybeSingle(),
      db().from("provider_plans").select("id,name,status").eq("id", r.plan_id).maybeSingle(),
      db().from("providers").select("name,status").eq("id", r.provider_id).maybeSingle(),
    ]);
    if (!user?.email || user.deleted_at || !plan || plan.status !== "active") { stats.skipped++; continue; }
    if (!(await claim(kind, key, String(r.user_id)))) { stats.skipped++; continue; }

    const name = String(plan.name || r.metadata?.plan_name || "your plan");
    const biz = prov?.name ? String(prov.name) : "";
    const first = String(user.display_name || user.name || "").split(" ")[0];
    const link = `${appUrl()}/plans/${plan.id}?utm_source=email&utm_campaign=${kind}`;
    const price = r.price_cents ? usd(Number(r.price_cents)) : "";
    const second = kind === "abandoned_24";
    const subject = second
      ? `Still thinking about ${name}?`
      : `Your ${name} is waiting`;
    const en = second
      ? `Hi${first ? ` ${first}` : ""}, ${name}${biz ? ` at ${biz}` : ""} is still there for you${price ? ` (${price})` : ""}. If something got in the way, reply to this email or write to us on WhatsApp and we'll help. You can also pay by bank transfer or Tigo Money.`
      : `Hi${first ? ` ${first}` : ""}, you started checking out ${name}${biz ? ` at ${biz}` : ""} but didn't finish. It takes a minute to pick up where you left off.`;
    const es = second
      ? `Hola${first ? ` ${first}` : ""}, ${name}${biz ? ` en ${biz}` : ""} sigue disponible${price ? ` (${price})` : ""}. Si algo falló, responde este correo o escríbenos por WhatsApp y te ayudamos. También puedes pagar por transferencia o Tigo Money.`
      : `Hola${first ? ` ${first}` : ""}, empezaste a comprar ${name}${biz ? ` en ${biz}` : ""} y no terminaste. Retomarlo toma un minuto.`;
    try {
      await sendMail({
        to: String(user.email),
        subject,
        text: `${en}\n\n${es}\n\n${link}`,
        html: wrap(`<p>${escapeHtml(en)}</p>${button(link, "Finish my order · Terminar mi pedido")}<p style="color:#555">${escapeHtml(es)}</p>`),
      });
      stats[kind]++;
    } catch (e) {
      console.warn(`[lifecycle] ${kind} ${key}: ${(e as Error).message}`);
      await release(kind, key);
      stats.failed++;
    }
  }
}

async function welcome(stats: Sent, now: number) {
  // Only accounts made in the last two days — never a blast to the old ones.
  const { data: users, error } = await db().from("users")
    .select("id,email,name,display_name,created_at,deleted_at")
    .gte("created_at", new Date(now - 48 * HOUR).toISOString())
    .lte("created_at", new Date(now - HOUR / 2).toISOString())
    .is("deleted_at", null).not("email", "is", null).limit(500);
  if (error) throw badRequest(error.message);

  const discover = `${appUrl()}/discovery?utm_source=email&utm_campaign=welcome`;
  for (const u of users ?? []) {
    if (!/@/.test(String(u.email))) { stats.skipped++; continue; }
    if (!(await claim("welcome", String(u.id), String(u.id)))) { stats.skipped++; continue; }
    const first = String(u.display_name || u.name || "").split(" ")[0];
    const en = [
      `Welcome to EverySub${first ? `, ${first}` : ""}!`,
      "Here you subscribe to the places you already use on Roatán, from coffee and lunch to cleaning, gym and beach clubs, and pay less than one visit at a time.",
      "How it works: pick a plan, pay once (card, PayPal, Bitcoin, or bank transfer and Tigo Money), then show the QR code in the app at the business.",
      "Questions? Just reply to this email.",
    ];
    const es = [
      `¡Bienvenido a EverySub${first ? `, ${first}` : ""}!`,
      "Aquí te suscribes a los lugares que ya usas en Roatán, desde café y almuerzo hasta limpieza, gimnasio y beach clubs, y pagas menos que por visita.",
      "Cómo funciona: elige un plan, paga una vez (tarjeta, PayPal, Bitcoin, o transferencia y Tigo Money) y muestra el código QR de la app en el negocio.",
      "¿Preguntas? Responde a este correo.",
    ];
    try {
      await sendMail({
        to: String(u.email),
        subject: "Welcome to EverySub · Bienvenido",
        text: `${en.join("\n\n")}\n\n${discover}\n\n---\n\n${es.join("\n\n")}`,
        html: wrap(
          `<h2 style="margin:0 0 12px">${escapeHtml(en[0])}</h2>` +
          en.slice(1).map((p) => `<p>${escapeHtml(p)}</p>`).join("") +
          button(discover, "See what's on the island · Ver la isla") +
          `<hr style="border:none;border-top:1px solid #eee;margin:24px 0"/>` +
          `<h3 style="margin:0 0 8px">${escapeHtml(es[0])}</h3>` +
          es.slice(1).map((p) => `<p style="color:#444">${escapeHtml(p)}</p>`).join(""),
        ),
      });
      stats.welcome++;
    } catch (e) {
      console.warn(`[lifecycle] welcome ${u.id}: ${(e as Error).message}`);
      await release("welcome", String(u.id));
      stats.failed++;
    }
  }
}

lifecycle.post("/cron/lifecycle-emails", async (c) => {
  await requireCronKey(c);
  const now = Date.now();
  const stats: Sent = { abandoned_1: 0, abandoned_24: 0, welcome: 0, skipped: 0, failed: 0 };
  await abandoned(stats, now);
  await welcome(stats, now);
  return c.json(stats);
});
