// @vitest-environment jsdom
/** The card of a sign-in that only the owner can do: what stands still, and one button that leads to it. */
import Database from "better-sqlite3";
import { act, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { OwnerCards } from "../src/app/OwnerCards";
import { applySnapshot, resetUiStateForTest, useBoardUi } from "../src/app/store";
import { keptState } from "../src/app/ui";
import { ExecutiveCenterDb } from "../src/server/db";
import { ownerQueue } from "../src/shared/owner-queue";
import type { BoardLocale, SignInNeeded } from "../src/shared/ui-model";

type Handlers = Record<string, (input: never) => unknown>;
const ADDRESS = "https://auth.notion.example/authorize?state=1";

beforeEach(() => {
  for (const kind of ["error", "info", "success"] as const) vi.spyOn(toast, kind).mockImplementation(() => "");
});
afterEach(() => {
  cleanup();
  resetUiStateForTest();
  keptState.clear();
  vi.restoreAllMocks();
});

function openCard(signIn: Partial<SignInNeeded> & Pick<SignInNeeded, "kind">, { locale = "en" as BoardLocale, rpc = {} as Handlers } = {}) {
  const db = new ExecutiveCenterDb(new Database(":memory:"));
  db.syncProjects([{ id: "proj_nova", name: "Nova" }]);
  db.setLocale(locale);
  const task = db.createTask({ projectId: "proj_nova", title: locale === "ar" ? "جلب الملاحظات" : "Bring the notes", ownerKind: "agent" });
  db.createEscalation({ projectId: "proj_nova", taskId: task.id, obstacleSummary: "The notion connector is signed out" });
  const isService = signIn.kind === "service";
  db.setSignIns([
    {
      id: isService ? "service:id-notion" : "provider:codex",
      ref: isService ? "notion" : "codex",
      name: isService ? "Notion" : "Codex",
      since: Date.now(),
      stopsAll: false,
      taskIds: isService ? [task.id] : [],
      ...signIn,
    },
  ]);
  const answer = async () => ({ snapshot: db.getSnapshot() });
  const onOpenTask = vi.fn();
  function Host() {
    const { snapshot } = useBoardUi();
    const items = ownerQueue(snapshot).waiting;
    return <OwnerCards items={items} snapshot={snapshot} locale={snapshot.locale} onOpenTask={onOpenTask} onReply={vi.fn()} label="Needs you" />;
  }
  applySnapshot(db.getSnapshot(), { source: "rpc" });
  const view = renderSlot({ component: Host }, {}, {
    pluginId: "executive-center",
    rpc: {
      checkSignIns: answer,
      goOnWithoutSignIn: answer,
      remindMeLater: answer,
      connectMcpConnector: async () => ({ ok: true, authUrl: ADDRESS, message: "OAuth sign-in started.", ...(await answer()) }),
      ...rpc,
    } as never,
  });
  const frame = () => view.getByRole("region", { name: "Needs you" });
  const card = () => within(frame());
  return {
    db,
    task,
    view,
    onOpenTask,
    frame,
    isGone: () => view.queryByRole("region", { name: "Needs you" }) === null,
    text: () => frame().textContent ?? "",
    title: () => card().getByRole("heading", { level: 2 }).textContent,
    bright: () => [...frame().querySelectorAll<HTMLElement>(".cc-answer-main")],
    other: (name: RegExp) => {
      const fold = card().getByRole("button", { name: /^(?:Something else|شيء آخر)$/ });
      if (fold.getAttribute("aria-expanded") !== "true") fireEvent.click(fold);
      const later = /Remind|ذكّرني/.test(String(name)) && card().getByRole("button", { name: /^(?:Later|لاحقاً)$/ });
      if (later && later.getAttribute("aria-expanded") !== "true") fireEvent.click(later);
      return card().getByRole("button", { name });
    },
    calls: (method: string) => view.rpcCalls.filter((c) => c.method === method).map((c) => c.input),
  };
}
const press = async (element: Element) => {
  fireEvent.click(element);
  await act(async () => void (await new Promise((done) => setTimeout(done, 0))));
};

it.each([
  ["en", "Sign in to Codex", "The models of Codex stand still until you sign in. Your teams go on with your other models.", /^Remind me in 2 hours$/],
  ["ar", "سجّل الدخول إلى Codex", "نماذج Codex متوقفة حتى تسجّل الدخول. فرقك تكمل بنماذجك الأخرى.", /^ذكّرني بعد ساعتين$/],
] as const)("leads to the place in Cloudroom where he signs in to a provider (%s)", async (locale, title, why, remind) => {
  const home = openCard({ kind: "provider" }, { locale });
  const plain = (text: string | null) => (text ?? "").replace(/[\u2068\u2069]/g, "");
  expect(plain(home.title())).toBe(title);
  expect(plain(home.text())).toContain(why);
  const [link, ...others] = home.bright();
  expect(others).toEqual([]);
  expect(link!.getAttribute("href")).toBe("/settings/providers");
  expect(plain(link!.textContent)).toContain("Codex");
  await press(home.other(remind));
  expect(home.calls("remindMeLater")).toMatchObject([{ key: "sign_in_provider:codex" }]);
  // Nobody can go on without a provider, so to put it off is all there is.
  expect([...home.frame().querySelectorAll(".cc-other-ways > button")].map((b) => b.getAttribute("aria-expanded"))).toEqual(["true", null, null]);
});

it("says so when no model can work any more", () => {
  expect(openCard({ kind: "provider", stopsAll: true }).text()).toContain("No model of your list can work now");
});

it.each(["en", "ar"] as const)("opens the page where he signs in to a service (%s)", async (locale) => {
  let answered = (_: unknown) => {};
  const home = openCard(
    { kind: "service" },
    { locale, rpc: { connectMcpConnector: () => new Promise((resolve) => (answered = resolve)) } },
  );
  expect(home.text()).toContain(locale === "ar" ? "جلب الملاحظات" : "Bring the notes");
  const [button, ...others] = home.bright();
  expect(others).toEqual([]);
  await press(button!);
  // One press is enough, however long the page takes.
  expect((home.bright()[0] as HTMLButtonElement).disabled).toBe(true);
  await act(async () => answered({ ok: true, authUrl: ADDRESS, snapshot: home.db.getSnapshot() }));
  expect(home.calls("connectMcpConnector")).toEqual([{ slugOrName: "notion" }]);
  expect(home.view.navigateCalls).toEqual([{ method: "openUrl", url: ADDRESS }]);
});

it.each([
  ["there is no page for it", async () => ({ ok: false, authUrl: null, message: "Error: OAUTH_DISCOVERY_FAILED" })],
  ["the server does not answer", async () => Promise.reject(new Error("RPC_TIMEOUT"))],
])("leads to the settings when %s", async (_, connectMcpConnector) => {
  const home = openCard({ kind: "service" }, { rpc: { connectMcpConnector } });
  home.bright()[0]!.focus();
  await press(home.bright()[0]!);
  await waitFor(() => expect(home.bright().map((b) => b.getAttribute("href"))).toEqual(["/settings/connectors"]));
  expect(home.view.navigateCalls).toEqual([]);
  expect(home.text()).toContain("did not open from here");
  expect(home.text()).not.toMatch(/OAUTH|RPC|Error/);
  expect(home.frame().contains(document.activeElement)).toBe(true);
});

it("goes when he comes back signed in, and says nothing when nobody can tell", async () => {
  let fails = false;
  const home = openCard({ kind: "service" }, {
    rpc: {
      checkSignIns: async () => {
        if (fails) throw new Error("offline");
        return { snapshot: home.db.getSnapshot() };
      },
    },
  });
  await waitFor(() => expect(home.calls("checkSignIns")).toHaveLength(1));
  fails = true;
  fireEvent.focus(window);
  await waitFor(() => expect(home.calls("checkSignIns")).toHaveLength(2));
  expect(vi.mocked(toast.error)).not.toHaveBeenCalled();
  expect(home.isGone()).toBe(false);
  fails = false;
  home.db.setSignIns([]);
  fireEvent.focus(window);
  await waitFor(() => expect(home.isGone()).toBe(true));
});

it("lets the work go on without the service, and leads to the work", async () => {
  const home = openCard({ kind: "service" });
  await press(home.other(/^Open the details of the work$/));
  expect(home.onOpenTask).toHaveBeenCalledWith(home.task.id);
  await press(home.other(/^Go on without/));
  expect(home.calls("goOnWithoutSignIn")).toEqual([{ id: "service:id-notion" }]);
  expect(vi.mocked(toast.error)).not.toHaveBeenCalled();
});

it("says in his language that it did not work", async () => {
  const home = openCard({ kind: "service" }, { locale: "ar", rpc: { goOnWithoutSignIn: async () => Promise.reject(new Error("SQLITE_BUSY")) } });
  await press(home.other(/^أكملوا العمل من دون/));
  expect(vi.mocked(toast.error).mock.calls.map(([text]) => text)).toEqual(["تعذّر الحفظ. حاول مرة أخرى."]);
});
