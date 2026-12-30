import { arabic } from "./arabic";
// Auto-synced verbatim from approved sound_audition.html (Zero zod).
export type SoundNote = {
  freq: number;
  freqEnd?: number;
  delay: number;
  duration: number;
  gain: number;
  type: OscillatorType;
  attack?: number;
  harmonicFreq?: number;
  harmonicGain?: number;
  harmonicType?: OscillatorType;
  lowpassHz?: number;
  highpassHz?: number;
};

export type SoundSampleSpec = {
  id: number;
  name: string;
  nameEn: string;
  desc: string;
  descEn: string;
  notes: readonly SoundNote[];
};

export const SOUND_VOLUME_MIN = 0;
export const SOUND_VOLUME_MAX = 150;
export const SOUND_SAMPLE_MIN = 1;
export const SOUND_SAMPLE_MAX = 10;

export const CROSS_PLUGIN_SOUND_LOCK_KEY = "cc-cp-sound-lock:v1";
export const CROSS_PLUGIN_SOUND_CHANNEL = "cc-cp-sound-bus:v1";

export type CrossPluginSoundSource = "chat-personas" | "executive-center";

export type CrossPluginSoundLockRecord = {
  source: CrossPluginSoundSource;
  kind: string;
  threadId: string;
  at: number;
};

let sharedChannel: BroadcastChannel | null = null;
let lastBroadcastLock: CrossPluginSoundLockRecord | null = null;

function ensureSoundChannel(): BroadcastChannel | null {
  if (typeof BroadcastChannel !== "function") return null;
  if (!sharedChannel) {
    try {
      sharedChannel = new BroadcastChannel(CROSS_PLUGIN_SOUND_CHANNEL);
      sharedChannel.addEventListener("message", (event) => {
        const data = event.data as CrossPluginSoundLockRecord | null;
        if (
          data &&
          typeof data === "object" &&
          typeof data.source === "string" &&
          typeof data.kind === "string" &&
          typeof data.threadId === "string" &&
          typeof data.at === "number" &&
          Number.isFinite(data.at)
        ) {
          if (!lastBroadcastLock || data.at >= lastBroadcastLock.at) {
            lastBroadcastLock = data;
          }
        }
      });
    } catch {
      return null;
    }
  }
  return sharedChannel;
}

function readSharedLock(): CrossPluginSoundLockRecord | null {
  let stored: CrossPluginSoundLockRecord | null = null;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      const raw = window.localStorage.getItem(CROSS_PLUGIN_SOUND_LOCK_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as CrossPluginSoundLockRecord;
        if (
          parsed &&
          typeof parsed.source === "string" &&
          typeof parsed.kind === "string" &&
          typeof parsed.threadId === "string" &&
          typeof parsed.at === "number" &&
          Number.isFinite(parsed.at)
        ) {
          stored = parsed;
        }
      }
    }
  } catch {
    stored = null;
  }
  if (!stored) return lastBroadcastLock;
  if (!lastBroadcastLock) return stored;
  return stored.at >= lastBroadcastLock.at ? stored : lastBroadcastLock;
}

function writeSharedLock(record: CrossPluginSoundLockRecord): void {
  lastBroadcastLock = record;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(CROSS_PLUGIN_SOUND_LOCK_KEY, JSON.stringify(record));
    }
  } catch {
    // Ignore storage quota/sandbox errors.
  }
  try {
    ensureSoundChannel()?.postMessage(record);
  } catch {
    // Ignore BroadcastChannel errors.
  }
}

export function resetCrossPluginSoundLock(): void {
  lastBroadcastLock = null;
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.removeItem(CROSS_PLUGIN_SOUND_LOCK_KEY);
    }
  } catch {
    // Ignore.
  }
}

/**
 * Shared dedupe lock across `chat-personas`, `executive-center`, and browser tabs.
 * Prevents duplicate overlapping chimes for the same event or across plugins.
 */
export function tryAcquireCrossPluginSoundLock(input: {
  source: CrossPluginSoundSource;
  kind: string;
  threadId?: string;
  now?: number;
}): boolean {
  ensureSoundChannel();
  const now = input.now ?? Date.now();
  const threadId = input.threadId ?? "";
  const prev = readSharedLock();

  if (prev && now >= prev.at) {
    const elapsed = now - prev.at;
    // Escalation alerts always ring unless another escalation just rang within 1800ms.
    if (input.kind === "escalation" || input.kind === "cc_escalation") {
      if ((prev.kind === "escalation" || prev.kind === "cc_escalation") && elapsed < 1800) {
        return false;
      }
    } else {
      // Same thread + same event kind within 2500ms.
      if (threadId && prev.threadId === threadId && prev.kind === input.kind && elapsed < 2500) {
        return false;
      }
      // `done` shortly after `attention` on the same thread.
      if (
        input.kind === "done" &&
        prev.kind === "attention" &&
        threadId &&
        prev.threadId === threadId &&
        elapsed < 2500
      ) {
        return false;
      }
      // Avoid chat-personas chiming right after Executive Center approval/escalation.
      if (
        input.source === "chat-personas" &&
        prev.source === "executive-center" &&
        (prev.kind === "cc_approval" ||
          prev.kind === "approval" ||
          prev.kind === "cc_escalation" ||
          prev.kind === "escalation") &&
        elapsed < 1800
      ) {
        return false;
      }
      // Prevent simultaneous double chimes from different sources within 350ms.
      if (prev.source !== input.source && elapsed < 350) {
        return false;
      }
    }
  }

  writeSharedLock({ source: input.source, kind: input.kind, threadId, at: now });
  return true;
}

/**
 * Plays a loud, studio-limited Web Audio recipe through a soft DynamicsCompressor
 * (`threshold: -6 dB, knee: 12, ratio: 8, attack: 0.003, release: 0.12`).
 * Supports boost up to 150% without harsh clipping and guards missing APIs in test mocks.
 */
