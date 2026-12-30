import { describe, expect, it } from "vitest";
import {
  CC_SOUND_SAMPLES,
  DEFAULT_CC_AWARENESS_PREFS,
  DEFAULT_CC_SOUND_SAMPLES,
  playCcAwarenessSound,
  resetCrossPluginSoundLock,
} from "../src/shared/sound-catalog";
import {
  dismissAwarenessBanner,
  getAwarenessState,
  pushAwarenessEvent,
  resetAwarenessStoreForTest,
  updateAwarenessPrefs,
} from "../src/app/notifications-store";

describe("Executive Center awareness and studio sound catalog", () => {
  it("contains 3 events × 10 distinct samples matching user picks (#1, #8, #4)", () => {
    expect(DEFAULT_CC_SOUND_SAMPLES).toEqual({
      approval: 1,
      escalation: 8,
      milestone: 4,
    });
    for (const kind of ["approval", "escalation", "milestone"] as const) {
      expect(CC_SOUND_SAMPLES[kind]).toHaveLength(10);
      const names = new Set(CC_SOUND_SAMPLES[kind].map((s) => s.name));
      expect(names.size).toBe(10);
    }
    expect(CC_SOUND_SAMPLES.approval[0]?.name).toBe("ختم اعتماد ملكي");
    expect(CC_SOUND_SAMPLES.escalation[7]?.name).toBe("تنبيه استغاثة نقي");
    expect(CC_SOUND_SAMPLES.milestone[3]?.name).toBe("مقطوعة إنجاز تنفيذية");
  });

  it("plays all 30 Executive Center samples through Soft Limiter and respects snooze", () => {
    let compressorCreated = 0;
    let maxMasterGain = 0;
    const noop = () => {};
    class LimiterMockAudioContext {
      state = "running";
      currentTime = 0;
      destination = {};
      createDynamicsCompressor() {
        compressorCreated += 1;
        return {
          threshold: { setValueAtTime: noop },
          knee: { setValueAtTime: noop },
          ratio: { setValueAtTime: noop },
          attack: { setValueAtTime: noop },
          release: { setValueAtTime: noop },
          connect: noop,
        };
      }
      createOscillator() {
        return {
          type: "sine",
          frequency: { setValueAtTime: noop, exponentialRampToValueAtTime: noop },
          connect: noop,
          start: noop,
          stop: noop,
        };
      }
      createGain() {
        return {
          gain: {
            setValueAtTime: (val: number) => {
              if (val > maxMasterGain) maxMasterGain = val;
            },
            exponentialRampToValueAtTime: noop,
          },
          connect: noop,
        };
      }
      createBiquadFilter() {
        return {
          type: "lowpass",
          frequency: { setValueAtTime: noop },
          connect: noop,
        };
      }
      resume() {
        return Promise.resolve();
      }
    }

    const orig = (window as unknown as { AudioContext?: unknown }).AudioContext;
    (window as unknown as { AudioContext?: unknown }).AudioContext = LimiterMockAudioContext;
    try {
      for (const kind of ["approval", "escalation", "milestone"] as const) {
        for (const s of CC_SOUND_SAMPLES[kind]) {
          expect(
            playCcAwarenessSound(kind, {
              force: true,
              prefs: {
                ...DEFAULT_CC_AWARENESS_PREFS,
                approvalSample: s.id,
                escalationSample: s.id,
                milestoneSample: s.id,
              },
            }),
          ).toBe(true);
        }
      }
      expect(compressorCreated).toBe(30);
      expect(maxMasterGain).toBeGreaterThan(0.9);

      // Snoozed non-forced playback stays silent
      resetCrossPluginSoundLock();
      expect(
        playCcAwarenessSound("approval", {
          taskId: "t_snoozed",
          prefs: {
            ...DEFAULT_CC_AWARENESS_PREFS,
            mutedUntilMs: Date.now() + 60_000,
          },
        }),
      ).toBe(false);
    } finally {
      resetCrossPluginSoundLock();
      (window as unknown as { AudioContext?: unknown }).AudioContext = orig;
    }
  });

  it("says nothing about a change in the team", () => {
    resetAwarenessStoreForTest();
    updateAwarenessPrefs({ enabled: true, mutedUntilMs: null, volume: 100 });
    pushAwarenessEvent({ kind: "approval", projectId: "p1", taskId: "t1", title: "Review build", createdAt: 10_000 }, { skipSound: true });
    const { added, played } = pushAwarenessEvent({ kind: "team", projectId: "p1", title: "Agent retired: Ada", createdAt: 30_000 });
    expect([added, played]).toEqual([true, false]);
    expect(getAwarenessState().bannerItem?.title).toBe("Review build");
    resetAwarenessStoreForTest();
  });

  it("deduplicates rapid events, and the notice on the board can be put away", () => {
    resetAwarenessStoreForTest();
    updateAwarenessPrefs({ enabled: true, mutedUntilMs: null, volume: 100 });

    const first = pushAwarenessEvent(
      {
        kind: "approval",
        projectId: "p1",
        projectName: "Atlas",
        taskId: "t1",
        title: "Review build",
        reason: "Ready",
        createdAt: 10_000,
      },
      { skipSound: true },
    );
    expect(first.added).toBe(true);
    expect(getAwarenessState().bannerItem?.title).toBe("Review build");

    // Identical event within 4s deduplicates
    const dup = pushAwarenessEvent(
      {
        kind: "approval",
        projectId: "p1",
        projectName: "Atlas",
        taskId: "t1",
        title: "Review build",
        reason: "Ready",
        createdAt: 11_000,
      },
      { skipSound: true },
    );
    expect(dup.added).toBe(false);

    dismissAwarenessBanner();
    expect(getAwarenessState().bannerItem).toBeNull();
  });
});
