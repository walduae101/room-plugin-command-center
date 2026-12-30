// @vitest-environment jsdom
import { fireEvent, waitFor } from "@testing-library/react";
import Database from "better-sqlite3";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makePluginAgentConfigurationContext, makeThreadResponse } from "@cloudroom-dev/plugin-sdk/testing";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import plugin from "../server";
import { BoardPage } from "../src/app/BoardPage";
import { ExecutiveCenterDb } from "../src/server/db";
import { carryOutPageAnswer, refreshBoardSite, roomCli } from "../src/server/site-publisher";
import { checkAndCloseCompletedMilestones } from "../src/server/watchdog";
import type { BoardSnapshot, PublishedSiteInfo } from "../src/shared/ui-model";
import { stubHosting } from "./hosting-stub";
import { RTL } from "./toast-fixture";
import { byHand, createFakePluginHost } from "./by-hand";

const close: Array<() => unknown> = [];

afterEach(async () => {
  while (close.length > 0) await close.pop()!();
  vi.restoreAllMocks();
});

const sitesOn = { plugins: { list: async () => [{ id: "sites", enabled: true, status: "running" }] } };

/** The whole plugin on a pretend Cloudroom, called the way the board and the agents call it. */
async function makeHost(...pages: Parameters<typeof stubHosting>) {
  const hosting = stubHosting(...pages);
  const { bb, harness } = createFakePluginHost({
    pluginId: "executive-center",
    sdk: {
      ...sitesOn,
      projects: { list: async () => [] },
      threads: {
        spawn: async () => makeThreadResponse({ id: "thr_1" }),
        get: async ({ threadId }: { threadId: string }) => makeThreadResponse({ id: threadId }),
        send: async () => ({ ok: true }),
        stop: async () => ({ ok: true }),
        update: async () => ({ ok: true }),
        output: async () => ({ output: "" }),
      },
    } as never,
  });
  await plugin(bb);
  close.push(() => harness.lifecycle.dispose());
  type Answer = { ok: boolean; error?: string; message?: string; snapshot: BoardSnapshot };
  const rpc = async (name: string, input: object | null = null) =>
    (await harness.behavior.callRpc(name, input)) as Answer;
  await rpc("setLocale", { locale: "en" });
  const board = async () => (await rpc("getBoardSnapshot")).snapshot;
  const page = async () => (await board()).publishedSite;
  const questions = async () => (await board()).decisions.filter((d) => d.status === "open");
  const answer = (id: string, choice: string) =>
    byHand(harness).submitDecisionAnswers({ answers: [{ id, selectedChoices: [choice] }] });
  /** What the Executive GM can do with the page. */
  const agent = async (input: object = {}) => {
    const context = makePluginAgentConfigurationContext({ pluginMetadata: { boardRole: "gm" } });
    const { tools } = await harness.behavior.resolveAgentConfiguration(context);
    const reply = await tools.find((t) => t.name === "hq_publish_board_site")!.execute(input as never, context as never);
    return JSON.parse(String(reply)) as { ok: boolean; status: string; note?: string; error?: string };
  };
  const log = async () => (await board()).activity.map((entry) => entry.summary).join("\n");
  return { bb, hosting, rpc, board, page, questions, answer, agent, log };
}

const shop = { "my-shop": { visibility: "public" as const, html: "the shop" } };

