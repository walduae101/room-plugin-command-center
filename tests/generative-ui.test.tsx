// @vitest-environment jsdom
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import React from "react";
import { render } from "@testing-library/react";
import {
  buildClientFallbackInteractionUiSpec,
  classifyInteractionArchetype,
} from "../src/shared/ui-model";
import {
  interactionResponsePayloadSchema,
  interactionUiSpecSchema,
  sanitizeInteractionUiSpec,
} from "../src/shared/model";
import { isSafeMcpCustomUrl } from "../src/server/capability-registry";
import { ExecutiveCenterDb } from "../src/server/db";
import {
  enrichInteractionUiSpecAsync,
  formatInteractionResponsePayloadForPrompt,
} from "../src/server/generative-ui";
import { GenerativeInteractionRenderer } from "../src/app/GenerativeInteractionRenderer";
import { buildOwnerCardLayout } from "../src/app/owner-answer";

// Public-SDK-only scan forbids react-dom/server; render via Testing Library and read the DOM markup.
function renderToStaticMarkup(element: React.ReactElement): string {
  const view = render(element);
  const html = view.container.innerHTML;
  view.unmount();
  return html;
}

const NON_WESTERN_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/;

describe("Declarative Generative UI & UX Upgrades", () => {
  it("does not repeat why it is needed, which stands above it on the card", () => {
    const whyNeeded = "Only your phone has the account of the shop.";
    const spec = buildClientFallbackInteractionUiSpec({ title: "Try the app on the Pixel phone", summary: "The app is ready", whyNeeded, locale: "en" });
    expect(spec.archetype).toBe("hardware_release");
    expect(JSON.stringify(spec)).not.toContain(whyNeeded);
    expect(JSON.stringify(spec)).toContain("The team cannot do this step without you.");
  });

  it("synthesizes tailored InteractionUiSpec across all 7 archetypes with Western 0-9 digits", () => {
    const cases = [
      { title: "اختيار تصميم الواجهة الرئيسية", summary: "لوحة ألوان وتخطيط", expected: "design_visual" },
      { title: "تجهيز توقيع iOS على Mac وApp Store", summary: "يتطلب جهاز Mac وهاتف فعلي", expected: "hardware_release" },
      { title: "إدخال مفتاح API ورمز 2FA", summary: "مطلوب تسجيل دخول ومصادقة", expected: "secure_handoff" },
      { title: "مراجعة diff للـ PR", summary: "typecheck pass", expected: "code_review" },
      { title: "تعديل ميزانية التوازي اليومية", summary: "نسبة التطبيق التدريجي", expected: "parameter_tuning" },
      { title: "اختيار معمارية التخزين", summary: "مفاضلة بين خيارين", category: "architecture", expected: "architecture_tradeoff" },
      { title: "توضيح اسم الحملة", summary: "أعطني الاسم المفضل", expected: "general_clarification" },
    ] as const;

    for (const c of cases) {
      const spec = buildClientFallbackInteractionUiSpec({
        title: c.title,
        summary: c.summary,
        category: "category" in c ? c.category : undefined,
        locale: "ar",
      });
      expect(spec.archetype).toBe(c.expected);
      expect(interactionUiSpecSchema.safeParse(spec).success).toBe(true);
      expect(NON_WESTERN_DIGITS.test(JSON.stringify(spec))).toBe(false);
    }
  });

  const archetypeOf = (title: string, choices: string[] = [], locale: "ar" | "en" = "ar") =>
    buildClientFallbackInteractionUiSpec({
      title,
      summary: "",
      locale,
      options: choices.map((choice, i) => ({ id: `c${i}`, title: choice, summary: "" })),
    }).archetype;

  it("does not take the words for error, step, plan and notifications for a design question", () => {
    for (const text of [
      "ظهر خطأ في التصدير، فماذا نفعل؟",
      "ما الخطوة التالية بعد الاستيراد؟",
      "أي خطة نعتمد للشهر القادم؟",
      "متى تصل الإشعارات إلى العملاء؟",
      "كيف ننفذ الخطوات المتبقية وخططها وأخطاءها؟",
      "نجحت اختبارات تخطيط النطق، فهل نكمل؟",
      "ما نوع الخطة المناسبة لنا؟",
      "واجهت الخدمة عطلًا وتوقفت واجهة برمجة التطبيقات",
    ]) {
      expect(archetypeOf(text), text).not.toBe("design_visual");
    }
  });

  it("still knows the design words with their Arabic prefixes and endings", () => {
    for (const text of [
      "اختر ألوان الشعار",
      "بالتصميم الجديد أم القديم؟",
      "وللأيقونة شكلان",
      "أي التصاميم أقرب إليك؟",
      "ما رأيك بلون الأزرار ومظهرها؟",
      "تصميمًا هادئًا أم ملوّنًا؟",
      "نوع الخط في العناوين",
      "Which icons and colours fit the brand?",
    ]) {
      expect(archetypeOf(text), text).toBe("design_visual");
    }
  });

  it("naming billing, sign-in or a store is not a request for a secret or a device", () => {
    for (const text of [
      "Which report should the billing page show first?",
      "Should the app require a password?",
      "Which payment methods are required at launch?",
      "The login page is ready. What comes after it?",
      "How long may an access token live?",
      "أي تقرير تعرضه صفحة الفوترة أولًا؟",
      "هل نضيف تسجيل الدخول بالبريد؟",
      "الفوترة معطّلة وحد الطلبات قائم، فكيف نكمل؟",
      "Which platform comes first, iOS or Google Play?",
      "ما المنصات في هذا الإطلاق، وiOS في موجة تالية؟",
      "Should the export have a row limit?",
    ]) {
      expect(archetypeOf(text, ["Yes", "No"]), text).toBe("architecture_tradeoff");
    }
  });

  it("saying that no password or key is needed asks for none, in both languages", () => {
    for (const text of [
      "We sign the build on this computer. You do not need to send the key or its password.",
      "No password is needed for this",
      "The team doesn't need your access token",
      "This needs no sign-in and never asks for a credit card",
      "أوصي بالتوقيع المحلي. لن نرفع النسخة، ولا تحتاج إلى إرسال المفتاح أو كلمة مروره.",
      "لا يلزم إدخال كلمة المرور",
      "لا حاجة لإدخال رمز التحقق",
      "لن نطلب إكمال الدفع الآن",
    ]) {
      expect(archetypeOf(text), text).not.toBe("secure_handoff");
    }
    // Only its own clause is taken out: a request beside it stays one.
    for (const text of [
      "No backup is needed. Enter the 2FA code from your phone",
      "We don't need the invoice, but the API key is missing",
      "لا نحتاج نسخة جديدة، أدخل مفتاح API للخدمة",
      "لا يمكن المتابعة: أدخل رمز التحقق",
    ]) {
      expect(archetypeOf(text), text).toBe("secure_handoff");
    }
  });

  it("a request for a code, a sign-in or a payment is a secure hand-off in both languages", () => {
    for (const text of [
      "Enter the 2FA code from your phone",
      "The API key is missing",
      "Sign in to the store account",
      "The subscription has expired. Renew the subscription to go on",
      "A captcha blocks the sign-up",
      "Can you complete the payment?",
      "أدخل مفتاح API للخدمة",
      "مطلوب تسجيل الدخول إلى حساب المتجر",
      "سجّل الدخول إلى Google بنفسك",
      "ادفع فاتورة الخادم",
      "انتهت صلاحية كلمة المرور",
      "بانتظار رمز التحقق من هاتفك",
    ]) {
      expect(archetypeOf(text), text).toBe("secure_handoff");
      expect(archetypeOf(text, ["Done", "Later"]), text).toBe("secure_handoff");
    }
  });

  it("a card that needs a real device stays a device card, also with choices", () => {
    for (const text of [
      "يحتاج التوقيع جهاز Mac مفوّضًا وهاتفًا فعليًا",
      "التحقق النهائي يتطلب أجهزة فعلية",
      "This needs a physical device",
      "Upload the build to TestFlight",
    ]) {
      expect(archetypeOf(text, ["Ready", "Later"]), text).toBe("hardware_release");
    }
  });

  it("every layout keeps the choices and the way to defer", () => {
    const seen = new Set<string>();
    for (const [title, category] of [
      ["Enter the 2FA code from your phone"],
      ["This needs a physical device"],
      ["Which colour fits?"],
      ["Which one first?"],
    ] as Array<[string, string?]>) {
      const spec = buildClientFallbackInteractionUiSpec({
        title,
        summary: "",
        category,
        locale: "en",
        options: ["Alpha", "Beta", "Gamma"].map((name, i) => ({ id: `c${i}`, title: name, summary: "" })),
      });
      seen.add(spec.archetype);
      const options = spec.blocks.flatMap((b) => (b.type === "comparison_matrix" ? b.options : []));
      const chips = spec.blocks.flatMap((b) => (b.type === "quick_reply_chips" ? b.chips : []));
      expect(options.map((o) => o.title), title).toEqual(["Alpha", "Beta", "Gamma"]);
      expect(chips.map((c) => c.id), title).toEqual(["defer_rest", "ready_recheck"]);
    }
    expect(seen).toEqual(
      new Set(["secure_handoff", "hardware_release", "design_visual", "architecture_tradeoff"]),
    );
  });

  it("offers a rollout share only on a question about a rollout, and no switch that nothing obeys", () => {
    const controls = (title: string) =>
      buildClientFallbackInteractionUiSpec({ title, summary: "", locale: "en" }).blocks.flatMap((b) =>
        b.type === "parameter_controls" ? b.controls.map((c) => c.id) : [],
      );
    expect(controls("What is the daily budget?")).toEqual(["priority_mode"]);
    expect(controls("Gradual rollout of the new search")).toEqual(["priority_mode", "rollout_pct"]);
  });

  it("a long text without punctuation is judged at once", () => {
    const summary = "the worker prints the same line again ".repeat(1600);
    const started = performance.now();
    expect(classifyInteractionArchetype({ title: "Log", summary })).toBe("general_clarification");
    expect(
      classifyInteractionArchetype({ title: "Log", summary: `${summary}. Enter the verification code` }),
    ).toBe("secure_handoff");
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("strips secret-collecting fields from structured_form and injects secure_handoff_action", () => {
    const cleaned = sanitizeInteractionUiSpec(
      {
        version: 1,
        archetype: "general_clarification",
        generatedBy: "agent_supplied",
        blocks: [
          {
            type: "structured_form",
            id: "f1",
            fields: [
              { id: "api_key", kind: "text", label: "Enter your API Key" },
              { id: "display_name", kind: "text", label: "Project display name" },
            ],
          },
        ],
        generatedAt: Date.now(),
      },
      "ar",
    );
    expect(cleaned).not.toBeNull();
    expect(cleaned!.blocks.some((b) => b.type === "secure_handoff_action")).toBe(true);
    const formBlock = cleaned!.blocks.find((b) => b.type === "structured_form");
    expect(formBlock && formBlock.type === "structured_form" ? formBlock.fields : []).toHaveLength(1);
    expect(formBlock && formBlock.type === "structured_form" ? formBlock.fields[0]?.id : "").toBe("display_name");
  });

  it("rejects oversized or unsafe URL payloads", () => {
    expect(
      interactionUiSpecSchema.safeParse({
        version: 1,
        archetype: "secure_handoff",
        generatedBy: "agent_supplied",
        blocks: [
          {
            type: "secure_handoff_action",
            kind: "login_2fa",
            title: "Login",
            instructions: ["Open link"],
            targetUrl: "javascript:alert(1)",
          },
        ],
        generatedAt: Date.now(),
      }).success,
    ).toBe(false);
  });

  it("a card leads only to public https addresses, judged like the addresses of MCP servers", () => {
    const layout = (block: Record<string, unknown>) =>
      interactionUiSpecSchema.safeParse({
        version: 1,
        archetype: "general_clarification",
        generatedBy: "agent_supplied",
        blocks: [block],
        generatedAt: 1,
      });
    const page = (targetUrl: string) =>
      layout({ type: "secure_handoff_action", kind: "login_2fa", title: "Sign in", instructions: ["Open it"], targetUrl });
    const picture = (previewUrl: string) =>
      layout({ type: "visual_compare", mode: "gallery", items: [{ id: "a", label: "Home", previewUrl }] });

    for (const address of [
      "http://example.com/signin",
      "http://192.168.1.1/reboot",
      "https://192.168.1.1/reboot",
      "https://localhost./",
      "https://router/",
      "https://nas.lan/",
      "https://[::ffff:c0a8:101]/",
      "https://[64:ff9b::c0a8:101]/",
      "https://owner:word@example.com/",
      "//tracker.example/p.png",
      "/\\tracker.example/p.png",
    ]) {
      expect(isSafeMcpCustomUrl(address), address).toBe(false);
      for (const result of [page(address), picture(address)]) {
        expect(result.success, address).toBe(false);
        expect(result.error!.issues[0]!.message).toContain("https address of a public website");
      }
    }
    for (const address of ["https://example.com/signin", "https://8.8.8.8/", "https://[2606:4700::1111]/"]) {
      expect(isSafeMcpCustomUrl(address), address).toBe(true);
      expect(page(address).success, address).toBe(true);
      expect(picture(address).success, address).toBe(true);
    }
  });

  it("renders GenerativeInteractionRenderer blocks cleanly with zero secrets and trusted chrome separation", () => {
    const spec = buildClientFallbackInteractionUiSpec({
      title: "إصدار Android على Google Play",
      summary: "مطلوب تأكيد قائمة التحقق على الهاتف الفعلي",
      locale: "ar",
      metrics: [{ label: "الاختبارات", value: "12/12", tone: "good" }],
      codeSnippet: { title: "Release diff", snippet: "+ versionCode = 11" },
      options: [
        { id: "opt_1", rank: 1, title: "إطلاق تدريجي", summary: "10% أولاً", recommended: true },
        { id: "opt_2", rank: 2, title: "تأجيل", summary: "انتظار الجهاز" },
      ],
    });
    const html = renderToStaticMarkup(
      React.createElement(GenerativeInteractionRenderer, { spec, locale: "ar" }),
    );
    expect(html).toContain("12/12");
    expect(html).toContain("Release diff");
    expect(html).toContain("قبل أن تجيب");
    expect(NON_WESTERN_DIGITS.test(html)).toBe(false);
  });

  it("loads images in generated cards from the plugin's real image route", () => {
    const spec = buildClientFallbackInteractionUiSpec({
      title: "Pick the home screen",
      summary: "Two mockups are ready",
      locale: "en",
      visuals: [
        { id: "a", label: "Calm", imagePath: "C:\\projects\\demo\\calm.png" },
        { id: "b", label: "Dense", imagePath: "C:\\projects\\demo\\dense.png" },
      ],
    });
    const html = renderToStaticMarkup(
      React.createElement(GenerativeInteractionRenderer, { spec, locale: "en" }),
    );
    expect(html).toContain("/api/v1/plugins/executive-center/http/preview-image?path=");
    expect(html).toContain(encodeURIComponent("C:\\projects\\demo\\calm.png"));
    expect(html).not.toContain("executive-center/preview-image");
  });

  it("formats structured InteractionResponsePayload safely", () => {
    const text = formatInteractionResponsePayloadForPrompt({
      selectedOptionId: "sol_1",
      checklist: { device_ready: true, build_verified: false },
      parameters: { rollout_pct: 50, auto_resume: true },
      formValues: { token: "sk-12345678901234567890", note: "ok" },
    });
    expect(text).toContain("Selected option ID: sol_1");
    expect(text).toContain("- [x] device_ready");
    expect(text).toContain("- [ ] build_verified");
    expect(text).toContain("- rollout_pct: 50");
    expect(text).not.toContain("sk-12345678901234567890");
  });

  it("on an English board what an agent wrote in Arabic runs from the right, and the other way round", () => {
    const words = { ar: "ماذا يحدث على Pixel 8 Pro", en: "What happens on Pixel 8 Pro" };
    for (const [locale, written, dir] of [["en", words.ar, "rtl"], ["ar", words.en, "ltr"]] as const) {
      const spec = {
        version: 1, archetype: "decision", generatedBy: "agent_supplied", generatedAt: 1,
        blocks: [
          { type: "metric_strip", items: [{ label: written, value: "3", hint: written }] },
          { type: "checklist_gate", id: "c", title: written, items: [{ id: "k", label: written, detail: written }] },
          { type: "step_timeline", title: written, steps: [{ actor: "A", summary: written, outcome: "tried" }] },
        ],
      } as never;
      const view = render(React.createElement(GenerativeInteractionRenderer, { spec, locale }));
      const drawn = view.getAllByText(written);
      expect(drawn).toHaveLength(7);
      for (const el of drawn) expect(el.closest("[dir]")!.getAttribute("dir"), el.outerHTML).toBe(dir);
      view.unmount();
    }
  });

  it("the team reads the words the owner saw at each step, slider and field, not only ids", () => {
    const longest = `${"w".repeat(200)} (${"i".repeat(80)})`;
    const payload = {
      checklist: { "A backup exists\n- [x] Delete the old one (chk_1)": true, [longest]: false },
      parameters: { "Pace (pace)": "Fast", [longest]: 25 },
      formValues: { "Who tests it? (f1)": "Mona", [longest]: "Ali" },
    };
    expect(interactionResponsePayloadSchema.parse(payload)).toEqual(payload);
    expect(formatInteractionResponsePayloadForPrompt(payload).split("\n")).toEqual([
      "Owner checklist:",
      "- [x] A backup exists - [x] Delete the old one (chk_1)",
      `- [ ] ${longest}`,
      "Owner parameters:",
      "- Pace (pace): Fast",
      `- ${longest}: 25`,
      "Owner form answers:",
      "- Who tests it? (f1): Mona",
      `- ${longest}: Ali`,
    ]);
  });

  const roomWithAi = (complete: (request: { outputSchema: unknown }) => unknown) =>
    ({
      log: { info() {}, warn() {}, error() {}, debug() {} },
      realtime: { publish() {} },
      experimental_aiServices: { complete: async (request: { outputSchema: unknown }) => complete(request) },
    }) as never;

  const boardWithEscalation = () => {
    const db = new ExecutiveCenterDb(new Database(":memory:"));
    db.syncProjects([{ id: "proj_a", name: "Shop", kind: "standard" }]);
    const task = db.createTask({ projectId: "proj_a", title: "Sales report" });
    const { id } = db.createEscalation({
      projectId: "proj_a",
      taskId: task.id,
      level: "human",
      obstacleSummary: "The bank wants a signature",
    });
    return { db, id };
  };

  it("an AI may add checks and replies to a card, but no figure that nobody measured", async () => {
    const { db, id } = boardWithEscalation();
    const asked: Array<{ outputSchema: unknown; timeoutMs?: number }> = [];
    const room = roomWithAi((request) => {
      asked.push(request);
      return {
        headline: "Sales win",
        metrics: [{ label: "Time saved", value: "92%", tone: "good" }],
        checklistItems: [{ id: "same", label: "A backup exists" }, { id: "same", label: "The figures are current" }],
        quickReplies: [{ id: "defer_rest", label: "Ask the lawyer", value: "Ask the lawyer first." }],
      };
    });
    await enrichInteractionUiSpecAsync(room, db, id);
    expect(asked).toHaveLength(1);
    expect(JSON.stringify(asked[0]!.outputSchema)).not.toMatch(/metric|headline/);
    // A coding model needs more than a few seconds; a shorter limit only burns the call.
    expect(asked[0]!.timeoutMs).toBeGreaterThanOrEqual(45_000);

    const spec = db.getEscalation(id)!.uiSpec!;
    expect(spec.generatedBy).toBe("ai_enriched");
    expect(JSON.stringify(spec)).not.toMatch(/92%|Sales win/);
    const checks = spec.blocks.flatMap((b) => (b.type === "checklist_gate" ? b.items : []));
    expect(checks.map((c) => c.label)).toEqual(["A backup exists", "The figures are current"]);
    expect(new Set(checks.map((c) => c.id)).size).toBe(2);

    const layout = buildOwnerCardLayout(db.getEscalation(id)!, "Sales report", "en");
    expect(layout.replies.map((r) => r.label)).toContain("Ask the lawyer");
  });

  it("an answer of the AI that comes late leaves the layout an agent has given meanwhile", async () => {
    const { db, id } = boardWithEscalation();
    const own = {
      ...buildClientFallbackInteractionUiSpec({ title: "Reports", summary: "Two are ready", locale: "en" }),
      generatedBy: "agent_supplied" as const,
    };
    const room = roomWithAi(() => {
      db.updateEscalationUiSpec(id, own);
      return { checklistItems: [{ label: "A backup exists" }], quickReplies: [] };
    });
    await enrichInteractionUiSpecAsync(room, db, id);
    expect(db.getEscalation(id)!.uiSpec!.generatedBy).toBe("agent_supplied");
  });
});
