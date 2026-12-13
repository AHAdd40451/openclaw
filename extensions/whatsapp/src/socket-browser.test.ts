import { describe, expect, it } from "vitest";
import { DEFAULT_WHATSAPP_BROWSER, resolveWhatsAppBrowser } from "./socket-browser.js";

describe("resolveWhatsAppBrowser", () => {
  it("defaults to a real browser so WhatsApp accepts pairing codes", () => {
    expect(resolveWhatsAppBrowser({})).toEqual(["Ubuntu", "Chrome", "22.04.4"]);
    expect(resolveWhatsAppBrowser({})[1]).not.toBe("cli");
  });

  it("takes an override from OPENCLAW_WHATSAPP_BROWSER", () => {
    expect(resolveWhatsAppBrowser({ OPENCLAW_WHATSAPP_BROWSER: "Mac OS, Chrome, 14.4.1" })).toEqual(
      ["Mac OS", "Chrome", "14.4.1"],
    );
    expect(resolveWhatsAppBrowser({ OPENCLAW_WHATSAPP_BROWSER: "Orrctra,Chrome" })).toEqual([
      "Orrctra",
      "Chrome",
      DEFAULT_WHATSAPP_BROWSER[2],
    ]);
  });

  it("ignores an override without a browser part", () => {
    expect(resolveWhatsAppBrowser({ OPENCLAW_WHATSAPP_BROWSER: "Orrctra" })).toEqual(
      DEFAULT_WHATSAPP_BROWSER,
    );
    expect(resolveWhatsAppBrowser({ OPENCLAW_WHATSAPP_BROWSER: " " })).toEqual(
      DEFAULT_WHATSAPP_BROWSER,
    );
  });
});