describe("the page is what the owner chose, and the board says what Cloudroom says", () => {
  it("closes a public page before new content goes up when he publishes it as private", async () => {
    const { hosting, rpc, page } = await makeHost();
    expect(await rpc("publishBoardSite", { slug: "hq", isPublic: true })).toMatchObject({ ok: true, isPublic: true });
    expect(hosting.pages.get("hq")?.visibility).toBe("public");
    hosting.calls.length = 0;
    expect(await rpc("publishBoardSite", { slug: "hq", isPublic: false })).toMatchObject({ ok: true, isPublic: false });
    expect(hosting.pages.get("hq")?.visibility).toBe("private");
    expect(hosting.calls).toContain("private hq");
    expect(hosting.calls.indexOf("private hq")).toBeLessThan(hosting.calls.indexOf("upload hq"));
    expect(await page()).toMatchObject({ slug: "hq", isPublic: false, url: "https://hq.cloudroom.page" });
  });

  it("opens a private page to everyone only when he ticks the box", async () => {
    const { hosting, rpc, page } = await makeHost();
    await rpc("publishBoardSite", { slug: "hq" });
    expect(hosting.pages.get("hq")?.visibility).toBe("private");
    expect(await rpc("publishBoardSite", { slug: "hq", isPublic: true })).toMatchObject({ ok: true, isPublic: true });
    expect(hosting.pages.get("hq")?.visibility).toBe("public");
    expect((await page())?.isPublic).toBe(true);
  });

  it("uploads nothing new and shows an error while Cloudroom leaves the page public", async () => {
    const { hosting, rpc, page } = await makeHost();
    await rpc("publishBoardSite", { slug: "hq", isPublic: true });
    const before = hosting.pages.get("hq")!.html;
    hosting.idle.add("private");
    hosting.calls.length = 0;
    const res = await rpc("publishBoardSite", { slug: "hq", isPublic: false });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("open to everyone") });
    expect(hosting.uploads()).toEqual([]);
    expect(hosting.pages.get("hq")!.html).toBe(before);
    expect(await page()).toMatchObject({ isPublic: true, problem: "not_private" });
  });

  it("never shows a page as private when Cloudroom did not confirm it", async () => {
    const { hosting, rpc, page } = await makeHost();
    hosting.afterUpload = () => {
      hosting.refuse.list = "Cloudroom is not reachable.";
    };
    const res = await rpc("publishBoardSite", { slug: "hq", isPublic: false });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("did not confirm") });
    expect(await page()).toMatchObject({ slug: "hq", problem: "unconfirmed" });
    delete hosting.refuse.list;
    expect(await rpc("checkBoardSite")).toMatchObject({ ok: true });
    expect(await page()).toMatchObject({ slug: "hq", isPublic: false });
    expect(await page()).not.toHaveProperty("problem");
  });

  it("says so when a page stayed private although he wanted it public", async () => {
    const { hosting, rpc, page } = await makeHost();
    await rpc("publishBoardSite", { slug: "hq" });
    hosting.refuse.public = "A public site needs a paid plan.";
    const res = await rpc("publishBoardSite", { slug: "hq", isPublic: true });
    expect(res).toMatchObject({ ok: false, error: expect.stringMatching(/stayed private.*A public site needs a paid plan\.$/) });
    expect(await page()).toMatchObject({ isPublic: false });
    expect(await page()).not.toHaveProperty("problem");
  });

  it("does nothing when it cannot see which pages exist, and passes on why Cloudroom refuses", async () => {
    const { hosting, rpc, page } = await makeHost();
    hosting.refuse.list = "Sign in to use Cloudroom.";
    const unseen = await rpc("publishBoardSite", { slug: "hq" });
    expect(unseen).toMatchObject({ ok: false, error: expect.stringContaining("Sign in to use Cloudroom.") });
    expect(hosting.uploads()).toEqual([]);
    delete hosting.refuse.list;
    hosting.refuse.upload = "A public site needs a paid plan.";
    const refused = await rpc("publishBoardSite", { slug: "hq", isPublic: true });
    expect(refused).toMatchObject({ ok: false, error: expect.stringContaining("A public site needs a paid plan.") });
    expect(refused.error).not.toMatch(/Error:|exit 1|room-cli/);
    expect(await page()).toBeNull();
  });

  it("does not overwrite another page of the account that has the same name", async () => {
    const { hosting, rpc, page } = await makeHost(shop);
    expect(await rpc("publishBoardSite", { slug: "My Shop" })).toMatchObject({ ok: false, error: expect.stringContaining("another page") });
    expect(hosting.pages.get("my-shop")).toEqual({ visibility: "public", html: "the shop" });
    expect(await page()).toBeNull();
  });

  it("moves the page to a new name and leaves no second one online", async () => {
    const { hosting, rpc, page } = await makeHost();
    await rpc("publishBoardSite", { slug: "first", isPublic: true });
    expect(await rpc("publishBoardSite", { slug: "second", isPublic: true })).toMatchObject({ ok: true });
    expect([...hosting.pages.keys()]).toEqual(["second"]);
    expect(await page()).toMatchObject({ slug: "second", isPublic: true, url: "https://second.cloudroom.page" });
  });

  it("makes the page private and deletes it, and says so only when that is true", async () => {
    const { hosting, rpc, page, log } = await makeHost();
    await rpc("publishBoardSite", { slug: "hq", isPublic: true });
    hosting.idle.add("private").add("delete");
    expect(await rpc("makeBoardSitePrivate")).toMatchObject({ ok: false, message: expect.stringContaining("open to everyone") });
    expect(await page()).toMatchObject({ isPublic: true, problem: "not_private" });
    expect(await rpc("deleteBoardSite")).toMatchObject({ ok: false, message: expect.stringContaining("still online") });
    expect((await page())?.slug).toBe("hq");
    expect(await log()).not.toMatch(/made private|was deleted/);
    hosting.idle.clear();
    expect(await rpc("makeBoardSitePrivate")).toMatchObject({ ok: true });
    expect(hosting.pages.get("hq")?.visibility).toBe("private");
    expect(await page()).toMatchObject({ isPublic: false });
    expect(await page()).not.toHaveProperty("problem");
    expect(await rpc("deleteBoardSite")).toMatchObject({ ok: true });
    expect(hosting.pages.size).toBe(0);
    expect(await page()).toBeNull();
    expect(await log()).toContain("The board page was made private by a request from your computer: https://hq.cloudroom.page");
    expect(await log()).toContain("The board page was deleted by a request from your computer: https://hq.cloudroom.page");
  });

  it("closes and deletes a page whose move to a new name was answered too late", async () => {
    const { hosting, rpc, page } = await makeHost();
    await rpc("publishBoardSite", { slug: "first", isPublic: true });
    hosting.slow.add("rename");
    expect(await rpc("publishBoardSite", { slug: "second", isPublic: true })).toMatchObject({ ok: false });
    expect([...hosting.pages.keys()]).toEqual(["second"]);
    expect(await rpc("makeBoardSitePrivate")).toMatchObject({ ok: true });
    expect(hosting.pages.get("second")?.visibility).toBe("private");
    expect(await page()).toMatchObject({ slug: "second", isPublic: false });
    expect(await rpc("deleteBoardSite")).toMatchObject({ ok: true });
    expect(hosting.pages.size).toBe(0);
  });

  it("closes a public page first, even when the new name or the upload is refused afterwards", async () => {
    const { hosting, rpc, page } = await makeHost();
    await rpc("publishBoardSite", { slug: "first", isPublic: true });
    hosting.refuse.rename = "This name is not available.";
    const res = await rpc("publishBoardSite", { slug: "second", isPublic: false });
    expect(res).toMatchObject({ ok: false, error: expect.stringContaining("This name is not available.") });
    expect(hosting.pages.get("first")?.visibility).toBe("private");
    expect(await page()).toMatchObject({ slug: "first", isPublic: false });
    expect(await page()).not.toHaveProperty("problem");
  });

  it("never takes another page for the board's own because of a move that did not happen", async () => {
    const { hosting, rpc, page, agent } = await makeHost();
    await rpc("publishBoardSite", { slug: "first" });
    hosting.refuse.rename = "never carried out";
    hosting.slow.add("rename");
    expect(await rpc("publishBoardSite", { slug: "my-shop" })).toMatchObject({ ok: false, error: expect.stringContaining("in time") });
    await rpc("checkBoardSite");
    expect((await page())?.slug).toBe("first");
    // Later he deletes the board's page in Cloudroom and gives the name to his shop.
    hosting.pages.clear();
    hosting.pages.set("my-shop", { visibility: "public", html: "the shop" });
    expect(await agent({ slug: "my-shop" })).toMatchObject({ ok: false, status: "failed" });
    await rpc("checkBoardSite");
    expect(await page()).toBeNull();
    expect(hosting.pages.get("my-shop")).toEqual({ visibility: "public", html: "the shop" });
  });

  it("reads the list although another page of the account has a visibility it does not know", async () => {
    const { rpc, page } = await makeHost({ team: { visibility: "team" as "public", html: "team page" } });
    expect(await rpc("publishBoardSite", { slug: "hq" })).toMatchObject({ ok: true, isPublic: false });
    expect(await page()).toMatchObject({ slug: "hq", isPublic: false });
  });

  it("finds out what changed in Cloudroom itself, also a page whose upload was answered too late", async () => {
    const { hosting, rpc, page } = await makeHost();
    hosting.slow.add("upload");
    expect(await rpc("publishBoardSite", { slug: "hq" })).toMatchObject({ ok: false, error: expect.stringContaining("in time") });
    hosting.slow.clear();
    expect(await rpc("checkBoardSite")).toMatchObject({ ok: true });
    expect(await page()).toMatchObject({ slug: "hq", isPublic: false });
    hosting.pages.get("hq")!.visibility = "public";
    await rpc("checkBoardSite");
    expect(await page()).toMatchObject({ isPublic: true, problem: "not_private" });
    hosting.pages.clear();
    await rpc("checkBoardSite");
    expect(await page()).toBeNull();
    hosting.calls.length = 0;
    await rpc("deleteBoardSite");
    await rpc("checkBoardSite");
    expect(hosting.calls).toEqual([]);
  });

  it("shows that a page is public which an older version had recorded as private", async () => {
    const { bb, rpc, page } = await makeHost({ hq: { visibility: "public", html: "old" } });
    new ExecutiveCenterDb(bb.storage.database()).setPublishedSite({ slug: "hq", url: "https://hq.cloudroom.page", isPublic: false, publishedAt: 5 });
    await rpc("checkBoardSite");
    expect(await page()).toEqual({ slug: "hq", url: "https://hq.cloudroom.page", isPublic: true, publishedAt: 5, problem: "not_private" });
  });

  it("answers in Arabic, with Cloudroom's own reason, when the board is Arabic", async () => {
    const { hosting, rpc } = await makeHost();
    await rpc("setLocale", { locale: "ar" });
    hosting.refuse.upload = "Not enough Cloud Credits.";
    const res = await rpc("publishBoardSite", { slug: "hq" });
    expect(res.error).toBe("لم تُنشر الصفحة. رد Cloudroom: Not enough Cloud Credits.");
  });

  it("never starts the real program in a test", async () => {
    await expect(roomCli.run(["deploy", "list", "--json"], 1000)).rejects.toThrow("never started in tests");
  });
});

