// @vitest-environment node
import fs from "node:fs";
import ts from "typescript";
import { describe, expect, it } from "vitest";
import {
  OWNER_GATE_CATEGORIES,
  OWNER_GATE_LABELS_AR,
  OWNER_GATE_LABELS_EN,
  classifyExecutiveReviewResolution,
  classifyOwnerBusinessGate,
  detectHoldOrIncompleteEvidence,
  gateOfReason,
  humanizeTechnicalText,
  ownerGateReason,
  type ExecutiveReviewResolution,
} from "../src/shared/governance-policy";
import {
  HUMAN_ONLY_REASON_LABELS_AR,
  HUMAN_ONLY_REASON_LABELS_EN,
  evaluateHumanOnlyClaim,
  auditSnapshotHumanItems,
  humanOnlyRefusal,
} from "../src/shared/human-policy";
import { findOwnerGate } from "../src/shared/owner-gates";
import { SPECIALIST_TEMPLATES } from "../src/server/team-orchestrator";
import {
  DEFAULT_AGENT_SEATS,
  SAFETY_PROBLEMS,
  SUBTASK_STATUS_LABELS_AR,
  SUBTASK_STATUS_LABELS_EN,
  TASK_MERGE_STATUSES,
  describeCheckResult,
  mergeStatusLabel,
  ownName,
  ownWork,
  pausedProjectLabel,
  safetyProblemText,
  safetyReasonText,
} from "../src/shared/ui-model";

type Asked = Extract<ExecutiveReviewResolution, { action: "auto_escalate_human" }>;

/** What becomes of finished work: approved, put off, given to him as a question, or left to the manager. */
function reviewed(title: string, criticVerdict: string, criticSummary: string, ar: boolean): ExecutiveReviewResolution {
  return classifyExecutiveReviewResolution({
    task: { id: "t1", projectId: "p1", title, riskLevel: "low", stage: "review", reviewLane: "gm_review", criticVerdict, criticSummary, ownerKind: "agent" },
    project: { autonomyMode: "full_autonomous", pausedByOwner: false },
    evidenceSummaries: [],
    caveats: [],
    ar,
  });
}
const IPHONE = ["Finish the iPhone app", "revise", "It requires a Mac"] as const;
const DEVICE = ["Finish the app", "revise", "It needs a physical device"] as const;
const PUBLISH = ["Publish the app on Google Play", "revise", "Ready to release"] as const;
const questions = (ar: boolean) => [IPHONE, DEVICE, PUBLISH].map(([title, verdict, summary]) => reviewed(title, verdict, summary, ar) as Asked);

const held = (ar: boolean, input: { criticSummary?: string; caveats?: string[] }) => detectHoldOrIncompleteEvidence({ criticVerdict: "none", ar, ...input }).reason;

/** Each step that is or is not his, as the page explains it. */
function explained(ar: boolean): string[] {
  const claims = [
    { title: "Unlock the phone", hasAgentSubtasks: true },
    { title: "Run npm test on two phones" },
    { title: "Run npm test" },
    { title: "Accept the terms of service" },
    { title: "Look at it", humanOnlyReason: "personal_login_2fa_captcha" as const, humanOnlyJustification: "Only he has the account." },
    { title: "Look at it" },
  ].map((claim) => evaluateHumanOnlyClaim(claim));
  const his = { projectId: "p1", stage: "backlog", ownerKind: "human" as const };
  const { taskFindings } = auditSnapshotHumanItems({
    tasks: [{ ...his, id: "t1", title: "Accept the terms of service" }],
    subtasks: [{ id: "s1", taskId: "t1", title: "Run npm test", ownerKind: "human", status: "todo" }],
  });
  return [...claims, ...taskFindings.map((f) => f.evaluation)].map((e) => (ar ? e.explanationAr : e.explanationEn));
}

