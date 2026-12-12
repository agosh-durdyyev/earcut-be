import { db } from "./db.js";

const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
const chatId = process.env.TELEGRAM_REGISTRATIONS_CHAT_ID?.trim();
const localTime = new Intl.DateTimeFormat("en-GB", {
  dateStyle: "medium", timeStyle: "short", timeZone: "Europe/Bucharest",
});

export const telegramConfigured = () => !!token && !!chatId;
let delivering = false;

export async function deliverRegistrations() {
  if (!token || !chatId || delivering) return;
  delivering = true;
  try {
    for (let i = 0; i < 10; i++) {
      // Claim for long enough to finish the request, or let another worker retry after a restart.
      const [job] = await db()`update registration_notifications
        set next_attempt_at = now() + interval '30 seconds', attempts = attempts + 1
        where user_id = (
          select user_id from registration_notifications where next_attempt_at <= now()
          order by next_attempt_at, registered_at limit 1 for update skip locked
        ) returning user_id, registered_at, attempts`;
      if (!job) return;
      const [user] = await db()`select email, name, (select count(*)::int from users) as total from users where id = ${job.user_id}`;

      let errorCode = 0;
      let retryAfter = 0;
      try {
        const response = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            chat_id: chatId,
            text: [
              "New Earcut Studio registration",
              "",
              `Name: ${user?.name || "(not shared)"}`,
              `Email: ${user?.email ?? "(unknown)"}`,
              `Google ID: ${job.user_id}`,
              `When: ${localTime.format(new Date(job.registered_at))} · Bucharest`,
              user ? `Total users: ${user.total}` : "",
            ].filter((line, i) => line || i === 1).join("\n"),
          }),
          redirect: "error",
          signal: AbortSignal.timeout(8_000),
        });
        const result = await response.json();
        if (response.ok && result.ok === true) {
          await db()`delete from registration_notifications where user_id = ${job.user_id}`;
          continue;
        }
        errorCode = response.status;
        const retry = result.parameters?.retry_after;
        if (Number.isSafeInteger(retry) && retry > 0) retryAfter = retry;
      } catch {
        // Request errors can include the token in the URL. Log only the status below.
      }
      const delay = Math.max(retryAfter, Math.min(3600, 30 * 2 ** Math.min(job.attempts, 7)));
      await db()`update registration_notifications set next_attempt_at = now() + ${delay} * interval '1 second' where user_id = ${job.user_id}`;
      console.warn("Telegram registration alert will retry", errorCode || "delivery failed");
      if (errorCode === 429) return;
    }
  } catch {
    console.warn("Could not process Telegram registration alerts");
  } finally {
    delivering = false;
  }
}
