/**
 * Admin Telegram alerts — port of the Nest TelegramNotificationService.
 * Same secrets (TELEGRAM_BOT_TOKEN, TELEGRAM_ADMIN_CHAT_ID). Best-effort:
 * an unset token or a Telegram outage never fails the request that called it.
 */
export async function sendAdminTelegram(html: string): Promise<boolean> {
  const token = Deno.env.get("TELEGRAM_BOT_TOKEN")?.trim();
  const chatId = Deno.env.get("TELEGRAM_ADMIN_CHAT_ID")?.trim();
  if (!token || !chatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text: html, parse_mode: "HTML", disable_web_page_preview: true }),
    });
    if (!res.ok) console.warn(`[telegram] ${res.status} ${await res.text().catch(() => "")}`);
    return res.ok;
  } catch (e) {
    console.warn(`[telegram] failed: ${(e as Error).message}`);
    return false;
  }
}
