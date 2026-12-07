import { describe, expect, it } from "vitest";
import {
  captureDefaultIconHrefs,
  nextIconHref,
  applyDocumentBackground,
} from "../../contexts/branding-document.js";

const ICON = 'link[rel="icon"]';

describe("branding document icons", () => {
  it("keeps bundled hrefs so a logo reset can restore them", () => {
    const stored: Record<string, string> = {};
    const hrefs: Record<string, string> = {
      [ICON]: "https://app.example/favicon.ico",
      'link[rel="apple-touch-icon"]': "https://app.example/icons/512x512.png",
    };

    captureDefaultIconHrefs(stored, (selector) => ({ href: hrefs[selector] }));
    expect(
      nextIconHref("data:image/png;base64,abc", stored[ICON], hrefs[ICON]),
    ).toBe("data:image/png;base64,abc");

    hrefs[ICON] = "data:image/png;base64,abc";
    captureDefaultIconHrefs(stored, (selector) => ({ href: hrefs[selector] }));
    expect(nextIconHref(null, stored[ICON], hrefs[ICON])).toBe(
      "https://app.example/favicon.ico",
    );
  });
});

describe("branding document background", () => {
  it("applies the uploaded image and configured opacity", () => {
    const root = document.createElement("html");
    applyDocumentBackground(
      {
        backgroundImage: "data:image/webp;base64,abc",
        backgroundOpacity: 72,
      },
      root,
    );
    expect(root.getAttribute("data-branding-background")).toBe("true");
    expect(root.style.getPropertyValue("--branding-background-image")).toBe(
      'url("data:image/webp;base64,abc")',
    );
    expect(root.style.getPropertyValue("--branding-background-opacity")).toBe(
      "0.72",
    );
  });

  it("removes the custom background and CSS variables when reset", () => {
    const root = document.createElement("html");
    root.setAttribute("data-branding-background", "true");
    root.style.setProperty("--branding-background-image", "url(test)");
    root.style.setProperty("--branding-background-opacity", "0.5");
    applyDocumentBackground(
      { backgroundImage: null, backgroundOpacity: 35 },
      root,
    );
    expect(root.hasAttribute("data-branding-background")).toBe(false);
    expect(root.style.getPropertyValue("--branding-background-image")).toBe("");
    expect(root.style.getPropertyValue("--branding-background-opacity")).toBe(
      "",
    );
  });
});
