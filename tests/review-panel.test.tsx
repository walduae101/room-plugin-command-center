// @vitest-environment jsdom
import { useState, type ComponentProps, type ComponentType } from "react";
import { act, fireEvent, within } from "@testing-library/react";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { ApprovalEvidenceView, resetApprovalPackageCache } from "../src/app/ApprovalEvidenceView";
import { TaskSheet } from "../src/app/TaskSheet";
import { applySnapshot, resetUiStateForTest, SETTLE_MS } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { ExecutiveCenterDb } from "../src/server/db";
import type { OwnerAct } from "../src/server/held-actions";
import { ownerGateReason } from "../src/shared/governance-policy";
import { heldKey } from "../src/shared/held-action";
import type { ApprovalPackage, EvidenceAttachment } from "../src/shared/ui-model";

type Handler = (input: never) => unknown;

let close = () => {};
const settle = () => act(async () => void (await new Promise((resolve) => setTimeout(resolve, 20))));

/** Mounts a component whose properties can change while it is open, as they do when the board has news. */
function mount<Props extends object>(
  Component: ComponentType<Props>,
  first: Props,
  rpc: Record<string, Handler>,
) {
  let set!: (props: Props) => void;
  const Host = () => {
    const [props, setProps] = useState(first);
    set = setProps;
    return <Component {...props} />;
  };
  const view = renderSlot({ component: Host }, {}, { pluginId: "executive-center", rpc: rpc as never });
  close = () => view.lifecycle.unmount();
  return { view, update: (props: Props) => act(async () => set(props)) };
}

afterEach(() => {
  close();
  resetApprovalPackageCache();
  resetUiStateForTest();
  keptState.clear();
  vi.unstubAllGlobals();
});

const Details = ({ id }: { id: string }) => <TaskSheet taskId={id} onLeave={() => undefined} />;

