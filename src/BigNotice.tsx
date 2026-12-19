import { useEffect, useRef } from "react";

// R52 (D-094): a large message after signing up, joining the waitlist or cancelling (or when it did not work). 「好」 only
// closes it: what was done is already saved, so closing the page without pressing it changes nothing.
export type Notice = { tone: "ok" | "error"; title: string; note?: string };

export default function BigNotice({ notice, onClose }: { notice: Notice; onClose: () => void }) {
  const okRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    okRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  return (
    <div className="big-notice-backdrop">
      <div className={"big-notice big-notice-" + notice.tone} role="alertdialog" aria-modal="true" aria-labelledby="big-notice-title">
        <p className="big-notice-title" id="big-notice-title">{notice.title}</p>
        {notice.note ? <p className="big-notice-note">{notice.note}</p> : null}
        <button className="btn btn-primary btn-block" type="button" ref={okRef} onClick={onClose}>好</button>
      </div>
    </div>
  );
}

/** R57 (D-098): a large question with 「確認」 and 「取消」 (Esc or the backdrop's 取消 change nothing). 取消 has the focus,
 * so pressing Enter by habit does not change anything. */
export function ConfirmDialog({ title, note, onConfirm, onCancel }: { title: string; note?: string; onConfirm: () => void; onCancel: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onCancel(); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onCancel]);
  return (
    <div className="big-notice-backdrop">
      <div className="big-notice big-notice-ask" role="alertdialog" aria-modal="true" aria-labelledby="big-confirm-title">
        <p className="big-notice-title" id="big-confirm-title">{title}</p>
        {note ? <p className="big-notice-note">{note}</p> : null}
        <div className="big-notice-actions">
          <button className="btn btn-outline" type="button" ref={cancelRef} onClick={onCancel}>取消</button>
          <button className="btn btn-primary" type="button" onClick={onConfirm}>確認</button>
        </div>
      </div>
    </div>
  );
}
