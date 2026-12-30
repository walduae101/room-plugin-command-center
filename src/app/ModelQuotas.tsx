import { useId, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { ownerTime, type BoardLocale, type BoardSnapshot, type ProviderAccountQuota, type ProviderHealthEntry, type SmartHarnessPolicy } from "../shared/ui-model";
import { boardAction } from "./board-action";
import { ChoiceRows, SwitchRow, useDraft, westernDigits } from "./Choice";
import { creditsText, type useModelSettings } from "./model-settings";
import { Setting, useSavedSetting } from "./saved-setting";
import { useBoardUi } from "./store";
import { countOf, isolated, ThinBar } from "./ui";
import { arabic } from "../shared/arabic";

/** The providers with whom one can change the account from here. */
const WITH_ACCOUNTS = ["codex", "claude-code", "acp-antigravity", "acp-cursor"] as const;
type WithAccounts = (typeof WITH_ACCOUNTS)[number];
const hasAccounts = (id: string): id is WithAccounts => (WITH_ACCOUNTS as readonly string[]).includes(id);

/** What is left for the models of Google and for those of the others, which have a quota of their own there. */
function antigravityParts({ providerId, windows = [] }: ProviderHealthEntry) {
  if (providerId !== "acp-antigravity") return null;
  const others = windows.find((w) => /\b3p\b|claude|opus|sonnet/i.test(w.label));
  const google = windows.find((w) => /weekly/i.test(w.label) && !/\b3p\b|claude|opus|sonnet/i.test(w.label));
  return google && others ? { google: Math.round(google.remainingPct), others: Math.round(others.remainingPct) } : null;
}

function leftText({ remainingPct, hoursLeft }: Pick<ProviderHealthEntry, "remainingPct" | "hoursLeft">, ar: boolean): string {
  const left = remainingPct == null ? null : ar ? arabic`بقي ${Math.round(remainingPct)}%` : `${Math.round(remainingPct)}% left`;
  if (!hoursLeft || hoursLeft <= 0) return left ?? (ar ? arabic`بلا حد معروف` : "No known limit");
  const until =
    hoursLeft < 48
      ? countOf(Math.max(1, Math.round(hoursLeft)), ar, { one: arabic`ساعة`, two: arabic`ساعتين`, few: arabic`ساعات`, many: arabic`ساعة`, en: ["hour", "hours"] })
      : countOf(Math.round(hoursLeft / 24), ar, { one: arabic`يوم`, two: arabic`يومين`, few: arabic`أيام`, many: arabic`يوماً`, hundred: arabic`يوم`, en: ["day", "days"] });
  return [left, ar ? arabic`يتجدد خلال ${until}` : `renews in ${until}`].filter(Boolean).join(ar ? arabic`، ` : ", ");
}

/** Only those he has turned on in Cloudroom, in the order he gave them there. */
function providersInUse({ providerHealth, unifiedModelController: now }: BoardSnapshot): ProviderHealthEntry[] {
  const active = now?.cloudroomConfigSynced ? now.activeCloudroomProviderIds : [];
  const place = (p: ProviderHealthEntry) => (active.includes(p.providerId) ? active.indexOf(p.providerId) : active.length + (p.pickerOrder ?? 999));
  return providerHealth
    .filter((p) => p.ready !== false && (active.length > 0 ? active.includes(p.providerId) : p.enabledInCloudroom !== false))
    .sort((a, b) => place(a) - place(b));
}

/** What is left with the first of them, in one line. */
export function quotasNow(board: BoardSnapshot, ar: boolean): string {
  const left = providersInUse(board).flatMap((p) => (p.remainingPct == null ? [] : [{ name: isolated(p.displayName || p.providerId), pct: isolated(`${Math.round(p.remainingPct)}%`) }]));
  const [first, ...rest] = left.slice(0, 3);
  if (!first) return ar ? arabic`لا نعرف الآن كم بقي` : "How much is left is not known right now";
  return ar
    ? [arabic`بقي من ${first.name} ${first.pct}`, ...rest.map((p) => arabic`ومن ${p.name} ${p.pct}`)].join(arabic`، `)
    : [`${first.pct} left of ${first.name}`, ...rest.map((p) => `${p.pct} of ${p.name}`)].join(", ");
}

const PACE = {
  redeem_surplus: { ar: arabic`يُستعمل الآن أكثر، قبل أن يضيع الباقي.`, en: "Used more right now, before the rest expires." },
  conserve: { ar: arabic`يُستعمل أقل، ليكفي حتى التجديد.`, en: "Used less, so that it lasts until it renews." },
  blocked: { ar: arabic`لا يعمل الآن.`, en: "Not working right now." },
} as const;

/** What is left with each provider and account until when, and how the team divides its work over them. */
export function ModelQuotas({
  policy,
  change,
  locale,
}: {
  policy: SmartHarnessPolicy;
  change: ReturnType<typeof useModelSettings>["change"];
  locale: BoardLocale;
}) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { snapshot } = useBoardUi();
  const askedAt = snapshot.providerTelemetryUpdatedAt;
  const providers = providersInUse(snapshot);
  const act = boardAction(ar);
  const [asking, setAsking] = useState(false);

  const askAgain = async () => {
    setAsking(true);
    await act(() => rpc.call("refreshProviderTelemetry", { force: true }), {
      failed: { ar: arabic`تعذّرت قراءة الحصص الآن. حاول مرة أخرى.`, en: "The quotas could not be read right now. Try again." },
    });
    setAsking(false);
  };

  return (
    <>
      {providers.length > 0 ? (
        <ul className="cc-home-list cc-quotas">
          {providers.map((p) => (
            <Quota key={p.providerId} provider={p} locale={locale} />
          ))}
        </ul>
      ) : (
        <p className="cc-owner-card-note">{ar ? arabic`لم تُقرأ الحصص بعد.` : "The quotas have not been read yet."}</p>
      )}
      <div className="cc-quiet-line cc-quota-read">
        <span className="cc-owner-card-note">
          {askedAt ? `${ar ? arabic`آخر قراءة:` : "Last read:"} ${ownerTime(askedAt, Date.now(), locale)}` : null}
        </span>
        <button type="button" className="cc-quiet-btn" disabled={asking} onClick={() => void askAgain()}>
          {asking ? (ar ? arabic`تُقرأ الآن` : "Reading") : ar ? arabic`اقرأ الحصص من جديد` : "Read the quotas again"}
        </button>
      </div>
      <Setting at="divide">
        <SwitchRow
          title={ar ? arabic`يوزّع الفريق العمل حسب ما بقي` : "Your team divides the work by what is left"}
          note={ar ? arabic`يختار النموذج والجهد حتى تكفي حصصك.` : "It picks model and effort so that your quotas last."}
          on={policy.enabled}
          save={(enabled) => change("divide", () => ({ enabled }))}
        />
      </Setting>
      {policy.enabled ? (
        <>
          <Setting at="accounts">
            <SwitchRow
              title={ar ? arabic`حساب آخر عندما تنفد حصة` : "Another account when a quota runs out"}
              note={ar ? arabic`ينتقل وحده بين حساباتك عند المزوّد نفسه.` : "Changes between your accounts with the same provider by itself."}
              on={policy.autoSwitchAccounts}
              save={(autoSwitchAccounts) => change("accounts", () => ({ autoSwitchAccounts }))}
            />
          </Setting>
          <Setting at="stronger">
            <SwitchRow
              title={ar ? arabic`نموذج أقوى عند التعثّر` : "A stronger model when work gets stuck"}
              note={ar ? arabic`بعد محاولة لم تنجح في الفحص أو المراجعة.` : "After an attempt that failed a check or a review."}
              on={policy.autoUpgradeOnStruggle}
              save={(autoUpgradeOnStruggle) => change("stronger", () => ({ autoUpgradeOnStruggle }))}
            />
          </Setting>
          <Setting at="expiring">
            <SwitchRow
              title={ar ? arabic`استعمل ما سيضيع عند التجديد` : "Use what would expire"}
              note={ar ? arabic`يعمل الفريق بجهد أعلى حين تبقى حصة كبيرة قبل تجديدها.` : "Your team works harder while much is left shortly before a quota renews."}
              on={policy.autoRedeemSurplus}
              save={(autoRedeemSurplus) => change("expiring", () => ({ autoRedeemSurplus }))}
            />
          </Setting>
          {policy.autoRedeemSurplus ? (
            <Setting at="expiring from">
              <NumberRow
                title={ar ? arabic`يبدأ قبل التجديد بساعات` : "Starts this many hours before"}
                value={policy.redeemHoursThreshold}
                min={4}
                max={168}
                ar={ar}
                save={(redeemHoursThreshold) => change("expiring from", () => ({ redeemHoursThreshold }))}
              />
              <NumberRow
                title={ar ? arabic`إذا بقي من الحصة على الأقل (%)` : "If at least this much is left (%)"}
                value={policy.redeemMinRemainingPct}
                min={10}
                max={90}
                ar={ar}
                save={(redeemMinRemainingPct) => change("expiring from", () => ({ redeemMinRemainingPct }))}
              />
            </Setting>
          ) : null}
        </>
      ) : null}
    </>
  );
}