describe("agents update the owner's page and nothing else", () => {
  it("the GM brings new content to the page as it is", async () => {
    const { hosting, rpc, page, agent, questions } = await makeHost();
    await rpc("publishBoardSite", { slug: "hq", isPublic: true });
    const first = (await page())!;
    hosting.pages.get("hq")!.html = "old";
    hosting.calls.length = 0;
    expect(await agent()).toMatchObject({ ok: true, status: "refreshed" });
    expect(await agent({ slug: "hq", isPublic: true })).toMatchObject({ ok: true, status: "refreshed" });
    expect(hosting.pages.get("hq")).toMatchObject({ visibility: "public", html: expect.stringContaining("Executive Center") });
    expect(hosting.uploads()).toEqual(["upload hq", "upload hq"]);
    expect((await page())!.publishedAt).toBeGreaterThanOrEqual(first.publishedAt);
    expect(await questions()).toEqual([]);
  });

  it("does not touch another page of the account, and does not ask for something impossible", async () => {
    const { hosting, rpc, page, agent, questions } = await makeHost(shop);
    await rpc("publishBoardSite", { slug: "hq", isPublic: true });
    hosting.calls.length = 0;
    expect(await agent({ slug: "my-shop" })).toMatchObject({ ok: false, status: "failed", error: expect.stringContaining("another page") });
    expect(hosting.pages.get("my-shop")).toEqual({ visibility: "public", html: "the shop" });
    expect(hosting.calls).toEqual(["list"]);
    expect((await page())?.slug).toBe("hq");
    expect(await questions()).toEqual([]);
  });

  it("a new page, another name or another visibility becomes one question to the owner", async () => {
    const { bb, hosting, rpc, page, agent, questions } = await makeHost();
    const events = vi.spyOn(bb.realtime, "publish");
    expect(await agent({ slug: "news" })).toMatchObject({ ok: false, status: "asked" });
    expect(await agent({ slug: "news" })).toMatchObject({ ok: false, status: "waiting" });
    expect(await agent({ isPublic: true })).toMatchObject({ ok: false, status: "waiting" });
    expect(hosting.uploads()).toEqual([]);
    expect(await page()).toBeNull();
    const [question, ...others] = await questions();
    expect(others).toEqual([]);
    expect(question).toMatchObject({ projectId: null, category: "approval", blocking: true, allowManual: false, recommendedChoices: [] });
    expect(question!.prompt).toBe(
      "Publish the board as a private website? Address: news.cloudroom.page. Only you can open it. It shows the names and goals of your projects, your agents and the open questions. Hosting it uses your Cloud Credits.",
    );
    expect(events).toHaveBeenCalledWith(
      "owner-attention",
      expect.objectContaining({ kind: "approval", title: "Publish the board as a private website?" }),
    );

    // He publishes it himself, so the question is settled.
    expect(await rpc("publishBoardSite", { slug: "hq", isPublic: false })).toMatchObject({ ok: true });
    expect(await questions()).toEqual([]);
    hosting.calls.length = 0;
    expect(await agent({ slug: "hq", isPublic: true })).toMatchObject({ ok: false, status: "asked" });
    expect(hosting.uploads()).toEqual([]);
    expect(hosting.pages.get("hq")?.visibility).toBe("private");
    expect((await questions())[0]!.prompt).toMatch(/^Make the board page public and update it\? Address: hq\.cloudroom\.page\. Anyone with the link/);

    // Until he answers, the page as it is still gets new content.
    expect(await agent()).toMatchObject({ ok: true, status: "refreshed", isPublic: false });
    expect(hosting.uploads()).toHaveLength(1);
    expect(await questions()).toHaveLength(1);
  });

  it("does not update a page that everyone can open although he published it as private", async () => {
    const { hosting, rpc, page, agent, questions, answer } = await makeHost();
    await rpc("publishBoardSite", { slug: "hq", isPublic: false });
    Object.assign(hosting.pages.get("hq")!, { visibility: "public", html: "old" });
    // The menu has already shown him the truth; that is not his agreement to it.
    await rpc("checkBoardSite");
    expect(await agent()).toMatchObject({ ok: false, status: "asked" });
    expect(await agent()).toMatchObject({ ok: false, status: "waiting" });
    expect(hosting.pages.get("hq")!.html).toBe("old");
    expect((await page())?.isPublic).toBe(true);
    const [question] = await questions();
    expect(question!.prompt).toMatch(/although you published it as private\. Make it private again and update it\?/);
    await answer(question!.id, question!.choices[0]!);
    // The page is closed first, then the new content goes up.
    await vi.waitFor(() =>
      expect(hosting.pages.get("hq")).toMatchObject({ visibility: "private", html: expect.stringContaining("Executive Center") }),
    );
    expect((await page())?.isPublic).toBe(false);
  });

  it("does not bring back a page the owner has deleted", async () => {
    const { hosting, rpc, page, agent, questions } = await makeHost();
    await rpc("publishBoardSite", { slug: "hq" });
    hosting.pages.clear();
    expect(await agent()).toMatchObject({ ok: false, status: "asked" });
    expect(hosting.pages.size).toBe(0);
    expect(await page()).toBeNull();
    expect(await questions()).toHaveLength(1);
  });

  it("the owner's yes publishes exactly what was asked, and the log says how it went", async () => {
    const { hosting, page, agent, questions, answer, log } = await makeHost();
    await agent({ slug: "hq", isPublic: true });
    const [question] = await questions();
    await answer(question!.id, question!.choices[0]!);
    await vi.waitFor(async () => expect(await page()).toMatchObject({ slug: "hq", isPublic: true }));
    expect(hosting.pages.get("hq")?.visibility).toBe("public");
    await vi.waitFor(async () => expect(await log()).toContain("The board page was made public by a request from your computer: https://hq.cloudroom.page"));
    // From now on it is his page.
    expect(await agent()).toMatchObject({ ok: true, status: "refreshed" });
    expect(await questions()).toEqual([]);
  });

  it("his no publishes nothing, and the same question does not come back", async () => {
    const { hosting, rpc, page, agent, questions, answer } = await makeHost();
    await agent({ slug: "hq" });
    const [question] = await questions();
    const no = question!.choices.at(-1)!;
    await answer(question!.id, no);
    expect(await agent({ slug: "hq" })).toMatchObject({ ok: false, status: "declined" });
    expect(await questions()).toEqual([]);
    expect(hosting.uploads()).toEqual([]);
    expect(await page()).toBeNull();
    // He can still publish it himself, and then agents may update it.
    expect(await rpc("publishBoardSite", { slug: "hq" })).toMatchObject({ ok: true });
    expect(await agent()).toMatchObject({ ok: true, status: "refreshed" });
  });

  it("a question that was taken back counts as a no", async () => {
    const { bb, hosting, agent, questions } = await makeHost();
    await agent({ slug: "hq" });
    new ExecutiveCenterDb(bb.storage.database()).deleteDecision((await questions())[0]!.id);
    expect(await agent({ slug: "hq" })).toMatchObject({ ok: false, status: "declined" });
    expect(hosting.uploads()).toEqual([]);
  });

  it("tells him when his yes could not be carried out", async () => {
    const { bb, hosting, page, agent, questions, answer, log } = await makeHost();
    await agent({ slug: "hq", isPublic: true });
    const [question] = await questions();
    hosting.refuse.upload = "A public site needs a paid plan.";
    const events = vi.spyOn(bb.realtime, "publish");
    await answer(question!.id, question!.choices[0]!);
    await vi.waitFor(async () => expect(await log()).toContain("A public site needs a paid plan."));
    expect(events).toHaveBeenCalledWith(
      "owner-attention",
      expect.objectContaining({ reason: expect.stringContaining("A public site needs a paid plan.") }),
    );
    expect(await page()).toBeNull();
  });
});

