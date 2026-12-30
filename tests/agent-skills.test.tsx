// @vitest-environment jsdom
/** The skills: three come with the plugin for its agents, the public ones are installed with one press. */
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { cleanup, fireEvent, waitFor } from "@testing-library/react";
import { createFakePluginHost } from "@cloudroom-dev/plugin-sdk/testing";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { afterEach, describe, expect, it, vi } from "vitest";
import plugin from "../server";
import { Skills } from "../src/app/Skills";
import { keptState } from "../src/app/ui";
import { OWN_SKILLS, PUBLIC_SKILLS, skillName, skillSource } from "../src/shared/agent-skills";
import type { BoardLocale } from "../src/shared/ui-model";

const ROOT = path.resolve(__dirname, "..");
const close: Array<() => unknown> = [];
afterEach(async () => {
  cleanup();
  keptState.clear();
  while (close.length > 0) await close.pop()!();
});

async function server(have: readonly string[] | Error, install = vi.fn(async () => ({ ok: true as const, filePath: "x" }))) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "cc-skills-"));
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    dataDir: dir,
    sdk: {
      projects: { list: async () => [{ id: "home", name: "Personal", kind: "personal" }] },
      skills: {
        list: async () => {
          if (have instanceof Error) throw have;
          return { skills: have.map((name) => ({ name })) };
        },
        registry: { install },
      },
    } as never,
  });
  await plugin(bb);
  close.push(async () => {
    await harness.lifecycle.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  return { harness, install, call: (name: string, input: unknown = {}) => harness.behavior.callRpc(name, input as never) };
}

describe("the skills that come with the plugin", () => {
  it("are the ones in its folder, with a name, a use and only the digits 0 to 9", () => {
    expect(readdirSync(path.join(ROOT, "skills")).sort()).toEqual([...OWN_SKILLS]);
    expect(JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8")).room.skills).toEqual(["skills"]);
    for (const name of OWN_SKILLS) {
      const text = readFileSync(path.join(ROOT, "skills", name, "SKILL.md"), "utf8");
      expect(text).toMatch(new RegExp(`^---\\r?\\nname: ${name}\\r?\\ndescription: "Use .{40,}"\\r?\\n---`));
      expect(text.replace(/[0-9]/g, "")).not.toMatch(/\p{Nd}/u);
    }
  });

  it("reach the agents of a project and no other chat", async () => {
    const { harness } = await server([]);
    const skillsOf = async (boardRole: string | undefined) =>
      (
        await harness.behavior.resolveAgentConfiguration({
          thread: { id: "thr_1" }, project: { id: "home", name: "Personal", kind: "personal" }, environment: null, host: null,
          provider: { id: "codex", model: "m" }, origin: { kind: null, pluginId: null },
          pluginMetadata: boardRole ? { boardRole, taskId: "none", projectId: "none", seatId: "none" } : {},
        } as never)
      ).skills;
    expect(await skillsOf("worker")).toEqual([...OWN_SKILLS]);
    expect(await skillsOf(undefined)).toEqual([]);
  });
});

describe("the public skills", () => {
  it("counts one of the same name from another place, and says when Cloudroom does not answer", async () => {
    const some = await server(["humanizer", "impeccable", "something-else"]);
    const { missing } = (await some.call("getAgentSkills")) as { missing: string[] };
    expect(missing).toHaveLength(PUBLIC_SKILLS.length - 2);
    expect(missing.map(skillName)).not.toContain("humanizer");
    expect(await (await server(new Error("offline"))).call("getAgentSkills")).toEqual({ missing: null });
  });

  it("installs only what stands in the list", async () => {
    const { call, install } = await server([]);
    expect(await call("installAgentSkill", { id: PUBLIC_SKILLS[0] })).toEqual({ ok: true });
    expect(install).toHaveBeenCalledWith({ registrySkillId: PUBLIC_SKILLS[0] });
    await expect(call("installAgentSkill", { id: "someone/else/skill" })).rejects.toThrow();
    expect(install).toHaveBeenCalledTimes(1);
    install.mockRejectedValueOnce(new Error("gone"));
    expect(await call("installAgentSkill", { id: PUBLIC_SKILLS[1] })).toEqual({ ok: false });
  });

  const show = (locale: BoardLocale, missing: string[] | null, fails: string[] = []) => {
    let left = missing;
    const asked: string[] = [];
    const view = renderSlot({ component: () => <Skills locale={locale} open onToggle={() => {}} /> }, {}, {
      rpc: {
        getAgentSkills: async () => ({ missing: left }),
        installAgentSkill: async ({ id }: { id: string }) => {
          asked.push(id);
          if (fails.includes(id)) return { ok: false };
          left = left!.filter((other) => other !== id);
          return { ok: true };
        },
      },
    } as never);
    return { ...view, asked, text: () => view.container.textContent ?? "" };
  };

  it("installs all missing ones with one press and then says that all are there", async () => {
    const page = show("ar", PUBLIC_SKILLS.slice(0, 3));
    fireEvent.click(await page.findByRole("button", { name: "ثبّت 3 مهارات" }));
    await waitFor(() => expect(page.text()).toContain("21 من 21"));
    expect(page.asked).toEqual(PUBLIC_SKILLS.slice(0, 3));
    expect(page.queryByRole("button", { name: /ثبّت/ })).toBeNull();
  });

  it("says how many were not installed and offers them again", async () => {
    const page = show("en", PUBLIC_SKILLS.slice(0, 2), [PUBLIC_SKILLS[1]]);
    fireEvent.click(await page.findByRole("button", { name: "Install 2 skills" }));
    expect((await page.findByRole("alert")).textContent).toBe("Not installed: 1 skill. Try again.");
    expect(page.getByRole("button", { name: "Install 1 skill" })).toBeTruthy();
    expect(page.text()).toContain("20 of 21");
  });

  it("names only its own skills when Cloudroom does not say what is there", async () => {
    const page = show("ar", null);
    await page.findByText("تعذّرت قراءة المهارات العامة الآن.");
    expect(page.container.querySelectorAll(".cc-names li")).toHaveLength(OWN_SKILLS.length);
    expect(page.queryByRole("button", { name: /ثبّت/ })).toBeNull();
  });

  it("names the authors before he presses", async () => {
    const page = show("en", [...PUBLIC_SKILLS]);
    await page.findByRole("button", { name: `Install ${PUBLIC_SKILLS.length} skills` });
    for (const source of new Set(PUBLIC_SKILLS.map(skillSource))) expect(page.text()).toContain(source);
  });
});