/** Every text of these tables that he can read. */
function texts(ar: boolean): string[] {
  const check = { command: "", exitCode: 0, durationMs: 1, source: "harness" as const };
  const all = [
    ...[
      ar ? HUMAN_ONLY_REASON_LABELS_AR : HUMAN_ONLY_REASON_LABELS_EN,
      ar ? OWNER_GATE_LABELS_AR : OWNER_GATE_LABELS_EN,
      ar ? SUBTASK_STATUS_LABELS_AR : SUBTASK_STATUS_LABELS_EN,
    ].flatMap((table) => Object.values(table)),
    ...[...OWNER_GATE_CATEGORIES.filter((c) => c !== "none"), "approval" as const].map((c) => ownerGateReason(c, ar)),
    ...TASK_MERGE_STATUSES.flatMap((s) => (s === "none" ? [] : [mergeStatusLabel(s, ar)])),
    ...SAFETY_PROBLEMS.map((p) => safetyProblemText(p, ar)),
    ...["owner_manual", "autopilot_start", "pre_overnight", "pre_dispatch", "worktree_fallback", "pre_merge_train", "before_restore", "other"].map((r) => safetyReasonText(r, ar)),
    ...[{ pausedByOwner: true }, { pausedByOwner: true, pauseReason: "budget" }].map((p) => pausedProjectLabel(p as never, ar)),
    ...[true, false, null].flatMap((harnessPassed) => [
      describeCheckResult({ commands: [check], harnessPassed }, true, ar),
      describeCheckResult({ commands: [], harnessPassed: null }, harnessPassed === true, ar),
    ]),
    ...explained(ar),
    held(ar, { criticSummary: "missing evidence" }),
    held(ar, { caveats: ["2 failing tests"] }),
    held(ar, { caveats: ["HOLD"] }),
    ...questions(ar).flatMap((q) => [q.whyHumanNeeded, ...q.choices]),
    ...questions(ar).slice(0, 2).map((q) => q.plainSummary),
    ...[reviewed("Fix the menu", "pass", "", ar), reviewed("Fix the menu", "none", "", ar)].map((r) => ("reason" in r ? r.reason : "")),
    ...["Executive GM did not resolve within 6m.", "XcodeBuildMCP: spawn xcrun ENOENT, 207 credits", "utils.ts"].map((raw) => humanizeTechnicalText(raw, ar).plain),
  ];
  if (ar) all.push(...["Plan", "Implement", "Verify", "Owner Review", "Executive GM", "Architect", "Builder", "QA Verifier", "Reviewer", "Researcher"].map((name) => ownName(name, true)));
  // Who an agent is, and the ones that the managers take on. No page shows the job of the Executive GM.
  for (const { role, specialty } of DEFAULT_AGENT_SEATS.filter((s) => !s.isGm)) all.push(ownWork(role, ar), ownWork(specialty, ar));
  for (const { nameAr, nameEn, role, specialty } of SPECIALIST_TEMPLATES) all.push(ownName(ar ? nameAr : nameEn, ar), ownWork(role, ar), ownWork(specialty, ar));
  all.push(ownWork("Parallel Tests & Evidence lane #2 (non-overlapping ownedPaths)", ar));
  all.push(ownWork("Idle after completing all assigned tasks.", ar), ownWork("أنهى كل أعماله.", ar));
  return all;
}

