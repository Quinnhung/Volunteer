import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, formatDateTime, getJson, postJson } from "./scheduleFormat";

type Item = { id: string; title: string; body: string; pinned: boolean; publishedAt: string | null; status?: "draft" | "published"; updatedAt?: string | null };
type Draft = { id: string | null; title: string; body: string; pinned: boolean };

const EMPTY: Draft = { id: null, title: "", body: "", pinned: false };

/** Announcements. Volunteers read published ones; admins also create, edit, publish / unpublish, pin and delete. */
export default function Announcements({ csrfToken, isAdmin }: { csrfToken: string; isAdmin: boolean }) {
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [busy, setBusy] = useState(false);
  const fb = useFeedback();

  const load = useCallback(async () => {
    try {
      setItems((await getJson<{ items: Item[] }>(isAdmin ? "/api/admin/announcements" : "/api/announcements")).items);
    } catch (caught) {
      fb.error("list", errorOf(caught));
    } finally {
      setLoading(false);
    }
    // reload when the role changes; fb only sets a message
  }, [isAdmin]);

  useEffect(() => { void load(); }, [load]);

  async function run(at: string, work: () => Promise<string>) {
    setBusy(true);
    fb.clear();
    try {
      const text = await work();
      await load();
      fb.ok(at, text);
    } catch (caught) {
      fb.error(at, errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  async function save(publish: boolean) {
    if (!draft) return;
    const at = draft.id ? "edit-" + draft.id : "new";
    setBusy(true);
    fb.clear();
    try {
      const body = { title: draft.title, body: draft.body, pinned: draft.pinned, ...(publish ? { status: "published" } : draft.id ? {} : { status: "draft" }) };
      if (draft.id) await postJson(`/api/admin/announcements/${draft.id}`, csrfToken, body);
      else await postJson("/api/admin/announcements", csrfToken, body);
      const doneAt = draft.id ?? "list";
      setDraft(null);
      await load();
      fb.ok(doneAt, publish ? "已發布" : "已儲存");
    } catch (caught) {
      fb.error(at, errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  function setStatus(item: Item, status: "draft" | "published") {
    void run(item.id, async () => {
      await postJson(`/api/admin/announcements/${item.id}`, csrfToken, { status });
      return status === "published" ? "已發布，志工現在看得到" : "已下架，志工看不到了";
    });
  }

  function togglePin(item: Item) {
    void run(item.id, async () => {
      await postJson(`/api/admin/announcements/${item.id}`, csrfToken, { pinned: !item.pinned });
      return item.pinned ? "已取消置頂" : "已置頂";
    });
  }

  function remove(item: Item) {
    if (!window.confirm(`確定要刪除「${item.title}」？刪除後無法復原。`)) return;
    void run("list", async () => {
      await postJson(`/api/admin/announcements/${item.id}/delete`, csrfToken);
      return `已刪除「${item.title}」`;
    });
  }

  function form() {
    if (!draft) return null;
    const at = draft.id ? "edit-" + draft.id : "new";
    return (
      <div className="form-card">
        <h4>{draft.id ? "編輯公告" : "新增公告"}</h4>
        <label className="field">標題
          <input className="input" maxLength={60} value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} />
        </label>
        <label className="field">內容（可換行，最多 2000 字）
          <textarea className="input" rows={6} maxLength={2000} value={draft.body} onChange={event => setDraft({ ...draft, body: event.target.value })} />
        </label>
        <label className="check"><input type="checkbox" checked={draft.pinned} onChange={event => setDraft({ ...draft, pinned: event.target.checked })} /><span>置頂</span></label>
        <div className="actions">
          <button className="btn btn-primary" type="button" disabled={busy || !draft.title.trim() || !draft.body.trim()} onClick={() => void save(true)}>儲存並發布</button>
          <button className="btn" type="button" disabled={busy || !draft.title.trim() || !draft.body.trim()} onClick={() => void save(false)}>{draft.id ? "只儲存" : "存成草稿"}</button>
          <button className="btn" type="button" disabled={busy} onClick={() => setDraft(null)}>取消</button>
        </div>
        <Feedback state={fb.feedback} at={at} />
      </div>
    );
  }

  return (
    <div className="stack">
      {isAdmin ? (
        <div className="toolbar">
          <p className="section-intro">發布後，已核准的志工登入就看得到；置頂的公告排在最前面。</p>
          {!draft || draft.id ? <button className="btn btn-primary" type="button" onClick={() => { fb.clear(); setDraft({ ...EMPTY }); }}>＋ 新增公告</button> : null}
        </div>
      ) : null}
      {draft && !draft.id ? form() : null}
      <Feedback state={fb.feedback} at="list" />
      {loading ? <p className="hint">載入中…</p> : items.length === 0 ? <p className="empty">目前沒有公告</p> : items.map(item => (
        <article className={"card" + (item.status === "draft" ? " card-muted" : "")} key={item.id}>
          <div className="card-head">
            <strong className="card-title-lg">{item.title}</strong>
            <span className="roster-actions">
              {item.pinned ? <StatusChip tone="amber">置頂</StatusChip> : null}
              {isAdmin ? (item.status === "published" ? <StatusChip tone="green">已發布</StatusChip> : <StatusChip tone="gray">草稿</StatusChip>) : null}
            </span>
          </div>
          {item.publishedAt ? <p className="hint">{formatDateTime(item.publishedAt)}</p> : null}
          <p className="announcement-body">{item.body}</p>
          {isAdmin ? (
            <>
              <div className="actions">
                <button className="btn btn-small" type="button" disabled={busy} onClick={() => { fb.clear(); setDraft({ id: item.id, title: item.title, body: item.body, pinned: item.pinned }); }}>編輯</button>
                {item.status === "published"
                  ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => setStatus(item, "draft")}>下架</button>
                  : <button className="btn btn-small btn-primary" type="button" disabled={busy} onClick={() => setStatus(item, "published")}>發布</button>}
                <button className="btn btn-small" type="button" disabled={busy} onClick={() => togglePin(item)}>{item.pinned ? "取消置頂" : "置頂"}</button>
                <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => remove(item)}>刪除</button>
              </div>
              <Feedback state={fb.feedback} at={item.id} />
              {draft?.id === item.id ? form() : null}
            </>
          ) : null}
        </article>
      ))}
    </div>
  );
}