export function scheduleLoudRecipe(
  ctx: AudioContext,
  notes: readonly SoundNote[],
  volumePercent: number,
): boolean {
  const clampedVol = Math.max(SOUND_VOLUME_MIN, Math.min(SOUND_VOLUME_MAX, volumePercent)) / 100;
  if (clampedVol <= 0 || notes.length === 0) return false;

  if (ctx.state === "suspended" && typeof ctx.resume === "function") {
    void ctx.resume().catch(() => undefined);
  }

  const now = ctx.currentTime;
  const master = ctx.createGain();
  master.gain.setValueAtTime(clampedVol * 0.92, now);

  if (typeof ctx.createDynamicsCompressor === "function") {
    const compressor = ctx.createDynamicsCompressor();
    compressor.threshold.setValueAtTime(-6, now);
    compressor.knee.setValueAtTime(12, now);
    compressor.ratio.setValueAtTime(8, now);
    compressor.attack.setValueAtTime(0.003, now);
    compressor.release.setValueAtTime(0.12, now);
    master.connect(compressor);
    compressor.connect(ctx.destination);
  } else {
    master.connect(ctx.destination);
  }

  const startTime = now + 0.015;
  for (const note of notes) {
    const osc = ctx.createOscillator();
    const env = ctx.createGain();
    const t0 = startTime + (note.delay || 0);
    const attack = Math.max(0.002, note.attack ?? 0.006);
    const duration = Math.max(0.04, note.duration || 0.2);
    const attackEnd = t0 + attack;
    const stopAt = t0 + duration;

    osc.type = note.type;
    osc.frequency.setValueAtTime(Math.max(40, note.freq), t0);
    if (
      note.freqEnd &&
      note.freqEnd > 40 &&
      typeof osc.frequency.exponentialRampToValueAtTime === "function"
    ) {
      osc.frequency.exponentialRampToValueAtTime(note.freqEnd, stopAt);
    }

    env.gain.setValueAtTime(0.0001, t0);
    env.gain.exponentialRampToValueAtTime(Math.max(0.001, note.gain), attackEnd);
    env.gain.exponentialRampToValueAtTime(0.0001, stopAt);

    let chainHead: AudioNode = env;
    if (note.highpassHz && typeof ctx.createBiquadFilter === "function") {
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.setValueAtTime(note.highpassHz, t0);
      chainHead.connect(hp);
      chainHead = hp;
    }
    if (note.lowpassHz && typeof ctx.createBiquadFilter === "function") {
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.setValueAtTime(note.lowpassHz, t0);
      chainHead.connect(lp);
      chainHead = lp;
    }

    osc.connect(env);
    chainHead.connect(master);
    osc.start(t0);
    osc.stop(stopAt + 0.025);

    if (note.harmonicFreq && note.harmonicGain) {
      const harmOsc = ctx.createOscillator();
      const harmEnv = ctx.createGain();
      harmOsc.type = note.harmonicType ?? "sine";
      harmOsc.frequency.setValueAtTime(note.harmonicFreq, t0);
      harmEnv.gain.setValueAtTime(0.0001, t0);
      harmEnv.gain.exponentialRampToValueAtTime(Math.max(0.001, note.harmonicGain), attackEnd);
      harmEnv.gain.exponentialRampToValueAtTime(0.0001, stopAt);
      harmOsc.connect(harmEnv);
      harmEnv.connect(chainHead === env ? master : chainHead);
      harmOsc.start(t0);
      harmOsc.stop(stopAt + 0.025);
    }
  }
  return true;
}

export type CcSoundKind = "approval" | "escalation" | "milestone";
export type CcAwarenessKind = CcSoundKind | "team" | "takeover" | "interaction" | "harness";

export const DEFAULT_CC_SOUND_SAMPLES: Record<CcSoundKind, number> = {
  approval: 1,
  escalation: 8,
  milestone: 4,
};

export const CC_AWARENESS_PREFS_KEY = "cc-awareness-prefs:v1";

export type CcAwarenessPrefs = {
  enabled: boolean;
  volume: number;
  approvalSample: number;
  escalationSample: number;
  milestoneSample: number;
  mutedUntilMs: number | null;
};

export const DEFAULT_CC_AWARENESS_PREFS: CcAwarenessPrefs = {
  enabled: true,
  volume: 100,
  approvalSample: 1,
  escalationSample: 8,
  milestoneSample: 4,
  mutedUntilMs: null,
};

