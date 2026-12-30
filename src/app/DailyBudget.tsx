import { useId, useState } from "react";
import { useRpc } from "@cloudroom-dev/plugin-sdk/app";
import type { rpcContract } from "../../server";
import { DEFAULT_PROJECT_BUDGET_POLICY, type BoardLocale, type ProjectBudgetPolicy, type ProjectProfile } from "../shared/ui-model";
import { ChoiceRows, SelectField, SwitchRow, useDraft, westernDigits } from "./Choice";
import { LimitNote } from "./LimitNote";
import { Setting, useSavedSetting } from "./saved-setting";
import { useBoardUi } from "./store";
import { amount, UNIT } from "./UsageAndQuality";
import { arabic } from "../shared/arabic";

const NONE = "0";
const MILLION = 1_000_000;
/** What he may type, in millions. */
const LEAST = 0.1;
const MOST = 10_000;
const MOST_SIGNS = 20;
/** A day of work on one of his projects took about 12 million at the median. */
const LIMITS = [
  { value: NONE, ar: arabic`بلا حد`, en: "No limit" },
  { value: "5000000", ar: arabic`قليل`, en: "Little" },
  { value: "15000000", ar: arabic`متوسط`, en: "Medium" },
  { value: "50000000", ar: arabic`كبير`, en: "Much" },
] as const;
const HOURS = [
  { value: 0, ar: arabic`لا`, en: "Never" },
  { value: 2, ar: arabic`كل ساعتين`, en: "Every 2 hours" },
  { value: 6, ar: arabic`كل 6 ساعات`, en: "Every 6 hours" },
  { value: 12, ar: arabic`كل 12 ساعة`, en: "Every 12 hours" },
  { value: 24, ar: arabic`كل يوم`, en: "Every day" },
] as const;

type BudgetChange = { budgetPolicy?: Partial<ProjectBudgetPolicy>; scheduledQaIntervalHours?: number };

/** The units of so many millions. Null when the field is empty, undefined for what cannot be a limit. */
function unitsOf(typed: string): number | null | undefined {
  const text = typed.trim().replace(/[,\u066c](?=\d{3}(\D|$))/g, "").replace(/[,\u066b]/, ".");
  if (!text) return null;
  const millions = Number(text);
  if (millions === 0) return 0;
  return millions >= LEAST && millions <= MOST ? Math.round(millions * MILLION) : undefined;
}

