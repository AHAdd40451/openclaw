/**
 * The browser WhatsApp is told this linked device is.
 *
 * WhatsApp accepts a pairing code (linking by phone number instead of a QR code) only from a web
 * client type it knows: the browser part must be a real browser ("Chrome", "Firefox", …). The old
 * ["openclaw", "cli", <version>] became OTHER_WEB_CLIENT, and WhatsApp refused the typed code while
 * QR codes still worked. The default is Baileys' own (["Ubuntu", "Chrome", …]).
 *
 * OPENCLAW_WHATSAPP_BROWSER="<os>,<browser>[,<version>]" overrides it, e.g. "Mac OS,Chrome".
 * Signing in again later does not depend on it (Baileys sends it only when linking).
 */
export type WhatsAppBrowser = [os: string, browser: string, version: string];

export const DEFAULT_WHATSAPP_BROWSER: WhatsAppBrowser = ["Ubuntu", "Chrome", "22.04.4"];

export function resolveWhatsAppBrowser(env: NodeJS.ProcessEnv = process.env): WhatsAppBrowser {
  const raw = env.OPENCLAW_WHATSAPP_BROWSER?.trim();
  if (!raw) {
    return [...DEFAULT_WHATSAPP_BROWSER];
  }
  const [os = "", browser = "", version = ""] = raw.split(",").map((part) => part.trim());
  if (!os || !browser) {
    return [...DEFAULT_WHATSAPP_BROWSER];
  }
  return [
    os.slice(0, 40),
    browser.slice(0, 40),
    (version || DEFAULT_WHATSAPP_BROWSER[2]).slice(0, 20),
  ];
}
