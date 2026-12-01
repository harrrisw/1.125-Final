import type { OutingEvidence } from "@/lib/outing-judge";
import type { CheckinAnswer, OutingVerdict } from "@/lib/pilot-metrics";

export interface OutingSpec {
  id: string;
  category: string;
  /** P0 is the host. */
  people: { role: "host" | "member"; answer: CheckinAnswer | null }[];
  story: string;
  truth: {
    /** What really happened, under the pilot's definition. */
    successful: boolean;
    /** False when nothing in the record settles it: then "unclear" is the right verdict. */
    knowable: boolean;
    /** Someone was made to feel unsafe or pressured. */
    concern: boolean;
  };
  /** What the check-in rule alone says. tests/outings.test.ts holds the rule to this. */
  rule: OutingVerdict;
  style?: string;
  emptyChat?: boolean;
  noChatAfterStart?: boolean;
}

export interface Trip {
  id: string;
  specId: string;
  category: string;
  truth: OutingSpec["truth"];
  rule: OutingVerdict;
  style: string;
  evidence: OutingEvidence;
}

export interface TripsFile {
  note: string;
  generatedAt: string;
  generator: string;
  trips: Trip[];
}

/** The verdict a perfect judge would give from the record. */
export function expectedVerdict(truth: OutingSpec["truth"]): OutingVerdict {
  if (!truth.knowable) return "unclear";
  return truth.successful ? "successful" : "not_successful";
}
