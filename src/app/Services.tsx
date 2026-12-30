import { useEffect, useRef, useState, type ReactNode } from "react";
import { UrlLink, useRoomNavigate, useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { lacksSignIn } from "../shared/sign-in";
import { typedTextDir, type BoardLocale, type CapabilityInventory, type ProjectProfile } from "../shared/ui-model";
import { webAddress } from "../shared/web-address";
import { LimitNote } from "./LimitNote";
import type { OwnerText } from "./owner-errors";
import { hasWord, searchable, searchWords } from "./search-words";
import { placeName, type SettingsPlace } from "./settings-places";
import { useBoardUi } from "./store";
import { countOf, Fold, isolated, useKept } from "./ui";
import { arabic } from "../shared/arabic";

type Service = CapabilityInventory["connectors"][number];
/** Where he has pressed: at the ones that need him, among those he searched, or at the form for his own. */
type Where = "list" | "search" | "own";

/** While he signs in on another page, the service is asked so often whether it works. */
const ASK_AGAIN_MS = 5_000;
const IN_CLOUDROOM = "/settings/connectors";
/** More than this he finds with one more letter. */
const MOST_FOUND = 8;
/** The names that Cloudroom takes for a service of his own. */
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const SAYS = {
  notOpened: {
    ar: arabic`لم تُفتح صفحة الدخول من هنا. تصل إليها من إعدادات Cloudroom.`,
    en: "The sign-in page did not open from here. You get to it from the settings of Cloudroom.",
  },
  opened: { ar: arabic`أكمل تسجيل الدخول في الصفحة التي فُتحت. نتحقق منه هنا وحدنا.`, en: "Finish the sign-in on the page that has opened. We check it here by ourselves." },
  works: { ar: arabic`تعمل الآن.`, en: "It works now." },
  stillBroken: { ar: arabic`ما زالت لا تعمل.`, en: "It still does not work." },
  notAdded: { ar: arabic`لم تُضف الخدمة. حاول بعد قليل.`, en: "The service was not added. Try again in a moment." },
  badName: { ar: arabic`اكتب الاسم بحروف إنجليزية وأرقام، بلا مسافات.`, en: "Write the name in English letters and digits, without spaces." },
  badAddress: { ar: arabic`هذا العنوان لا يصلح. ألصق عنواناً كاملاً يبدأ بـ https://`, en: "This address does not work. Paste a whole address that begins with https://" },
  stillInUse: { ar: arabic`لم يتوقف التحكم. حاول من جديد.`, en: "The control did not stop. Try again." },
} satisfies Record<string, OwnerText>;

/** The services his team works with: first the ones that need him, the working ones behind one line. */
export function Services({
  projects,
  locale,
  at,
  onRead,
}: {
  projects: readonly ProjectProfile[];
  locale: BoardLocale;
  at?: SettingsPlace;
  /** They are on the page, or it is certain that they are not. */
  onRead: () => void;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const navigate = useRoomNavigate();
  const { snapshot } = useBoardUi();
  const [read, setRead] = useState<CapabilityInventory | null>(null);
  const [unread, setUnread] = useState(false);
  /** What came out of his last press. It stands where he pressed, so that he sees it. */
  const [said, setSaid] = useState<{ where: Where; name: string; text: OwnerText; toCloudroom?: boolean } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  /** He is on their sign-in page. */
  const [signingIn, setSigningIn] = useState<readonly string[]>([]);
  const asking = useRef(false);

  const onBoard = snapshot.capabilities ?? null;
  const now = read && (!onBoard || read.refreshedAt >= onBoard.refreshedAt) ? read : onBoard;

  const look = async (force: boolean) => {
    if (asking.current) return;
    asking.current = true;
    const answer = await rpc.call("getCapabilitiesAndPolicies", { force }).catch(() => null);
    asking.current = false;
    if (answer) setRead(answer.capabilities);
    setUnread(!answer);
  };
  useEffect(() => void look(false), []);

  const waiting = signingIn.filter((name) => now?.connectors.every((s) => s.name !== name || s.status !== "connected"));
  const isWaiting = waiting.length > 0;
  useEffect(() => {
    if (!isWaiting) return;
    const ask = () => {
      if (document.visibilityState === "visible") void look(true);
    };
    window.addEventListener("focus", ask);
    const timer = setInterval(ask, ASK_AGAIN_MS);
    return () => {
      window.removeEventListener("focus", ask);
      clearInterval(timer);
    };
  }, [isWaiting]);

  // Cloudroom always offers some. Without any it has not answered.
  const known = now && now.connectors.length + now.connectorCatalog.length > 0 ? now : null;
  const isRead = known !== null || read !== null || unread;
  useEffect(() => {
    if (isRead) onRead();
  }, [isRead]);

  if (!known) {
    return (
      <div className="cc-quiet-line" data-setting={!isRead ? undefined : at === "new service" ? at : "services"}>
        <p className="cc-owner-card-note" role="status">
          {isRead ? (ar ? arabic`تعذّرت قراءة الخدمات الآن.` : "The services could not be read right now.") : ar ? arabic`نقرأ الخدمات…` : "Reading the services…"}
        </p>
        {isRead ? (
          <button type="button" className="cc-quiet-btn" onClick={() => void look(true)}>
            {ar ? arabic`حاول من جديد` : "Try again"}
          </button>
        ) : null}
      </div>
    );
  }

  const label = (name: string) => known.connectorCatalog.find((entry) => entry.slug === name)?.label ?? name;
  const sorted = [...known.connectors].sort((a, b) => label(a.name).localeCompare(label(b.name)));
  const works = sorted.filter((s) => s.status === "connected");
  const needsHim = sorted.filter((s) => s.status !== "connected" && lacksSignIn(s));
  const broken = sorted.filter((s) => s.status !== "connected" && !lacksSignIn(s));

  /** Also adds the service when Cloudroom does not have it yet. */
  const connect = async (where: Where, name: string, url?: string): Promise<boolean> => {
    setBusy(name);
    setSaid(null);
    const answer = await rpc.call("connectMcpConnector", { slugOrName: name, ...(url ? { url } : {}) }).catch(() => null);
    setBusy(null);
    if (answer?.capabilities) setRead(answer.capabilities);
    if (!answer?.ok) {
      setSaid({ where, name, text: SAYS.notAdded });
      return false;
    }
    const service = answer.capabilities?.connectors.find((s) => s.name === name);
    if (service?.status === "connected") setSaid({ where, name, text: SAYS.works });
    else if (answer.authUrl && webAddress(answer.authUrl, { thisComputer: true }) !== null && navigate.openUrl(answer.authUrl)) {
      setSaid({ where, name, text: SAYS.opened });
      setSigningIn((all) => [...all.filter((other) => other !== name), name]);
    } else setSaid({ where, name, text: SAYS.notOpened, toCloudroom: true });
    return true;
  };
  const tryAgain = async (where: Where, name: string) => {
    setBusy(name);
    setSaid(null);
    const answer = await rpc.call("refreshMcpConnector", { name }).catch(() => null);
    setBusy(null);
    if (answer?.capabilities) setRead(answer.capabilities);
    const isFine = answer?.capabilities?.connectors.some((s) => s.name === name && s.status === "connected");
    setSaid({ where, name, text: isFine ? SAYS.works : SAYS.stillBroken, toCloudroom: !isFine });
  };

  /** One that he has, with what it needs from him. */
  const row = (where: Where) => (s: Service) => {
    const fine = s.status === "connected";
    const signIn = !fine && lacksSignIn(s);
    return (
      <ServiceRow
        key={s.name}
        name={label(s.name)}
        note={
          fine
            ? ar ? arabic`متصلة وتعمل` : "Connected and working"
            : signIn
              ? ar ? arabic`تحتاج تسجيل دخولك` : "Needs your sign-in"
              : ar ? arabic`لا تعمل الآن` : "Does not work right now"
        }
        act={fine ? undefined : signIn ? (ar ? arabic`سجّل الدخول` : "Sign in") : ar ? arabic`حاول من جديد` : "Try again"}
        main={signIn}
        busy={busy === s.name}
        locale={locale}
        onAct={() => void (signIn ? connect(where, s.name) : tryAgain(where, s.name))}
      />
    );
  };

  const isFine = works.some((s) => s.name === said?.name);
  const news = (where: Where) =>
    said?.where === where ? (
      <>
        <p className="cc-owner-card-note" role="status">
          {isolated(label(said.name))}: {isFine ? SAYS.works[locale] : said.text[locale]}
        </p>
        {said.toCloudroom && !isFine ? (
          <UrlLink href={IN_CLOUDROOM} className="cc-answer-btn cc-link-btn">
            {ar ? arabic`افتح إعدادات Cloudroom` : "Open the settings of Cloudroom"}
          </UrlLink>
        ) : null}
      </>
    ) : null;

  return (
    <>
      <HandsOnComputer threadIds={known.computerUseActiveThreadIds} projects={projects} locale={locale} onDone={() => look(true)} />
      {needsHim.length + broken.length > 0 ? (
        <ul className="cc-home-list" data-setting="services">
          {[...needsHim, ...broken].map(row("list"))}
        </ul>
      ) : null}
      {news("list")}
      <Fold
        at={needsHim.length + broken.length > 0 ? undefined : "services"}
        startOpen={at === "services" || at === "new service"}
        label={ar ? arabic`خدماتك` : "Your services"}
        now={ar ? arabic`تعمل: ${works.length}` : `Working: ${works.length}`}
      >
        {works.length > 0 ? (
          <ul className="cc-names">
            {works.map((s) => (
              <li key={s.name}>
                <bdi>{label(s.name)}</bdi>
              </li>
            ))}
          </ul>
        ) : null}
        <div className="cc-setting" data-setting="new service">
          <h3>{placeName("new service", ar)}</h3>
          <NewService known={known} his={sorted} row={row("search")} news={news} busy={busy} locale={locale} onConnect={connect} />
        </div>
      </Fold>
    </>
  );
}

/** Without `act` there is nothing to do for him. */
function ServiceRow({ name, note, act, main = false, busy, locale, onAct }: { name: string; note: string; act: string | undefined; main?: boolean; busy: boolean; locale: BoardLocale; onAct: () => void }) {
  return (
    <li className="cc-service">
      <span className="cc-answer-text">
        <bdi className="cc-answer-title">{name}</bdi>
        <span className="cc-answer-note">{note}</span>
      </span>
      {act ? (
        <button type="button" className={main ? "cc-answer-btn cc-answer-main" : "cc-answer-btn"} aria-label={`${act}: ${name}`} disabled={busy} onClick={onAct}>
          {busy ? (locale === "ar" ? arabic`لحظة…` : "One moment…") : act}
        </button>
      ) : null}
    </li>
  );
}

/** Finds a service by its name, also one that he has. One that nobody knows is added by its address. */
function NewService({
  known,
  his,
  row,
  news,
  busy,
  locale,
  onConnect,
}: {
  known: CapabilityInventory;
  his: readonly Service[];
  row: (s: Service) => ReactNode;
  news: (where: Where) => ReactNode;
  busy: string | null;
  locale: BoardLocale;
  onConnect: (where: Where, name: string, url?: string) => Promise<boolean>;
}) {
  const ar = locale === "ar";
  const [query, setQuery] = useState("");
  const [name, setName] = useKept("the service he adds: name", "");
  const [address, setAddress] = useKept("the service he adds: address", "");
  const [wrong, setWrong] = useState<OwnerText | null>(null);
  const words = searchWords(query);
  const isAsked = (slug: string, entry = known.connectorCatalog.find((other) => other.slug === slug)) =>
    words.length > 0 && words.every((word) => hasWord(searchable(`${slug} ${entry?.description ?? ""}`, entry?.label ?? slug), word));
  const there = his.filter((s) => isAsked(s.name));
  const found = known.connectorCatalog.filter((entry) => his.every((s) => s.name !== entry.slug) && isAsked(entry.slug, entry));

  const addOwn = async () => {
    const asked = name.trim();
    const problem = !NAME.test(asked) ? SAYS.badName : webAddress(address, { thisComputer: true }) === null ? SAYS.badAddress : null;
    setWrong(problem);
    if (problem || !(await onConnect("own", asked, address.trim()))) return;
    setName(() => "");
    setAddress(() => "");
  };

  return (
    <>
      <input
        type="search"
        className="cc-field"
        dir={typedTextDir(query, locale)}
        value={query}
        autoComplete="off"
        aria-label={ar ? arabic`ابحث عن خدمة` : "Search for a service"}
        placeholder={ar ? arabic`مثل GitHub` : "Like GitHub"}
        onChange={(e) => setQuery(e.target.value)}
      />
      {there.length + found.length > 0 ? (
        <ul className="cc-home-list">
          {there.slice(0, MOST_FOUND).map(row)}
          {found.slice(0, MOST_FOUND).map((entry) => (
            <ServiceRow key={entry.slug} name={entry.label} note="" act={ar ? arabic`أضفها` : "Add"} busy={busy === entry.slug} locale={locale} onAct={() => void onConnect("search", entry.slug)} />
          ))}
        </ul>
      ) : null}
      <p className="cc-owner-card-note" role="status">
        {words.length === 0
          ? null
          : there.length + found.length === 0
            ? ar ? arabic`لا خدمة بهذا الاسم.` : "No service has this name."
            : found.length > MOST_FOUND
              ? ar ? arabic`وجدنا ${found.length}. اكتب حرفاً آخر لتقل.` : `Found ${found.length}. One more letter makes them fewer.`
              : null}
      </p>
      {news("search")}
      <Fold label={ar ? arabic`خدمة بعنوان من عندك` : "A service with an address of your own"}>
        <form
          className="cc-setting"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            void addOwn();
          }}
        >
          <label className="cc-setting">
            <span className="cc-answer-title">{ar ? arabic`اسمها` : "Its name"}</span>
            <input className="cc-field" dir="ltr" maxLength={64} value={name} autoComplete="off" onChange={(e) => setName(() => e.target.value)} />
          </label>
          <LimitNote value={name} max={64} ar={ar} />
          <label className="cc-setting">
            <span className="cc-answer-title">{ar ? arabic`عنوانها` : "Its address"}</span>
            <input type="url" className="cc-field" dir="ltr" maxLength={600} placeholder="https://" value={address} autoComplete="off" onChange={(e) => setAddress(() => e.target.value)} />
          </label>
          <LimitNote value={address} max={600} ar={ar} />
          {wrong ? (
            <p className="cc-setting-failed" role="alert">
              {wrong[locale]}
            </p>
          ) : (
            news("own")
          )}
          <button type="submit" className="cc-answer-btn" disabled={busy !== null}>
            {ar ? arabic`أضفها` : "Add"}
          </button>
        </form>
      </Fold>
    </>
  );
}