/** How much one project may use in a day, and how often it is checked as a whole. */
export function DailyBudget({ project, locale }: { project: ProjectProfile; locale: BoardLocale }) {
  const ar = locale === "ar";
  const { projectId } = project;
  const rpc = useRpc<typeof rpcContract>();
  const { save } = useSavedSetting(locale);
  const budget = project.budgetPolicy ?? DEFAULT_PROJECT_BUDGET_POLICY;
  const used = useBoardUi().snapshot.costSummaryByProject?.[projectId];
  const hours = project.scheduledQaIntervalHours ?? 0;
  const [refused, setRefused] = useState(false);
  const reason = useId();

  const put = (at: string, patch: BudgetChange) =>
    save(
      `${projectId} ${at}`,
      (press) => rpc.call("updateProjectBudgetPolicy", { projectId, ...patch, press }),
      ({ before }, press) => rpc.call("updateProjectBudgetPolicy", { projectId, ...before, press }),
      // The first limit decides about the pause as well.
      { touches: [`${projectId} ${at === "pause" ? "limit" : at}`] },
    );
  const change = (at: string, budgetPolicy: Partial<ProjectBudgetPolicy>) => put(at, { budgetPolicy });
  /** A limit stops the work there, unless he says that a message is enough. */
  const setLimit = (dailyTokenLimit: number | null) =>
    change("limit", { dailyTokenLimit, ...(dailyTokenLimit && !budget.dailyTokenLimit ? { hardPauseOnCap: true } : {}) });
  const limit = budget.dailyTokenLimit ?? 0;
  const { draft, onType, ...leaving } = useDraft((typed) => {
    const next = unitsOf(typed);
    setRefused(next === undefined);
    if (next === undefined) return false;
    if (next !== null && next !== limit) void setLimit(next || null);
  });
  const own = draft ?? (limit ? String(limit / MILLION) : "");

  return (
    <>
      <Setting at={`${projectId} limit`}>
        <ChoiceRows<string>
          label={ar ? arabic`الحد اليومي` : "Daily limit"}
          value={String(limit)}
          short
          options={LIMITS.map(({ value, ...name }) => ({ value, title: name[locale], note: value === NONE ? undefined : amount(Number(value), ar) }))}
          save={(next) => {
            onType(null);
            setRefused(false);
            return setLimit(next === NONE ? null : Number(next));
          }}
        />
        <label className="cc-select-row">
          <span className="cc-answer-title">{ar ? arabic`أو رقم تكتبه` : "Or a number of your own"}</span>
          <span className="cc-field cc-field-with-unit">
            <input
              type="text"
              inputMode="decimal"
              aria-invalid={refused}
              aria-describedby={refused ? reason : undefined}
              maxLength={MOST_SIGNS}
              value={own}
              onFocus={(e) => e.target.select()}
              onChange={(e) => {
                setRefused(false);
                onType(westernDigits(e.target.value));
              }}
              {...leaving}
            />
            {ar ? arabic`مليون` : "million"}
          </span>
        </label>
        <LimitNote value={own} max={MOST_SIGNS} ar={ar} />
        {refused ? (
          <p id={reason} className="cc-setting-failed" role="alert">
            {ar ? arabic`اكتب رقماً بالملايين، من ${LEAST} إلى ${MOST}.` : `Write a number of millions, from ${LEAST} to ${MOST}.`}
          </p>
        ) : null}
        <p className="cc-owner-card-note">
          {used && used.totalTokens > 0
            ? ar
              ? arabic`استهلك هذا المشروع اليوم ${amount(used.todayTokens, ar)}${used.usualDayTokens ? arabic`، وفي يومه المعتاد ${amount(used.usualDayTokens, ar)}` : ""}. `
              : `This project used ${amount(used.todayTokens, ar)} today${used.usualDayTokens ? `, and ${amount(used.usualDayTokens, ar)} on a normal day` : ""}. `
            : null}
          {UNIT[locale]}
        </p>
      </Setting>
      {limit ? (
        <>
          <Setting at={`${projectId} pause`}>
            <SwitchRow
              title={ar ? arabic`أخبرني فقط عند الحد` : "Only tell me at the limit"}
              note={
                budget.hardPauseOnCap
                  ? ar
                    ? arabic`الآن يتوقف العمل عند الحد، ويكمل غداً أو عندما ترفعه.`
                    : "Now the work stops at the limit. It goes on tomorrow, or when you raise it."
                  : ar
                    ? arabic`تصلك رسالة، ويستمر العمل.`
                    : "You get a message, and the work goes on."
              }
              on={!budget.hardPauseOnCap}
              save={(on) => change("pause", { hardPauseOnCap: !on })}
            />
          </Setting>
          <Setting at={`${projectId} warning`}>
            <SelectField
              label={ar ? arabic`نبّهني عند` : "Tell me at"}
              value={budget.softAlertPct}
              options={[...new Set([50, 80, 90, budget.softAlertPct])].sort((a, b) => a - b).map((value) => ({ value, title: `${value}%` }))}
              save={(softAlertPct) => change("warning", { softAlertPct })}
            />
          </Setting>
        </>
      ) : null}
      <Setting at={`${projectId} checks`}>
        <SelectField
          label={ar ? arabic`افحص المشروع كله` : "Check the whole project"}
          value={hours}
          options={[
            ...HOURS.map(({ value, ...name }) => ({ value: value as number, title: name[locale] })),
            // The night and older versions know other intervals too.
            ...(HOURS.some((h) => h.value === hours) ? [] : [{ value: hours, title: ar ? arabic`كل ${hours} ساعة` : `Every ${hours} hours` }]),
          ]}
          save={(next) => put("checks", { scheduledQaIntervalHours: next })}
        />
      </Setting>
    </>
  );
}