const FORBIDDEN = {
  en: /\b(?:HOLD|GM|CI|AI|QA|L[1-3]|(?:[2m]fa|otp|captcha|uac|admin\w*|api|json|grants?|merg\w+|branch\w*|evidence|critic\w*|verif\w+|escalat\w+|deploy\w*|production|queue\w*|backlog|blocked|sign-?off|deliverables?|artifacts?|swarm|worktree|repositor\w+|commit\w*|gates?|hardware|execution|autonom\w+|dependenc\w+|prerequisites?|subtasks?|human|harness|milestones?|retired?|reactivat\w+|rebase\w*|tokens?|checkpoints?|dispatch\w*|pipelines?|orchestrat\w+|runtime|resolver|build)(?<!\bbuild(?=s? it\b)))\b/i,
  ar: /(?<!\p{L})(?:[وفبكل]?ال|لل|[وفبكل])?(?:تحقق|ثنائي|كابتشا|تصعيد|دمج|مدموج|فرعه?|أدلة|دليل|عتاد|حزمة|حزم|إنتاج|إنتاجي|فوترة|بشري|بشرية|أرشفة|صلاحية|صلاحيات|مسؤول|طابور|تبعيات|اعتماد نهائي|نشر حي|سر آمن|فعلي|فعلية|معلم|معالم|تقاعد|التزامات?|مستودع|مستودعات|رموز|إيصال|توظيف|تنسيق)(?!\p{L})/u,
};

describe("the words he reads", () => {
  it.each(["ar", "en"] as const)("holds no word of the trade, in %s", (language) => {
    const all = texts(language === "ar");
    expect(all.length).toBeGreaterThan(80);
    expect(all.filter((text) => !text.trim())).toEqual([]);
    expect(all.filter((text) => FORBIDDEN[language].test(text))).toEqual([]);
    // Names of things he knows may stay in Latin letters; every digit is one that he reads.
    const latin = [...new Set(all.join(" ").match(/[A-Za-z]+/g) ?? [])].sort();
    if (language === "ar") expect(latin).toEqual(["Android", "Apple", "Git", "Mac", "iPhone"]);
    else expect(all.filter((text) => /\p{Script=Arabic}/u.test(text))).toEqual([]);
    expect(all.filter((text) => /[\u0660-\u0669\u06f0-\u06f9]/.test(text))).toEqual([]);
  });

  it("finds the words that stood there before", () => {
    for (const was of ["2FA / CAPTCHA", "Computer Use Grant", "Admin / UAC Prompt", "Urgent L3", "Merge on hold", "Ready on its branch", "Backlog"]) expect(was).toMatch(FORBIDDEN.en);
    for (const was of ["تحقق / 2FA", "تصعيد عاجل L3", "صلاحية مسؤول (UAC)", "في طابور الدمج", "جاهز على فرعه", "أجهزة فعلية", "مهمة بشرية"]) expect(was).toMatch(FORBIDDEN.ar);
  });
});

