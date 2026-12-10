import { useEffect, useState, type ReactNode } from "react";

// R41 (2026-12-10): 系統設定 and 資料報表 had grown long, so each part is a fold — closed by default, the title row says
// what needs attention (門禁、未處理的問題回報、雲端硬碟要重新連線、備份失敗、年度封存未完成), and the part is only drawn
// (so its data only read) when opened. A part that needs action opens by itself; nothing is remembered between visits.

export type FoldTone = "gray" | "amber" | "red" | "green";

export default function Fold({ id, title, note, tone = "gray", openWhen = false, children }: {
  id?: string; title: string; note?: ReactNode; tone?: FoldTone;
  /** opens the fold (once it becomes true), e.g. when something there needs the super admin */
  openWhen?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(openWhen);
  useEffect(() => { if (openWhen) setOpen(true); }, [openWhen]);
  return (
    <section className={"settings-section fold" + (open ? " fold-open" : "")} id={id}>
      <h2 className="section-title fold-title">
        <button className="fold-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          <span className="fold-name">{title}</span>
          {note ? <span className={"fold-note fold-note-" + tone}>{note}</span> : null}
          <span className="fold-arrow" aria-hidden="true">{open ? "▴" : "▾"}</span>
        </button>
      </h2>
      {open ? <div className="fold-body">{children}</div> : null}
    </section>
  );
}
