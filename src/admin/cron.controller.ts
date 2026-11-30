import { Controller, Get, Optional, Post, UseGuards } from "@nestjs/common";
import { ApiExcludeController } from "@nestjs/swagger";
import { CronGuard } from "../common/cron.guard";
import { AdminService } from "./admin.service";
import { RenewalNotifierService } from "../notifications/renewal-notifier.service";

/**
 * Endpoints triggered by Vercel Cron (and callable manually) to reconcile
 * payments without any human action. Protected by CronGuard (CRON_SECRET).
 */
@ApiExcludeController()
@UseGuards(CronGuard)
@Controller("cron")
export class CronController {
  constructor(
    private readonly admin: AdminService,
    @Optional() private readonly renewalNotifier?: RenewalNotifierService,
  ) {}

  @Get("reconcile-payments")
  reconcileGet() {
    return this.run();
  }

  @Post("reconcile-payments")
  reconcilePost() {
    return this.run();
  }

  @Get("reconcile-calendar")
  reconcileCalendarGet() {
    return this.admin.reconcileCleaningCalendar();
  }

  @Post("reconcile-calendar")
  reconcileCalendarPost() {
    return this.admin.reconcileCleaningCalendar();
  }

  @Get("sync-calendar")
  syncCalendarGet() {
    return this.admin.syncPendingCleaningCalendar();
  }

  @Post("sync-calendar")
  syncCalendarPost() {
    return this.admin.syncPendingCleaningCalendar();
  }

  @Get("restore-calendar")
  restoreCalendarGet() {
    return this.admin.restoreCleaningCalendar();
  }

  @Post("restore-calendar")
  restoreCalendarPost() {
    return this.admin.restoreCleaningCalendar();
  }

  @Get("seed-cleaning-slots")
  seedSlotsGet() {
    return this.admin.seedCleaningSlots();
  }

  @Post("seed-cleaning-slots")
  seedSlotsPost() {
    return this.admin.seedCleaningSlots();
  }

  @Get("beach-courts/pull-google")
  pullBeachCourtsGet() {
    return this.admin.pullAllBeachCourtsFromGoogle();
  }

  @Post("beach-courts/pull-google")
  pullBeachCourtsPost() {
    return this.admin.pullAllBeachCourtsFromGoogle();
  }

  private async run() {
    const result = await this.admin.reconcilePendingPayments();
    // Renewals written by the edge function (PayPal / wallet auto-renew) are
    // announced here: Telegram group + email, marked "🔄 Продлил".
    const renewals = await this.renewalNotifier
      ?.sweepRecentRenewals()
      .catch((err: Error) => ({ checked: 0, notified: 0, skipped: err.message }));
    return { ...result, renewals };
  }
}
