import type { ActionType } from "@/lib/gate/actions";

export type Social = "solo" | "small_group" | "open";
export const SOCIAL_VALUES = ["solo", "small_group", "open"] as const;

export type MemoryKind = "interest" | "like" | "dislike" | "constraint" | "outing";
export const MEMORY_KINDS = ["interest", "like", "dislike", "constraint", "outing"] as const;

/** Layer 2 memory: how the user feels right now. Fades after a few hours. */
export interface CurrentState {
  mood: string[];
  /** 1 = drained, 5 = buzzing. */
  energy: number | null;
  social: Social | null;
  timeBudgetMinutes: number | null;
  expiresAt: string;
}

/** Layer 1 memory: a durable fact about the user. */
export interface MemoryItem {
  id: string;
  kind: MemoryKind;
  content: string;
  confidence: number;
  sourceMessageId: string | null;
  editedByUser: boolean;
  createdAt: string;
}

export const DAY_KEYS = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
export type DayKey = (typeof DAY_KEYS)[number];

/** A place's regular hours, in the community's local time. */
export interface OpeningHours {
  /**
   * Opening and closing times ("HH:MM") per day. A close at or before the
   * open runs past midnight ("19:00"-"01:00"), and "24:00" is midnight.
   * A day that is left out is closed. Without `weekly`, any hour is fine.
   */
  weekly?: Partial<Record<DayKey, [string, string][]>>;
  /** Only between sunrise and sunset: parks and trails that close at dusk. */
  daylight?: boolean;
}

export type TravelMode = "walk" | "transit";

/** Whether, when and how someone can get to an option in the time asked about. */
export interface Visit {
  /** The earliest time they could be there (an event's start time, for events). */
  arrive: string;
  /** When the place closes after that; null when its hours are not known. */
  openUntil: string | null;
  /** One way, from the community's center. Null when the option has no location. */
  travelMinutes: number | null;
  travelMode: TravelMode | null;
}

/** Something the matcher can offer: a place or event, or someone's open plan. */
export interface Candidate {
  /** Activity id, or the post id when kind is "open_plan". */
  id: string;
  kind: "activity" | "open_plan";
  title: string;
  description: string | null;
  category: string | null;
  tags: string[];
  venueName: string | null;
  /** Street address, for map links. */
  address?: string | null;
  area: string | null;
  lat: number | null;
  lng: number | null;
  /** Null means "any time" (a place rather than a dated event). */
  startsAt: string | null;
  durationMinutes: number | null;
  /** 1 = restful, 5 = intense. */
  energy: number | null;
  /** 1 = hushed, 5 = loud. */
  noise: number | null;
  groupFit: Social[];
  url: string | null;
  /** Regular hours; null or missing when not known. */
  openingHours?: OpeningHours | null;
  /** When the hours were last checked against the venue or a live source. */
  hoursCheckedAt?: string | null;
  /** A caveat about the hours, such as "screening times vary". */
  hoursNote?: string | null;
  /** Where a catalog row came from (seed, places, osm, campus, ticketmaster); null for open plans. */
  source?: string | null;
  /** Set by the matcher once it has checked hours and travel for the time asked about. */
  visit?: Visit;
  /** Best cosine similarity against the user's interests, likes and past outings. */
  interestSim: number;
  /** Best cosine similarity against the user's dislikes. */
  dislikeSim: number;
  plan?: {
    hostName: string;
    goingCount: number;
    capacity: number | null;
  };
}

/** UI attachments on an assistant message. Stored in messages.cards. */
export type Card =
  | { type: "noted"; memoryId: string; kind: MemoryKind; content: string }
  | {
      type: "pick";
      candidateId: string;
      kind: Candidate["kind"];
      title: string;
      reason: string;
      startsAt: string | null;
      area: string | null;
      /** The venue's own website, when the catalog has one. */
      url: string | null;
      /** For the map. Optional because cards saved before the map existed lack them. */
      venueName?: string | null;
      address?: string | null;
      lat?: number | null;
      lng?: number | null;
      /** Hours and travel, as checked when the pick was made. Missing on older cards. */
      openUntil?: string | null;
      travelMinutes?: number | null;
      travelMode?: TravelMode | null;
      hoursCheckedAt?: string | null;
      hoursNote?: string | null;
      /** The catalog source, for credit where its licence asks for it (OpenStreetMap). */
      source?: string | null;
    }
  | { type: "plan_saved"; planId: string; title: string; stopCount: number }
  /** A web page the companion read for this reply, so the person can check it. */
  | { type: "source"; url: string; title: string; site: string }
  | {
      type: "confirm";
      actionId: string;
      actionType: ActionType;
      summary: string;
      /** The exact text that would go public, when there is any. */
      publicText: string | null;
      expiresAt: string;
    };

/** One stop of a saved plan. Venue details are copied in when the plan is saved. */
export interface PlanStop {
  id: string;
  activityId: string | null;
  title: string;
  venueName: string | null;
  address: string | null;
  area: string | null;
  lat: number | null;
  lng: number | null;
  url: string | null;
  note: string | null;
  startsAt: string | null;
}

/** A private itinerary the user kept from a conversation: stops in visiting order. */
export interface SavedPlan {
  id: string;
  title: string;
  note: string | null;
  createdAt: string;
  stops: PlanStop[];
}

/** One line of the chat endpoint's newline-delimited JSON stream. */
export type TurnEvent =
  | { type: "text"; delta: string }
  | { type: "cards"; cards: Card[] }
  /** Replaces the reply streamed so far, as when a declined request is answered in the app's own words. */
  | { type: "replace"; text: string }
  | { type: "done"; messageId: string }
  | { type: "error"; message: string };

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  cards: Card[];
  createdAt: string;
}