function Quota({ provider: p, locale }: { provider: ProviderHealthEntry; locale: BoardLocale }) {
  const ar = locale === "ar";
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const name = p.displayName || p.providerId;
  const parts = antigravityParts(p);
  const pace = p.pacingRegime && p.pacingRegime in PACE ? PACE[p.pacingRegime as keyof typeof PACE][locale] : null;
  const accounts = p.accounts ?? [];
  const inUse = accounts.find((a) => a.inUse)?.id ?? "";
  const at = `account of ${p.providerId}`;

  const useAccount = (providerId: WithAccounts, accountId: string) =>
    save(
      at,
      (press) => rpc.call("switchProviderAccount", { providerId, accountId, press }),
      (_, press) => rpc.call("switchProviderAccount", { providerId, accountId: inUse, press }),
    );
  const titleOf = (a: ProviderAccountQuota, i: number) => {
    const title = a.plan ? `${a.label} (${a.plan})` : a.label;
    // Cloudroom hides a part of the address, so two of them can look the same.
    const looksLikeAnother = accounts.some((b) => b !== a && b.label === a.label);
    return looksLikeAnother ? `${ar ? arabic`الحساب` : "Account"} ${i + 1}: ${isolated(title)}` : title;
  };
  const noteOf = (a: ProviderAccountQuota) => (a.usable ? leftText(a, ar) : ar ? arabic`يحتاج تسجيل دخولك في Cloudroom` : "Needs your sign-in in Cloudroom");

  return (
    <li className="cc-quota">
      <span className="cc-quota-head">
        <bdi className="cc-answer-title">{name}</bdi>
        <span className="cc-answer-note">{leftText(p, ar)}</span>
      </span>
      {p.remainingPct == null ? null : <ThinBar pct={p.remainingPct} label={ar ? arabic`ما بقي عند ${name}` : `What is left with ${name}`} />}
      {parts ? (
        <span className="cc-answer-note">
          {ar ? arabic`نماذج Google: بقي ${parts.google}%. النماذج الأخرى: بقي ${parts.others}%.` : `Google's models: ${parts.google}% left. The others: ${parts.others}% left.`}
        </span>
      ) : null}
      {p.creditsLimit && p.creditsRemaining != null ? (
        <span className="cc-answer-note">
          {ar ? arabic`الرصيد: ` : "Credits: "}
          {creditsText(p, ar)}
        </span>
      ) : null}
      {pace ? <span className="cc-answer-note">{pace}</span> : null}
      {accounts.length > 1 && hasAccounts(p.providerId) ? (
        <Setting at={at}>
          <ChoiceRows
            label={ar ? arabic`الحساب عند ${name}` : `Account with ${name}`}
            value={inUse}
            options={accounts.map((a, i) => ({
              value: a.id,
              title: titleOf(a, i),
              note: noteOf(a),
              disabled: !a.usable,
            }))}
            save={(accountId) => useAccount(p.providerId as WithAccounts, accountId)}
          />
        </Setting>
      ) : null}
    </li>
  );
}