/** Only while an agent moves his mouse and types with his keyboard. */
function HandsOnComputer({ threadIds, projects, locale, onDone }: { threadIds: readonly string[]; projects: readonly ProjectProfile[]; locale: BoardLocale; onDone: () => Promise<void> }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { tasks } = useBoardUi().snapshot;
  const [failed, setFailed] = useState<OwnerText | null>(null);
  const [busy, setBusy] = useState(false);
  if (threadIds.length === 0) return null;

  const names = new Set(
    threadIds.flatMap((threadId) => {
      const projectId = tasks.find((task) => task.activeThreadId === threadId)?.projectId;
      return projects.find((p) => p.projectId === projectId || p.gmThreadId === threadId)?.name ?? [];
    }),
  );
  const from = [...names].map(isolated).join(ar ? arabic` و` : " and ");
  const stop = async () => {
    setBusy(true);
    setFailed(null);
    const answers = await Promise.all(threadIds.map((threadId) => rpc.call("revokeComputerUseGrant", { threadId }).catch(() => null)));
    await onDone();
    setBusy(false);
    if (answers.some((answer) => !answer?.ok)) setFailed(SAYS.stillInUse);
  };
  return (
    <div className="cc-setting">
      <div className="cc-setting-row">
        <span className="cc-answer-title cc-answer-text" role="status">
          {ar
            ? arabic`${threadIds.length === 1 ? arabic`يتحكم وكيل` : arabic`يتحكم ${countOf(threadIds.length, ar, { one: arabic`وكيل`, two: arabic`وكيلان`, few: arabic`وكلاء`, many: arabic`وكيلاً`, hundred: arabic`وكيل`, en: ["", ""] })}`}${from ? arabic` من ${from}` : ""} بجهازك الآن`
            : `${threadIds.length === 1 ? "An agent" : `${threadIds.length} agents`}${from ? ` of ${from}` : ""} ${threadIds.length === 1 ? "controls" : "control"} your computer now`}
        </span>
        <button type="button" className="cc-quiet-btn" disabled={busy} onClick={() => void stop()}>
          {ar ? arabic`أوقف التحكم` : "Stop the control"}
        </button>
      </div>
      {failed ? (
        <p className="cc-setting-failed" role="alert">
          {failed[locale]}
        </p>
      ) : null}
    </div>
  );
}
