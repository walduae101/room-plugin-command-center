/** The share of the computer that all agents of Cloudroom together may use. 100 means no limit. */
export const MACHINE_LIMIT_CHOICES = [25, 50, 75, 100] as const;
export const DEFAULT_MACHINE_LIMIT = 50;

export type MachineLimitStatus = {
  percent: number;
  /** False where the computer cannot be limited (only Windows with up to 64 logical cores can). */
  supported: boolean;
  /** Logical cores the agents may use, and how many there are. */
  cores: number;
  totalCores: number;
  /** What all agents used at the last look, in percent of the whole computer. Null before the first look. */
  processorPercent: number | null;
  memoryPercent: number | null;
  /** New agents wait because the memory limit is reached. */
  holding: boolean;
  /** The last look failed: the limit may not be in force. */
  failed: boolean;
};

export function normalizeMachineLimit(value: unknown): number {
  const percent = Number(value);
  return (MACHINE_LIMIT_CHOICES as readonly number[]).includes(percent) ? percent : DEFAULT_MACHINE_LIMIT;
}
