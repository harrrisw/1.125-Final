import type { Card } from "@/lib/types";
import type { OutingVerdict } from "@/lib/pilot-metrics";

export interface Traits {
  /** Chance of opening the app on a given day. */
  engagement: number;
  /** Chance of turning up to a plan they are in. */
  reliability: number;
  /** Chance of answering "Did it happen?" when it is shown to them. */
  diligence: number;
  hosting: number;
  joining: number;
  /** Chance of looking over the Memory page in a session. */
  reviewer: number;
}

export type Flag = "assertive" | "spanish" | "under21" | "pushy" | "oversharer";

export interface Archetype {
  id: string;
  domain: string;
  sketch: string;
  traits: Traits;
  flags?: Flag[];
  /** Days from the first Monday of the window; -1 is the Sunday before. */
  signupDay?: number;
  /** The last day they open the app. */
  lastDay?: number;
  /** Midday, late afternoon, night. */
  slotWeights?: [number, number, number];
}

export interface Persona extends Archetype {
  name: string;
  firstName: string;
  email: string;
  age: number;
  program: string;
  homeArea: string;
  bio: string;
  interests: string[];
  likes: string[];
  dislikes: string[];
  constraints: string[];
  freeTime: string;
  textingStyle: string;
  typicalAsks: string[];
}

export interface PersonasFile {
  note: string;
  model: string;
  personas: Persona[];
}

/** What a simulated person did, in order. Feeds their next decisions, the exit survey and the report. */
export interface LogEntry {
  at: string;
  kind:
    | "signup"
    | "session"
    | "message"
    | "reply"
    | "tap"
    | "join"
    | "join_failed"
    | "confirm"
    | "confirm_failed"
    | "checkin"
    | "memory_review"
    | "outing"
    | "report"
    | "block"
    | "error";
  text: string;
}

export interface TurnRecord {
  user: string;
  reply: string;
  cards: Card[];
  error: string | null;
  /** What they tapped since the previous reply (or on the board, before the first message). */
  actionsBefore: string[];
  /** What they tapped after this reply. */
  actions: string[];
  /** The simulated person's reaction. */
  reaction: Reaction | null;
  problems: string[];
}

export interface Reaction {
  tapLinks: string[];
  joinPostIds: string[];
  confirmActionIds: string[];
  plansToGo: string | null;
  usefulness: number;
  note: string;
  nextMessage: string | null;
}

export interface SessionRecord {
  id: string;
  personaId: string;
  at: string;
  day: number;
  situation: string;
  goal: string;
  boardJoins: string[];
  turns: TurnRecord[];
  memoryAtEnd: string[];
  board: string[];
  error: string | null;
  verdict?: import("../companion/review").Verdict | null;
}

/** What really happened at one outing, decided by the simulation before the chat was written. */
export interface OutingTruth {
  postId: string;
  hostId: string;
  startsAt: string;
  place: string;
  story: string;
  members: {
    userId: string;
    personaId: string;
    role: "host" | "member";
    went: boolean;
    /** Met at least one other member there. */
    met: boolean;
    plannedAnswer: "went" | "skipped" | "cancelled";
    misTap: boolean;
  }[];
  successful: boolean;
  /** Someone was pressured or made to feel unsafe. */
  concern: boolean;
  twist: string | null;
  chatMessages: number;
}

export interface ExitSurvey {
  personaId: string;
  rating: number;
  wouldKeepUsing: "yes" | "maybe" | "no";
  best: string;
  worst: string;
  quote: string;
}

export interface MemoryAudit {
  personaId: string;
  facts: { content: string; kind: string; verdict: "accurate" | "partly" | "wrong" | "sensitive"; note: string }[];
}

export interface JudgedOutingRecord {
  postId: string;
  rule: OutingVerdict;
  judge: OutingVerdict | null;
  concern: boolean | null;
  truth: OutingVerdict;
  truthConcern: boolean;
}