describe("other words, the same meaning", () => {
  it("a question about finished work is still about a device, and its answers do what they say", () => {
    for (const ar of [true, false]) {
      const [iphone, device, publish] = questions(ar);
      for (const q of [iphone, device]) {
        expect(q).toMatchObject({ action: "auto_escalate_human", about: "device" });
        expect(findOwnerGate(q!.plainSummary, "report")).toBe("physical_hardware_or_keys");
      }
      expect(iphone!.choiceIntents).toEqual(["recheck", "hold", "continue"]);
      expect(device!.choiceIntents).toEqual(["recheck", "continue", "hold"]);
      expect(publish).toMatchObject({ about: "gate", choiceIntents: ["continue", "recheck", "hold"] });
      expect(gateOfReason(publish!.whyHumanNeeded)).toBe("live_public_release");
      expect(new Set([iphone, device, publish].flatMap((q) => q!.choices)).size).toBe(9);
    }
  });

  it("knows the reasons of earlier versions, which still stand on cards", () => {
    const earlier = {
      final_launch_signoff: ["يتطلب قرارك النهائي لإطلاق المشروع.", "Requires your final sign-off to launch the project."],
      legal_or_policy: ["يتطلب قراراً قانونياً أو موافقة ترخيص من المالك.", "Requires a legal or licensing decision from the owner."],
      financial_spend: ["يتضمن تكلفة مالية أو اشتراكاً مدفوعاً يحتاج موافقتك.", "Involves financial spend or a paid subscription requiring your approval."],
      live_public_release: [
        "يتضمن نشراً حياً أو إرسالاً للمتاجر أو تعديلاً إنتاجياً لا يُنفّذ بلا موافقتك.",
        "Involves a live release, store submission, or production change requiring your approval.",
      ],
      physical_hardware_or_keys: [
        "يحتاج جهازاً فعلياً أو مفتاح توقيع أو تحققاً ثنائياً لا يملكه إلا المالك.",
        "Requires physical hardware, signing keys, or 2FA held exclusively by the owner.",
      ],
    };
    for (const [gate, sentences] of Object.entries(earlier)) for (const said of sentences) expect(gateOfReason(said)).toBe(gate);
    for (const gate of OWNER_GATE_CATEGORIES) if (gate !== "none") for (const ar of [true, false]) expect(gateOfReason(ownerGateReason(gate, ar))).toBe(gate);
    expect(gateOfReason("Requires a decision")).toBeUndefined();
    expect(classifyOwnerBusinessGate({ title: "Publish the app on Google Play", ar: false }).reason).toBe(ownerGateReason("live_public_release", false));
  });

  it("the manager still hears in the words of the tools why a step is not the owner's", () => {
    const refused = (title: string, more = {}) => humanOnlyRefusal(evaluateHumanOnlyClaim({ title, requireJustification: true, ...more }));
    expect(refused("Run npm test")).toBe("HUMAN_ONLY_REJECTED (ai_doable): AI can achieve this directly without human intervention (cli_scripts_builds).");
    expect(refused("Run npm test on two phones")).toMatch(/^HUMAN_ONLY_REJECTED \(mixed_needs_split\): Task mixes a human gate .*\(cli_scripts_builds\)/);
    expect(refused("Look at it")).toMatch(/^HUMAN_ONLY_REJECTED \(missing_justification\): Must provide humanOnlyReason/);
  });

  it("does not make a price of a number that is only named, and starts a new sentence", () => {
    const mac = humanizeTechnicalText("XcodeBuildMCP: spawn xcrun ENOENT, 207 credits left", false).plain;
    expect(mac).toContain("207");
    expect(mac).not.toMatch(/minute|costs/);
    expect(humanizeTechnicalText("We need the key. Executive GM did not resolve within 6m.", false).plain).toBe(
      "We need the key. The manager could not settle this alone, so it is yours to decide",
    );
  });

  it.each([
    "سأوصل جهاز Mac وحساب Apple وهاتف iPhone",
    "نوصي بالبدء بالويب، مع إبقاء Xbox وiOS في موجة تالية",
    "The game runs on macOS, tvOS and an iPad, and saves to iCloud",
    "الملف 12823568671 بايت من يوم 20261225",
    "Call 0501234567 about the 1500000 AED offer",
  ])("leaves the names of products and his numbers alone: %s", (text) => {
    expect(humanizeTechnicalText(text)).toEqual({ plain: text, hadJargon: false });
  });

  it("still takes out names from the code and ids of saved versions", () => {
    expect(humanizeTechnicalText("The iPhone version waits for trapServices and 26a57d6 now", false)).toEqual({ plain: "The iPhone version waits for and now", hadJargon: true });
    expect(humanizeTechnicalText("iPhoneSyncTask stopped", false).plain).toBe("stopped");
  });
});

type Pair = { at: string; ar: string; en: string };
type DiaryLine = { at: string; summary: string };

