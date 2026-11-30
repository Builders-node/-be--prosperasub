import { Injectable, Logger } from "@nestjs/common";
import { ConfigService } from "@nestjs/config";
import { PrismaService } from "../prisma/prisma.service";
import { NotificationsService } from "./notifications.service";
import { AdminPaymentNotificationPayload, RENEWAL_NOTIFICATION_PROVIDER } from "./notification.types";

/** One `subscription_renewals` row, as PostgREST returns it. */
export interface RenewalRow {
  id: string;
  service: string;
  subscription_id: string;
  previous_end: string | null;
  new_start: string | null;
  new_end: string | null;
  amount_cents: number | null;
  surcharge_cents?: number | null;
  payment_method: string | null;
  payment_reference: string | null;
  renewed_by_user: string | null;
  created_at: string | null;
}

type Row = Record<string, any>;

const SERVICE_LABELS: Record<string, string> = {
  food: "EverySub — Food",
  cleaning: "EverySub — Cleaning",
  beach: "EverySub — Beach Club",
  plan: "EverySub — Subscription",
};

/** How far back the cron looks. Older rows are history, not news. */
const SWEEP_WINDOW_HOURS = 48;

/**
 * Announces every subscription renewal to the admin Telegram group and email,
 * the same way a first purchase is announced, marked "🔄 Продлил".
 *
 * Renewals are written from three places: this API (manual renewals and the
 * crypto webhook), and the Supabase edge function (PayPal auto-renew webhook
 * and wallet auto-renew). All of them leave a `subscription_renewals` row, so
 * the reconcile cron sweeps recent rows and announces any not yet announced;
 * the API path also announces right away. The admin_payment_notifications
 * ledger, keyed on the renewal row id, makes each one go out once.
 */
@Injectable()
export class RenewalNotifierService {
  private readonly logger = new Logger(RenewalNotifierService.name);

  constructor(
    private readonly config: ConfigService,
    private readonly prisma: PrismaService,
    private readonly notifications: NotificationsService,
  ) {}

  /** Announce one renewal. Never throws: the renewal itself already happened. */
  async notifyRenewal(row: RenewalRow): Promise<void> {
    try {
      const payload = await this.buildPayload(row);
      await this.notifications.notifyPaymentSucceeded(payload);
    } catch (err) {
      this.logger.warn(`[renewal-notify] ${row.id}: ${(err as Error).message}`);
    }
  }

  /**
   * Announce every renewal from the last two days that hasn't been announced.
   * Called by the reconcile cron (every 10 minutes).
   */
  async sweepRecentRenewals(windowHours = SWEEP_WINDOW_HOURS): Promise<{ checked: number; notified: number; skipped?: string }> {
    if (!this.prisma.isAvailable()) return { checked: 0, notified: 0, skipped: "db_unavailable" };

    const since = new Date(Date.now() - windowHours * 3_600_000).toISOString();
    let rows: RenewalRow[] = [];
    try {
      rows = await this.rest<RenewalRow[]>(
        `/subscription_renewals?created_at=gte.${encodeURIComponent(since)}&select=*&order=created_at.asc&limit=200`,
      );
    } catch (err) {
      this.logger.warn(`[renewal-notify] could not list renewals: ${(err as Error).message}`);
      return { checked: 0, notified: 0, skipped: "renewals_unavailable" };
    }
    if (!rows.length) return { checked: 0, notified: 0 };

    let done = new Set<string>();
    try {
      const existing = await this.prisma.adminPaymentNotification.findMany({
        where: { provider: RENEWAL_NOTIFICATION_PROVIDER, providerPaymentId: { in: rows.map((r) => r.id) } },
        select: { providerPaymentId: true, emailStatus: true, telegramStatus: true },
      });
      done = new Set(existing.filter((n) => n.emailStatus === "sent" && n.telegramStatus === "sent").map((n) => n.providerPaymentId));
    } catch (err) {
      this.logger.warn(`[renewal-notify] could not read the ledger: ${(err as Error).message}`);
      return { checked: rows.length, notified: 0, skipped: "ledger_unavailable" };
    }

    let notified = 0;
    for (const row of rows) {
      if (done.has(row.id)) continue;
      await this.notifyRenewal(row);
      notified++;
    }
    return { checked: rows.length, notified };
  }

