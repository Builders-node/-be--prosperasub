import { RenewalNotifierService, RenewalRow } from "./renewal-notifier.service";
import { TelegramNotificationService } from "./telegram-notification.service";
import { EmailNotificationService } from "./email-notification.service";

describe("RenewalNotifierService", () => {
  const config = { get: (k: string) => ({ SUPABASE_URL: "https://db.test", SUPABASE_SERVICE_ROLE_KEY: "key" } as Record<string, string>)[k] };
  const row: RenewalRow = {
    id: "ren-1",
    service: "food",
    subscription_id: "sub-1",
    previous_end: "2026-11-24",
    new_start: "2026-11-25",
    new_end: "2026-12-01",
    amount_cents: 13500,
    surcharge_cents: 500,
    payment_method: "paypal",
    payment_reference: "SALE-1",
    renewed_by_user: "user-1",
    created_at: "2026-11-24T10:10:50Z",
  };

  function mockRest(tables: Record<string, unknown[]>) {
    (global as any).fetch = jest.fn(async (url: string) => {
      const table = url.split("/rest/v1/")[1].split("?")[0];
      return { ok: true, status: 200, json: async () => tables[table] ?? [], text: async () => "" };
    });
  }

  function make(existing: Array<{ providerPaymentId: string; emailStatus: string; telegramStatus: string }> = []) {
    const prisma = {
      isAvailable: () => true,
      user: { findUnique: jest.fn(async () => ({ email: "ana@example.com", name: "Ana", displayName: null })) },
      adminPaymentNotification: { findMany: jest.fn(async () => existing) },
    };
    const notifications = { notifyPaymentSucceeded: jest.fn(async () => ({ skipped: false })) };
    return { svc: new RenewalNotifierService(config as any, prisma as any, notifications as any), notifications };
  }

  beforeEach(() =>
    mockRest({
      subscription_renewals: [row],
      food_subscriptions: [{ id: "sub-1", user_id: "user-1", meal_plan_id: "mp-1", provider_id: null, customer_whatsapp: "+504" }],
      provider_plans: [{ name: "Standard Plan - 3 Times", provider_id: "prov-1" }],
      providers: [{ name: "Fit Kitchen" }],
    }),
  );

  it("builds a renewal payload with who paid, for what, through when", async () => {
    const { svc } = make();
    const p = await svc.buildPayload(row);
    expect(p).toMatchObject({
      provider: "renewal",
      providerPaymentId: "ren-1",
      serviceName: "EverySub — Fit Kitchen",
      clientName: "Ana",
      clientEmail: "ana@example.com",
      clientPhone: "+504",
      amountCents: 14000,
      planName: "Standard Plan - 3 Times",
      duration: "Paid through: 2026-12-01 (was 2026-11-24)",
      bookingId: "sub-1",
      paymentMethod: "paypal",
    });
  });

  it("sweep announces only renewals not already announced", async () => {
    const { svc, notifications } = make([{ providerPaymentId: "ren-1", emailStatus: "sent", telegramStatus: "sent" }]);
    expect(await svc.sweepRecentRenewals()).toEqual({ checked: 1, notified: 0 });
    expect(notifications.notifyPaymentSucceeded).not.toHaveBeenCalled();

    const fresh = make();
    expect(await fresh.svc.sweepRecentRenewals()).toEqual({ checked: 1, notified: 1 });
    expect(fresh.notifications.notifyPaymentSucceeded).toHaveBeenCalledTimes(1);
  });

  it("renders the Telegram message and email with the renewal mark", async () => {
    const { svc } = make();
    const p = await svc.buildPayload(row);

    let sentText = "";
    (global as any).fetch = jest.fn(async (_url: string, init: any) => {
      sentText = JSON.parse(init.body).text;
      return { ok: true, status: 200, json: async () => ({ result: { message_id: 1 } }) };
    });
    const tg = new TelegramNotificationService({ get: (k: string) => (k === "TELEGRAM_BOT_TOKEN" ? "t" : "chat") } as any);
    await tg.sendAdminPaymentNotification(p);
    expect(sentText).toContain("🔄 <b>Продлил");
    expect(sentText).toContain("Client: Ana");
    expect(sentText).toContain("$140.00 USD (paypal)");
    expect(sentText).toContain("Paid through: 2026-12-01");

    const mail = { sendMail: jest.fn(async () => ({ sent: true, provider: "resend" })) };
    await new EmailNotificationService({ get: () => "admin@example.com" } as any, mail as any).sendAdminPaymentNotification(p);
    const sent = (mail.sendMail.mock.calls[0] as any[])[0];
    expect(sent.subject).toBe("🔄 Продлил: Ana - EverySub — Fit Kitchen");
    expect(sent.text).toContain("Renewal (repeat payment)");
  });
});