export const CC_SOUND_SAMPLES: Record<CcSoundKind, readonly SoundSampleSpec[]> = {
  "approval": [
    {
      "id": 1,
      "name": arabic`ختم اعتماد ملكي`,
      "nameEn": "Royal Approval Stamp",
      "desc": arabic`رباعية صاعدة واثقة بنبرة جرسية واضحة`,
      "descEn": "Confident ascending four-note chime",
      "notes": [
        {
          "freq": 392,
          "delay": 0,
          "duration": 0.16,
          "gain": 0.68,
          "type": "sine",
          "harmonicFreq": 784,
          "harmonicGain": 0.24
        },
        {
          "freq": 493.88,
          "delay": 0.075,
          "duration": 0.18,
          "gain": 0.72,
          "type": "sine",
          "harmonicFreq": 987.77,
          "harmonicGain": 0.22
        },
        {
          "freq": 587.33,
          "delay": 0.15,
          "duration": 0.2,
          "gain": 0.74,
          "type": "triangle",
          "lowpassHz": 3000
        },
        {
          "freq": 783.99,
          "delay": 0.23,
          "duration": 0.42,
          "gain": 0.82,
          "type": "sine",
          "harmonicFreq": 1567.98,
          "harmonicGain": 0.28
        }
      ]
    },
    {
      "id": 2,
      "name": arabic`جرس القيادة التنفيذي`,
      "nameEn": "Executive Desk Bell",
      "desc": arabic`نغمتان فخمتان رنانتان بتوافق غني`,
      "descEn": "Two rich resonant executive tones",
      "notes": [
        {
          "freq": 523.25,
          "delay": 0,
          "duration": 0.26,
          "gain": 0.78,
          "type": "sine",
          "attack": 0.004,
          "harmonicFreq": 1046.5,
          "harmonicGain": 0.3
        },
        {
          "freq": 783.99,
          "delay": 0.115,
          "duration": 0.46,
          "gain": 0.84,
          "type": "sine",
          "attack": 0.004,
          "harmonicFreq": 1567.98,
          "harmonicGain": 0.32,
          "lowpassHz": 3800
        },
        {
          "freq": 1174.66,
          "delay": 0.125,
          "duration": 0.26,
          "gain": 0.36,
          "type": "triangle",
          "lowpassHz": 3600
        }
      ]
    },
    {
      "id": 3,
      "name": arabic`إشعار جاهزية فوري`,
      "nameEn": "Instant Ready Ping",
      "desc": arabic`ثلاثية دافئة ومستقرة تدعو للمراجعة`,
      "descEn": "Warm stable three-note review prompt",
      "notes": [
        {
          "freq": 440,
          "delay": 0,
          "duration": 0.16,
          "gain": 0.72,
          "type": "triangle",
          "lowpassHz": 2400,
          "harmonicFreq": 880,
          "harmonicGain": 0.2
        },
        {
          "freq": 659.25,
          "delay": 0.095,
          "duration": 0.18,
          "gain": 0.76,
          "type": "sine",
          "harmonicFreq": 1318.5,
          "harmonicGain": 0.22
        },
        {
          "freq": 880,
          "delay": 0.195,
          "duration": 0.34,
          "gain": 0.8,
          "type": "sine",
          "harmonicFreq": 1760,
          "harmonicGain": 0.24
        }
      ]
    },
    {
      "id": 4,
      "name": arabic`ماريمبا القرار`,
      "nameEn": "Decision Marimba",
      "desc": arabic`أربع طرقات دافئة متصاعدة بنعومة`,
      "descEn": "Four soft ascending marimba taps",
      "notes": [
        {
          "freq": 349.23,
          "delay": 0,
          "duration": 0.13,
          "gain": 0.8,
          "type": "triangle",
          "attack": 0.003,
          "lowpassHz": 1800,
          "harmonicFreq": 698.46,
          "harmonicGain": 0.22
        },
        {
          "freq": 440,
          "delay": 0.075,
          "duration": 0.13,
          "gain": 0.8,
          "type": "triangle",
          "attack": 0.003,
          "lowpassHz": 2000,
          "harmonicFreq": 880,
          "harmonicGain": 0.2
        },
        {
          "freq": 523.25,
          "delay": 0.15,
          "duration": 0.14,
          "gain": 0.82,
          "type": "triangle",
          "attack": 0.003,
          "lowpassHz": 2300,
          "harmonicFreq": 1046.5,
          "harmonicGain": 0.2
        },
        {
          "freq": 698.46,
          "delay": 0.225,
          "duration": 0.28,
          "gain": 0.84,
          "type": "triangle",
          "attack": 0.003,
          "lowpassHz": 2600,
          "harmonicFreq": 1396.9,
          "harmonicGain": 0.22
        }
      ]
    },
    {
      "id": 5,
      "name": arabic`جرس مكتب تنفيذي`,
      "nameEn": "Crystal Office Chime",
      "desc": arabic`رنة كريستالية واضحة متزنة وطويلة`,
      "descEn": "Balanced crisp crystal tone",
      "notes": [
        {
          "freq": 587.33,
          "delay": 0,
          "duration": 0.22,
          "gain": 0.78,
          "type": "sine",
          "attack": 0.004,
          "harmonicFreq": 1174.66,
          "harmonicGain": 0.26
        },
        {
          "freq": 880,
          "delay": 0.11,
          "duration": 0.44,
          "gain": 0.82,
          "type": "sine",
          "attack": 0.004,
          "harmonicFreq": 1760,
          "harmonicGain": 0.26,
          "lowpassHz": 3900
        }
      ]
    },
    {
      "id": 6,
      "name": arabic`إشارة مراجعة مشرقة`,
      "nameEn": "Bright Review Signal",
      "desc": arabic`نغمة ثلاثية بختام مفتوح للانتباه`,
      "descEn": "Three-note cue with open ending",
      "notes": [
        {
          "freq": 659.25,
          "delay": 0,
          "duration": 0.15,
          "gain": 0.74,
          "type": "sine"
        },
        {
          "freq": 830.61,
          "delay": 0.085,
          "duration": 0.16,
          "gain": 0.76,
          "type": "sine"
        },
        {
          "freq": 987.77,
          "delay": 0.17,
          "duration": 0.34,
          "gain": 0.8,
          "type": "triangle",
          "harmonicFreq": 1975.5,
          "harmonicGain": 0.22,
          "lowpassHz": 3500
        }
      ]
    },
    {
      "id": 7,
      "name": arabic`وتر اعتماد متكامل`,
      "nameEn": "Full Approval Chord",
      "desc": arabic`نغمتان متتاليتان ثم وتر كامل فخم`,
      "descEn": "Two lead notes into a lush chord",
      "notes": [
        {
          "freq": 392,
          "delay": 0,
          "duration": 0.16,
          "gain": 0.72,
          "type": "triangle",
          "lowpassHz": 2400,
          "harmonicFreq": 784,
          "harmonicGain": 0.18
        },
        {
          "freq": 587.33,
          "delay": 0.095,
          "duration": 0.18,
          "gain": 0.74,
          "type": "sine"
        },
        {
          "freq": 783.99,
          "delay": 0.19,
          "duration": 0.4,
          "gain": 0.62,
          "type": "sine",
          "harmonicFreq": 1567.98,
          "harmonicGain": 0.18
        },
        {
          "freq": 987.77,
          "delay": 0.2,
          "duration": 0.4,
          "gain": 0.56,
          "type": "sine"
        }
      ]
    },
    {
      "id": 8,
      "name": arabic`دعوة توقيع هادئة`,
      "nameEn": "Calm Sign-Off Cue",
      "desc": arabic`قفزة سلسة دافئة ومسموعة جداً`,
      "descEn": "Smooth audible warm interval leap",
      "notes": [
        {
          "freq": 466.16,
          "delay": 0,
          "duration": 0.2,
          "gain": 0.74,
          "type": "sine",
          "harmonicFreq": 932.33,
          "harmonicGain": 0.2
        },
        {
          "freq": 698.46,
          "delay": 0.1,
          "duration": 0.22,
          "gain": 0.76,
          "type": "sine",
          "harmonicFreq": 1396.9,
          "harmonicGain": 0.2
        },
        {
          "freq": 932.33,
          "delay": 0.205,
          "duration": 0.36,
          "gain": 0.8,
          "type": "sine",
          "harmonicFreq": 1864.66,
          "harmonicGain": 0.22
        }
      ]
    },
    {
      "id": 9,
      "name": arabic`نبضة جاهزية عصرية`,
      "nameEn": "Modern Ready Pulse",
      "desc": arabic`إيقاع ثلاثي سريع ومرتّب ومميز`,
      "descEn": "Fast crisp three-beat rhythm",
      "notes": [
        {
          "freq": 523.25,
          "delay": 0,
          "duration": 0.11,
          "gain": 0.74,
          "type": "sine",
          "attack": 0.003
        },
        {
          "freq": 587.33,
          "delay": 0.08,
          "duration": 0.11,
          "gain": 0.76,
          "type": "sine",
          "attack": 0.003
        },
        {
          "freq": 783.99,
          "delay": 0.16,
          "duration": 0.3,
          "gain": 0.82,
          "type": "triangle",
          "lowpassHz": 3200,
          "harmonicFreq": 1567.98,
          "harmonicGain": 0.2
        }
      ]
    },
    {
      "id": 10,
      "name": arabic`جرس إشعار كلاسيكي`,
      "nameEn": "Classic Notice Bell",
      "desc": arabic`رنتان متزنتان بنقاء عالٍ ووضوح تام`,
      "descEn": "Two pure balanced bell chimes",
      "notes": [
        {
          "freq": 698.46,
          "delay": 0,
          "duration": 0.2,
          "gain": 0.78,
          "type": "sine",
          "harmonicFreq": 1396.91,
          "harmonicGain": 0.24
        },
        {
          "freq": 1046.5,
          "delay": 0.13,
          "duration": 0.38,
          "gain": 0.82,
          "type": "sine",
          "harmonicFreq": 2093,
          "harmonicGain": 0.24
        }
      ]
    }
  ],
  "escalation": [
    {
      "id": 1,
      "name": arabic`منارة طوارئ مزدوجة`,
      "nameEn": "Dual Beacon Alert",
      "desc": arabic`نبضتان متكررتان صاعدتان لا يمكن تفويتهما`,
      "descEn": "Two ascending pulses you cannot miss",
      "notes": [
        {
          "freq": 880,
          "freqEnd": 1174.66,
          "delay": 0,
          "duration": 0.14,
          "gain": 0.86,
          "type": "triangle",
          "attack": 0.003,
          "lowpassHz": 3000
        },
        {
          "freq": 880,
          "freqEnd": 1174.66,
          "delay": 0.19,
          "duration": 0.18,
          "gain": 0.88,
          "type": "triangle",
          "attack": 0.003,
          "lowpassHz": 3200,
          "harmonicFreq": 1760,
          "harmonicGain": 0.22
        }
      ]
    },
    {
      "id": 2,
      "name": arabic`نداء قائد عاجل`,
      "nameEn": "Urgent Lead Call",
      "desc": arabic`رباعية عالية الوضوح ذات إيقاع حازم`,
      "descEn": "Clear assertive four-note cadence",
      "notes": [
        {
          "freq": 880,
          "delay": 0,
          "duration": 0.095,
          "gain": 0.84,
          "type": "sine",
          "attack": 0.003,
          "harmonicFreq": 1760,
          "harmonicGain": 0.24
        },
        {
          "freq": 659.25,
          "delay": 0.095,
          "duration": 0.095,
          "gain": 0.8,
          "type": "sine",
          "attack": 0.003
        },
        {
          "freq": 880,
          "delay": 0.19,
          "duration": 0.095,
          "gain": 0.84,
          "type": "sine",
          "attack": 0.003
        },
        {
          "freq": 1046.5,
          "delay": 0.285,
          "duration": 0.26,
          "gain": 0.88,
          "type": "triangle",
          "attack": 0.003,
          "lowpassHz": 3400,
          "harmonicFreq": 2093,
          "harmonicGain": 0.22
        }
      ]
    },
    {
      "id": 3,
      "name": arabic`جرس أولوية قصوى`,
      "nameEn": "Top Priority Bell",
      "desc": arabic`رنة معدنية حاضرة متكررة مرتين`,
      "descEn": "Double resonant metallic ring",
      "notes": [
        {
          "freq": 1046.5,
          "delay": 0,
          "duration": 0.15,
          "gain": 0.56,
          "type": "sine"
        },
        {
          "freq": 783.99,
          "delay": 0,
          "duration": 0.15,
          "gain": 0.56,
          "type": "triangle",
          "lowpassHz": 3000
        },
        {
          "freq": 1046.5,
          "delay": 0.19,
          "duration": 0.24,
          "gain": 0.6,
          "type": "sine",
          "harmonicFreq": 2093,
          "harmonicGain": 0.16
        },
        {
          "freq": 783.99,
          "delay": 0.19,
          "duration": 0.24,
          "gain": 0.58,
          "type": "triangle",
          "lowpassHz": 3000
        }
      ]
    },
    {
      "id": 4,
      "name": arabic`إشارة رادار عاجلة`,
      "nameEn": "Radar Escalation",
      "desc": arabic`ثلاث نبضات سريعة متصاعدة بحدة متزنة`,
      "descEn": "Three quick rising alert pings",
      "notes": [
        {
          "freq": 739.99,
          "delay": 0,
          "duration": 0.09,
          "gain": 0.82,
          "type": "square",
          "attack": 0.003,
          "lowpassHz": 2200,
          "highpassHz": 480
        },
        {
          "freq": 987.77,
          "delay": 0.095,
          "duration": 0.09,
          "gain": 0.84,
          "type": "square",
          "attack": 0.003,
          "lowpassHz": 2400,
          "highpassHz": 480
        },
        {
          "freq": 1318.51,
          "delay": 0.19,
          "duration": 0.24,
          "gain": 0.86,
          "type": "sine",
          "attack": 0.003,
          "harmonicFreq": 2637,
          "harmonicGain": 0.22
        }
      ]
    },
    {
      "id": 5,
      "name": arabic`تنبيه غرفة العمليات`,
      "nameEn": "Ops Room Alert",
      "desc": arabic`نغمتان متناوبتان عاليتا النقاء والحضور`,
      "descEn": "Two alternating high-clarity tones",
      "notes": [
        {
          "freq": 932.33,
          "delay": 0,
          "duration": 0.105,
          "gain": 0.82,
          "type": "sine",
          "attack": 0.003
        },
        {
          "freq": 698.46,
          "delay": 0.105,
          "duration": 0.105,
          "gain": 0.78,
          "type": "sine",
          "attack": 0.003
        },
        {
          "freq": 932.33,
          "delay": 0.21,
          "duration": 0.105,
          "gain": 0.84,
          "type": "sine",
          "attack": 0.003
        },
        {
          "freq": 698.46,
          "delay": 0.315,
          "duration": 0.22,
          "gain": 0.8,
          "type": "triangle",
          "lowpassHz": 2600
        }
      ]
    },
    {
      "id": 6,
      "name": arabic`صافرة تدخل مصفّاة`,
      "nameEn": "Clean Siren Cue",
      "desc": arabic`انزلاقان صاعدان حاسمان لشدّ الانتباه`,
      "descEn": "Two decisive rising sweeps",
      "notes": [
        {
          "freq": 620,
          "freqEnd": 1050,
          "delay": 0,
          "duration": 0.16,
          "gain": 0.82,
          "type": "sawtooth",
          "attack": 0.004,
          "lowpassHz": 2100
        },
        {
          "freq": 620,
          "freqEnd": 1120,
          "delay": 0.21,
          "duration": 0.2,
          "gain": 0.85,
          "type": "sawtooth",
          "attack": 0.004,
          "lowpassHz": 2300
        }
      ]
    },
    {
      "id": 7,
      "name": arabic`طرق عاجل ثلاثي`,
      "nameEn": "Triple Urgent Knock",
      "desc": arabic`ثلاث طرقات حادة وواضحة بإيقاع عاجل`,
      "descEn": "Three sharp unmistakable taps",
      "notes": [
        {
          "freq": 880,
          "delay": 0,
          "duration": 0.075,
          "gain": 0.84,
          "type": "triangle",
          "attack": 0.002,
          "lowpassHz": 2700,
          "harmonicFreq": 1760,
          "harmonicGain": 0.24
        },
        {
          "freq": 880,
          "delay": 0.105,
          "duration": 0.075,
          "gain": 0.84,
          "type": "triangle",
          "attack": 0.002,
          "lowpassHz": 2700,
          "harmonicFreq": 1760,
          "harmonicGain": 0.24
        },
        {
          "freq": 1174.66,
          "delay": 0.21,
          "duration": 0.22,
          "gain": 0.88,
          "type": "triangle",
          "attack": 0.002,
          "lowpassHz": 3200,
          "harmonicFreq": 2349.3,
          "harmonicGain": 0.22
        }
      ]
    },
    {
      "id": 8,
      "name": arabic`تنبيه استغاثة نقي`,
      "nameEn": "Pure Distress Signal",
      "desc": arabic`إيقاع ثلاثي قصير وطويل واضح عن بُعد`,
      "descEn": "Clear short-long three-beat beacon",
      "notes": [
        {
          "freq": 783.99,
          "delay": 0,
          "duration": 0.1,
          "gain": 0.82,
          "type": "sine",
          "attack": 0.003,
          "harmonicFreq": 1567.98,
          "harmonicGain": 0.2
        },
        {
          "freq": 1046.5,
          "delay": 0.105,
          "duration": 0.1,
          "gain": 0.84,
          "type": "sine",
          "attack": 0.003
        },
        {
          "freq": 1567.98,
          "delay": 0.21,
          "duration": 0.34,
          "gain": 0.82,
          "type": "sine",
          "attack": 0.004,
          "lowpassHz": 4000
        }
      ]
    },
    {
      "id": 9,
      "name": arabic`نبضة إنذار متزنة`,
      "nameEn": "Balanced Alert Pulse",
      "desc": arabic`تحذير تقني قوي بدون قسوة مزعجة`,
      "descEn": "Firm technical warning without harshness",
      "notes": [
        {
          "freq": 659.25,
          "delay": 0,
          "duration": 0.1,
          "gain": 0.8,
          "type": "triangle",
          "lowpassHz": 2400
        },
        {
          "freq": 880,
          "delay": 0.095,
          "duration": 0.1,
          "gain": 0.82,
          "type": "triangle",
          "lowpassHz": 2600
        },
        {
          "freq": 659.25,
          "delay": 0.19,
          "duration": 0.1,
          "gain": 0.8,
          "type": "triangle",
          "lowpassHz": 2400
        },
        {
          "freq": 1174.66,
          "delay": 0.29,
          "duration": 0.26,
          "gain": 0.86,
          "type": "sine",
          "harmonicFreq": 2349.3,
          "harmonicGain": 0.18
        }
      ]
    },
    {
      "id": 10,
      "name": arabic`نداء عاجل عميق وعالٍ`,
      "nameEn": "Deep-High Urgent Call",
      "desc": arabic`تباين قوي بين نغمة عميقة وأخرى عالية`,
      "descEn": "Strong contrast between low and high tones",
      "notes": [
        {
          "freq": 440,
          "delay": 0,
          "duration": 0.11,
          "gain": 0.82,
          "type": "triangle",
          "harmonicFreq": 880,
          "harmonicGain": 0.28,
          "lowpassHz": 1800
        },
        {
          "freq": 1108.73,
          "delay": 0.105,
          "duration": 0.12,
          "gain": 0.82,
          "type": "sine",
          "attack": 0.003
        },
        {
          "freq": 440,
          "delay": 0.225,
          "duration": 0.11,
          "gain": 0.82,
          "type": "triangle",
          "harmonicFreq": 880,
          "harmonicGain": 0.28,
          "lowpassHz": 1800
        },
        {
          "freq": 1318.51,
          "delay": 0.33,
          "duration": 0.28,
          "gain": 0.86,
          "type": "sine",
          "attack": 0.003
        }
      ]
    }
  ],
  "milestone": [
    {
      "id": 1,
      "name": arabic`تتويج معلم قصير`,
      "nameEn": "Short Milestone Fanfare",
      "desc": arabic`قوس نغمي احتفالي من 4 نغمات واضحة`,
      "descEn": "Celebratory four-note arc",
      "notes": [
        {
          "freq": 523.25,
          "delay": 0,
          "duration": 0.16,
          "gain": 0.68,
          "type": "sine",
          "harmonicFreq": 1046.5,
          "harmonicGain": 0.2
        },
        {
          "freq": 659.25,
          "delay": 0.075,
          "duration": 0.17,
          "gain": 0.72,
          "type": "sine"
        },
        {
          "freq": 783.99,
          "delay": 0.15,
          "duration": 0.2,
          "gain": 0.76,
          "type": "triangle",
          "lowpassHz": 3200
        },
        {
          "freq": 1046.5,
          "delay": 0.225,
          "duration": 0.44,
          "gain": 0.84,
          "type": "sine",
          "harmonicFreq": 2093,
          "harmonicGain": 0.26
        }
      ]
    },
    {
      "id": 2,
      "name": arabic`رنة إنجاز بلّورية`,
      "nameEn": "Crystal Achievement",
      "desc": arabic`أربع نغمات زجاجية صاعدة متلألئة`,
      "descEn": "Four sparkling rising glass tones",
      "notes": [
        {
          "freq": 587.33,
          "delay": 0,
          "duration": 0.18,
          "gain": 0.66,
          "type": "sine",
          "harmonicFreq": 1760,
          "harmonicGain": 0.16
        },
        {
          "freq": 739.99,
          "delay": 0.07,
          "duration": 0.18,
          "gain": 0.7,
          "type": "sine"
        },
        {
          "freq": 880,
          "delay": 0.14,
          "duration": 0.2,
          "gain": 0.74,
          "type": "sine"
        },
        {
          "freq": 1174.66,
          "delay": 0.215,
          "duration": 0.46,
          "gain": 0.82,
          "type": "sine",
          "harmonicFreq": 2349.3,
          "harmonicGain": 0.24
        }
      ]
    },
    {
      "id": 3,
      "name": arabic`نغمة تحديث فريق`,
      "nameEn": "Team Update Chime",
      "desc": arabic`نغمتان ناعمتان ثم استقرار مشرق متزن`,
      "descEn": "Two soft notes with bright resolve",
      "notes": [
        {
          "freq": 392,
          "delay": 0,
          "duration": 0.18,
          "gain": 0.72,
          "type": "sine",
          "harmonicFreq": 784,
          "harmonicGain": 0.2
        },
        {
          "freq": 493.88,
          "delay": 0.095,
          "duration": 0.2,
          "gain": 0.74,
          "type": "sine",
          "harmonicFreq": 987.77,
          "harmonicGain": 0.2
        },
        {
          "freq": 587.33,
          "delay": 0.19,
          "duration": 0.36,
          "gain": 0.8,
          "type": "triangle",
          "lowpassHz": 2800,
          "harmonicFreq": 1174.66,
          "harmonicGain": 0.24
        }
      ]
    },
    {
      "id": 4,
      "name": arabic`مقطوعة إنجاز تنفيذية`,
      "nameEn": "Executive Done Suite",
      "desc": arabic`صعود سلس ينتهي بوتر دافئ ومشرق`,
      "descEn": "Smooth rise into a warm bright chord",
      "notes": [
        {
          "freq": 349.23,
          "delay": 0,
          "duration": 0.18,
          "gain": 0.68,
          "type": "sine",
          "harmonicFreq": 698.46,
          "harmonicGain": 0.2
        },
        {
          "freq": 440,
          "delay": 0.075,
          "duration": 0.2,
          "gain": 0.72,
          "type": "sine"
        },
        {
          "freq": 523.25,
          "delay": 0.15,
          "duration": 0.22,
          "gain": 0.76,
          "type": "triangle",
          "lowpassHz": 2800
        },
        {
          "freq": 698.46,
          "delay": 0.23,
          "duration": 0.46,
          "gain": 0.66,
          "type": "sine",
          "harmonicFreq": 1396.9,
          "harmonicGain": 0.2
        },
        {
          "freq": 880,
          "delay": 0.24,
          "duration": 0.44,
          "gain": 0.6,
          "type": "sine",
          "harmonicFreq": 1760,
          "harmonicGain": 0.18
        }
      ]
    },
    {
      "id": 5,
      "name": arabic`شرارة تقدم سريعة`,
      "nameEn": "Quick Progress Spark",
      "desc": arabic`صعود خماسي خفيف وسريع مليء بالحيوية`,
      "descEn": "Lively five-note upward flutter",
      "notes": [
        {
          "freq": 523.25,
          "delay": 0,
          "duration": 0.12,
          "gain": 0.66,
          "type": "sine"
        },
        {
          "freq": 587.33,
          "delay": 0.055,
          "duration": 0.12,
          "gain": 0.68,
          "type": "sine"
        },
        {
          "freq": 659.25,
          "delay": 0.11,
          "duration": 0.13,
          "gain": 0.72,
          "type": "sine"
        },
        {
          "freq": 783.99,
          "delay": 0.165,
          "duration": 0.15,
          "gain": 0.74,
          "type": "triangle",
          "lowpassHz": 3200
        },
        {
          "freq": 1046.5,
          "delay": 0.225,
          "duration": 0.38,
          "gain": 0.82,
          "type": "sine",
          "harmonicFreq": 2093,
          "harmonicGain": 0.2
        }
      ]
    },
    {
      "id": 6,
      "name": arabic`جرس ترقية حديث`,
      "nameEn": "Modern Level-Up Bell",
      "desc": arabic`قفزتان نقيتان واسعتان للأعلى`,
      "descEn": "Two pure wide upward leaps",
      "notes": [
        {
          "freq": 659.25,
          "delay": 0,
          "duration": 0.15,
          "gain": 0.74,
          "type": "sine",
          "harmonicFreq": 1318.5,
          "harmonicGain": 0.18
        },
        {
          "freq": 987.77,
          "delay": 0.095,
          "duration": 0.16,
          "gain": 0.76,
          "type": "sine"
        },
        {
          "freq": 1318.51,
          "delay": 0.19,
          "duration": 0.38,
          "gain": 0.8,
          "type": "sine",
          "harmonicFreq": 1975.5,
          "harmonicGain": 0.16,
          "lowpassHz": 4200
        }
      ]
    },
    {
      "id": 7,
      "name": arabic`ماريمبا الإنجاز`,
      "nameEn": "Achievement Marimba",
      "desc": arabic`ثلاث نقرات خشبية احتفالية دافئة`,
      "descEn": "Three warm celebratory wooden taps",
      "notes": [
        {
          "freq": 783.99,
          "delay": 0,
          "duration": 0.14,
          "gain": 0.82,
          "type": "triangle",
          "attack": 0.003,
          "lowpassHz": 2400,
          "harmonicFreq": 1567.98,
          "harmonicGain": 0.16
        },
        {
          "freq": 880,
          "delay": 0.085,
          "duration": 0.14,
          "gain": 0.82,
          "type": "triangle",
          "attack": 0.003,
          "lowpassHz": 2600
        },
        {
          "freq": 1174.66,
          "delay": 0.17,
          "duration": 0.32,
          "gain": 0.86,
          "type": "triangle",
          "attack": 0.003,
          "lowpassHz": 3200,
          "harmonicFreq": 2349.3,
          "harmonicGain": 0.18
        }
      ]
    },
    {
      "id": 8,
      "name": arabic`نغمة انضمام وكيل`,
      "nameEn": "Agent Joined Cue",
      "desc": arabic`ترحيب موسيقي قصير ومشرق لوكيل جديد`,
      "descEn": "Short bright musical welcome",
      "notes": [
        {
          "freq": 440,
          "delay": 0,
          "duration": 0.15,
          "gain": 0.7,
          "type": "sine"
        },
        {
          "freq": 554.37,
          "delay": 0.08,
          "duration": 0.15,
          "gain": 0.74,
          "type": "sine"
        },
        {
          "freq": 659.25,
          "delay": 0.16,
          "duration": 0.17,
          "gain": 0.76,
          "type": "triangle",
          "lowpassHz": 3000
        },
        {
          "freq": 880,
          "delay": 0.24,
          "duration": 0.38,
          "gain": 0.82,
          "type": "sine",
          "harmonicFreq": 1760,
          "harmonicGain": 0.24
        }
      ]
    },
    {
      "id": 9,
      "name": arabic`تحية معلم هادئة`,
      "nameEn": "Calm Milestone Salute",
      "desc": arabic`وتران متتابعان دافئان ومريحان للأذن`,
      "descEn": "Two gentle comfortable warm chords",
      "notes": [
        {
          "freq": 523.25,
          "delay": 0,
          "duration": 0.2,
          "gain": 0.56,
          "type": "sine"
        },
        {
          "freq": 783.99,
          "delay": 0.01,
          "duration": 0.2,
          "gain": 0.56,
          "type": "triangle",
          "lowpassHz": 2800
        },
        {
          "freq": 659.25,
          "delay": 0.18,
          "duration": 0.4,
          "gain": 0.6,
          "type": "sine"
        },
        {
          "freq": 1046.5,
          "delay": 0.19,
          "duration": 0.4,
          "gain": 0.6,
          "type": "sine",
          "harmonicFreq": 2093,
          "harmonicGain": 0.18
        }
      ]
    },
    {
      "id": 10,
      "name": arabic`إعلان نجاح مشرق`,
      "nameEn": "Bright Success Call",
      "desc": arabic`قفزة واثقة بتوافق غني ومُبهج`,
      "descEn": "Confident rich harmonic leap",
      "notes": [
        {
          "freq": 622.25,
          "delay": 0,
          "duration": 0.15,
          "gain": 0.7,
          "type": "sine"
        },
        {
          "freq": 783.99,
          "delay": 0.075,
          "duration": 0.15,
          "gain": 0.74,
          "type": "sine"
        },
        {
          "freq": 932.33,
          "delay": 0.15,
          "duration": 0.18,
          "gain": 0.76,
          "type": "triangle",
          "lowpassHz": 3300
        },
        {
          "freq": 1244.51,
          "delay": 0.23,
          "duration": 0.42,
          "gain": 0.82,
          "type": "sine",
          "harmonicFreq": 2489,
          "harmonicGain": 0.18,
          "lowpassHz": 4400
        }
      ]
    }
  ]
};

