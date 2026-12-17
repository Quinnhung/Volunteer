import { useCallback, useEffect, useRef, useState } from "react";
import { Feedback, useFeedback } from "./Feedback";
import { errorOf, getJson, postJson } from "./scheduleFormat";

// R50 (2026-12-17, D-092): 資料報表 → 照片加浮水印, for every admin. The Apps Script (repo gas/) crops each photo to 4:3 or
// 3:4 and adds the date; this panel only starts it (worker/watermark.ts) — for one date folder, or for every new photo
// (the same as the nightly run). Each call runs at most about a minute; the panel calls again until the script says it
// is done (photos already done are skipped, so stopping and pressing again is safe).

type Folder = { id: string; name: string; path: string };
type Result = {
  done: boolean; processed: number; skippedAlreadyDone: number; skippedHeic: number; removedOrphans: number;
  remaining: number; moreFolders: boolean; errorCount: number; errors: string[]; archiveConflicts: string[]; seconds: number;
};
type Total = { processed: number; skipped: number; heic: number; removed: number; errors: string[]; errorCount: number; conflicts: string[]; done: boolean; rounds: number };

/** calls at most this many times for one press (about half an hour) */
export const MAX_ROUNDS = 30;
const folderUrl = (id: string) => "https://drive.google.com/drive/folders/" + encodeURIComponent(id);

/** adds one call's result to the running total */
export function addResult(total: Total, result: Result): Total {
  return {
    processed: total.processed + result.processed,
    // the same photos are counted again by each call; the last call's numbers are the current state
    skipped: result.skippedAlreadyDone, heic: result.skippedHeic,
    removed: total.removed + result.removedOrphans,
    errors: [...total.errors, ...result.errors].slice(0, 20), errorCount: total.errorCount + result.errorCount,
    conflicts: [...new Set([...total.conflicts, ...result.archiveConflicts])].slice(0, 20),
    done: result.done, rounds: total.rounds + 1,
  };
}
const EMPTY: Total = { processed: 0, skipped: 0, heic: 0, removed: 0, errors: [], errorCount: 0, conflicts: [], done: false, rounds: 0 };

