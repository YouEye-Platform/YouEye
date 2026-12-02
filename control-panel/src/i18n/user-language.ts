import { CONTAINER_DOMAIN } from "@/lib/market/constants";

/**
 * A person's own interface language, from the dashboard (YE-UI) through the bridge: the next-intl request config and
 * YouEye ID's own pages (sign-out confirmation, error page) use it. Null if they set none or the bridge is unreachable.
 */
export async function getUserLanguage(userId: string): Promise<string | null> {
  try {
    const fs = await import("fs");
    let token: string;
    try {
      token = fs.readFileSync("/etc/youeye/ui-bridge-token", "utf-8").trim();
    } catch {
      return null;
    }
    if (!token) return null;

    const uiUrl = process.env.UI_INTERNAL_URL || `http://youeye-ui.${CONTAINER_DOMAIN}:3000`;
    const res = await fetch(
      `${uiUrl}/api/ui-bridge/user-language?userId=${encodeURIComponent(userId)}`,
      {
        headers: { "X-UI-Bridge-Token": token },
        cache: "no-store",
        signal: AbortSignal.timeout(5000),
      }
    );

    if (res.ok) {
      const data = await res.json();
      return typeof data.language === "string" ? data.language : null;
    }
  } catch {
    // Bridge unavailable — fall back to system language
  }

  return null;
}
