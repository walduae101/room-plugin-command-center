import { describe, expect, it } from "vitest";
import {
  PROJECT_ACCENT_HEX,
  buildProjectIconUrl,
  projectAccentHex,
  projectMonogramColor,
  projectMonogramLetter,
} from "../src/shared/project-identity";
import {
  ProjectIconCache,
  findProjectIcon,
  isDiscoverableProjectIcon,
  isSafeProjectSvg,
  normalizeProjectIconPath,
  projectIconScore,
} from "../src/server/project-icons";

describe("project-identity (Homepage parity)", () => {
  it("computes deterministic monogram letters skipping generic prefixes", () => {
    expect(projectMonogramLetter("Atlas")).toBe("A");
    expect(projectMonogramLetter("bb-sidebar")).toBe("S");
    expect(projectMonogramLetter("bb-plugin-tasks")).toBe("T");
    expect(projectMonogramLetter("the")).toBe("T");
    expect(projectMonogramLetter("@scope/my-cool-app")).toBe("C");
    expect(projectMonogramLetter("   ")).toBe("#");
  });

  it("uses FNV-1a hashing matching bb-homepage color indices", () => {
    const fnvRef = (name: string) => {
      let hash = 0x811c9dc5;
      for (const ch of name.trim().toLocaleLowerCase()) {
        hash ^= ch.codePointAt(0)!;
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0) % 8;
    };
    for (const name of ["Atlas", "Pulse", "Orbit", "StoryLens", "MIDAS", "FalconEye", "ishosting-control"]) {
      const idx = projectMonogramColor(name);
      expect(idx).toBe(fnvRef(name));
      expect(projectAccentHex(name)).toBe(PROJECT_ACCENT_HEX[idx]);
    }
  });

  it("encodes project icon URLs safely", () => {
    expect(buildProjectIconUrl("proj_a b")).toBe(
      "/api/v1/plugins/command-center/http/project-icon?projectId=proj_a%20b",
    );
  });
});

describe("project-icons discovery & SVG security", () => {
  it("rejects traversal, absolute paths, and ignored dirs", () => {
    expect(normalizeProjectIconPath("./public/icon.png")).toBe("public/icon.png");
    expect(normalizeProjectIconPath("../secret/icon.png")).toBeNull();
    expect(normalizeProjectIconPath("/etc/icon.png")).toBeNull();
    expect(normalizeProjectIconPath("node_modules/pkg/icon.svg")).toBeNull();
    expect(normalizeProjectIconPath("dist/logo.png")).toBeNull();
    expect(isDiscoverableProjectIcon("public/favicon.svg")).toBe(true);
    expect(isDiscoverableProjectIcon("assets/screenshot-icon-test.png")).toBe(false);
  });

  it("scores manifest icons highest and prefers favicon/public/svg", () => {
    expect(projectIconScore("custom/brand.png", "custom/brand.png")).toBe(10_000);
    expect(projectIconScore("public/favicon.svg", null)).toBeGreaterThan(
      projectIconScore("assets/logo-dark.png", null),
    );
  });

  it("accepts clean SVGs and blocks XSS / external URLs / dangerous tags", () => {
    const enc = new TextEncoder();
    expect(isSafeProjectSvg(enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><circle cx="8" cy="8" r="6" fill="#10b981"/></svg>'))).toBe(true);
    expect(isSafeProjectSvg(enc.encode('<svg><script>alert(1)</script></svg>'))).toBe(false);
    expect(isSafeProjectSvg(enc.encode('<svg onload="alert(1)"></svg>'))).toBe(false);
    expect(isSafeProjectSvg(enc.encode('<svg><foreignObject/></svg>'))).toBe(false);
    expect(isSafeProjectSvg(enc.encode('<svg><path fill="url(https://evil.test/x)"/></svg>'))).toBe(false);
    expect(isSafeProjectSvg(enc.encode('<svg><use href="javascript:alert(1)"/></svg>'))).toBe(false);
    expect(isSafeProjectSvg(enc.encode('<!DOCTYPE svg><svg></svg>'))).toBe(false);
  });

  it("finds declared icon from package.json and caches results", async () => {
    let calls = 0;
    const cache = new ProjectIconCache(async (projectId, signal) => {
      calls += 1;
      return findProjectIcon(
        {
          listFiles: async () => ({ files: [] }),
          readFile: async ({ path }) => {
            if (path === "package.json") {
              return {
                content: JSON.stringify({ room: { branding: { icon: "./assets/icon.svg" } } }),
                contentEncoding: "utf8",
                mimeType: "application/json",
                sizeBytes: 64,
              };
            }
            if (path === "assets/icon.svg") {
              const svg = '<svg xmlns="http://www.w3.org/2000/svg"><rect width="16" height="16"/></svg>';
              return {
                content: svg,
                contentEncoding: "utf8",
                mimeType: "image/svg+xml",
                sizeBytes: svg.length,
              };
            }
            throw new Error("not found");
          },
        },
        projectId,
        signal,
      );
    });

    const first = await cache.get("proj_1");
    const second = await cache.get("proj_1");
    expect(first?.mimeType).toBe("image/svg+xml");
    expect(second?.mimeType).toBe("image/svg+xml");
    expect(calls).toBe(1);
    cache.dispose();
  });
});