/** Saved when he leaves the field or presses Enter. A number that does not fit stays there, with the ones that do. */
function NumberRow({
  title,
  value,
  min,
  max,
  ar,
  save,
}: {
  title: string;
  value: number;
  min: number;
  max: number;
  ar: boolean;
  save: (next: number) => Promise<unknown>;
}) {
  const [refused, setRefused] = useState(false);
  const reason = useId();
  const { draft, onType, ...leaving } = useDraft((typed) => {
    const next = typed.trim() ? Math.round(Number(typed)) : value;
    const fits = next === value || (next >= min && next <= max);
    setRefused(!fits);
    if (!fits) return false;
    if (next !== value) void save(next);
  });
  return (
    <>
      <label className="cc-setting-row">
        <span className="cc-answer-text">
          <span className="cc-answer-title">{title}</span>
        </span>
        <input
          className="cc-field cc-number-field"
          type="text"
          inputMode="numeric"
          dir="ltr"
          aria-invalid={refused}
          aria-describedby={refused ? reason : undefined}
          value={draft ?? value}
          onFocus={(e) => e.target.select()}
          onChange={(e) => {
            setRefused(false);
            onType(westernDigits(e.target.value));
          }}
          {...leaving}
        />
      </label>
      {refused ? (
        <p id={reason} className="cc-setting-failed" role="alert">
          {ar ? arabic`اكتب رقماً من ${min} إلى ${max}.` : `Write a number from ${min} to ${max}.`}
        </p>
      ) : null}
    </>
  );
}