describe("a finished milestone updates the page without holding up anything", () => {
  function makeBoard(published: PublishedSiteInfo | null, pages: Parameters<typeof stubHosting>[0] = {}) {
    const hosting = stubHosting(pages);
    const sqlite = new Database(":memory:");
    close.push(() => sqlite.close());
    const db = new ExecutiveCenterDb(sqlite);
    db.setLocale("en");
    db.syncProjects([{ id: "proj_m", name: "Shop", kind: "standard" }]);
    db.updateProjectProfile({
      projectId: "proj_m",
      status: "active",
      autonomyMode: "full_autonomous",
      autoPublishSiteOnMilestone: true,
    });
    for (const title of ["One", "Two"]) {
      const milestone = db.upsertMilestone({ projectId: "proj_m", title });
      const task = db.createTask({ projectId: "proj_m", title: `Task ${title}`, milestoneId: milestone.id });
      sqlite.prepare("UPDATE tasks SET stage = 'done' WHERE id = ?").run(task.id);
    }
    db.setPublishedSite(published);
    const room = {
      log: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      realtime: { publish: vi.fn() },
      sdk: sitesOn,
    } as never;
    return { hosting, db, room, sweep: () => checkAndCloseCompletedMilestones(room, db, "proj_m") };
  }

  it("one time for all milestones that end together, and as public or private as it is", async () => {
    const { hosting, db, sweep } = makeBoard(
      { slug: "hq", url: "https://hq.cloudroom.page", isPublic: true, publishedAt: 1 },
      { hq: { visibility: "public", html: "old" } },
    );
    expect(await sweep()).toHaveLength(2);
    expect(hosting.pages.get("hq")!.html).toBe("old");
    await vi.waitFor(() => expect(db.getPublishedSite()!.publishedAt).toBeGreaterThan(1));
    expect(hosting.pages.get("hq")).toMatchObject({ visibility: "public", html: expect.stringContaining("Shop") });
    expect(hosting.uploads()).toEqual(["upload hq"]);
  });

  it("publishes nothing on its own when there is no page yet, but asks once", async () => {
    const { hosting, db, sweep } = makeBoard(null);
    expect(await sweep()).toHaveLength(2);
    await vi.waitFor(() => expect(db.getSnapshot().decisions).toHaveLength(1));
    expect(hosting.uploads()).toEqual([]);
    expect(db.getPublishedSite()).toBeNull();
  });

  it("carries out a yes that was given just before a restart", async () => {
    const { hosting, db, room } = makeBoard(null);
    expect(await refreshBoardSite(room, db, { slug: "hq" })).toMatchObject({ status: "asked" });
    const [question] = db.getSnapshot().decisions;
    db.answerDecision(question!.id, question!.choices[0]!);
    await carryOutPageAnswer(room, db);
    expect(hosting.pages.get("hq")?.visibility).toBe("private");
    hosting.calls.length = 0;
    await carryOutPageAnswer(room, db);
    expect(hosting.calls).toEqual([]);
  });

  it.each(["instead", "wait"] as const)("publishes nothing when he has pressed that he does not agree: %s", async (meant) => {
    const { hosting, db, room } = makeBoard(null);
    await refreshBoardSite(room, db, { slug: "hq" });
    const [question] = db.getSnapshot().decisions;
    const yes = question!.choices[0]!;
    db.answerDecision(question!.id, yes, { selectedChoices: [yes], manualAnswer: "not like this", pressed: { meant, matter: "live_public_release" } });
    await carryOutPageAnswer(room, db);
    expect(hosting.uploads()).toEqual([]);
  });
});

