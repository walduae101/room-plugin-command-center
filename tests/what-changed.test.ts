import { describe, expect, it } from "vitest";
import { plainGoal, plainSentences, whatChanged } from "../src/app/what-changed";
import { CHANGE_REQUEST_SEATS, changeRequestLabel, type ChangeRequestAuthor } from "../src/server/review-rounds";
import type { EvidenceItem } from "../src/shared/ui-model";

const report = (summary: string, createdAt = 1): EvidenceItem => ({
  id: `ev_${createdAt}`,
  taskId: "task_1",
  subtaskId: null,
  authorSeatId: null,
  kind: "report",
  summary,
  details: "",
  attachments: [],
  highlights: [],
  caveats: [],
  createdAt,
});
const PLAIN = { en: "The map has three tabs now.", ar: "صار في الخريطة ثلاثة أقسام." };
const authors = Object.keys(CHANGE_REQUEST_SEATS) as ChangeRequestAuthor[];

describe("what he reads first about a piece of work", () => {
  it.each(authors.flatMap((author) => (["en", "ar"] as const).map((locale) => [author, locale] as const)))(
    "is never a request for changes by the %s (%s)",
    (author, locale) => {
      const ar = locale === "ar";
      const asked = report(`${changeRequestLabel(author, ar)}: ${PLAIN[locale]}`, 2);
      expect(whatChanged({ criticSummary: "" }, [asked], ar)).toEqual([]);
      const earlier = report(ar ? "تفتح الخريطة حيث تركتها آخر مرة." : "The map opens where he left it.", 1);
      expect(whatChanged({ criticSummary: "" }, [earlier, asked], ar)).toEqual([earlier.summary]);
    },
  );

  it.each([
    "Owner approved: I looked at it on the big screen",
    "Approved through a local call: I looked at it on the big screen",
    "Deferred by L3: the shop opens next month",
    "Set aside: 3 automatic repairs did not solve it.",
    "Queued revision (Review 2): make the buttons bigger",
    "Code bug quarantined for Morning Handover after 3 self-heal cycles.",
    "Live built-in browser capture: The shop",
    "Pipeline reached Owner Review gate.",
    "Worker completed step; awaiting owner review.",
    "Migrated from Command Center v1 checklist.",
    "Approved by a request from your computer: I looked at it on the big screen",
    "اعتُمدت بطلب محلي من هذا الجهاز: نظرت إليه بنفسي على الشاشة الكبيرة",
    "اعتُمدت بطلب من الكمبيوتر: نظرت إليه بنفسي على الشاشة الكبيرة",
  ])("nor a note of the board itself: %s", (note) => {
    expect(whatChanged({ criticSummary: "" }, [report(note)], !/[a-z]/i.test(note))).toEqual([]);
  });

  it("comes from who built it, not from who only looked at it afterwards", () => {
    const title = "إظهار أزرار التأكيد كاملة عند تكبير الخط";
    const built = report("تظهر أزرار التأكيد كاملة مع الخط الكبير. لم أغيّر الألوان.", 1);
    const looked = report("تظهر أزرار التأكيد في 16 من 16 حالة. الأزرار مقروءة على الشاشات الصغيرة. لم أغيّر المصدر.", 2);
    expect(whatChanged({ title, criticSummary: "" }, [built, looked], true)).toEqual(["تظهر أزرار التأكيد كاملة مع الخط الكبير."]);
  });

  it("is nothing at all when the reports speak of something else, or only of what was checked", () => {
    const title = "إظهار أزرار التأكيد كاملة عند تكبير الخط";
    for (const said of ["لا حاجة لمزامنة أخرى على هذه المدخلات.", "لم أعدّل شجرة التسليم الأخرى.", "بقيت عيوب تكبير سابقة في الأزرار.", "صار لون السماء أزرق في اللعبة."]) {
      expect(whatChanged({ title, criticSummary: "" }, [report(said)], true), said).toEqual([]);
    }
    expect(whatChanged({ title: "Show the whole buttons", criticSummary: "" }, [report("I only looked at the buttons and wrote it down.")], false)).toEqual([]);
    // What is no longer so has changed.
    expect(whatChanged({ title, criticSummary: "" }, [report("لم تعد أزرار التأكيد تختفي مع الخط الكبير.")], true)).toHaveLength(1);
  });

  it("is what the team wrote for him, whatever its reports say", () => {
    const title = "إظهار أزرار التأكيد كاملة عند تكبير الخط";
    const wrote = { ...report("Merged, 65/65 tests pass.", 1), forOwner: "صار زر «تأكيد» ظاهراً كله على هاتفك. ويعمل مع الخط الكبير." };
    const later = report("تظهر أزرار التأكيد كاملة مع الخط الكبير.", 2);
    expect(whatChanged({ title, criticSummary: "" }, [wrote, later], true)).toEqual(["صار زر «تأكيد» ظاهراً كله على هاتفك.", "ويعمل مع الخط الكبير."]);
    // In a language that he does not read here, it is no better than the reports.
    expect(whatChanged({ title, criticSummary: "" }, [{ ...wrote, forOwner: "The button is in sight." }, later], true)).toEqual([later.summary]);
  });

  it("does not end in the middle of a word when the report was cut", () => {
    const text = "The buttons stay in sight with large letters. I will finish the re";
    expect(whatChanged({ title: "Show the whole buttons", criticSummary: "" }, [report(text)], false)).toEqual(["The buttons stay in sight with large letters."]);
  });

  it("is the newest report that has something to say in his language", () => {
    const reports = [
      report("The home page shows the prices now. It opens in 2.5 seconds.", 1),
      report("Merged branch prices, 65/65 tests pass.", 2),
      report("Done.", 3),
    ];
    expect(whatChanged({ criticSummary: "" }, reports, false)).toEqual(["The home page shows the prices now.", "It opens in 2.5 seconds."]);
    expect(whatChanged({ criticSummary: "" }, reports, true)).toEqual([]);
    expect(whatChanged({ criticSummary: "تظهر الأسعار في الصفحة الأولى." }, reports, true)).toEqual(["تظهر الأسعار في الصفحة الأولى."]);
  });

  it.each([
    [false, "## Summary\nThe map has **three tabs** now.\n- Commit 1a2b3c4d, screen 360x720\n- Each tab opens at once", ["The map has three tabs now.", "Each tab opens at once"]],
    [true, "نُفّذ الفحص على S4.14b بنجاح. صار التطبيق يعمل على Android دون توقف.", ["صار التطبيق يعمل على Android دون توقف."]],
    [true, "أُضيف fallback للشاشة الأولى. The map has three tabs now. صارت الأزرار أكبر.", ["صارت الأزرار أكبر."]],
  ] as const)("leaves out what only a specialist reads (Arabic: %s)", (ar, text, plain) => {
    expect(plainSentences(text, ar)).toEqual(plain);
  });

  it("takes from the goal of the work only its first sentence, and nothing when that one is technical", () => {
    expect(plainGoal("Visitors see the prices. Every price has its date.", false)).toBe("Visitors see the prices.");
    expect(plainGoal("Rebase the branch on main. Visitors see the prices.", false)).toBe("");
    expect(plainGoal("Visitors see the prices.", true)).toBe("");
    expect(plainGoal("", true)).toBe("");
  });
});
