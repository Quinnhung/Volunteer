import { useCallback, useEffect, useState } from "react";
import { RichBody } from "./AnnouncementViews";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import RichTextEditor from "./RichTextEditor";
import { errorOf, formatDateTime, getJson, postJson } from "./scheduleFormat";

// R13: announcements. R17 (2026-12-04): admin-only "公告管理" (volunteers read them on the board at the top of
// every tab), audience 對外公開 / 志工限定, simple HTML editor, filters, short previews.
type Audience = "public" | "volunteers";
/** R52 (D-094): only one announcement is pinned; the server names the ones it unpinned */
export function unpinNote(result: Record<string, unknown>): string {
  const titles = Array.isArray(result.unpinned) ? result.unpinned.filter((title): title is string => typeof title === "string") : [];
  return titles.length ? "。" + titles.map(title => `已取消「${title}」的置頂`).join("，") : "";
}

type Item = { id: string; title: string; body: string; audience: Audience; pinned: boolean; publishedAt: string | null; status: "draft" | "published"; updatedAt: string | null };
type Draft = { id: string | null; title: string; body: string; audience: Audience; pinned: boolean };
type Filter = "all" | "published" | "draft" | "public" | "volunteers";

const EMPTY: Draft = { id: null, title: "", body: "", audience: "volunteers", pinned: false };
const FILTERS: Array<[Filter, string]> = [["all", "全部"], ["published", "已發布"], ["draft", "草稿"], ["public", "對外公開"], ["volunteers", "志工限定"]];

/** Plain text of announcement HTML (DOMParser does not run scripts or load images). */
function plain(html: string): string {
  return (new DOMParser().parseFromString(html, "text/html").body.textContent ?? "").replace(/\s+/g, " ").trim();
}

