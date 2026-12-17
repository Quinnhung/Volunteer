import { useEffect, useState } from "react";
import { getJson } from "./scheduleFormat";
import { useData } from "./dataCache";

// R17 (2026-12-04): how announcements are shown.
// - AnnouncementBoard: top of every tab after login. Pinned announcements show title + content and can be folded
//   to one line (remembered on this device until the announcement is edited again); other announcements show as a
//   short title list (newest 3, "全部公告" for the rest), click a title to read it. Items from the last 7 days get NEW.
// - PublicNews: "最新消息" on the home page, only announcements marked 對外公開 (no login needed).
// Bodies are HTML already cleaned by the server (worker/html.ts).
export type NewsItem = { id: string; title: string; body: string; audience: "public" | "volunteers"; pinned: boolean; publishedAt: string | null; updatedAt: string | null };

const FOLD_KEY = "vfs_board_folded";
const WEEK = 7 * 86400000;
const shortDate = (iso: string | null) => iso ? new Date(iso).toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei", month: "numeric", day: "numeric" }) : "";
const isNew = (iso: string | null) => Boolean(iso) && Date.now() - Date.parse(iso!) < WEEK;

function readFolded(): Record<string, string> {
  try { return JSON.parse(localStorage.getItem(FOLD_KEY) ?? "{}") as Record<string, string>; } catch { return {}; }
}
function writeFolded(value: Record<string, string>) {
  try { localStorage.setItem(FOLD_KEY, JSON.stringify(value)); } catch { /* private mode: folding just isn't remembered */ }
}

export function RichBody({ html }: { html: string }) {
  return <div className="rich" dangerouslySetInnerHTML={{ __html: html }} />;
}

function TitleList({ items, limit }: { items: NewsItem[]; limit: number }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const shown = all ? items : items.slice(0, limit);
  return (
    <>
      <ul className="news-list">
        {shown.map(item => (
          <li key={item.id} className={openId === item.id ? "news-open" : undefined}>
            <button className="news-title" type="button" aria-expanded={openId === item.id} onClick={() => setOpenId(openId === item.id ? null : item.id)}>
              <span className="news-date">{shortDate(item.publishedAt)}</span>
              {item.pinned ? <span className="board-tag">置頂</span> : null}
              <span className="news-text">{item.title}</span>
              {isNew(item.publishedAt) ? <span className="news-new">NEW</span> : null}
            </button>
            {openId === item.id ? <RichBody html={item.body} /> : null}
          </li>
        ))}
      </ul>
      {items.length > limit ? (
        <button className="link-button news-more" type="button" onClick={() => setAll(!all)}>{all ? "收起" : `全部公告（${items.length}）`}</button>
      ) : null}
    </>
  );
}

/** Top of every tab after login (approved volunteers and admins). */
export function AnnouncementBoard({ refreshKey }: { refreshKey: number }) {
  // R23: kept while the page is open, so switching tabs does not load it again (refreshed after a minute, when the
  // page comes back from the background, or right after an admin changes an announcement)
  const board = useData<{ items: NewsItem[] }>("/api/announcements", 60_000);
  const items = board.data?.items ?? [];
  const [folded, setFolded] = useState<Record<string, string>>(() => readFolded());
  const { reload } = board;
  useEffect(() => { if (refreshKey > 0) void reload(); }, [refreshKey, reload]);

  if (items.length === 0) return null;
  const pinned = items.filter(item => item.pinned);
  const others = items.filter(item => !item.pinned);
  const version = (item: NewsItem) => item.updatedAt ?? item.publishedAt ?? "";
  function fold(item: NewsItem, value: boolean) {
    const next = { ...folded };
    if (value) next[item.id] = version(item); else delete next[item.id];
    // forget announcements that no longer exist
    for (const id of Object.keys(next)) if (!items.some(i => i.id === id)) delete next[id];
    setFolded(next);
    writeFolded(next);
  }

  return (
    <section className="board" aria-label="公告">
      {pinned.map(item => folded[item.id] === version(item) ? (
        <button key={item.id} className="board-pin-line" type="button" onClick={() => fold(item, false)} aria-expanded="false">
          <span className="board-tag">置頂</span><span className="news-text">{item.title}</span><span className="board-toggle">展開</span>
        </button>
      ) : (
        <article key={item.id} className="board-pin">
          <div className="board-pin-head">
            <span className="board-tag">置頂</span>
            <strong>{item.title}</strong>
            <span className="news-date">{shortDate(item.publishedAt)}</span>
            <button className="board-toggle" type="button" onClick={() => fold(item, true)} aria-expanded="true">收合</button>
          </div>
          <RichBody html={item.body} />
        </article>
      ))}
      {others.length ? (
        <div className="board-others">
          <span className="board-label">公告</span>
          <div className="board-others-list"><TitleList items={others} limit={3} /></div>
        </div>
      ) : null}
    </section>
  );
}

/** "最新消息" on the home page: published announcements marked 對外公開. */
export function PublicNews() {
  const [items, setItems] = useState<NewsItem[]>([]);
  useEffect(() => {
    let live = true;
    getJson<{ items: NewsItem[] }>("/api/public/announcements").then(result => { if (live) setItems(result.items); }).catch(() => { /* optional */ });
    return () => { live = false; };
  }, []);
  if (items.length === 0) return null;
  return (
    <section className="public-news" aria-labelledby="public-news-title">
      <h2 id="public-news-title">最新消息</h2>
      <TitleList items={items} limit={5} />
    </section>
  );
}

/**
 * R52 (D-094): the announcement at the top of the new volunteer screens. Only one is shown: the pinned one (there is
 * at most one), otherwise the newest, as one line (a long title ends in "…") so it takes little room. Tapping the line
 * opens it; only then 「更多公告（N）」 appears for the others, each again one line that opens when tapped.
 */
export function SimpleBoard({ refreshKey }: { refreshKey: number }) {
  const board = useData<{ items: NewsItem[] }>("/api/announcements", 60_000);
  const items = board.data?.items ?? [];
  const [openId, setOpenId] = useState<string | null>(null);
  const [more, setMore] = useState(false);
  const { reload } = board;
  useEffect(() => { if (refreshKey > 0) void reload(); }, [refreshKey, reload]);
  if (items.length === 0) return null;
  const top = items.find(item => item.pinned) ?? items[0];
  const rest = items.filter(item => item !== top);
  const topOpen = openId === top.id || more;
  const line = (item: NewsItem, main: boolean) => {
    const open = main ? topOpen : openId === item.id;
    return (
      <div className={"simple-news" + (open ? " simple-news-open" : "")} key={item.id}>
        <button className="simple-news-line" type="button" aria-expanded={open}
          onClick={() => { if (main) { setMore(false); setOpenId(open ? null : item.id); } else setOpenId(open ? top.id : item.id); }}>
          {main ? <span className="simple-news-tag">公告</span> : null}
          <span className="simple-news-title">{item.title}</span>
          <span className="simple-news-mark" aria-hidden="true">{open ? "▲" : "▼"}</span>
        </button>
        {open ? <div className="simple-news-body"><span className="simple-news-date">{shortDate(item.publishedAt)}</span><RichBody html={item.body} /></div> : null}
      </div>
    );
  };
  return (
    <section className="simple-board" aria-label="公告">
      {line(top, true)}
      {topOpen && rest.length ? (
        <>
          <button className="simple-fold-button simple-board-more" type="button" aria-expanded={more} onClick={() => setMore(!more)}>更多公告（{rest.length}）{more ? "▲" : "▼"}</button>
          {more ? rest.map(item => line(item, false)) : null}
        </>
      ) : null}
    </section>
  );
}
