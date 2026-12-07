import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, cleanup } from "@testing-library/react";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { VersionBadge } from "../../components/version-badge";

afterEach(cleanup);

const RELEASE_URL =
  "https://github.com/Termix-SSH/Termix/releases/tag/release-2.6.1-tag";
const UPDATE_TEXT = "dashboard.updateAvailable".toUpperCase();

describe("VersionBadge", () => {
  it("shows an update status without exposing an upstream release link", () => {
    render(<VersionBadge status="requires_update" releaseUrl={RELEASE_URL} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText(UPDATE_TEXT)).toBeTruthy();
  });

  it("keeps the yellow update treatment on a non-clickable badge", () => {
    render(<VersionBadge status="requires_update" releaseUrl={RELEASE_URL} />);
    const badge = screen.getByText(UPDATE_TEXT);
    expect(badge.tagName).toBe("SPAN");
    expect(badge.className).toContain("bg-yellow-500/20");
    expect(badge.className).toContain("text-yellow-400");
  });

  it("hides the badge when up to date", () => {
    const { container } = render(<VersionBadge status="up_to_date" />);
    expect(container.textContent).toBe("");
  });

  it("hides the badge on the beta channel", () => {
    const { container } = render(<VersionBadge status="beta" />);
    expect(container.textContent).toBe("");
  });

  it("appends the caller's className without dropping the status classes", () => {
    render(
      <VersionBadge
        status="requires_update"
        releaseUrl={RELEASE_URL}
        className="w-fit"
      />,
    );
    const badge = screen.getByText(UPDATE_TEXT);
    expect(badge.className).toContain("w-fit");
    expect(badge.className).toContain("bg-yellow-500/20");
  });

  it("emits no stray whitespace class when no className is passed", () => {
    render(<VersionBadge status="up_to_date" />);
    const badge = screen.getByText("dashboardTab.stable");
    expect(badge.className).toBe(badge.className.trim());
  });

  it("does not claim the installed version is current when the update check failed", () => {
    const { container } = render(<VersionBadge status="unknown" />);
    expect(container.textContent).toBe("");
  });
});