export default function Announcements({ csrfToken, onChanged }: { csrfToken: string; onChanged: () => void }) {
  const [items, setItems] = useState<Item[]>([]);
  const [loading, setLoading] = useState(true);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [filter, setFilter] = useState<Filter>("all");
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fb = useFeedback();

  const load = useCallback(async () => {
    try {
      setItems((await getJson<{ items: Item[] }>("/api/admin/announcements")).items);
    } catch (caught) {
      fb.error("list", errorOf(caught));
    } finally {
      setLoading(false);
    }
    // load on demand; fb only sets a message
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function run(at: string, work: () => Promise<string>) {
    setBusy(true);
    fb.clear();
    try {
      const text = await work();
      await load();
      onChanged();
      fb.ok(at, text);
    } catch (caught) {
      fb.error(at, errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  function save(publish: boolean) {
    if (!draft) return;
    const current = draft;
    const at = current.id ? "edit-" + current.id : "new";
    setBusy(true);
    fb.clear();
    void (async () => {
      try {
        const body = { title: current.title, body: current.body, audience: current.audience, pinned: current.pinned, ...(publish ? { status: "published" } : current.id ? {} : { status: "draft" }) };
        const result = current.id ? await postJson(`/api/admin/announcements/${current.id}`, csrfToken, body)
          : await postJson("/api/admin/announcements", csrfToken, body);
        setDraft(null);
        await load();
        onChanged();
        fb.ok(current.id ?? "list", (publish ? (current.audience === "public" ? "已發布，首頁與登入後都看得到" : "已發布，志工登入後看得到") : "已儲存") + unpinNote(result));
      } catch (caught) {
        fb.error(at, errorOf(caught));
      } finally {
        setBusy(false);
      }
    })();
  }

  function setStatus(item: Item, status: "draft" | "published") {
    void run(item.id, async () => {
      await postJson(`/api/admin/announcements/${item.id}`, csrfToken, { status });
      return status === "published" ? "已發布" : "已下架，其他人看不到了";
    });
  }
  function togglePin(item: Item) {
    void run(item.id, async () => {
      const result = await postJson(`/api/admin/announcements/${item.id}`, csrfToken, { pinned: !item.pinned });
      return item.pinned ? "已取消置頂" : "已置頂，會顯示在每一頁上方" + unpinNote(result);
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
    const ready = draft.title.trim() !== "" && plain(draft.body) !== "";
    return (
      <div className="form-card">
        <h4>{draft.id ? "編輯公告" : "新增公告"}</h4>
        <label className="field">標題（60 字以內）
          <input className="input" maxLength={60} value={draft.title} onChange={event => setDraft({ ...draft, title: event.target.value })} />
        </label>
        <fieldset className="field-group">
          <legend>給誰看</legend>
          <label className="check"><input type="radio" name={"aud-" + at} checked={draft.audience === "volunteers"} onChange={() => setDraft({ ...draft, audience: "volunteers" })} />
            <span><strong>志工限定</strong>：只有登入的志工與管理員看得到</span></label>
          <label className="check"><input type="radio" name={"aud-" + at} checked={draft.audience === "public"} onChange={() => setDraft({ ...draft, audience: "public" })} />
            <span><strong>對外公開</strong>：未登入的首頁「最新消息」也看得到</span></label>
        </fieldset>
        <label className="check"><input type="checkbox" checked={draft.pinned} onChange={event => setDraft({ ...draft, pinned: event.target.checked })} />
          <span>置頂（登入後每一頁上方顯示；只能置頂一則，置頂這則會取消原本的置頂）</span></label>
        <div className="field">內容（5000 字以內）
          <RichTextEditor key={draft.id ?? "new"} initialHtml={draft.body} placeholder="在這裡輸入公告內容…" onChange={html => setDraft(old => old ? { ...old, body: html } : old)} />
        </div>
        <div className="actions">
          <button className="btn btn-primary" type="button" disabled={busy || !ready} onClick={() => save(true)}>儲存並發布</button>
          <button className="btn" type="button" disabled={busy || !ready} onClick={() => save(false)}>{draft.id ? "只儲存" : "存成草稿"}</button>
          <button className="btn" type="button" disabled={busy} onClick={() => setDraft(null)}>取消</button>
        </div>
        <Feedback state={fb.feedback} at={at} />
      </div>
    );
  }

  const count = (value: Filter) => items.filter(item => value === "all" || item.status === value || item.audience === value).length;
  const shown = items.filter(item => filter === "all" || item.status === filter || item.audience === filter);

  return (
    <div className="stack">
      <div className="toolbar">
        <p className="section-intro">「對外公開」的公告未登入也看得到（首頁「最新消息」）；「志工限定」只有登入的志工與管理員看得到。置頂的公告會顯示在每一頁上方，只能置頂一則；置頂新的一則時，原本置頂的會自動取消。</p>
        {!draft || draft.id ? <button className="btn btn-primary" type="button" onClick={() => { fb.clear(); setDraft({ ...EMPTY }); }}>＋ 新增公告</button> : null}
      </div>
      {draft && !draft.id ? form() : null}
      <div className="filter-row" role="group" aria-label="篩選公告">
        {FILTERS.map(([value, label]) => (
          <button key={value} className={"btn btn-small" + (filter === value ? " btn-selected" : "")} type="button" onClick={() => setFilter(value)}>{label}（{count(value)}）</button>
        ))}
      </div>
      <Feedback state={fb.feedback} at="list" />
      {loading ? <p className="hint">載入中…</p> : shown.length === 0 ? <p className="empty">沒有符合的公告</p> : shown.map(item => (
        <article className={"card" + (item.status === "draft" ? " card-muted" : "")} key={item.id}>
          <div className="card-head">
            <strong className="card-title-lg">{item.title}</strong>
            <span className="roster-actions">
              {item.audience === "public" ? <StatusChip tone="blue">對外公開</StatusChip> : <StatusChip tone="gray">志工限定</StatusChip>}
              {item.pinned ? <StatusChip tone="amber">置頂</StatusChip> : null}
              {item.status === "published" ? <StatusChip tone="green">已發布</StatusChip> : <StatusChip tone="gray">草稿</StatusChip>}
            </span>
          </div>
          <p className="hint">{item.publishedAt ? "發布 " + formatDateTime(item.publishedAt) : "尚未發布"}{item.updatedAt ? "・最後修改 " + formatDateTime(item.updatedAt) : ""}</p>
          {openId === item.id ? <RichBody html={item.body} /> : <p className="announcement-excerpt">{plain(item.body).slice(0, 120)}{plain(item.body).length > 120 ? "…" : ""}</p>}
          <div className="actions">
            <button className="btn btn-small" type="button" onClick={() => setOpenId(openId === item.id ? null : item.id)}>{openId === item.id ? "收起內容" : "看完整內容"}</button>
            <button className="btn btn-small" type="button" disabled={busy} onClick={() => { fb.clear(); setDraft({ id: item.id, title: item.title, body: item.body, audience: item.audience, pinned: item.pinned }); }}>編輯</button>
            {item.status === "published"
              ? <button className="btn btn-small" type="button" disabled={busy} onClick={() => setStatus(item, "draft")}>下架</button>
              : <button className="btn btn-small btn-primary" type="button" disabled={busy} onClick={() => setStatus(item, "published")}>發布</button>}
            <button className="btn btn-small" type="button" disabled={busy} onClick={() => togglePin(item)}>{item.pinned ? "取消置頂" : "置頂"}</button>
            <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => remove(item)}>刪除</button>
          </div>
          <Feedback state={fb.feedback} at={item.id} />
          {draft?.id === item.id ? form() : null}
        </article>
      ))}
    </div>
  );
}
