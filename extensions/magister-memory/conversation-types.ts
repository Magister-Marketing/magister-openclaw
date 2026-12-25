export type ConversationMemoryMode = "off" | "shadow" | "active";

export type ConversationCheckpointConfig = {
  mode: ConversationMemoryMode;
  model: string;
  idleMinutes: number;
  recentDays: number;
  maxInputChars: number;
  maxCheckpointChars: number;
  maxHeaderChars: number;
};

export type TranscriptEntry = {
  role: "user" | "assistant";
  text: string;
  fingerprint: string;
  /** What is left of a turn: its start went to an earlier summary ("split"), or
   *  was dropped at the cap and counted then ("trimmed"). */
  continued?: "split" | "trimmed";
};

export type CheckpointSummary = {
  summary: string;
  topics: string[];
  source: "model" | "fallback";
};

export type CheckpointRecord = {
  version: 1;
  checkpointId: string;
  sessionHash: string;
  sequence: number;
  startFingerprint: string;
  endFingerprint: string;
  createdAt: number;
  summary: string;
  topics: string[];
};

/** Why a stub replaced a conversation's details. Labels and counts, never text. */
export type CheckpointLoss = {
  failureKind: string;
  reasonCode:
    | "retry_horizon_reached"
    | "attempt_limit_reached"
    /** Out of credits or not on the plan: expected, so a warning only. */
    | "credit_or_plan_refused"
    /** The backlog outgrew its cap and the oldest turns were dropped. */
    | "pending_cap_reached";
  attempts: number;
  userTurns: number;
};

export type CheckpointInFlight = {
  checkpointId: string;
  entries: TranscriptEntry[];
  startedAt: number;
  sequence: number;
  startFingerprint: string;
  endFingerprint: string;
  prepared?: CheckpointSummary;
  /** Kept with a prepared stub, so a retried write still reports the loss. */
  loss?: CheckpointLoss;
};

export type ConversationSessionState = {
  version: 1;
  sessionHash: string;
  agentId: string;
  lastMessageFingerprint?: string;
  lastMessageCount?: number;
  pending: TranscriptEntry[];
  pendingUserTurns: number;
  lastActivityAt: number;
  updatedAt: number;
  endedAt?: number;
  sequence: number;
  /** Failures the summary itself caused (refused, invalid output). */
  retryCount: number;
  /** Failures an outage caused. Absent in state written before 2026-12-24. */
  transientRetryCount?: number;
  /** Turns dropped at the pending cap, reported with the next stored checkpoint. */
  droppedUserTurns?: number;
  retryAt?: number;
  previousSummary?: string;
  inFlight?: CheckpointInFlight;
  recallFrozen: boolean;
  frozenRecall?: string;
};