export default function WatermarkPanel({ csrfToken }: { csrfToken: string }) {
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [folderId, setFolderId] = useState("");
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState("");
  const [total, setTotal] = useState<Total | null>(null);
  const live = useRef(true);
  const fb = useFeedback();
  useEffect(() => () => { live.current = false; }, []);

  const load = useCallback(async () => {
    setLoading(true);
    fb.clear();
    try {
      const data = await getJson<{ configured: boolean; folders: Folder[] }>("/api/admin/watermark/folders");
      if (!live.current) return;
      setConfigured(data.configured);
      setFolders(data.folders);
      setFolderId(current => data.folders.some(f => f.id === current) ? current : data.folders[0]?.id ?? "");
    } catch (caught) {
      if (live.current) fb.error("wm", errorOf(caught));
    } finally {
      if (live.current) setLoading(false);
    }
    // load once when the fold opens; fb only sets a message
  }, []);
  useEffect(() => { void load(); }, [load]);

  // leaving while it runs only stops the next call; what is done stays done
  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  async function run(kind: "run" | "scan") {
    const folder = folders.find(f => f.id === folderId);
    if (kind === "run" && !folder) return;
    setBusy(true);
    setTotal(null);
    fb.clear();
    let sum = EMPTY;
    try {
      for (let round = 1; round <= MAX_ROUNDS && live.current; round++) {
        setProgress(`處理中（第 ${round} 次，每次約 1 分鐘）：已加水印 ${sum.processed} 張`);
        const result = await postJson("/api/admin/watermark/" + kind, csrfToken, kind === "run" ? { folderId } : {}) as unknown as Result;
        sum = addResult(sum, result);
        setTotal(sum);
        if (result.done) break;
      }
      const where = kind === "run" ? "「" + (folder?.path ?? "") + "」" : "所有新照片";
      if (sum.done) fb.ok("wm", `${where}處理完成：加水印 ${sum.processed} 張。`);
      else fb.error("wm", `${where}還沒做完（已加水印 ${sum.processed} 張），可以再按一次繼續，已完成的不會重做。`);
    } catch (caught) {
      if (sum.rounds) setTotal(sum);
      fb.error("wm", errorOf(caught));
    } finally {
      if (live.current) { setBusy(false); setProgress(""); }
    }
  }

  const selected = folders.find(f => f.id === folderId);
  return (
    <article className="card">
      <div className="card-head"><strong>照片加浮水印</strong></div>
      <p className="hint">把雲端硬碟「照片」裡的照片裁成 4:3（直拍 3:4）、加上活動日期，另存到每個日期資料夾裡的「已加水印_WM」，檔名加「_wm」。原檔不會改動。每天半夜也會自動處理新照片。</p>
      {configured === false ? <p className="feedback feedback-warn">還沒設定：超級管理員要在 Cloudflare 設定 GAS_WATERMARK_URL 與 GAS_WATERMARK_WEBHOOK_TOKEN（操作手冊第 32 節）。</p> : null}
      {configured ? (
        <>
          <div className="watermark-form">
            <label className="field">日期資料夾
              <select className="input" value={folderId} disabled={busy || loading || !folders.length} onChange={event => setFolderId(event.target.value)}>
                {folders.length ? folders.map(f => <option key={f.id} value={f.id}>{f.path}</option>) : <option value="">{loading ? "讀取中…" : "沒有日期資料夾"}</option>}
              </select>
            </label>
          </div>
          <div className="actions">
            <button className="btn btn-primary" type="button" disabled={busy || loading || !selected} onClick={() => void run("run")}>處理這個資料夾</button>
            <button className="btn" type="button" disabled={busy || loading} onClick={() => void run("scan")}>巡檢所有新照片</button>
            <button className="btn btn-small" type="button" disabled={busy || loading} onClick={() => void load()}>重新整理清單</button>
          </div>
          {selected ? <p className="hint"><a href={folderUrl(selected.id)} target="_blank" rel="noopener noreferrer">在雲端硬碟開啟「{selected.path}」</a>（加好的照片在裡面的「已加水印_WM」）</p> : null}
        </>
      ) : null}
      {busy && progress ? <p className="hint" role="status" aria-live="polite">{progress}。請不要關閉這個頁面；中途關閉的話，再按一次即可繼續。</p> : null}
      <Feedback state={fb.feedback} at="wm" />
      {total ? (
        <dl className="facts">
          <dt>加水印</dt><dd>{total.processed} 張</dd>
          <dt>已做過</dt><dd>{total.skipped} 張（略過）</dd>
          {total.heic ? <><dt>HEIC 等格式</dt><dd>{total.heic} 張（目前不處理）</dd></> : null}
          {total.removed ? <><dt>移除</dt><dd>{total.removed} 個水印檔（原檔已刪除）</dd></> : null}
          {total.errorCount ? <><dt>失敗</dt><dd>{total.errorCount} 張：{total.errors.join("、")}{total.errorCount > total.errors.length ? "…" : ""}</dd></> : null}
          {total.conflicts.length ? <><dt>沒有歸檔</dt><dd>{total.conflicts.join("、")}（月份資料夾裡已有同名資料夾，請在雲端硬碟手動整理）</dd></> : null}
        </dl>
      ) : null}
      <dl className="facts">
        <dt>尺寸</dt><dd>短邊 1536 像素以上：輸出 2048×1536（直拍 1536×2048）；較小的照片不放大，只裁成 4:3 或 3:4</dd>
        <dt>處理這個資料夾</dt><dd>只做選的日期（或整個月份）資料夾裡還沒加水印的照片</dd>
        <dt>巡檢所有新照片</dt><dd>和半夜的自動處理相同，只看上次之後有變動的資料夾</dd>
        <dt>不處理</dt><dd>HEIC 照片、影片</dd>
        <dt>刪除</dt><dd>原檔刪除（例如志工刪除誤傳）後，下一次處理會把對應的水印檔移到垃圾桶</dd>
      </dl>
    </article>
  );
}
