import { beforeEach, describe, expect, it, vi } from "vitest";

const authApi = vi.hoisted(() => ({ get: vi.fn() }));
const handleApiError = vi.hoisted(() => vi.fn());
vi.mock("@/main-axios", () => ({ authApi, handleApiError }));

import { getVersionInfo, releaseUrlFrom } from "../../api/system-status-api";

describe("releaseUrlFrom", () => {
  it("hands back the release page so the version badge can link to it", () => {
    expect(
      releaseUrlFrom({
        status: "requires_update",
        localVersion: "2.6.0",
        remoteVersion: "2.6.1",
        latest_release: {
          tag_name: "release-2.6.1-tag",
          name: "release-2.6.1",
          published_at: "2026-08-06T19:49:43Z",
          html_url:
            "https://github.com/Termix-SSH/Termix/releases/tag/release-2.6.1-tag",
          body: "",
        },
      }),
    ).toBe(
      "https://github.com/Termix-SSH/Termix/releases/tag/release-2.6.1-tag",
    );
  });

  it("returns an empty string when the response carries no release", () => {
    // The badge treats "" as "nothing to link to" and stays an inert span, so
    // a version response without a release must not produce a dead anchor.
    expect(
      releaseUrlFrom({ status: "up_to_date", localVersion: "2.6.1" }),
    ).toBe("");
  });

  it("returns an empty string when the release carries no URL", () => {
    expect(
      releaseUrlFrom({
        status: "requires_update",
        latest_release: { tag_name: "release-2.6.1-tag" },
      }),
    ).toBe("");
  });

  it("tolerates a missing response, since the caller's fetch can fail", () => {
    expect(releaseUrlFrom(undefined)).toBe("");
    expect(releaseUrlFrom(null)).toBe("");
  });
});

describe("getVersionInfo updater source", () => {
  const installedVersion = {
    localVersion: "2.9.2-cat-termix.33",
    buildId: "837a06a9fc5a",
    status: "update_check_disabled",
  };

  beforeEach(() => {
    authApi.get.mockReset();
  });

  it("does not show an upstream Termix release as a Cat-Termix update", async () => {
    authApi.get.mockImplementation(async (url: string) => {
      if (url === "/version?checkRemote=false")
        return { data: { ...installedVersion, status: "requires_update" } };
      if (url === "/plugin-api/ai/updates/status")
        return { data: { installed: true, status: "up_to_date" } };
      throw new Error("Unexpected API request: " + url);
    });

    const info = await getVersionInfo();

    expect(info).toMatchObject({
      buildId: "837a06a9fc5a",
      localVersion: "2.9.2-cat-termix.33",
      status: "up_to_date",
    });
    expect(authApi.get).toHaveBeenCalledWith("/version?checkRemote=false");
    expect(authApi.get).toHaveBeenCalledWith("/plugin-api/ai/updates/status");
  });

  it("shows an update only when the Cat-Termix GHCR updater finds one", async () => {
    authApi.get.mockImplementation(async (url: string) => {
      if (url === "/version?checkRemote=false")
        return { data: { ...installedVersion, status: "up_to_date" } };
      if (url === "/plugin-api/ai/updates/status")
        return { data: { installed: true, status: "requires_update" } };
      throw new Error("Unexpected API request: " + url);
    });

    await expect(getVersionInfo()).resolves.toMatchObject({
      status: "requires_update",
    });
  });

  it("hides the badge when the updater is missing or its state cannot be read", async () => {
    authApi.get.mockImplementation(async (url: string) => {
      if (url === "/version?checkRemote=false")
        return { data: { ...installedVersion, status: "requires_update" } };
      if (url === "/plugin-api/ai/updates/status")
        throw new Error("AI updater is unavailable");
      throw new Error("Unexpected API request: " + url);
    });

    await expect(getVersionInfo()).resolves.toMatchObject({
      status: "unknown",
    });
  });

  it("keeps optional legacy release metadata separate from update status", async () => {
    authApi.get.mockImplementation(async (url: string) => {
      if (url === "/version")
        return {
          data: {
            ...installedVersion,
            status: "requires_update",
            latest_release: {
              html_url: "https://github.com/Termix-SSH/Termix/releases/latest",
            },
          },
        };
      if (url === "/plugin-api/ai/updates/status")
        return { data: { installed: true, status: "up_to_date" } };
      throw new Error("Unexpected API request: " + url);
    });

    await expect(getVersionInfo(true)).resolves.toMatchObject({
      status: "up_to_date",
      latest_release: {
        html_url: "https://github.com/Termix-SSH/Termix/releases/latest",
      },
    });
  });
});
