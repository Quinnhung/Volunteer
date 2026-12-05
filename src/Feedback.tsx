import { useState } from "react";
import type { ReactNode } from "react";

export type FeedbackState = { at: string; kind: "error" | "ok"; text: string } | null;

/** Shows a message right below the button that triggered it. `at` identifies the place on the page. */
export function Feedback({ state, at }: { state: FeedbackState; at: string }) {
  if (!state || state.at !== at) return null;
  return (
    <p className={state.kind === "error" ? "feedback feedback-error" : "feedback feedback-ok"} role={state.kind === "error" ? "alert" : "status"}>
      {state.text}
    </p>
  );
}

export function useFeedback() {
  const [feedback, setFeedback] = useState<FeedbackState>(null);
  return {
    feedback,
    clear: () => setFeedback(null),
    ok: (at: string, text: string) => setFeedback({ at, kind: "ok", text }),
    error: (at: string, text: string) => setFeedback({ at, kind: "error", text }),
  };
}

export function StatusChip({ tone, children }: { tone: "green" | "amber" | "gray" | "red" | "blue"; children: ReactNode }) {
  return <span className={"chip chip-" + tone}>{children}</span>;
}

/** R23: shown while kept data is on screen and newer data is being loaded. */
export function Refreshing({ on }: { on: boolean }) {
  return on ? <p className="refreshing" role="status">更新中…</p> : null;
}