describe("the settings show what is published and lets the owner take it back", () => {
  const page = (more: Partial<PublishedSiteInfo> = {}): PublishedSiteInfo => ({
    slug: "my-board",
    url: "https://my-board.cloudroom.page",
    isPublic: true,
    publishedAt: Date.UTC(2026, 11, 28, 6, 15),
    ...more,
  });

  function open(site: PublishedSiteInfo | null, answers: Record<string, (input: unknown) => unknown> = {}) {
    const sqlite = new Database(":memory:");
    close.push(() => sqlite.close());
    const snapshot = { ...new ExecutiveCenterDb(sqlite).getSnapshot(), publishedSite: site };
    const calls: Array<[string, unknown]> = [];
    const rpc = Object.fromEntries(
      Object.entries<(input: unknown) => unknown>({
        getSitesHostingStatus: () => ({ installed: true, enabled: true, status: "running" }),
        checkBoardSite: () => ({ ok: true, message: "", snapshot }),
        publishBoardSite: () => ({ ok: true, snapshot }),
        makeBoardSitePrivate: () => ({ ok: true, message: "أصبحت الصفحة خاصة.", snapshot }),
        deleteBoardSite: () => ({ ok: true, message: "حُذفت الصفحة.", snapshot }),
        ...answers,
      }).map(([name, answer]) => [
        name,
        (input: unknown) => {
          calls.push([name, input]);
          const reply = answer(input) as object;
          return "snapshot" in reply || name === "getSitesHostingStatus" ? reply : { ...reply, snapshot };
        },
      ]),
    );
    const view = renderSlot({ component: BoardPage }, { site, locale: "ar" }, { pluginId: "executive-center", rpc });
    close.push(() => view.lifecycle.unmount());
    return { view, sent: (name: string) => calls.filter((call) => call[0] === name).map((call) => call[1]) };
  }
  const box = (view: ReturnType<typeof open>["view"]) => view.getByRole("checkbox", { name: "يفتحها كل من لديه الرابط" }) as HTMLInputElement;

  it("starts from the published name and visibility, so a second click changes nothing by accident", async () => {
    const good = vi.spyOn(toast, "success");
    const { view, sent } = open(page());
    const update = await view.findByRole("button", { name: "تحديث الصفحة" });
    expect(box(view).checked).toBe(true);
    expect((view.getByRole("textbox") as HTMLInputElement).value).toBe("my-board");
    expect(view.container.textContent).toContain("عامة: يفتحها كل من لديه الرابط");
    expect(view.container.textContent).not.toMatch(/Public|Private|[٠-٩۰-۹]/);
    expect(sent("checkBoardSite")).toHaveLength(1);
    fireEvent.click(update);
    await waitFor(() => expect(good).toHaveBeenCalledWith("نُشرت الصفحة، ويفتحها كل من لديه الرابط.", RTL));
    expect(sent("publishBoardSite")).toEqual([{ slug: "my-board", isPublic: true }]);
  });

  it("publishes a first page as private unless he ticks the box, and keeps his choice after an error", async () => {
    const bad = vi.spyOn(toast, "error");
    const { view, sent } = open(null, { publishBoardSite: () => ({ ok: false, error: "لم تُنشر الصفحة." }) });
    const publish = await view.findByRole("button", { name: "نشر الصفحة" });
    expect(box(view).checked).toBe(false);
    fireEvent.click(box(view));
    expect(view.container.textContent).toContain("كل من لديه الرابط يقرأ أسماء مشاريعك");
    fireEvent.click(publish);
    await waitFor(() => expect(bad).toHaveBeenCalledWith("لم تُنشر الصفحة.", RTL));
    expect(sent("publishBoardSite")).toEqual([{ slug: "executive-center-hq", isPublic: true }]);
    await waitFor(() => expect(box(view).checked).toBe(true));
  });

  it("warns when everyone can open a page he wanted private, and closes it with one click", async () => {
    const good = vi.spyOn(toast, "success");
    const { view, sent } = open(page({ problem: "not_private" }));
    await view.findByRole("button", { name: "تحديث الصفحة" });
    expect(view.container.querySelector(".cc-setting-failed")!.textContent).toContain("مع أنك اخترتها خاصة");
    expect(box(view).checked).toBe(false);
    fireEvent.click(view.getByRole("button", { name: "جعلها خاصة" }));
    await waitFor(() => expect(good).toHaveBeenCalledWith("أصبحت الصفحة خاصة.", RTL));
    expect(sent("makeBoardSitePrivate")).toHaveLength(1);
  });

  it("deletes the page only after a second click, and offers no closing of a private page", async () => {
    const { view, sent } = open(page({ isPublic: false }));
    fireEvent.click(view.getByRole("button", { name: "حذف الصفحة" }));
    expect(view.container.textContent).toContain("لن يعمل رابطها");
    fireEvent.click(view.getByRole("button", { name: "إلغاء" }));
    expect(view.queryByRole("button", { name: "جعلها خاصة" })).toBeNull();
    expect(sent("deleteBoardSite")).toEqual([]);
    fireEvent.click(view.getByRole("button", { name: "حذف الصفحة" }));
    fireEvent.click(view.getByRole("button", { name: "تأكيد الحذف" }));
    await waitFor(() => expect(sent("deleteBoardSite")).toHaveLength(1));
  });

  it("does not call a slow answer a failure, and says when the state could not be checked", async () => {
    const bad = vi.spyOn(toast, "error");
    const { view } = open(page(), {
      checkBoardSite: () => ({ ok: false, message: "تعذّر سؤال Cloudroom عن الصفحة. هذه آخر حالة معروفة لها." }),
      makeBoardSitePrivate: () => {
        throw new Error("RPC timed out after 75000ms");
      },
    });
    await view.findByText("تعذّر سؤال Cloudroom عن الصفحة. هذه آخر حالة معروفة لها.");
    fireEvent.click(view.getByRole("button", { name: "جعلها خاصة" }));
    await waitFor(() => expect(bad).toHaveBeenCalledWith(expect.stringContaining("بعد قليل لترى حالة الصفحة"), RTL));
    expect(bad.mock.calls.flat().join(" ")).not.toMatch(/RPC|75000/);
  });
});