function clampSample(value: unknown, fallback: number): number {
  const num = typeof value === "number" && Number.isFinite(value) ? value : fallback;
  return Math.max(SOUND_SAMPLE_MIN, Math.min(SOUND_SAMPLE_MAX, Math.round(num)));
}

export function getCcSoundSample(
  kind: CcSoundKind,
  sampleId: number,
): SoundSampleSpec {
  const list = CC_SOUND_SAMPLES[kind];
  const clamped = clampSample(sampleId, DEFAULT_CC_SOUND_SAMPLES[kind]);
  return list.find((s) => s.id === clamped) ?? list[0]!;
}

export function normalizeCcAwarenessPrefs(raw: unknown): CcAwarenessPrefs {
  const input = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const volNum =
    typeof input.volume === "number" && Number.isFinite(input.volume)
      ? input.volume
      : DEFAULT_CC_AWARENESS_PREFS.volume;
  const muted =
    typeof input.mutedUntilMs === "number" && Number.isFinite(input.mutedUntilMs) && input.mutedUntilMs > 0
      ? input.mutedUntilMs
      : null;
  return {
    enabled:
      typeof input.enabled === "boolean" ? input.enabled : DEFAULT_CC_AWARENESS_PREFS.enabled,
    volume: Math.max(SOUND_VOLUME_MIN, Math.min(SOUND_VOLUME_MAX, Math.round(volNum))),
    approvalSample: clampSample(input.approvalSample, DEFAULT_CC_SOUND_SAMPLES.approval),
    escalationSample: clampSample(input.escalationSample, DEFAULT_CC_SOUND_SAMPLES.escalation),
    milestoneSample: clampSample(input.milestoneSample, DEFAULT_CC_SOUND_SAMPLES.milestone),
    mutedUntilMs: muted,
  };
}

