/** The longest text of each field that the owner writes: one number for the form and for the contract. */
export const FIELD_LIMITS = {
  ownerMessage: 8000,
  projectGoal: 8000,
  milestoneTitle: 200,
  taskTitle: 200,
  taskTarget: 4000,
  subtaskTitle: 1000,
  steering: 2000,
  changeRequest: 2000,
  approvalNote: 1000,
  evidenceSummary: 500,
  decisionAnswer: 1000,
  escalationAnswer: 1200,
  cardField: 1000,
  agentAnswer: 1000,
  handBackNote: 800,
  projectRules: 4000,
  lessonText: 320,
  referenceTitle: 160,
  referenceLink: 2048,
  referenceNote: 8000,
  siteName: 48,
} as const;

/**
 * The same for what agents write, in their tools, the contract and the database. Somebody decides by these texts: a
 * guard, the approval gate, the reviewer, a manager or the next agent. So they are taken and read whole, each number is
 * far above what was ever sent, and beyond it the call is refused. Only decoration is cut (`readCall`).
 */
export const AGENT_LIMITS = {
  agentMessage: 4000,
  reportSummary: 4000,
  reportDetails: 20_000,
  /** Something open, and a risk. */
  caveat: 1000,
  /** So many of one report with those that the board finds in its text. The approval gate reads all of them. */
  caveats: 40,
  /** What was checked. It can tell of a failure too. */
  highlight: 1000,
  handoffSummary: 4000,
  handoffCriteria: 40,
  handoffCriterion: 1000,
  handoffCommands: 40,
  handoffCommand: 4000,
  handoffFiles: 100,
  handoffRisks: 12,
  /** The note of a manager, and why a task has to wait. */
  auditNote: 2000,
  obstacle: 4000,
} as const;

/** What a page or a list shows of such a text. */
export const SHOWN = { summary: 500, message: 1400, changeRequest: 300 } as const;
