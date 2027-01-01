// @vitest-environment jsdom
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadPluginApp, renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { resetApprovalPackageCache } from "../src/app/ApprovalEvidenceView";
import { applySnapshot, resetUiStateForTest } from "../src/app/store";
import { TaskSheet } from "../src/app/TaskSheet";
import { keptState } from "../src/app/ui";
import { ExecutiveCenterDb } from "../src/server/db";
import { ownerHoldReason } from "../src/server/orchestrator";
import { isolated } from "../src/shared/isolated";
import { managersReason, PUT_OFF_BY_MANAGER } from "../src/shared/ui-model";
import type { ApprovalPackage, EvidenceAttachment, TaskItem } from "../src/shared/ui-model";

type Rpc = Record<string, (input: never) => unknown>;

let db: ExecutiveCenterDb;
let close = () => {};
const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));

const media = (id: string, kind: "image" | "video" = "image"): EvidenceAttachment => ({
  id, kind, label: id, path: `C:\\proj\\${id}`, url: null, mimeType: null, sizeBytes: 1000, caption: "",
});

beforeEach(() => {
  db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_atlas", name: "Atlas", kind: "standard" }]);
});
afterEach(() => {
  close();
  resetApprovalPackageCache();
  resetUiStateForTest();
  keptState.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function work(patch: Partial<TaskItem> & { proof?: string; media?: EvidenceAttachment[] } = {}, title = "Add tabs to the map") {
  const { proof, media: attachments = [], ...rest } = patch;
  const { id } = db.createTask({ projectId: "proj_atlas", title, ownerKind: rest.ownerKind ?? "agent" });
  if (proof) db.addEvidence({ taskId: id, kind: "report", summary: proof, attachments });
  db.updateTask(id, { stage: "review", reviewLane: "owner", ...rest }, "owner");
  return id;
}

const packageOf = (taskId: string): { package: ApprovalPackage } => ({
  package: {
    taskId, projectId: "proj_atlas", summary: "", criticVerdict: "none", criticSummary: "", highlights: [], caveats: [],
    attachments: db.listEvidenceForTask(taskId).flatMap((e) => e.attachments), subtaskCounts: { done: 0, total: 0 }, evidenceCount: 1,
  },
});

const technicalPart = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>(".cc-ev-pkg > .cc-fold")].find((fold) => /^(Technical details|التفاصيل التقنية)/.test(fold.textContent!));

async function open(taskId: string | null, { locale = "en" as "ar" | "en", ...handlers }: { locale?: "ar" | "en" } & Rpc = {} as never, chats: object[] = []) {
  db.setLocale(locale);
  const calls: [string, unknown][] = [];
  const answers: Rpc = {
    getTaskEvidenceDetails: ({ taskId: id }: { taskId: string }) => ({ evidence: db.listEvidenceForTask(id) }),
    getTaskApprovalPackage: ({ taskId: id }: { taskId: string }) => packageOf(id),
    getBoardSnapshot: () => ({ snapshot: db.getSnapshot() }),
    ...handlers,
  };
  const rpc = Object.fromEntries(
    Object.entries(answers).map(([method, answer]) => [method, (input: never) => (calls.push([method, input]), answer(input))]),
  );
  applySnapshot(db.getSnapshot());
  const view = renderSlot({ component: () => <TaskSheet taskId={taskId} onLeave={() => undefined} /> }, {}, {
    pluginId: "executive-center",
    rpc: rpc as never,
    sidebarThreads: { threads: chats } as never,
  });
  close = () => view.lifecycle.unmount();
  await settle();
  return {
    view,
    calls,
    state: () => view.container.querySelector(".cc-state")!.textContent,
    lead: () => view.container.querySelector(".cc-work-lead")?.textContent,
    offers: () => [...view.container.querySelectorAll(".cc-answers > button")].filter((b) => !b.closest(".cc-fold")).map((b) => b.textContent),
    press: async (name: string | RegExp) => {
      fireEvent.click(view.getByRole("button", { name }));
      await settle();
    },
    news: async () => {
      act(() => applySnapshot(db.getSnapshot()));
      await settle();
    },
    technical: () => technicalPart(view.container),
    /** What he reads without opening the technical details. */
    outside: () => view.container.textContent!.replace(technicalPart(view.container)?.textContent ?? "\0", ""),
  };
}

describe("a piece of work that waits for him", () => {
  it.each([
    ["en", "Waits for you", ["Approve the work", "Ask for changes"], "What changed"],
    ["ar", "ينتظرك", ["اعتمد العمل", "اطلب تعديلاً"], "ما الذي تغيّر"],
  ] as const)("shows project, name, state, picture and his two answers first (%s)", async (locale, state, answers, changed) => {
    const proof = locale === "ar" ? "صار للخريطة ثلاث صفحات، وتفتح حيث تركها." : "The map has three pages now, and it opens where he left it.";
    const page = await open(work({ proof, media: [media("map.png")] }), { locale } as never);
    const { container } = page.view;
    expect(container.querySelector("header")!.textContent).toContain("Atlas");
    expect(page.state()).toBe(state);
    expect(page.view.getByRole("heading", { level: 2 }).textContent).toBe("Add tabs to the map");
    expect(page.offers()).toEqual(answers);
    expect(container.querySelectorAll(".cc-answer-main")).toHaveLength(1);
    // The picture stands before the words, and the words before the technical details.
    const inOrder = [container.querySelector("h2")!, container.querySelector(".cc-ev-media-card")!, page.view.getByText(changed), container.querySelector(".cc-fold")!];
    for (const [i, part] of inOrder.slice(1).entries()) {
      expect(inOrder[i]!.compareDocumentPosition(part) & Node.DOCUMENT_POSITION_FOLLOWING, String(i)).toBeTruthy();
    }
    expect(page.outside()).toContain(proof);
  });

  it("without a picture its first sentence stands large, and what else changed under it", async () => {
    const page = await open(work({ proof: "The map has three pages now, and it opens where he left it. The list is sorted by date." }));
    expect(page.lead()).toBe("The map has three pages now, and it opens where he left it.");
    expect(page.view.getByRole("region", { name: "What changed" }).textContent).toContain("The list is sorted by date.");
  });

  it("says honestly when the team wrote nothing that he can read", async () => {
    const page = await open(work({ proof: "Merged branch map-tabs, 14/14 tests pass." }));
    expect(page.lead()).toBe("The team wrote nothing about the result in plain words. What it wrote stands in the technical details.");
    expect(page.outside()).not.toContain("14/14");
  });

  it("shows the result before a question about it, and any other question before the rest", async () => {
    const ask = (taskId: string) =>
      db.askDecision({ projectId: "proj_atlas", taskId, prompt: "Shall the map open with the list or with the pages?", choices: ["The list", "The pages"], category: "requirements", ownerGate: "live_public_release" } as never);
    const [waits, runs] = [work({ proof: "The map has three pages now, and it opens where he left it." }), work({ stage: "doing" }, "Draw the list")];
    ask(waits);
    ask(runs);
    const place = async (id: string, other: string) => {
      const page = await open(id);
      const card = page.view.getByRole("region", { name: "Waits for you in this work" });
      const [shown] = page.view.getAllByText(other);
      close();
      return card.compareDocumentPosition(shown!) & Node.DOCUMENT_POSITION_PRECEDING ? "after" : "before";
    };
    expect(await place(waits, "The map has three pages now, and it opens where he left it.")).toBe("after");
    expect(await place(runs, "Technical details")).toBe("before");
  });

  it("offers ready reasons for a change that he can press and take back, and his own words stand on their own line", async () => {
    const id = work({ proof: "The map has three pages now, and it opens where he left it." });
    const held = { holdOwnerAction: () => ({ outcome: "held", snapshot: db.getSnapshot() }) } as never;
    const page = await open(id, held);
    await page.press("Ask for changes");
    const field = (shown = page) => shown.view.getByRole("textbox", { name: "What should change?" }) as HTMLTextAreaElement;
    const reason = (name: string, shown = page) => within(shown.view.getByRole("group", { name: "Ready reasons" })).getByRole("button", { name });
    const isChosen = (name: string, shown = page) => reason(name, shown).getAttribute("aria-pressed") === "true";
    expect(field().placeholder).toBe("Larger letters");
    fireEvent.click(reason("It does not work for me"));
    fireEvent.click(reason("The text needs corrections"));
    // What he writes himself never runs into a reason, and the reasons stay chosen while he writes.
    fireEvent.change(field(), { target: { value: "The third page is empty." } });
    expect(field().value).toBe("The third page is empty.");
    expect(isChosen("It does not work for me")).toBe(true);
    fireEvent.click(reason("It does not work for me"));
    expect(isChosen("It does not work for me")).toBe(false);

    // Closing the sheet loses nothing.
    close();
    const again = await open(id, held);
    expect(field(again).value).toBe("The third page is empty.");
    expect(isChosen("The text needs corrections", again)).toBe(true);
    await again.press("Send to the team");
    expect(again.calls).toContainEqual(["holdOwnerAction", { kind: "changes", id, feedback: "The text needs corrections\nThe third page is empty." }]);
  });

  it("a ready reason alone is enough to send the work back", async () => {
    const id = work({ proof: "The map has three pages now, and it opens where he left it." });
    const page = await open(id, { locale: "ar", holdOwnerAction: () => ({ outcome: "held", snapshot: db.getSnapshot() }) } as never);
    await page.press("اطلب تعديلاً");
    const send = () => page.view.getByRole("button", { name: "أرسل للفريق" }) as HTMLButtonElement;
    expect(send().disabled).toBe(true);
    await page.press("الشكل لا يعجبني");
    expect(send().disabled).toBe(false);
    await page.press("أرسل للفريق");
    expect(page.calls).toContainEqual(["holdOwnerAction", { kind: "changes", id, feedback: "الشكل لا يعجبني" }]);
  });

  it("a ready reason that would not fit any more can not be pressed", async () => {
    const page = await open(work({ proof: "The map has three pages now, and it opens where he left it." }));
    await page.press("Ask for changes");
    fireEvent.change(page.view.getByRole("textbox", { name: "What should change?" }), { target: { value: "x".repeat(1_990) } });
    expect((page.view.getByRole("button", { name: "The text needs corrections" }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("the result", () => {
  it("that is still coming says so, and the picture takes the place of the sentence", async () => {
    let arrive = (_: { package: ApprovalPackage }) => {};
    const id = work({ proof: "The map has three pages now, and it opens where he left it." });
    const page = await open(id, { getTaskApprovalPackage: () => new Promise((resolve) => void (arrive = resolve)) } as never);
    const coming = "The pictures and files of the result are coming…";
    expect(page.view.getByText(coming)).toBeTruthy();
    await act(async () => arrive({ package: { ...packageOf(id).package, attachments: [media("map.png")] } }));
    expect(page.view.queryByText(coming)).toBeNull();
    expect(page.view.container.querySelector(".cc-ev-media-card")).toBeTruthy();
  });

  it("that did not come says so with one button, and keeps the keyboard when it has come", async () => {
    let down = true;
    const id = work({ proof: "The map has three pages now, and it opens where he left it." });
    const page = await open(id, {
      getTaskApprovalPackage: () => {
        if (down) throw new Error("SqliteError: disk I/O error");
        return { package: { ...packageOf(id).package, attachments: [media("map.png")] } };
      },
    } as never);
    const alert = page.view.getByRole("alert");
    expect(alert.textContent).toContain("The result has not come completely, so something of it may be missing here.");
    expect(alert.textContent).not.toContain("Sqlite");
    expect(within(alert).getAllByRole("button")).toHaveLength(1);
    // What the board knows itself stands there meanwhile.
    expect(page.outside()).toContain("The map has three pages now, and it opens where he left it.");

    down = false;
    const again = within(alert).getByRole("button", { name: "Get it once more" });
    again.focus();
    fireEvent.click(again);
    await settle();
    expect(page.view.queryByRole("alert")).toBeNull();
    expect(page.view.container.querySelector(".cc-ev-media-card")).toBeTruthy();
    expect(page.view.container.contains(document.activeElement)).toBe(true);
  });

  it("that takes too long is offered once more, and counts when it comes all the same", async () => {
    let arrive = (_: { package: ApprovalPackage }) => {};
    const id = work({ proof: "The map has three pages now, and it opens where he left it." });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    db.setLocale("en");
    applySnapshot(db.getSnapshot());
    const view = renderSlot({ component: () => <TaskSheet taskId={id} onLeave={() => undefined} /> }, {}, {
      pluginId: "executive-center",
      rpc: { getTaskEvidenceDetails: () => ({ evidence: [] }), getTaskApprovalPackage: () => new Promise((resolve) => void (arrive = resolve)) } as never,
    });
    close = () => view.lifecycle.unmount();
    await act(async () => void (await vi.advanceTimersByTimeAsync(0)));
    await act(async () => void (await vi.advanceTimersByTimeAsync(14_000)));
    expect(view.queryByRole("alert")).toBeNull();
    await act(async () => void (await vi.advanceTimersByTimeAsync(2_000)));
    expect(view.getByRole("alert")).toBeTruthy();
    await act(async () => arrive({ package: { ...packageOf(id).package, attachments: [media("map.png")] } }));
    expect(view.queryByRole("alert")).toBeNull();
  });

  it("a video plays only when he presses, opens large, and Escape brings him back to where he was", async () => {
    const pause = vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined);
    const play = vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
    const page = await open(work({ proof: "The map has three pages now, and it opens where he left it.", media: [media("map.mp4", "video")] }));
    const inPage = page.view.container.querySelector("video")!;
    expect([inPage.controls, inPage.autoplay]).toEqual([true, false]);
    const button = page.view.getByRole("button", { name: "Open it large" });
    button.focus();
    fireEvent.click(button);
    await settle();
    expect(pause).toHaveBeenCalled();
    const large = page.view.getByRole("dialog").querySelector("video")!;
    expect([large.controls, large.autoplay]).toEqual([true, false]);
    expect(play).not.toHaveBeenCalled();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(page.view.queryByRole("dialog")).toBeNull());
    expect(document.activeElement).toBe(button);
    pause.mockRestore();
    play.mockRestore();
  });

  it("shows the picture that he has pressed first, and a video after it", async () => {
    const page = await open(work({ proof: "The map has three pages now, and it opens where he left it.", media: [media("walk.mp4", "video"), media("map.png"), media("list.png")] }));
    const shown = () => [...page.view.container.querySelectorAll(".cc-ev-media-card :is(img, video)")].map((el) => decodeURIComponent(el.getAttribute("src")!).replace(/.*proj./, ""));
    expect(shown()).toEqual(["map.png"]);
    await page.press("All pictures and videos (3)");
    expect(shown()).toEqual(["map.png", "list.png", "walk.mp4"]);
    // The list that he came from leaves out a picture that is gone, and so does this one.
    await page.press("Less");
    fireEvent.error(page.view.getByAltText("map.png"));
    await settle();
    expect(shown()).toEqual(["list.png"]);
  });

  it("the large picture has its words, its place and the way to the next one, and no sizes", async () => {
    const page = await open(work({ proof: "The map has three pages now, and it opens where he left it.", media: [media("map.png"), media("list.png")] }));
    await page.press("Open map.png");
    const large = () => page.view.getByRole("dialog");
    expect(large().textContent).toContain("1/2");
    expect(large().textContent).not.toMatch(/KB|\d B\b|%/);
    expect([...large().querySelectorAll("button")].map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual([
      "Close", "Full size", "map.png", "list.png", "Previous", "Next", "Show me the file on the computer",
    ]);
    await page.press("Full size");
    expect(page.view.getByRole("button", { name: "Full size" }).getAttribute("aria-pressed")).toBe("true");
    await page.press("Next");
    expect(large().getAttribute("aria-label") ?? large().querySelector("h3")!.textContent).toBe("list.png");
    expect(page.view.getByRole("button", { name: "Full size" }).getAttribute("aria-pressed")).toBe("false");
  });

  it.each([
    ["the same words with before and after", ["After the repair: the map at night", "Before the repair: the map at night"], true],
    ["the same words with before and after in Arabic", ["القائمة بعد الرجوع", "القائمة قبل الرجوع"], true],
    ["the same file in two folders", ["after\\map.png", "before\\map.png"], true],
    ["two different pictures", ["After the repair: the list", "Before the repair: the map at night"], false],
    ["words that only happen to be there", ["The new map, final", "The old list, baseline"], false],
    ["an ordinary sentence with before in it", ["The list after scrolling", "Back to upright before the notice goes"], false],
  ] as const)("offers to compare only what the team has called before and after: %s", async (_, names, offered) => {
    const shots = names.map((name, i) => ({ ...media(name), path: name.includes(".png") ? `C:\\proj\\${name}` : `C:\\proj\\${i}.png` }));
    const page = await open(work({ proof: "The map has three pages now, and it opens where he left it.", media: [media("home.png"), ...shots] }));
    // The picture that he has pressed stands first all the same.
    expect(page.view.container.querySelectorAll(".cc-ev-media-card")).toHaveLength(1);
    expect(page.view.getByAltText("home.png")).toBeTruthy();
    const compare = () => page.view.queryByRole("button", { name: "Compare before and after" });
    expect(Boolean(compare())).toBe(offered);
    if (!offered) return;
    fireEvent.click(compare()!);
    await settle();
    const large = page.view.getByRole("dialog");
    expect([...large.querySelectorAll<HTMLImageElement>(".cc-diff-img")].map((img) => img.alt)).toEqual(names);
    expect(within(large).getByRole("slider")).toBeTruthy();
    // A picture without a second one is not compared.
    fireEvent.click(within(large).getByRole("button", { name: "home.png" }));
    expect(within(large).queryByRole("slider")).toBeNull();
    expect(within(large).queryByRole("button", { name: "Compare before and after" })).toBeNull();
  });

  it("a recording shows a moment from its middle until he plays it, and then plays from its beginning", async () => {
    const page = await open(work({ proof: "The map has three pages now, and it opens where he left it.", media: [media("map.mp4", "video")] }));
    const video = page.view.container.querySelector("video")!;
    let played = 0;
    Object.defineProperty(video, "duration", { value: 8 });
    Object.defineProperty(video, "played", { get: () => ({ length: played }) });
    fireEvent.loadedMetadata(video);
    expect(video.currentTime).toBe(4);
    fireEvent.play(video);
    expect(video.currentTime).toBe(0);
    // Where he puts it himself it stays.
    video.currentTime = 4;
    played = 1;
    fireEvent.play(video);
    expect(video.currentTime).toBe(4);
  });
});

describe("work that is running", () => {
  const running = (patch: Partial<TaskItem> = {}) => work({ stage: "doing", assignedSeatId: "seat_builder", activeThreadId: "thr_1", ...patch });

  it.each([
    ["en", "Running", "The team is doing this work now.", ["Write to it", "Stop it"], ["Put the steps in order", "Do the work", "Try the result", "Your decision"]],
    ["ar", "يعمل الآن", "ينفّذ الفريق هذا العمل الآن.", ["اكتب له", "أوقفه"], ["ترتيب الخطوات", "تنفيذ العمل", "تجربة النتيجة", "قرارك"]],
  ] as const)("says in one sentence what happens now, who does it and which steps there are (%s)", async (locale, state, now, offers, steps) => {
    const page = await open(running({ currentStepIndex: 1 }), { locale } as never);
    expect(page.state()).toBe(state);
    expect(page.lead()).toBe(now);
    expect(page.offers()).toEqual(offers);
    expect([...page.view.container.querySelectorAll(".cc-work-step-name")].map((step) => step.textContent)).toEqual(steps);
    expect(page.view.container.querySelector('[aria-current="step"]')!.textContent).toContain(steps[1]);
    expect(page.outside()).not.toMatch(/Implement|Verify|Critic|Plan\b/);
    // Nothing here is bright: he need not do anything.
    expect(page.view.container.querySelector(".cc-answer-main")).toBeNull();
  });

  it("names the step that the team works on, shows no more than 5 of many, and leaves its own words to the specialists", async () => {
    const id = running();
    for (const [i, title] of ["Draw the first page", "Draw the second page", "Draw the third page", "Draw the list", "Fix the QA gate in map-tabs", "Sort the list", "Choose the colors", "Write the help"].entries()) {
      const step = db.createSubtask({ taskId: id, title, orderIndex: i } as never);
      db.updateSubtask(step.id, { status: i < 3 ? "done" : i === 3 ? "doing" : "todo" } as never);
    }
    const page = await open(id);
    expect(page.lead()).toBe(`Now: ${isolated("Draw the list")}`);
    const names = () => [...page.view.container.querySelectorAll(".cc-work-step-name")].map((step) => step.textContent);
    expect(names()).toEqual(["Draw the third page", "Draw the list", "Sort the list", "Choose the colors", "Write the help"]);
    expect(page.outside()).not.toContain("QA");
    await page.press("All 7 steps");
    expect(names()).toHaveLength(7);
    await page.press("Less");
    expect(names()).toHaveLength(5);
  });

  it("sends his words to the one working on it, keeps them when that fails, and says when they have arrived", async () => {
    let down = true;
    const id = running();
    const page = await open(id, {
      steerRunningTask: () => {
        if (down) throw new Error("socket hang up");
        return { ok: true, snapshot: db.getSnapshot() };
      },
    } as never);
    await page.press("Write to it");
    const field = () => page.view.queryByRole("textbox", { name: "What do you want to say to the one working on it?" }) as HTMLTextAreaElement | null;
    expect(document.activeElement).toBe(field());
    fireEvent.change(field()!, { target: { value: "Start with the list" } });
    await page.press("Send");
    expect(field()?.value).toBe("Start with the list");
    down = false;
    await page.press("Send");
    expect(field()).toBeNull();
    expect(page.view.getByText("Your message has arrived.")).toBeTruthy();
    expect(page.calls.filter(([method]) => method === "steerRunningTask").at(-1)).toEqual(["steerRunningTask", { taskId: id, message: "Start with the list" }]);
  });

  it("asks once more when his message orders one of the 5 matters", async () => {
    const page = await open(running(), { steerRunningTask: () => ({ ok: true, snapshot: db.getSnapshot() }) } as never);
    await page.press("Write to it");
    fireEvent.change(page.view.getByRole("textbox", { name: /What do you want to say/ }), { target: { value: "Publish the app on Google Play today" } });
    await page.press(/^Send/);
    expect(page.calls.some(([method]) => method === "steerRunningTask")).toBe(false);
    expect(page.view.getByRole("group", { name: "Confirm" }).textContent).toContain("Publish the app on Google Play today");
    await page.press("Yes, do it");
    expect(page.calls.some(([method]) => method === "steerRunningTask")).toBe(true);
  });

  it("does not lose what he was writing when the work stops meanwhile", async () => {
    const id = running();
    const page = await open(id);
    await page.press("Write to it");
    fireEvent.change(page.view.getByRole("textbox", { name: /What do you want to say/ }), { target: { value: "The third page is empty" } });
    db.addEvidence({ taskId: id, kind: "report", summary: "The map has three pages now." });
    db.updateTask(id, { stage: "review", reviewLane: "owner" }, "owner");
    await page.news();
    expect((page.view.getByRole("textbox", { name: "What should change?" }) as HTMLTextAreaElement).value).toBe("The third page is empty");
    expect(page.calls.some(([method]) => method === "steerRunningTask")).toBe(false);
  });

  it("stops it only after a question, and Back stands where he pressed", async () => {
    const id = running();
    const page = await open(id, {
      stopTaskAgent: () => {
        db.updateTask(id, { stage: "blocked", blockedKind: "owner_hold", activeThreadId: null }, "owner");
        return { snapshot: db.getSnapshot() };
      },
    } as never);
    await page.press("Stop it");
    expect(page.calls.some(([method]) => method === "stopTaskAgent")).toBe(false);
    expect(page.offers()).toEqual(["Yes, stop it", "Back"]);
    await page.press("Back");
    expect(page.offers()).toEqual(["Write to it", "Stop it"]);
    await page.press("Stop it");
    await page.press("Yes, stop it");
    expect(page.calls.filter(([method]) => method === "stopTaskAgent")).toEqual([["stopTaskAgent", { taskId: id }]]);
    expect(page.state()).toBe("You stopped it");
  });
});

describe("work that has not started or stands still", () => {
  it("says why, and offers to start it with one press", async () => {
    const id = work({ stage: "backlog" });
    const page = await open(id, { dispatchTask: () => (db.updateTask(id, { stage: "doing" }, "owner"), { snapshot: db.getSnapshot() }) } as never);
    expect(page.state()).toBe("Not started");
    expect(page.lead()).toBe("It waits its turn and starts by itself");
    await page.press("Start now");
    expect(page.calls).toContainEqual(["dispatchTask", { taskId: id, force: false }]);
    expect(page.state()).toBe("Running");
  });

  it("names the work that has to be finished first, and does not offer to start before it", async () => {
    const first = work({ stage: "doing" }, "Draw the list");
    const id = work({ stage: "backlog" });
    db.setTaskDependencies(id, [first]);
    const page = await open(id);
    expect(page.lead()).toBe("Starts after: \u2068Draw the list\u2069");
    expect(page.offers()).toEqual([]);
  });

  it("does not offer to start while his question about it is open", async () => {
    const id = work({ stage: "backlog" });
    db.askDecision({ projectId: "proj_atlas", taskId: id, prompt: "Shall the map open with the list or with the pages?", choices: ["The list", "The pages"], category: "requirements", ownerGate: "live_public_release" } as never);
    const page = await open(id);
    expect(page.view.getByRole("button", { name: /The pages/ })).toBeTruthy();
    expect(page.view.queryByRole("button", { name: /Start now/ })).toBeNull();
  });

  it("asks once more before one of his 5 matters starts", async () => {
    const id = work({ stage: "backlog" }, "Publish the app on Google Play");
    const page = await open(id, { dispatchTask: () => ({ snapshot: db.getSnapshot() }) } as never);
    await page.press(/^Start now/);
    expect(page.calls.some(([method]) => method === "dispatchTask")).toBe(false);
    expect(page.view.getByRole("group", { name: "Confirm" }).textContent).toContain("Publish the app on Google Play");
    await page.press("Yes, do it");
    expect(page.calls.some(([method]) => method === "dispatchTask")).toBe(true);
  });

  it.each([
    ["en", "After you confirm: The work starts: ", "Its goal as the team wrote it: "],
    ["ar", "سيحدث بعد التأكيد: يبدأ العمل: ", "هدفه كما كتبه الفريق: "],
  ] as const)("the question keeps the direction of the board around a name in another one (%s)", async (locale, starts, goalWords) => {
    const [name, goal] = locale === "en" ? ["انشر التطبيق على Google Play", "ليراه الجميع"] : ["Publish the app on Google Play", "So that everyone sees it"];
    const page = await open(work({ stage: "backlog", targetOutcome: goal }, name), { locale } as never);
    await page.press(locale === "en" ? /^Start now/ : /^ابدأ الآن/);
    const lines = [...page.view.getByRole("group").querySelectorAll("p")].map((p) => [p.textContent, p.getAttribute("dir")]);
    expect(lines).toContainEqual([`${starts}${isolated(name)}`, null]);
    expect(lines.map(([text]) => text)).toContain(`${goalWords}${isolated(goal)}`);
  });

  it("asks once more also when he starts one of them from the other options, and Back leads out of it", async () => {
    const id = work({ stage: "blocked", blockedKind: "gm_recovering" } as Partial<TaskItem>, "Publish the app on Google Play");
    db.updateProjectProfile({ projectId: "proj_atlas", autonomyMode: "full_autonomous" });
    const page = await open(id, { dispatchTask: () => ({ snapshot: db.getSnapshot() }) } as never);
    const dispatched = () => page.calls.some(([method]) => method === "dispatchTask");
    expect(page.offers()).toEqual([]);
    await page.press("More options");
    await page.press("Try again");
    expect(dispatched()).toBe(false);
    expect(page.view.getByRole("group", { name: "Confirm" }).textContent).toContain("Publish the app on Google Play");
    expect(document.activeElement!.className).toContain("cc-review-foot");
    await page.press("Back");
    expect(page.offers()).toEqual([]);
    await page.press("Try again");
    await page.press("Yes, do it");
    expect(dispatched()).toBe(true);
    expect(page.offers()).toEqual([]);
  });

  it.each([
    [
      "is at work",
      "active",
      ["The manager reviews it", "The team has finished this work. The manager checks it before it reaches you."],
      ["The manager is solving it", "This work has stopped, and the manager is solving what stopped it. You need not do anything now."],
    ],
    [
      "rests",
      "idle",
      ["Waits for the manager's review", "The team has finished this work. It waits for the manager's review before it reaches you."],
      ["Waits for the manager", "This work has stopped and waits for the manager to solve what stopped it. You need not do anything now."],
    ],
  ] as const)("work that the manager checks or repairs asks nothing of him, and says so while the manager %s", async (_when, status, checking, repairing) => {
    db.updateProjectProfile({ projectId: "proj_atlas", gmThreadId: "thr_atlas" } as never);
    const chats = [{ id: "thr_atlas", projectId: "proj_atlas", status, isArchived: false, updatedAt: 1 }];
    const checks = await open(work({ reviewLane: "gm_review", proof: "The map has three pages now." }), undefined, chats);
    expect([checks.state(), checks.lead()]).toEqual(checking);
    expect(checks.offers()).toEqual([]);
    close();

    db.updateProjectProfile({ projectId: "proj_atlas", autonomyMode: "full_autonomous" });
    const repairs = await open(work({ stage: "blocked", lastError: "exit 1", blockedReason: "exit 1 in worktree" }), undefined, chats);
    expect([repairs.state(), repairs.lead()]).toEqual(repairing);
    expect(repairs.offers()).toEqual([]);
    expect(repairs.outside()).not.toContain("exit 1");
  });
});

describe("work that he has put off himself", () => {
  const says = (page: Awaited<ReturnType<typeof open>>) => page.view.container.querySelector(".cc-owner-card-note")!.textContent;

  it.each([
    ["en", true, 'You said 3 hours ago: “أجّل هذه الخطوة”', "Start the work"],
    ["en", false, "You said 3 hours ago: “Wait for «summer»”", "Start the work"],
    ["ar", false, "قلت قبل 3 ساعات: «Wait for «summer»»", "ابدأ العمل"],
    ["ar", true, "قلت قبل 3 ساعات: «أجّل هذه الخطوة»", "ابدأ العمل"],
  ] as const)("says it to him as the first page does, in the language of the page, whatever was stored (%s, stored in Arabic: %s)", async (locale, storedArabic, words, start) => {
    const id = work({ stage: "blocked", blockedKind: "owner_hold", blockedReason: ownerHoldReason(storedArabic ? "أجّل هذه الخطوة" : "Wait for «summer».", storedArabic) });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3 * 3_600_000 + 1000 });
    const page = await open(id, { locale, dispatchTask: () => (db.updateTask(id, { stage: "doing", blockedKind: "none" }, "owner"), { snapshot: db.getSnapshot() }) } as never);
    expect(says(page)).toBe(words);
    // Nothing failed there, and nobody speaks about him.
    expect(page.view.container.textContent).not.toMatch(/قرار المالك|المهمة|The owner|Try again|جرّب مرة أخرى|Stopped work|عمل متوقف/);
    await page.press(locale === "ar" ? /التفاصيل التقنية/ : /Technical details/);
    expect(page.view.container.textContent).not.toMatch(/قرار المالك|The owner's decision|as the manager wrote it|كما كتبه المدير/);
    await page.press(start);
    expect(page.calls).toContainEqual(["dispatchTask", { taskId: id, force: true }]);
  });

  it.each([
    ["en", "أوقفها المالك، ولا تعود إلى العمل إلا إذا شغّلها هو من جديد.", /^You stopped it /, "Start the work"],
    ["ar", "Stopped by the owner. It goes on only when the owner starts it again.", /^أوقفته /, "ابدأ العمل"],
  ] as const)("work he stopped with a button is his too (%s)", async (locale, blockedReason, words, start) => {
    const page = await open(work({ stage: "blocked", blockedKind: "owner_hold", blockedReason }), { locale } as never);
    expect(says(page)).toMatch(words);
    expect(page.view.getByRole("button", { name: start })).toBeTruthy();
  });
});

describe("finished work", () => {
  it("is opened again with his words, which he can take back for some seconds", async () => {
    const id = work({ stage: "done", approvalSource: "gm_project", proof: "The map has three pages now, and it opens where he left it." } as Partial<TaskItem>);
    const page = await open(id, { holdOwnerAction: () => ({ outcome: "held", snapshot: db.getSnapshot() }) } as never);
    expect(page.state()).toBe("Finished");
    expect(page.offers()).toEqual(["Ask for changes"]);
    // Nothing is asked of him here, so nothing is bright.
    expect(page.view.container.querySelector(".cc-answer-main")).toBeNull();
    await page.press("Ask for changes");
    fireEvent.change(page.view.getByRole("textbox", { name: "What should change?" }), { target: { value: "The third page is empty" } });
    await page.press("Send to the team");
    expect(page.calls).toContainEqual(["holdOwnerAction", { kind: "changes", id, feedback: "The third page is empty" }]);
  });

  it("that he left to the manager on its card says so, and asks him nothing more", async () => {
    const id = work({ stage: "review", proof: "The map has three pages now, and it opens where he left it." });
    const now = Date.now();
    db.holdAction({ key: `review_${id}`, kind: "to_manager", projectId: "proj_atlas", taskId: id, label: "Add tabs to the map", act: { kind: "to_manager", id }, dueAt: now + 9_000, createdAt: now });
    const page = await open(id);
    expect(page.state()).toBe("You left it to the manager");
    expect(page.offers()).toEqual([]);
  });

  it("that he has sent back says only that he asked for a change, with his words, and no longer who approved it", async () => {
    const id = work({ stage: "done", approvalSource: "auto_critic", proof: "The map has three pages now, and it opens where he left it." } as Partial<TaskItem>);
    const hold = () => {
      const now = Date.now();
      db.holdAction({ key: `review_${id}`, kind: "changes", projectId: "proj_atlas", taskId: id, label: "Add tabs to the map", act: { kind: "changes", id, feedback: "Make the letters larger" }, dueAt: now + 9_000, createdAt: now });
      return { outcome: "held", snapshot: db.getSnapshot() };
    };
    const page = await open(id, { holdOwnerAction: hold } as never);
    expect(page.outside()).toContain("approved by the team's automatic check");
    await page.press("Ask for changes");
    fireEvent.change(page.view.getByRole("textbox", { name: "What should change?" }), { target: { value: "Make the letters larger" } });
    await page.press("Send to the team");
    expect(page.state()).toBe("You asked for changes");
    expect(page.view.getByRole("region", { name: "What you asked for" }).textContent).toContain("Make the letters larger");
    expect(page.outside()).not.toMatch(/approved|Finished/);
  });

  it.each([
    ["en", "Owner requested changes: Make the letters larger", "What you asked for"],
    // The board may have been switched to the other language since.
    ["en", "طلب المالك تعديلات: Make the letters larger", "What you asked for"],
    ["ar", "طلب المالك تعديلات: Make the letters larger", "ما طلبته"],
  ] as const)("his wish stands in the work until it is finished again (%s, %s)", async (locale, summary, name) => {
    const id = work({ stage: "backlog", proof: "The map has three pages now, and it opens where he left it." });
    db.addEvidence({ taskId: id, kind: "report", summary, details: "Make the letters larger\nand the list shorter" });
    // The team asks itself for changes too. Those are not his words.
    db.addEvidence({ taskId: id, kind: "report", authorSeatId: "seat_gm", summary: "The GM asked for changes: Sort the list" });
    const page = await open(id, { locale } as never);
    const wish = () => page.view.queryByRole("region", { name })?.textContent;
    expect(wish()).toContain("Make the letters larger\nand the list shorter");
    for (const stage of ["doing", "review"] as const) {
      db.updateTask(id, { stage, reviewLane: "gm_review" }, "owner");
      await page.news();
      expect(wish(), stage).toContain("Make the letters larger");
    }
    db.updateTask(id, { stage: "done" }, "owner");
    await page.news();
    expect(wish()).toBeUndefined();
  });

  it.each(["لا يعمل عندي\nThe buttons are too small on my phone", "It does not work for me\nاجعل الخط أكبر", "أكبر"])(
    "his wish stands there in whatever language he wrote it (%s)",
    async (words) => {
      const id = work({ stage: "backlog", proof: "The map has three pages now, and it opens where he left it." });
      db.addEvidence({ taskId: id, kind: "report", summary: `Owner requested changes: ${words}`, details: words });
      const page = await open(id, { locale: "ar" } as never);
      expect(page.view.getByRole("region", { name: "ما طلبته" }).textContent).toContain(words);
    },
  );

  it("that did not get into the project says why, and that he need not do anything", async () => {
    const page = await open(work({ stage: "done", mergeStatus: "conflict", proof: "The map has three pages now, and it opens where he left it." } as Partial<TaskItem>));
    expect(page.state()).toBe("Not in the project yet");
    expect(page.lead()).toBe("It is finished, but it changes what other work has changed too. The project's manager sorts it out.");
    expect(page.outside()).not.toMatch(/merge|branch/i);
  });

  it.each([
    ["en", "No code changes. Verify 8ff2653 only and submit fresh evidence. The list stays."],
    ["ar", "ابدأ من master ثم افحص AGENTS.md. القائمة تبقى كما هي."],
    ["en", "check"],
  ] as const)("an order of an agent that is recorded as his is not shown as his wish (%s)", async (locale, order) => {
    const id = work({ stage: "backlog", proof: "The map has three pages now, and it opens where he left it." });
    db.addEvidence({ taskId: id, kind: "report", summary: `Owner requested changes: ${order}`, details: order });
    const page = await open(id, { locale } as never);
    expect(page.view.queryByRole("region", { name: locale === "ar" ? "ما طلبته" : "What you asked for" })).toBeNull();
    expect(page.outside()).not.toContain(order);
  });

  it("an automatic approval is taken back in the other options", async () => {
    const id = work({ stage: "done", approvalSource: "auto_critic" } as Partial<TaskItem>);
    const page = await open(id, {
      reopenAutoApprovedTask: () => (db.updateTask(id, { stage: "review", reviewLane: "owner", approvalSource: "none" }, "owner"), { snapshot: db.getSnapshot() }),
    } as never);
    expect(page.view.queryByRole("button", { name: "Take back the automatic approval" })).toBeNull();
    await page.press("More options");
    await page.press("Take back the automatic approval");
    expect(page.calls).toContainEqual(["reopenAutoApprovedTask", { taskId: id }]);
    expect(page.state()).toBe("Waits for you");
  });
});

describe("the technical details", () => {
  it("are closed, and hold the model, the branch, the files and the diary of the work", async () => {
    const seat = db.upsertSeat({ name: "Ada", role: "Builder", model: "gpt-6", reasoningLevel: "high" });
    const id = work({ stage: "doing", assignedSeatId: seat.id, activeThreadId: "thr_1", branchName: "room/map-tabs" });
    db.logActivity({ projectId: "proj_atlas", taskId: id, actorSeatId: null, kind: "step_dispatched", summary: "Step 2 was sent to the builder" });
    const page = await open(id, {
      getLiveDeskSnapshot: () => ({ activeSwarms: [{ taskId: id, descendants: [{ threadId: "thr_9", title: "Reads the map" }] }] }),
    } as never);
    const said = ["Agent: Ada", "Model: GPT-6", "Effort: High effort", "Git branch: room/map-tabs"];
    for (const text of said) expect(page.view.container.textContent).not.toContain(text);
    await page.press("Technical details");
    const fold = page.technical()!;
    for (const text of said) {
      expect(fold.textContent).toContain(text);
      expect(page.outside()).not.toContain(text);
    }
    // Nobody is asked about helpers before he wants to know.
    expect(page.calls.some(([method]) => method === "getLiveDeskSnapshot")).toBe(false);
    await page.press("Who helps with this work now");
    expect(page.view.getByRole("button", { name: "Reads the map" })).toBeTruthy();
    await page.press("The diary of this work");
    expect(fold.textContent).toContain("Step 2 was sent to the builder");
  });
});

describe("work that rests tells what it is for, what it waits for and whether he has to do something", () => {
  const NOON = new Date(2026, 11, 30, 12).getTime();
  const TOMORROW = new Date(2026, 11, 31, 16, 45).getTime();
  const REASON = "No approved report in the last reading.";
  const putOff = (id: string, reason: string) =>
    db.setTaskStartWait(id, { code: "held", ar: `${PUT_OFF_BY_MANAGER.ar}${reason}`, en: `${PUT_OFF_BY_MANAGER.en}${reason}`, taskIds: [], retryAt: TOMORROW, asked: false });
  const held = (reason = REASON) => {
    const id = work({ stage: "backlog", targetOutcome: "RLS on report_moderators" }, "T9 · Hide the helper");
    putOff(id, reason);
    return id;
  };
  const calm = (page: Awaited<ReturnType<typeof open>>) => page.view.container.querySelector(".cc-work-when")?.textContent;
  beforeEach(() => void vi.useFakeTimers({ toFake: ["Date"], now: NOON }));

  it.each([
    ["en", "People see no name of the helper.", "the first real report", "Waits for the first real report", "On hold", "The manager looks at it again tomorrow at 04:45 PM. You need not do anything now.", "It does not wait for what stands above"],
    ["ar", "لا يرى الناس اسم المشرف.", "أول بلاغ حقيقي", "ينتظر أول بلاغ حقيقي", "مؤجّل", "ينظر فيه المدير من جديد غداً في 04:45 م. لا يلزمك شيء الآن.", "يبدأ دون أن ينتظر ما ذُكر أعلاه"],
  ] as const)("put off by its manager, with words for him (%s)", async (locale, about, wait, lead, state, says, note) => {
    db.setLocale(locale);
    const id = held();
    db.setOwnerAbout(id, about);
    db.setOwnerWait(id, managersReason(db.getTask(id)!), wait);
    const page = await open(id, { locale } as never);
    expect(page.state()).toBe(state);
    expect(page.view.container.querySelector(".cc-work-text")!.textContent).toBe(about);
    expect(page.lead()).toBe(lead);
    expect(calm(page)).toBe(says);
    expect(page.view.container.querySelector(".cc-review-foot")!.textContent).toContain(note);
    expect(page.outside()).not.toMatch(/RLS|report_moderators|approved report/);
    // Another reason: the words about the old one are gone.
    putOff(id, "Something else");
    await page.news();
    expect(page.lead()).not.toContain(wait);
  });

  it("without words for him it names the time once, and still says that nothing is asked of him", async () => {
    const page = await open(held());
    expect(page.lead()).toContain("tomorrow at 04:45 PM");
    expect(calm(page)).toBe("You need not do anything now.");
  });

  it("does not calm him when the manager or the work before it needs him", async () => {
    const named = await open(held("The owner has to send the pictures first."));
    expect(calm(named)).toBeUndefined();
    close();
    const asked = held();
    db.setTaskStartWait(asked, { code: "held", ar: "تنتظر جوابك", en: "Waits for your answer", taskIds: [], retryAt: null, asked: true, questionId: "dec_1" });
    expect(calm(await open(asked))).toBeUndefined();
    close();
    db.updateProjectProfile({ projectId: "proj_atlas", autonomyMode: "supervised" });
    const first = work({ stage: "doing" }, "Draw the first map");
    const after = work({ stage: "backlog" }, "Show the first map");
    db.setTaskDependencies(after, [first]);
    expect(calm(await open(after))).toBeUndefined();
    close();
    db.updateProjectProfile({ projectId: "proj_atlas", autonomyMode: "autopilot_gated" });
    const his = work({ stage: "review", proof: "The map has three pages now." }, "Draw the map");
    const next = work({ stage: "backlog" }, "Show the way");
    db.setTaskDependencies(next, [his]);
    const waiting = await open(next);
    expect(waiting.lead()).toContain("Draw the map");
    expect(calm(waiting)).toBeUndefined();
    close();
    db.updateTask(his, { stage: "doing" }, "owner");
    expect(calm(await open(next))).toBe("It starts by itself after that. You need not do anything now.");
  });
});

describe("what else he can do", () => {
  const ways = (view: { container: HTMLElement }) => [...view.container.querySelectorAll(".cc-other-ways > button")].map((b) => b.textContent);

  it.each([
    ["that has not begun", { stage: "backlog" }, undefined, false],
    ["that has begun and handed nothing over", { stage: "doing", branchName: "room/map" }, undefined, false],
    ["that he has sent back before anything was there", { stage: "backlog", branchName: "room/map" }, "Owner requested changes: Make the letters larger", false],
    ["that has handed something over", { stage: "doing", branchName: "room/map" }, "The map has three pages now.", true],
  ] as const)("offers to approve work and to add it to the project only when there is something: work %s", async (_, rest, proof, offered) => {
    const id = work({ ...rest, proof } as never);
    const page = await open(id);
    await page.press("More options");
    expect(ways(page.view).includes("Approve it as it is now")).toBe(offered);
    expect(ways(page.view)).toContain("Ask for changes");
    // What only a specialist understands stands apart from what everybody can do.
    expect(ways(page.view)).not.toContain("Add it to the project now");
    await page.press("More options");
    await page.press("Technical details");
    expect(ways(page.view).includes("Add it to the project now")).toBe(offered);
    expect(ways(page.view)).not.toContain("Ask for changes");
  });

  it("offers to run the checks only in a project that has some", async () => {
    const page = await open(work({ stage: "doing" }));
    await page.press("Technical details");
    expect(page.technical()!.textContent).toContain("no automatic checks");
    expect(ways(page.view)).not.toContain("Run the project's checks now");
  });

  it("saves what he saw himself, and forgets it only then", async () => {
    const id = work({ stage: "doing" });
    let saves = false;
    const page = await open(id, {
      submitEvidence: ({ summary }: { summary: string }) => {
        if (!saves) throw new Error("no connection");
        db.addEvidence({ taskId: id, kind: "report", summary, attachments: [] });
        return { snapshot: db.getSnapshot() };
      },
    } as never);
    await page.press("More options");
    const field = () => page.view.getByRole("textbox", { name: "Add what you found yourself" }) as HTMLTextAreaElement;
    fireEvent.change(field(), { target: { value: "The map opens" } });
    await page.press("Add");
    expect(field().value).toBe("The map opens");
    saves = true;
    await page.press("Add");
    expect(field().value).toBe("");
    expect(db.listEvidenceForTask(id).map((e) => e.summary)).toEqual(["The map opens"]);
  });

  it("does not offer to add what is in the project already, and adds what still waits", async () => {
    const id = work({ stage: "done", branchName: "room/map", environmentId: "env_1", mergeStatus: "merged" } as never);
    const page = await open(id, { triggerTaskMergeNow: () => ({ status: "queued", snapshot: db.getSnapshot() }) } as never);
    await page.press("Technical details");
    expect(ways(page.view)).not.toContain("Add it to the project now");
    db.updateTask(id, { mergeStatus: "on_branch" }, "owner");
    await page.news();
    await page.press("Add it to the project now");
    expect(page.calls).toContainEqual(["triggerTaskMergeNow", { taskId: id }]);
  });

  it("lets its agent call in others, runs the checks and moves a step on", async () => {
    db.updateProjectProfile({ projectId: "proj_atlas", verifyCommands: ["npm test"] });
    const id = work({ stage: "doing", useSwarm: false } as never);
    const step = db.createSubtask({ taskId: id, title: "Draw the pages" } as never);
    const page = await open(id, {
      updateTask: ({ id: taskId, ...change }: { id: string }) => (db.updateTask(taskId, change, "owner"), { snapshot: db.getSnapshot() }),
      updateSubtask: ({ id: stepId, status }: { id: string; status: "doing" }) => (db.updateSubtask(stepId, { status }), { snapshot: db.getSnapshot() }),
      runTaskVerificationNow: () => ({ passed: false, summary: "", snapshot: db.getSnapshot() }),
    } as never);
    await page.press("Technical details");
    expect(page.view.queryByRole("combobox")).toBeNull();
    fireEvent.click(page.view.getByRole("switch", { name: /It may call in other agents/ }));
    await settle();
    fireEvent.change(page.view.getByRole("combobox", { name: "How many agents at most" }), { target: { value: "3" } });
    await settle();
    expect(db.getTask(id)).toMatchObject({ useSwarm: true, swarmMaxAgents: 3 });
    await page.press(/^Draw the pages/);
    expect(db.getSubtask(step.id)!.status).toBe("doing");
    await page.press("Run the project's checks now");
    expect(page.calls).toContainEqual(["runTaskVerificationNow", { taskId: id }]);
    expect(page.view.container.textContent).not.toMatch(/swarm|merge|evidence|harness|deterministic/i);
  });

  it("begins every line in the direction of the board, whatever the team wrote behind it", async () => {
    const id = work({ stage: "blocked", blockedReason: "Port 22 refused", branchName: "room/map" } as never);
    const page = await open(id, { locale: "ar" } as never);
    await page.press("التفاصيل التقنية");
    const line = within(page.technical()!).getByText("room/map");
    expect(line.tagName).toBe("BDI");
    expect(line.closest("[dir]")!.getAttribute("dir")).toBe("rtl");
    // A whole text has its own heading, and reads in its own direction.
    const text = within(page.view.getByRole("region", { name: "سبب التوقف كما كتبه المدير" })).getByText("Port 22 refused");
    expect(text.getAttribute("dir")).toBe("ltr");
  });
});

describe("where there is no room beside the page", () => {
  it("one step back closes the question, then the words he writes, then the result, and his words are kept", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: /max-width: 767px/.test(query), addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }));
    vi.spyOn(window.history, "go").mockImplementation(() => {});
    const app = await loadPluginApp(() => import("../app"));
    const id = work({ proof: "The map has three pages now." });
    db.setLocale("en");
    applySnapshot(db.getSnapshot());
    let isHeld = false;
    const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: db.getSnapshot() }),
        getTaskEvidenceDetails: () => ({ evidence: db.listEvidenceForTask(id) }),
        getTaskApprovalPackage: () => packageOf(id),
        holdOwnerAction: (act: never) => {
          isHeld = true;
          db.holdAction({ key: `review_${id}`, kind: "changes", projectId: "proj_atlas", label: "The map", act, dueAt: Date.now() + 9_000, createdAt: Date.now() });
          return { outcome: "held", snapshot: db.getSnapshot() };
        },
      } as never,
    });
    close = () => view.lifecycle.unmount();
    const Panel = app.navPanels[0]!.component;
    const arriveAt = async (subPath: string) => {
      view.rerender(<Panel subPath={subPath} />);
      await settle();
    };
    const asked = () => view.navigateCalls.map((call) => (call.method === "toPluginPanel" ? call.options?.subPath : call.method));
    const press = async (name: string | RegExp) => {
      // A second tap right after the first counts for nothing.
      await act(async () => void (await new Promise((done) => setTimeout(done, 450))));
      fireEvent.click(view.getByRole("button", { name }));
      await settle();
    };
    const words = () => view.queryByRole("textbox", { name: "What should change?" }) as HTMLTextAreaElement | null;
    const sheet = () => view.queryByRole("dialog", { name: "The details of this work" });
    await settle();
    await press("Open the result");
    await arriveAt("~1");
    await press("Ask for changes");
    expect(asked().at(-1)).toBe("~2");
    await arriveAt("~2");
    fireEvent.change(words()!, { target: { value: "Publish it on Google Play tomorrow" } });
    await press(/^Send to the team/);
    expect(view.getByRole("button", { name: "Yes, do it" })).toBeTruthy();
    expect(asked().at(-1)).toBe("~3");
    await arriveAt("~3");

    await arriveAt("~2");
    expect(view.queryByRole("button", { name: "Yes, do it" })).toBeNull();
    expect(words()!.value).toBe("Publish it on Google Play tomorrow");
    await arriveAt("~1");
    expect(words()).toBeNull();
    expect(sheet()).not.toBeNull();

    // On its way to the team nothing of the form is to be seen, so one step back closes the result.
    await press("Ask for changes");
    await arriveAt("~2");
    expect(words()!.value).toBe("Publish it on Google Play tomorrow");
    fireEvent.change(words()!, { target: { value: "Larger letters" } });
    await press(/^Send to the team/);
    expect(isHeld).toBe(true);
    await arriveAt("~1");
    await arriveAt("");
    expect(sheet()).toBeNull();
  });

  it("one step back folds all pictures of a result, and he stands where he had opened them", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: /max-width: 767px/.test(query), addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }));
    vi.spyOn(window.history, "go").mockImplementation(() => {});
    const app = await loadPluginApp(() => import("../app"));
    const id = work({ proof: "The map has three pages now.", media: [media("one.png"), media("two.png"), media("three.png")] });
    db.setLocale("en");
    applySnapshot(db.getSnapshot());
    const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: db.getSnapshot() }),
        getTaskEvidenceDetails: () => ({ evidence: db.listEvidenceForTask(id) }),
        getTaskApprovalPackage: () => packageOf(id),
      } as never,
    });
    close = () => view.lifecycle.unmount();
    const Panel = app.navPanels[0]!.component;
    const arriveAt = async (subPath: string) => {
      view.rerender(<Panel subPath={subPath} />);
      await settle();
    };
    const press = async (name: string) => {
      fireEvent.click(view.getAllByRole("button", { name })[0]!);
      await settle();
    };
    await settle();
    await press("Open the result");
    await arriveAt("~1");
    const sheet = view.getByRole("dialog", { name: "The details of this work" });
    const shown = () => sheet.querySelectorAll(".cc-ev-pkg img").length;
    const page = sheet.querySelector(".cc-inspector-scroll")!;
    const folded = shown();
    page.scrollTop = 120;
    await press("All pictures (3)");
    expect(shown()).toBe(3);
    await arriveAt("~2");
    page.scrollTop = 1600;

    await arriveAt("~1");
    expect(view.queryByRole("dialog", { name: "The details of this work" })).toBe(sheet);
    expect(shown()).toBe(folded);
    expect(page.scrollTop).toBe(120);
  });

  it.each([
    ["on a phone", /max-width: 767px/, true],
    ["on a phone held sideways", /max-height: 479px/, true],
    ["when the app has no panel here", null, false],
  ])("the details lie over the page %s, and Escape closes them where he was", async (_, small, hasPanel) => {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: small?.test(query) ?? false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    }));
    const app = await loadPluginApp(() => import("../app"));
    work({ stage: "done", proof: "The map has three pages now, and it opens where he left it." });
    db.setLocale("en");
    applySnapshot(db.getSnapshot());
    const view = renderSlot(app.navPanels[0]!, { subPath: "" } as never, {
      rpc: {
        getBoardSnapshot: () => ({ snapshot: db.getSnapshot() }),
        getTaskEvidenceDetails: ({ taskId }: { taskId: string }) => ({ evidence: db.listEvidenceForTask(taskId) }),
        getTaskApprovalPackage: ({ taskId }: { taskId: string }) => packageOf(taskId),
      } as never,
      experimental_openFixedTab: () => hasPanel,
    });
    close = () => view.lifecycle.unmount();
    await settle();
    const [row] = view.getAllByRole("button", { name: /Add tabs to the map/ });
    row!.focus();
    fireEvent.click(row!);
    await settle();
    const sheet = view.getByRole("dialog", { name: "The details of this work" });
    expect(within(sheet).getByRole("heading", { level: 2 }).textContent).toBe("Add tabs to the map");
    expect(view.inspection.experimental_fixedTabOpenCalls).toHaveLength(small ? 0 : 1);
    expect(sheet.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await settle();
    expect(view.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(row);
    // What he finds with the quick search opens the same way.
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    await settle();
    fireEvent.change(view.getByRole("combobox"), { target: { value: "Add tabs" } });
    await settle();
    fireEvent.keyDown(view.getByRole("combobox"), { key: "Enter" });
    await settle();
    expect(within(view.getByRole("dialog", { name: "The details of this work" })).getByRole("heading", { level: 2 }).textContent).toBe("Add tabs to the map");
  });
});