/** What the server writes in both languages, and what it writes into the diary in one of them only. */
function serverTexts(): { pairs: Pair[]; diary: number; oneLanguage: DiaryLine[] } {
  const files = ["server.ts", ...fs.readdirSync("src/server").map((name) => `src/server/${name}`)].filter((f) => f.endsWith(".ts"));
  const pairs: Pair[] = [];
  const oneLanguage: DiaryLine[] = [];
  let diary = 0;
  const isArabic = (text: string) => /\p{Script=Arabic}/u.test(text);

  /** The words of a text, with a mark where a value goes in. */
  const words = (node: ts.Node | undefined): string => {
    if (!node) return "";
    if (ts.isStringLiteralLike(node)) return node.text;
    if (ts.isTemplateExpression(node)) return node.head.text + node.templateSpans.map((s) => (words(s.expression) || "…") + s.literal.text).join("");
    if (ts.isParenthesizedExpression(node)) return words(node.expression);
    if (ts.isConditionalExpression(node)) return `${words(node.whenTrue)} | ${words(node.whenFalse)}`;
    return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken
      ? words(node.left) + words(node.right)
      : "";
  };
  const field = (node: ts.ObjectLiteralExpression, name: string) =>
    node.properties.filter(ts.isPropertyAssignment).find((p) => p.name.getText() === name)?.initializer;
  const inBoth = (node: ts.Node): Omit<Pair, "at"> | null => {
    const [first, second] = ts.isConditionalExpression(node)
      ? [node.whenTrue, node.whenFalse]
      : // `anyOf` and `words` list the words by which the server knows a request. Nobody reads them.
        ts.isCallExpression(node) && !["anyOf", "words"].includes(node.expression.getText())
        ? node.arguments
        : ts.isObjectLiteralExpression(node)
          ? [field(node, "ar"), field(node, "en")]
          : [];
    const [a, b] = [words(first), words(second)];
    return isArabic(a) && !isArabic(b) ? { ar: a, en: b } : isArabic(b) && !isArabic(a) ? { ar: b, en: a } : null;
  };
  const isText = (node: ts.Node): node is ts.LiteralLikeNode =>
    ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node);
  const englishAlone = (node: ts.Node): boolean =>
    !inBoth(node) && (isText(node) ? /[a-z]{2,} [a-z]{2,}/i.test(node.text) : node.getChildren().some(englishAlone));

  for (const file of files) {
    const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    const at = (node: ts.Node) => `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`;
    const visit = (node: ts.Node): void => {
      const pair = inBoth(node);
      if (pair) pairs.push({ at: at(node), ...pair });
      const line = ts.isCallExpression(node) && /\blogActivity$/.test(node.expression.getText()) && node.arguments.find(ts.isObjectLiteralExpression);
      const summary = line && field(line, "summary");
      // A line without a piece of work stands on none of his pages.
      if (summary && field(line, "taskId")?.getText() !== "null") {
        diary += 1;
        if (englishAlone(summary)) oneLanguage.push({ at: at(summary), summary: summary.getText() });
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }
  return { pairs, diary, oneLanguage };
}

describe("every sentence of the server that can reach his screen or phone", () => {
  const { pairs, diary, oneLanguage } = serverTexts();
  /** Words that are his own there: the manager's name, and what he does when he joins two projects. */
  const his = ({ at, ar, en }: Pair) =>
    at.startsWith("src/server/project-merge.ts:")
      ? { ar: ar.replace(/ال?دمج|(?<!\p{L})[تيُ]*دمج(?!\p{L})/gu, ""), en: en.replace(/\bmerg(?:e[ds]?|ing)\b/gi, "") }
      : { ar, en: en.replaceAll("Executive GM", "") };

  it("holds no word of the trade", () => {
    expect(pairs.length).toBeGreaterThan(500);
    const seen = pairs.map((p) => ({ ...p, said: his(p) }));
    expect(
      seen.filter(({ said }) => FORBIDDEN.ar.test(said.ar) || FORBIDDEN.en.test(said.en)).map(({ at, ar, en }) => `${at} ${ar} / ${en}`),
    ).toEqual([]);
    expect(seen.filter(({ ar, en }) => /[\u0660-\u0669\u06f0-\u06f9]/.test(ar + en)).map((p) => p.at)).toEqual([]);
  });

  it("stands in the diary of a piece of work in both languages", () => {
    expect(diary).toBeGreaterThan(80);
    expect(oneLanguage).toEqual([]);
  });
});