export function readCcAwarenessPrefs(): CcAwarenessPrefs {
  try {
    if (typeof window === "undefined" || !window.localStorage) {
      return { ...DEFAULT_CC_AWARENESS_PREFS };
    }
    const raw = window.localStorage.getItem(CC_AWARENESS_PREFS_KEY);
    if (!raw) return { ...DEFAULT_CC_AWARENESS_PREFS };
    return normalizeCcAwarenessPrefs(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_CC_AWARENESS_PREFS };
  }
}

export function writeCcAwarenessPrefs(patch: Partial<CcAwarenessPrefs>): CcAwarenessPrefs {
  const next = normalizeCcAwarenessPrefs({ ...readCcAwarenessPrefs(), ...patch });
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.setItem(CC_AWARENESS_PREFS_KEY, JSON.stringify(next));
    }
  } catch {
    // Ignore storage errors.
  }
  return next;
}

let ccAudioCtx: AudioContext | null = null;

function getOrCreateCcAudioContext(): AudioContext | null {
  if (typeof window === "undefined") return null;
  const AudioCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtor) return null;
  if (!ccAudioCtx || ccAudioCtx.state === "closed") {
    ccAudioCtx = new AudioCtor();
  }
  return ccAudioCtx;
}

export function unlockCcAudioContext(): void {
  try {
    const ctx = getOrCreateCcAudioContext();
    if (ctx && ctx.state === "suspended" && typeof ctx.resume === "function") {
      void ctx.resume().catch(() => undefined);
    }
  } catch {
    // Ignore blocked audio contexts.
  }
}

