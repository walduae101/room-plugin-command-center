// @vitest-environment jsdom
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { renderSlot } from "@cloudroom-dev/plugin-sdk/testing/app";
import {
  buildClientFallbackInteractionUiSpec,
  type BoardSnapshot,
} from "../src/shared/ui-model";
import {
  interactionUiSpecSchema,
  sanitizeInteractionUiSpec,
} from "../src/shared/model";
import { CommandCenterDb } from "../src/server/db";
import { formatInteractionResponsePayloadForPrompt } from "../src/server/generative-ui";
import { GenerativeInteractionRenderer } from "../src/app/GenerativeInteractionRenderer";
import { SmartHarnessKpiStrip, SmartHarnessRadarPill } from "../src/app/SmartHarnessRadarPill";
import { DecisionFocusDeck } from "../src/app/DecisionFocusDeck";

const NON_WESTERN_DIGITS = /[\u0660-\u0669\u06F0-\u06F9]/;

describe("Declarative Generative UI & UX Upgrades", () => {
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
    expect(html).toContain("قائمة تحقق سريعة");
    expect(NON_WESTERN_DIGITS.test(html)).toBe(false);
  });

  it("formats structured InteractionResponsePayload safely and computes real SmartHarnessStats from DB", () => {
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

    const db = new CommandCenterDb(new Database(":memory:"));
    db.upsertProviderHealth({
      providerId: "codex",
      status: "allowed",
      usedPercent: 35,
      resetsAtMs: null,
      reason: "",
      updatedAt: Date.now(),
      ready: true,
    });
    db.logActivity({
      projectId: null,
      taskId: null,
      actorSeatId: "seat_gm",
      kind: "provider_account_rotated",
      summary: "Switched account",
    });
    const stats = db.getSmartHarnessStats();
    expect(stats.healthyProviders).toBe(1);
    expect(stats.totalProviders).toBe(1);
    expect(stats.accountRotations).toBe(1);
    expect(stats.conserveDowngrades).toBe(0);
  });

  it("renders SmartHarnessRadarPill, KPI strip, and DecisionFocusDeck cleanly", () => {
    const pillHtml = renderToStaticMarkup(
      React.createElement(SmartHarnessRadarPill, {
        enabled: true,
        stats: {
          conserveDowngrades: 3,
          redeemUpgrades: 1,
          accountRotations: 2,
          uncensoredFallbacks: 0,
          estimatedTokensSaved: 0,
          activeAccountSwitches24h: 2,
          healthyProviders: 3,
          totalProviders: 4,
        },
        providerHealth: [],
        locale: "ar",
        onOpenSettings: () => undefined,
      }),
    );
    expect(pillHtml).toContain("3/4");
    expect(pillHtml).toContain("↓3");
    expect(pillHtml).toContain("⇄2");

    const kpiHtml = renderToStaticMarkup(
      React.createElement(SmartHarnessKpiStrip, {
        stats: {
          conserveDowngrades: 3,
          redeemUpgrades: 1,
          accountRotations: 2,
          uncensoredFallbacks: 1,
          estimatedTokensSaved: 0,
          activeAccountSwitches24h: 2,
          healthyProviders: 3,
          totalProviders: 4,
        },
        providerHealth: [],
        locale: "ar",
      }),
    );
    expect(kpiHtml).toContain("3/4");
    expect(kpiHtml).toContain("2");

    const db = new CommandCenterDb(new Database(":memory:"));
    const snap = db.getSnapshot() as BoardSnapshot;
    const deck = renderSlot(
      {
        component: () =>
          React.createElement(DecisionFocusDeck, {
            open: true,
            onClose: () => undefined,
            snapshot: snap,
            projectId: null,
            locale: "ar",
          }),
      },
      {},
      { rpc: {} },
    );
    expect(document.body.textContent).toContain("كل شيء يعمل ذاتياً الآن");
    expect(NON_WESTERN_DIGITS.test(document.body.textContent ?? "")).toBe(false);
    deck.unmount();
  });
});