describe("The details of a task", () => {
  type TaskAct = Extract<OwnerAct, { kind: "approve" | "changes" }>;

  /** Two finished tasks that wait for the owner, and the details of the first. */
  async function openPanel(
    handlers: Record<string, Handler> = {},
    { locale = "en" as "ar" | "en", titles = ["Add tabs to the map", "Sort the list"], proof = "Finished." } = {},
  ) {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.setLocale(locale);
    db.syncProjects([{ id: "proj_atlas", name: "Atlas", kind: "standard" }]);
    const [map, list] = titles.map((title) => {
      const { id } = db.createTask({ projectId: "proj_atlas", title });
      if (proof) db.addEvidence({ taskId: id, kind: "report", summary: proof });
      db.updateTask(id, { stage: "review", reviewLane: "owner" }, "owner");
      return id;
    }) as [string, string];
    const sent: TaskAct[] = [];
    let refuses = false;
    /** As the server does it: the press waits on the board until it is carried out or taken back. */
    const hold = (press: TaskAct) => {
      sent.push(press);
      if (refuses) throw new Error("The server is busy.");
      const { title, projectId } = db.getTask(press.id)!;
      const now = Date.now();
      db.holdAction({ key: heldKey.review(press.id), kind: press.kind, projectId, label: title, act: press, dueAt: now + 9_000, createdAt: now });
      return { outcome: "held", snapshot: db.getSnapshot() };
    };
    const rpc = {
      getTaskEvidenceDetails: (({ taskId }: { taskId: string }) => ({ evidence: db.listEvidenceForTask(taskId) })) as Handler,
      getBoardSnapshot: () => ({ snapshot: db.getSnapshot() }),
      holdOwnerAction: hold as Handler,
      undoOwnerAction: (({ key }: { key: string }) => ({ undone: db.takeBackHeldAction(key), snapshot: db.getSnapshot() })) as Handler,
      submitEvidence: () => ({ snapshot: db.getSnapshot() }),
      ...handlers,
    };
    let shown = map;
    let panel: ReturnType<typeof mount<{ id: string }>>;
    const open = async () => {
      applySnapshot(db.getSnapshot());
      panel = mount(Details, { id: shown }, rpc);
      await settle();
    };
    await open();
    const view = () => panel.view;
    const show = async (id = shown) => {
      shown = id;
      act(() => applySnapshot(db.getSnapshot()));
      await panel.update({ id });
      await settle();
    };
    return {
      db,
      map,
      list,
      sent,
      view,
      show,
      open,
      close: () => close(),
      refuse: (does: boolean) => void (refuses = does),
      /** His own words: the note with an approval, or what should change. */
      words: () => view().queryByRole("textbox", { name: /word with the approval|Write a word|What should change/ }) as HTMLTextAreaElement | null,
      evidence: () => view().getByRole("textbox", { name: "Add what you found yourself" }) as HTMLInputElement,
      foot: () => within(view().getByRole("region", { name: /Your decision on this work|قرارك في هذا العمل/ })),
      type: (input: HTMLElement | null, value: string) => fireEvent.change(input!, { target: { value } }),
      press: async (name: string | RegExp) => {
        fireEvent.click(view().getByRole("button", { name }));
        await settle();
      },
      offers: (name: string) => view().queryByRole("button", { name }) as HTMLButtonElement | null,
      news: async () => {
        db.addEvidence({ taskId: map, kind: "report", summary: "One more screenshot." });
        await show(map);
      },
      /** What the server does when the time to take it back is over. */
      carryOut: async ({ kind, id, ...said }: TaskAct) => {
        db.dropHeldAction(heldKey.review(id));
        if ("feedback" in said) db.addEvidence({ taskId: id, kind: "report", summary: `Owner requested changes: ${said.feedback}` });
        db.updateTask(id, { stage: kind === "approve" ? "done" : "backlog" }, "owner");
        await show();
      },
    };
  }

  it("sends a note only with the task it was written for, and keeps it until he comes back", async () => {
    const panel = await openPanel();
    await panel.press("Technical details");
    await panel.press("Approve with a note");
    panel.type(panel.words(), "Only for the map");
    await panel.press("Back");
    await panel.press("Ask for changes");
    panel.type(panel.words(), "The map needs a third tab");
    panel.type(panel.evidence(), "I tried the map");

    await panel.show(panel.list);
    expect(panel.words()).toBeNull();
    await panel.press("Approve the work");
    expect(panel.sent).toEqual([{ kind: "approve", id: panel.list }]);
    await panel.press("Technical details");
    expect(panel.evidence().value).toBe("");

    await panel.show(panel.map);
    expect(panel.words()?.value).toBe("The map needs a third tab");
    await panel.press("Technical details");
    expect(panel.evidence().value).toBe("I tried the map");
    await panel.press("Back");
    // What he wrote and did not send stands in front of him before it goes out.
    await panel.press("Approve the work");
    expect(panel.words()?.value).toBe("Only for the map");
    await panel.press("Approve it");
    expect(panel.sent[1]).toEqual({ kind: "approve", id: panel.map, note: "Only for the map" });
    expect(panel.words()).toBeNull();
  });

  it("does not send the note of another task when he approves work that the manager has not checked", async () => {
    const panel = await openPanel();
    await panel.press("Technical details");
    await panel.press("Approve with a note");
    panel.type(panel.words(), "Only for the map");

    panel.db.updateTask(panel.list, { reviewLane: "gm_review" }, "owner");
    await panel.show(panel.list);
    expect(panel.offers("Approve the work")).toBeNull();
    await panel.press("Technical details");
    await panel.press("Approve it as it is now");
    expect(panel.words()?.value).toBe("");
    expect(panel.words()?.labels?.[0]?.textContent).toContain("The manager has not checked this work yet.");
    expect(panel.offers("Approve it anyway")!.disabled).toBe(true);

    panel.type(panel.words(), "I looked at it myself");
    await panel.press("Approve it anyway");
    expect(panel.sent).toEqual([{ kind: "approve", id: panel.list, note: "I looked at it myself" }]);
  });

  it("leaves the field alone in which he is writing when there is news about the task", async () => {
    const panel = await openPanel();
    await panel.press("Ask for changes");
    const field = panel.words()!;
    expect(document.activeElement).toBe(field);
    panel.type(field, "Please also");

    await panel.news();

    expect(panel.words()).toBe(field);
    expect(field.value).toBe("Please also");
    expect(document.activeElement).toBe(field);
  });

  it("keeps showing the changed file that he opened", async () => {
    const file = { additions: 1, deletions: 0, changeKind: "added", truncated: false };
    const panel = await openPanel({
      getTaskDiffFiles: () => ({
        outcome: "available",
        environmentId: "env_1",
        files: [
          { ...file, path: "src/map.ts", patch: "@@ -0,0 +1 @@\n+first change\n" },
          { ...file, path: "src/tabs.ts", patch: "@@ -0,0 +1 @@\n+second change\n" },
        ],
        message: null,
      }),
    });
    await panel.press("Technical details");
    await panel.press("Changed files");
    await panel.view().findByText(/first change/);
    await panel.press(/tabs\.ts/);

    await panel.news();
    expect(panel.view().getByText(/second change/)).toBeTruthy();

  });

  it("asks Cloudroom how much has changed only when he opens the technical details", async () => {
    let asked = 0;
    const file = { path: "src/map.ts", additions: 40, deletions: 8, changeKind: "modified", patch: null, truncated: false };
    const panel = await openPanel({
      getTaskDiffFiles: () => {
        asked += 1;
        const files = [file, { ...file, path: "src/tabs.ts", additions: 2, deletions: 0 }];
        return { outcome: "available", environmentId: "env_1", files, message: null };
      },
    });
    expect(asked).toBe(0);
    await panel.press("Technical details");
    expect(panel.view().container.textContent).toContain("Number of changed files: 2 (+42 / -8)");
    await panel.press("Technical details");
    await panel.news();
    expect(asked).toBe(1);
  });

  it.each([
    ["what should change", "Ask for changes", "Send to the team"],
    ["his note", "Approve with a note", "Approve it"],
  ])("keeps %s through a failure, a closed panel and an undo, until it is carried out", async (_, opens, sends) => {
    const panel = await openPanel();
    const typed = "Three long sentences.";
    await panel.press("Technical details");
    await panel.press(opens);
    panel.type(panel.words(), typed);

    panel.refuse(true);
    await panel.press(sends);
    expect(panel.words()?.value).toBe(typed);

    panel.close();
    await panel.open();
    expect(panel.words()?.value).toBe(typed);

    panel.refuse(false);
    await panel.press(sends);
    expect(panel.words()).toBeNull();
    await panel.press("Undo");
    expect(panel.words()?.value).toBe(typed);

    await panel.press(sends);
    await panel.carryOut(panel.sent.at(-1)!);
    panel.db.updateTask(panel.map, { stage: "review", reviewLane: "owner" }, "owner");
    await panel.show();
    expect(panel.words()).toBeNull();
    if (!panel.offers(opens)) await panel.press("Technical details");
    await panel.press(opens);
    expect(panel.words()?.value).toBe("");
  });

  it("keeps the evidence he typed when the server refuses it, and clears it once it was accepted", async () => {
    let refuse = true;
    const panel = await openPanel({
      submitEvidence: () => {
        if (refuse) throw new Error("The server is busy.");
        return { snapshot: panel.db.getSnapshot() };
      },
    });
    const attach = async () => {
      fireEvent.submit(panel.evidence().form!);
      await settle();
    };
    await panel.press("Technical details");
    panel.type(panel.evidence(), "It works on my phone.");

    await attach();
    expect(panel.evidence().value).toBe("It works on my phone.");

    refuse = false;
    await attach();
    expect(panel.evidence().value).toBe("");
  });

  it("one press approves work that has something to show, and the same place takes it back", async () => {
    const panel = await openPanel();
    await panel.press("Approve the work");
    expect(panel.sent).toEqual([{ kind: "approve", id: panel.map }]);
    // Neither answer stands there any more, only the line that takes it back.
    expect(panel.foot().getAllByRole("button").map((b) => b.textContent)).toEqual(["Undo"]);
    expect(panel.foot().getByRole("status").textContent).toContain("Add tabs to the map");
    expect(panel.db.getTask(panel.map)!.stage).toBe("review");

    await panel.press("Undo");
    expect(panel.db.getSnapshot().heldActions).toEqual([]);
    expect(panel.foot().getAllByRole("button").map((b) => b.textContent)).toEqual(["Approve the work", "Ask for changes"]);

    // Once it is carried out, no empty place for a decision is left behind.
    await panel.press("Approve the work");
    await panel.carryOut({ kind: "approve", id: panel.map });
    expect(panel.db.getTask(panel.map)!.stage).toBe("done");
    expect(panel.view().queryByRole("region", { name: "Your decision on this work" })).toBeNull();
  });

  it("shows only what he pressed about this work, and says so in its headline", async () => {
    const panel = await openPanel();
    await panel.press("Approve the work");
    expect(panel.view().getByText("You approved it")).toBeTruthy();
    await panel.show(panel.list);
    expect(panel.offers("Undo")).toBeNull();
    expect(panel.view().getByText("Waits for you")).toBeTruthy();
  });

  it.each([
    ["en", "Publish the app on Google Play", "Approve the work", "Back", "Yes, do it", "We ask you once more before it happens"],
    ["ar", "نشر التطبيق في المتجر", "اعتمد العمل", "رجوع", "نعم، نفّذه", "نسألك مرة ثانية قبل التنفيذ"],
  ] as const)("asks once more before one of his 5 matters, and says what will happen (%s)", async (locale, title, approve, back, yes, asksAgain) => {
    const panel = await openPanel({}, { locale, titles: [title, "x"] });
    const button = panel.offers(approve)!;
    expect(document.getElementById(button.getAttribute("aria-describedby")!)!.textContent).toBe(asksAgain);
    await panel.press(approve);
    expect(panel.sent).toEqual([]);
    expect(panel.view().getByRole("group", { name: locale === "ar" ? "تأكيد" : "Confirm" }).textContent).toContain(title);
    // "Back" stands where he has just pressed, not the answer that carries it out.
    expect(panel.foot().getAllByRole("button").map((b) => b.textContent)).toEqual([back, yes]);

    await panel.press(back);
    expect(panel.sent).toEqual([]);
    await panel.press(approve);
    await panel.press(yes);
    expect(panel.sent).toEqual([{ kind: "approve", id: panel.map }]);
  });

  it("repeats the goal and everything he wrote before one of the 5 matters, however long it is", async () => {
    const panel = await openPanel({}, { titles: ["Publish the app on Google Play", "x"] });
    const goal = `Everybody can install the app, ${"with the new icon, ".repeat(12)}and the old page of the store is gone.`;
    const words = `${"Keep the old name in the store. ".repeat(10)}Write to me before anything else changes.`;
    panel.db.updateTask(panel.map, { targetOutcome: goal }, "owner");
    await panel.show();
    await panel.press("Technical details");
    await panel.press("Approve with a note");
    panel.type(panel.words(), words);
    await panel.press("Approve it");
    expect(panel.sent).toEqual([]);
    const { textContent } = panel.view().getByRole("group", { name: "Confirm" });
    expect(textContent).toContain(goal);
    expect(textContent).toContain(words);
    await panel.press("Yes, do it");
    expect(panel.sent).toEqual([{ kind: "approve", id: panel.map, note: words }]);
  });

  it("a no among his words takes no question away from the work that he approves", async () => {
    const panel = await openPanel({}, { titles: ["Publish the app on Google Play", "x"] });
    await panel.press("Technical details");
    await panel.press("Approve with a note");
    panel.type(panel.words(), "No, not now");
    await panel.press("Approve it");
    expect(panel.sent).toEqual([]);
    expect(panel.view().getByRole("group", { name: "Confirm" }).textContent).toContain("No, not now");
  });

  it("says every one of the 5 matters that his yes settles, not only the first", async () => {
    const panel = await openPanel({}, { titles: ["Publish the app on Google Play", "x"] });
    await panel.press("Technical details");
    await panel.press("Approve with a note");
    panel.type(panel.words(), "Buy the yearly subscription for 20 dollars as well");
    await panel.press("Approve it");
    const { textContent } = panel.view().getByRole("group", { name: "Confirm" });
    for (const matter of ["live_public_release", "financial_spend"] as const) expect(textContent).toContain(ownerGateReason(matter, false));
  });

  it("never puts an answer that counts where he has just pressed", async () => {
    const panel = await openPanel({}, { titles: ["Publish the app on Google Play", "x"] });
    /** Presses it, and tells what stands in its place then. */
    const inPlaceOf = async (name: string) => {
      const answers = () => [...panel.view().container.querySelectorAll(".cc-answers > button")];
      const place = answers().indexOf(panel.offers(name)!);
      await panel.press(name);
      return answers()[place]!.textContent;
    };
    expect(await inPlaceOf("Approve the work")).toBe("Back");
    await panel.press("Back");
    await panel.press("Ask for changes");
    panel.type(panel.words(), "Publish it on Google Play today");
    expect(await inPlaceOf("Send to the team")).toBe("Back");
    await panel.press("Back");
    await panel.press("Back");
    await panel.press("Technical details");
    await panel.press("Approve with a note");
    expect(await inPlaceOf("Approve it")).toBe("Back");

    // The work changes while he is asked: what is new comes first, here and without his note.
    await panel.news();
    expect(await inPlaceOf("Show me what is new")).toBe("Back");
    await panel.press("Back");
    await panel.news();
    expect(await inPlaceOf("Show me what is new")).toBe("Ask for changes");
    expect(panel.sent).toEqual([]);
  });

  it("asks once more when his own words order one of the 5 matters, and not because the work is about it", async () => {
    const panel = await openPanel({}, { titles: ["Publish the app on Google Play", "x"] });
    await panel.press("Ask for changes");
    panel.type(panel.words(), "The second page needs a shorter text");
    await panel.press("Send to the team");
    expect(panel.sent).toHaveLength(1);

    await panel.press("Undo");
    panel.type(panel.words(), "Shorten the second page and publish the app on Google Play");
    await panel.press("Send to the team");
    expect(panel.sent).toHaveLength(1);
    expect(panel.view().getByRole("group", { name: "Confirm" }).textContent).toContain("publish the app on Google Play");
    await panel.press("Yes, do it");
    expect(panel.sent[1]).toMatchObject({ kind: "changes", feedback: "Shorten the second page and publish the app on Google Play" });
  });

  it.each([
    ["Don't publish on iOS publish on Google Play", 0],
    ["لا تنشر على iOS انشر على Google Play", 0],
    ["Don't publish it yet, the second page needs a shorter text", 1],
  ])("an order behind a no is asked about as well: “%s”", async (words, sent) => {
    const panel = await openPanel({}, { titles: ["A page", "x"] });
    await panel.press("Ask for changes");
    panel.type(panel.words(), words);
    await panel.press("Send to the team");
    expect(panel.sent).toHaveLength(sent);
  });

  it.each([
    ["attached nothing", { proof: "" }, "The team attached nothing that proves this work."],
    ["did not pass its check", { proof: "HOLD: the second game has no questions yet." }, "Something in this work is still missing or did not pass its check."],
  ])("work that %s is not offered as ready, and approved only with a word of his", async (_, seed, why) => {
    const panel = await openPanel({}, seed);
    expect(panel.foot().getAllByRole("status").some((line) => line.textContent === why)).toBe(true);
    expect(panel.offers("Approve the work")!.className).not.toContain("cc-answer-main");
    expect(panel.offers("Ask for changes")!.className).toContain("cc-answer-main");

    await panel.press("Approve the work");
    expect(panel.sent).toEqual([]);
    expect(panel.words()?.labels?.[0]?.textContent).toContain(why);
    expect(panel.offers("Approve it anyway")!.disabled).toBe(true);
    panel.type(panel.words(), "I looked at it myself");
    await panel.press("Approve it anyway");
    expect(panel.sent).toEqual([{ kind: "approve", id: panel.map, note: "I looked at it myself" }]);
  });

  it("asks for his word when only the server knows that the proof is missing", async () => {
    const panel = await openPanel({
      holdOwnerAction: (({ note }: { note?: string }) => ({ outcome: note ? "held" : "no_proof", snapshot: panel.db.getSnapshot() })) as Handler,
    });
    await panel.press("Approve the work");
    expect(panel.foot().getByRole("textbox", { name: /The team attached nothing that proves this work\. Write a word/ })).toBeTruthy();
    expect(panel.offers("Undo")).toBeNull();

    // The proof arrives: he looks at it, and nothing is missing any more.
    await panel.news();
    await panel.press("Show me what is new");
    expect(panel.words()?.labels?.[0]?.textContent).toBe("Your word with the approval");
  });

  it("shows a result that has changed once more before he approves it", async () => {
    const panel = await openPanel();
    await panel.news();
    expect(panel.offers("Approve the work")).toBeNull();
    expect(panel.foot().getByText(/The work has changed since you opened it/)).toBeTruthy();

    await panel.press("Show me what is new");
    expect(panel.sent).toEqual([]);
    await panel.press("Approve the work");
    expect(panel.sent).toEqual([{ kind: "approve", id: panel.map }]);
  });

  it("starts with what changed in plain words, and folds the rest away", async () => {
    const panel = await openPanel({}, {
      proof: "Merged branch map-tabs, 14/14 tests pass. The map has three tabs now, and it opens where he left it. Commit 1a2b3c4d.",
    });
    const page = panel.view().container;
    expect(page.querySelector(".cc-hero-goal-text")!.textContent).toBe("The map has three tabs now, and it opens where he left it.");
    expect(page.textContent).not.toMatch(/branch|14\/14|1a2b3c4d/);
    await panel.press("Technical details");
    await panel.press("Everything written about this work (1)");
    expect(page.textContent).toContain("14/14 tests pass");
  });

  it("never loses the keyboard, and Escape goes back one step", async () => {
    const panel = await openPanel({}, { titles: ["Publish the app on Google Play", "x"] });
    const foot = panel.view().getByRole("region", { name: "Your decision on this work" });
    const pressHere = async (name: string) => {
      panel.offers(name)!.focus();
      await panel.press(name);
      expect(foot.contains(document.activeElement), name).toBe(true);
    };
    await pressHere("Approve the work");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(panel.offers("Yes, do it")).toBeNull();
    await pressHere("Ask for changes");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(panel.words()).toBeNull();
    await pressHere("Approve the work");
    await pressHere("Yes, do it");
    await pressHere("Undo");
  });

  it("a second tap at once is not meant for the button that has just come under his finger", async () => {
    vi.useFakeTimers({ toFake: ["performance"] });
    try {
      const panel = await openPanel();
      const tap = async (name: string) => {
        fireEvent.click(panel.offers(name)!, { detail: 1 });
        await settle();
      };
      await tap("Approve the work");
      await tap("Undo");
      expect(panel.db.getSnapshot().heldActions).toHaveLength(1);
      vi.advanceTimersByTime(SETTLE_MS);
      await tap("Undo");
      expect(panel.db.getSnapshot().heldActions).toEqual([]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("The evidence pictures", () => {
  // Agents choose the ids themselves, and often use the same one again.
  const picture = (label: string): EvidenceAttachment => ({
    id: "shot",
    kind: "image",
    label,
    path: `C:\\proj\\${label}.png`,
    url: null,
    mimeType: "image/png",
    sizeBytes: 1000,
    caption: "",
  });

  function openPictures(...labels: string[]) {
    let round = 0;
    const propsOf = (names: string[]): ComponentProps<typeof ApprovalEvidenceView> => {
      round += 1;
      return {
        task: { id: "task_map", projectId: "proj_atlas", criticVerdict: "none", criticSummary: "", targetOutcome: "" },
        evidence: [
          {
            id: `ev_${round}`,
            taskId: "task_map",
            subtaskId: null,
            authorSeatId: null,
            kind: "report",
            summary: "Finished.",
            details: "",
            attachments: names.map(picture),
            highlights: [],
            caveats: [],
            createdAt: round,
          },
        ],
        mode: "drawer",
        locale: "en",
      };
    };
    const waiting: Array<(answer: { package: ApprovalPackage }) => void> = [];
    const { view, update } = mount(ApprovalEvidenceView, propsOf(labels), {
      getTaskApprovalPackage: () => new Promise((resolve) => waiting.push(resolve)),
    });
    return {
      view,
      open: () => view.queryByRole("dialog")?.querySelector("h3")?.textContent ?? null,
      /** The board has new evidence; the whole package is still on its way. */
      news: (...names: string[]) => update(propsOf(names)),
      /** The whole package is here. */
      arrive: async (...names: string[]) => {
        const attachments = names.map(picture);
        await act(async () =>
          waiting.pop()!({
            package: {
              taskId: "task_map",
              projectId: "proj_atlas",
              summary: "Finished.",
              criticVerdict: "none",
              criticSummary: "",
              highlights: [],
              caveats: [],
              attachments,
              subtaskCounts: { done: 0, total: 0 },
              evidenceCount: 1,
            },
          }),
        );
        await settle();
      },
    };
  }

  it("keeps the picture he looks at open while more evidence arrives", async () => {
    const { view, open, news, arrive } = openPictures("Map");
    fireEvent.click(view.getByRole("button", { name: "Open Map" }));
    expect(open()).toBe("Map");

    await arrive("List", "Map");
    expect(open()).toBe("Map");
    expect(view.getByText("2/2")).toBeTruthy();

    await news("Search");
    expect(open()).toBe("Map");
    await arrive("Search", "List", "Map");
    expect(open()).toBe("Map");

    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(open()).toBe("Search");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(open()).toBe("List");

    // Once it is no longer evidence it closes, and does not come back by itself.
    await news("Map");
    await arrive("Map");
    expect(open()).toBeNull();
    await news("List");
    await arrive("List", "Map");
    expect(open()).toBeNull();
  });

  it("keeps the two compared pictures when a new one is put in front", async () => {
    const { view, news, arrive } = openPictures("Map before", "Map after");
    await arrive("Map before", "Map after");
    fireEvent.click(view.getByRole("button", { name: "Open Map before" }));
    fireEvent.click(within(view.getByRole("dialog")).getByRole("button", { name: "Compare before and after" }));
    const compared = () =>
      ["before", "after"].map((side) => document.querySelector(`.cc-diff-img-${side}`)?.getAttribute("alt"));
    expect(compared()).toEqual(["Map before", "Map after"]);

    await news("List");
    await arrive("List", "Map before", "Map after");
    expect(compared()).toEqual(["Map before", "Map after"]);
  });

  it("marks only the file that cannot be shown", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 404 })));
    const { view, arrive } = openPictures("Map", "List");
    await arrive("Map", "List");
    expect(view.queryByAltText("List")).toBeNull();
    fireEvent.click(view.getByRole("button", { name: "All pictures (2)" }));
    fireEvent.error(view.getByAltText("Map"));
    await settle();
    expect(view.getAllByText("Image unavailable")).toHaveLength(1);
    expect(view.queryByAltText("Map")).toBeNull();
    expect(view.getByAltText("List")).toBeTruthy();
  });
});