export function playCcAwarenessSound(
  kind: CcAwarenessKind,
  opts?: { taskId?: string; projectId?: string; force?: boolean; prefs?: CcAwarenessPrefs },
): boolean {
  const prefs = opts?.prefs ?? readCcAwarenessPrefs();
  if (!opts?.force) {
    if (!prefs.enabled) return false;
    if (prefs.mutedUntilMs && prefs.mutedUntilMs > Date.now()) return false;
  }
  if (prefs.volume <= 0) return false;

  const soundKind: CcSoundKind =
    kind === "team" || kind === "harness"
      ? "milestone"
      : kind === "takeover" || kind === "interaction"
        ? "escalation"
        : kind;
  const sampleId =
    soundKind === "approval"
      ? prefs.approvalSample
      : soundKind === "escalation"
        ? prefs.escalationSample
        : prefs.milestoneSample;

  if (!opts?.force) {
    const acquired = tryAcquireCrossPluginSoundLock({
      source: "executive-center",
      kind: `cc_${soundKind}`,
      threadId: opts?.taskId ?? opts?.projectId ?? "",
    });
    if (!acquired) return false;
  }

  try {
    const ctx = getOrCreateCcAudioContext();
    if (!ctx) return false;
    const sample = getCcSoundSample(soundKind, sampleId);
    return scheduleLoudRecipe(ctx, sample.notes, prefs.volume);
  } catch {
    return false;
  }
}