  /** Who renewed what, for how much, through when. */
  async buildPayload(row: RenewalRow): Promise<AdminPaymentNotificationPayload> {
    const sub = await this.subscriptionOf(row).catch(() => null);
    const plan = await this.planOf(row.service, sub).catch(() => null);
    const providerId = sub?.provider_id ?? plan?.provider_id ?? null;
    const providerName = providerId ? await this.providerName(providerId).catch(() => null) : null;
    const client = await this.clientOf(row.renewed_by_user || sub?.user_id || null);

    const amount = Number(row.amount_cents ?? 0) + Number(row.surcharge_cents ?? 0);
    const period = row.new_end
      ? `Paid through: ${row.new_end}${row.previous_end ? ` (was ${row.previous_end})` : ""}`
      : null;

    return {
      provider: RENEWAL_NOTIFICATION_PROVIDER,
      providerPaymentId: row.id,
      serviceName: providerName ? `EverySub — ${providerName}` : SERVICE_LABELS[row.service] ?? "EverySub — Subscription",
      clientName: client?.name ?? sub?.customer_name ?? null,
      clientEmail: client?.email ?? sub?.customer_email ?? null,
      clientPhone: sub?.customer_whatsapp ?? null,
      amountCents: amount > 0 ? amount : null,
      currency: "USD",
      planName: plan?.name ?? sub?.plan_name ?? null,
      duration: period,
      bookingId: row.subscription_id,
      paymentStatus: "paid",
      paymentMethod: row.payment_method,
      paidAt: row.created_at ? new Date(row.created_at) : new Date(),
    };
  }

  // ── Lookups ───────────────────────────────────────────────────────────────

  private async subscriptionOf(row: RenewalRow): Promise<Row | null> {
    const id = encodeURIComponent(row.subscription_id);
    const tables =
      row.service === "food" ? ["food_subscriptions"]
      : row.service === "cleaning" ? ["cleaning_subscriptions"]
      : row.service === "beach" ? ["provider_subscriptions", "beach_club_subscriptions"]
      : ["provider_subscriptions"];
    for (const table of tables) {
      const rows = await this.rest<Row[]>(`/${table}?id=eq.${id}&select=*&limit=1`).catch(() => [] as Row[]);
      if (rows?.[0]) return rows[0];
    }
    return null;
  }

  private async planOf(service: string, sub: Row | null): Promise<{ name: string | null; provider_id: string | null } | null> {
    if (!sub) return null;
    const enc = encodeURIComponent;
    const first = async (path: string) => (await this.rest<Row[]>(path).catch(() => [] as Row[]))?.[0] ?? null;
    if (service === "food" && sub.meal_plan_id) {
      return first(`/provider_plans?or=(id.eq.${enc(sub.meal_plan_id)},and(source_service_key.eq.food,source_plan_id.eq.${enc(sub.meal_plan_id)}))&select=name,provider_id&limit=1`) as any;
    }
    if (service === "cleaning" && sub.package_id) {
      const pkg = await first(`/cleaning_packages?id=eq.${enc(sub.package_id)}&select=name&limit=1`);
      return pkg ? { name: pkg.name ?? null, provider_id: null } : null;
    }
    if (sub.plan_id) {
      return first(`/provider_plans?or=(id.eq.${enc(sub.plan_id)},source_plan_id.eq.${enc(sub.plan_id)})&select=name,provider_id&limit=1`) as any;
    }
    return null;
  }

  private async providerName(id: string): Promise<string | null> {
    const rows = await this.rest<Row[]>(`/providers?id=eq.${encodeURIComponent(id)}&select=name&limit=1`);
    return rows?.[0]?.name ?? null;
  }

  private async clientOf(userId: string | null): Promise<{ name: string | null; email: string | null } | null> {
    if (!userId || !this.prisma.isAvailable()) return null;
    try {
      const u = await this.prisma.user.findUnique({ where: { id: userId }, select: { email: true, name: true, displayName: true } });
      return u ? { name: u.displayName || u.name || null, email: u.email ?? null } : null;
    } catch {
      return null;
    }
  }

  private async rest<T>(path: string): Promise<T> {
    const base = this.config.get<string>("SUPABASE_URL")?.replace(/\/$/, "");
    const key = this.config.get<string>("SUPABASE_SERVICE_ROLE_KEY") || this.config.get<string>("SUPABASE_ANON_KEY");
    if (!base || !key) throw new Error("Supabase REST not configured");
    const res = await fetch(`${base}/rest/v1${path}`, {
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    });
    if (!res.ok) throw new Error(`Supabase REST ${res.status}: ${await res.text().catch(() => "")}`);
    return (await res.json()) as T;
  }
}
