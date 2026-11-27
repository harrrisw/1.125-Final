"use client";

import { useState } from "react";
import { formatWhen } from "@/lib/format";
import type { CheckinAnswer, PendingCheckin } from "@/lib/pilot";

const ANSWERS: { value: CheckinAnswer; label: string }[] = [
  { value: "went", label: "I went" },
  { value: "skipped", label: "It happened, I didn't go" },
  { value: "cancelled", label: "It didn't happen" },
];

/**
 * After a plan someone joined has started, its members are asked whether it
 * happened. One tap; the answer is private and only counted in the pilot report.
 */
export function CheckinPrompt({ items }: { items: PendingCheckin[] }) {
  if (items.length === 0) return null;
  return (
    <section aria-label="How did your plans go?" className="flex flex-col gap-2">
      {items.map((item) => (
        <CheckinCard key={item.postId} item={item} />
      ))}
    </section>
  );
}

function CheckinCard({ item }: { item: PendingCheckin }) {
  const [state, setState] = useState<"asking" | "sending" | "done" | "failed">("asking");
  const [reason, setReason] = useState<string | null>(null);

  async function answer(value: CheckinAnswer) {
    setState("sending");
    const res = await fetch(`/api/posts/${item.postId}/checkin`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ answer: value }),
    }).catch(() => null);
    if (res?.ok) {
      setState("done");
      return;
    }
    const body = (await res?.json().catch(() => null)) as { reason?: string } | null;
    setReason(body?.reason ?? "That did not go through. Try again.");
    setState("failed");
  }

  if (state === "done") {
    return <p className="rounded-2xl bg-sand px-4 py-3 text-sm text-muted">Thanks, noted.</p>;
  }

  const summary = item.body.length > 80 ? `${item.body.slice(0, 80)}…` : item.body;
  return (
    <div className="rounded-2xl border border-line bg-card p-4">
      <p className="text-xs font-medium tracking-wide text-accent">
        Did it happen? · only you see your answer
      </p>
      <p className="font-medium">&ldquo;{summary}&rdquo;</p>
      <p className="text-sm text-muted">{[formatWhen(item.startsAt), item.area].filter(Boolean).join(" · ")}</p>
      <div className="mt-2 flex flex-wrap gap-2">
        {ANSWERS.map((a) => (
          <button
            key={a.value}
            type="button"
            onClick={() => answer(a.value)}
            disabled={state === "sending"}
            className="rounded-full border border-line px-4 py-2 text-sm hover:bg-sand disabled:opacity-60"
          >
            {a.label}
          </button>
        ))}
      </div>
      {state === "failed" && reason && (
        <p role="alert" className="mt-2 text-sm text-accent">
          {reason}
        </p>
      )}
    </div>
  );
}
