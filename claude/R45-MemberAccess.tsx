import { useCallback, useEffect, useRef, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, formatDateTime, getJson, postJson } from "./scheduleFormat";
import { GATE_CLOSED_TEXT, mergeSettings } from "./siteConfig";
import type { SiteSettings } from "./siteConfig";
import { currentSite } from "./siteState";

// R32 (2026-12-08, D-073): member gate (super admin, 系統設定) and one-time invitation links (admins: volunteers;
// super admin: also admins). A new link is shown once; only its hash is kept on the server.

type InviteRole = "volunteer" | "admin";
type InviteItem = {
  id: string; role: InviteRole; title: string; note: string;
  state: "active" | "bound" | "used" | "revoked" | "expired";
  createdAt: string | null; createdByName: string; expiresAt: string | null;
  personName: string; boundAt: string | null; usedAt: string | null; revokedAt: string | null;
};
type InviteList = { items: InviteItem[]; gateClosed: boolean; canInviteAdmin: boolean };
type Created = { token: string; role: InviteRole; title: string; note: string; expiresAt: string };

const HOURS = [24, 48, 72] as const;

/** Link for a new invitation (the token is only ever in this link). */
export function inviteLink(token: string, origin = window.location.origin): string {
  return origin + "/?invite=" + token;
}

/** Ready-to-paste LINE message for a new invitation. */
export function inviteMessage(created: Pick<Created, "role" | "title" | "expiresAt">, link: string, siteName: string): string {
  const what = created.role === "admin" ? "管理員" + (created.title ? "（" + created.title + "）" : "") : "志工";
  const how = created.role === "admin"
    ? "用 LINE 登入後就會成為管理員。"
    : "用 LINE 登入後填寫真實姓名送出，就會直接成為志工，不用等審核。";
  return `邀請你加入「${siteName}」成為${what}！\n請在 ${formatDateTime(created.expiresAt)} 前點下面的連結，${how}\n${link}\n（這個連結只能使用一次，請不要轉傳給別人）`;
}

function stateChip(item: InviteItem) {
  switch (item.state) {
    case "active": return <StatusChip tone="green">未使用</StatusChip>;
    case "bound": return <StatusChip tone="amber">已登入，待送出申請</StatusChip>;
    case "used": return <StatusChip tone="blue">已使用</StatusChip>;
    case "revoked": return <StatusChip tone="gray">已撤銷</StatusChip>;
    default: return <StatusChip tone="gray">已過期</StatusChip>;
  }
}

function stateText(item: InviteItem): string {
  switch (item.state) {
    case "active": return "到期 " + formatDateTime(item.expiresAt);
    case "bound": return (item.personName || "對方") + " 已用這個連結登入（" + formatDateTime(item.boundAt) + "）";
    case "used": return (item.personName || "對方") + " 已加入（" + formatDateTime(item.usedAt) + "）";
    case "revoked": return "撤銷於 " + formatDateTime(item.revokedAt);
    default: return "到期於 " + formatDateTime(item.expiresAt);
  }
}

/** Copy text, or select it in the box when the browser does not allow copying. */
async function copyText(text: string, box: HTMLTextAreaElement | HTMLInputElement | null): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    box?.focus();
    box?.select();
    return false;
  }
}

function CreatedCard({ created, onClose }: { created: Created; onClose: () => void }) {
  const link = inviteLink(created.token);
  const [message, setMessage] = useState(() => inviteMessage(created, link, currentSite().siteName));
  const [copied, setCopied] = useState("");
  const linkBox = useRef<HTMLInputElement | null>(null);
  const messageBox = useRef<HTMLTextAreaElement | null>(null);
  return (
    <div className="form-card invite-created" role="status">
      <h4>邀請連結已產生</h4>
      <p className="feedback feedback-error invite-once">連結只會顯示這一次。關閉後就看不到了；沒複製到的話，撤銷後重新產生即可。</p>
      <label className="field">連結
        <input ref={linkBox} className="input" readOnly value={link} onFocus={event => event.target.select()} />
      </label>
      <label className="field">可以直接貼到 LINE 的訊息（可修改）
        <textarea ref={messageBox} className="input invite-message" rows={5} value={message} onChange={event => { setMessage(event.target.value); setCopied(""); }} />
      </label>
      <div className="actions">
        <button className="btn btn-primary" type="button" onClick={async () => setCopied(await copyText(message, messageBox.current) ? "已複製訊息，可以貼到 LINE 了" : "無法自動複製，文字已選取，請長按或按 Ctrl+C 複製")}>複製訊息</button>
        <button className="btn" type="button" onClick={async () => setCopied(await copyText(link, linkBox.current) ? "已複製連結" : "無法自動複製，連結已選取，請長按或按 Ctrl+C 複製")}>只複製連結</button>
        <button className="btn" type="button" onClick={onClose}>關閉</button>
      </div>
      {copied ? <p className={"feedback " + (copied.startsWith("已") ? "feedback-ok" : "feedback-error")} role="status">{copied}</p> : null}
    </div>
  );
}

/**
 * Invitation links. scope "volunteer": the 志工名冊 panel (volunteer links only, folded by default).
 * scope "all": 系統設定 (super admin; volunteer and admin links).
 */
export function InvitePanel({ csrfToken, scope }: { csrfToken: string; scope: "volunteer" | "all" }) {
  const [open, setOpen] = useState(scope === "all");
  const [list, setList] = useState<InviteList | null>(null);
  const [loading, setLoading] = useState(false);
  const [role, setRole] = useState<InviteRole>("volunteer");
  const [hours, setHours] = useState<number>(72);
  const [note, setNote] = useState("");
  const [title, setTitle] = useState("");
  const [busy, setBusy] = useState(false);
  const [created, setCreated] = useState<Created | null>(null);
  const fb = useFeedback();

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setList(await getJson<InviteList>("/api/admin/invites"));
    } catch (caught) {
      fb.error("invite-list", errorOf(caught));
    } finally {
      setLoading(false);
    }
    // load on demand; fb only sets a message
  }, []);
  useEffect(() => { if (open) void load(); }, [open, load]);

  async function create() {
    setBusy(true);
    fb.clear();
    try {
      const body = role === "admin" ? { role, hours, note, title } : { role, hours, note };
      const result = await postJson("/api/admin/invites", csrfToken, body) as unknown as Created;
      setCreated(result);
      setNote("");
      setTitle("");
      await load();
    } catch (caught) {
      fb.error("invite-create", errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(item: InviteItem) {
    const who = item.note ? "「" + item.note + "」的" : "";
    const extra = item.state === "bound" ? "\n\n對方已經用這個連結登入，撤銷後他送出的申請要等管理員審核。" : "";
    if (!window.confirm(`確定要撤銷${who}邀請連結？撤銷後連結立即失效。${extra}`)) return;
    setBusy(true);
    fb.clear();
    try {
      await postJson("/api/admin/invites/" + item.id + "/revoke", csrfToken);
      await load();
      fb.ok("invite-list", "已撤銷");
    } catch (caught) {
      fb.error("invite-list", errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  const items = (list?.items ?? []).filter(item => scope === "all" || item.role === "volunteer");
  const waiting = items.filter(item => item.state === "active" || item.state === "bound");
  const ended = items.filter(item => item.state !== "active" && item.state !== "bound");
  const canAdmin = scope === "all" && list?.canInviteAdmin === true;

  const body = (
    <div className="stack invite-panel">
      <p className="section-intro">產生一次性的邀請連結，用 LINE 傳給對方。每個連結只能給一個人用，到期或撤銷後就失效。
        受邀成為志工的人用 LINE 登入、填寫真實姓名送出後，<strong>直接成為志工，不用審核</strong>{canAdmin ? "；受邀成為管理員的人登入後就是管理員" : ""}。
        {list?.gateClosed ? "目前新成員加入方式為「僅限邀請」，新夥伴需透過邀請連結加入。" : "目前新成員加入方式為「自由申請」，沒有連結的人也能登入申請（要等審核）。"}</p>
      <div className="form-card invite-form">
        <div className="invite-fields">
          {canAdmin ? (
            <label className="field">邀請成為
              <select className="input" value={role} onChange={event => setRole(event.target.value as InviteRole)}>
                <option value="volunteer">志工</option>
                <option value="admin">管理員</option>
              </select>
            </label>
          ) : null}
          <label className="field">有效時間
            <select className="input" value={hours} onChange={event => setHours(Number(event.target.value))}>
              {HOURS.map(value => <option key={value} value={value}>{value} 小時</option>)}
            </select>
          </label>
          <label className="field">對象（選填，方便辨認）
            <input className="input" maxLength={30} placeholder="例如：王小明" value={note} onChange={event => setNote(event.target.value)} />
          </label>
          {canAdmin && role === "admin" ? (
            <label className="field">職稱（選填）
              <input className="input" maxLength={20} placeholder="例如：活動組長" value={title} onChange={event => setTitle(event.target.value)} />
            </label>
          ) : null}
        </div>
        <div className="actions">
          <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void create()}>
            {role === "admin" && canAdmin ? "產生管理員邀請連結" : "產生志工邀請連結"}
          </button>
        </div>
        <Feedback state={fb.feedback} at="invite-create" />
      </div>
      {created ? <CreatedCard key={created.token} created={created} onClose={() => setCreated(null)} /> : null}
      <Feedback state={fb.feedback} at="invite-list" />
      {loading && !list ? <p className="hint">載入邀請連結中…</p> : null}
      {list ? (
        <div className="invite-lists">
          <h4 className="invite-heading">尚未完成（{waiting.length}）</h4>
          {waiting.length === 0 ? <p className="empty">沒有尚未完成的邀請</p> : <InviteRows items={waiting} busy={busy} onRevoke={revoke} showRole={scope === "all"} />}
          {ended.length > 0 ? (
            <>
              <h4 className="invite-heading">最近 30 天已結束（{ended.length}）</h4>
              <InviteRows items={ended} busy={busy} onRevoke={revoke} showRole={scope === "all"} />
            </>
          ) : null}
        </div>
      ) : null}
    </div>
  );

  if (scope === "all") return body;
  return (
    <div className="invite-fold">
      <button className="invite-toggle" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>邀請新志工（一次性邀請連結）</span><span aria-hidden="true">{open ? "▾" : "▸"}</span>
      </button>
      {open ? body : null}
    </div>
  );
}

function InviteRows({ items, busy, onRevoke, showRole }: { items: InviteItem[]; busy: boolean; onRevoke: (item: InviteItem) => void; showRole: boolean }) {
  return (
    <ul className="invite-rows">
      {items.map(item => (
        <li key={item.id} className="invite-row">
          <span className="invite-who">
            <strong>{item.note || "（未填對象）"}</strong>
            {showRole ? <span className="hint">{item.role === "admin" ? "管理員" + (item.title ? "：" + item.title : "") : "志工"}</span> : null}
          </span>
          {stateChip(item)}
          <span className="invite-when hint">{stateText(item)}<br />{item.createdByName || "—"} 於 {formatDateTime(item.createdAt)} 產生</span>
          <span className="invite-actions">
            {item.state === "active" || item.state === "bound"
              ? <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => onRevoke(item)}>撤銷</button>
              : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

/** 系統設定: how new members join — 自由申請 (memberGate "open") or 僅限邀請 ("closed"); super admin. R45 (D-086): was
 * worded as a gate (門禁 開放／關閉). */
export function MemberGatePanel({ csrfToken, settings, onChanged }: { csrfToken: string; settings: SiteSettings; onChanged: (settings: SiteSettings) => void }) {
  const [busy, setBusy] = useState(false);
  const fb = useFeedback();
  const closed = settings.memberGate === "closed";

  async function toggle() {
    const question = closed
      ? "確定要切換為「自由申請」？\n\n切換後，任何人用 LINE 登入都可以送出志工申請（要等管理員審核），首頁恢復原本的「第一次使用」說明。"
      : "確定要切換為「僅限邀請」？\n\n切換後只有現有成員（管理員、志工、審核中的申請人）和拿到邀請連結的人可以登入，網站不會留下其他人的資料。\n" +
        "首頁「第一次使用」會改成「" + GATE_CLOSED_TEXT.replace(/。$/, "") + "」。\n\n建議全隊都加入網站之後再切換。";
    if (!window.confirm(question)) return;
    setBusy(true);
    fb.clear();
    try {
      const result = await postJson("/api/admin/site-settings/member-gate", csrfToken, { closed: !closed }) as { settings?: unknown };
      onChanged(mergeSettings(result.settings));
      fb.ok("gate", closed ? "已切換為自由申請" : "已切換為僅限邀請");
    } catch (caught) {
      fb.error("gate", errorOf(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="stack">
      <div className={"gate-status " + (closed ? "gate-closed" : "gate-open")}>
        <strong>{closed ? "目前：僅限邀請" : "目前：自由申請"}</strong>
        <span className="hint">{closed
          ? "管理員、志工與審核中的申請人照常登入；新夥伴需透過下方的邀請連結加入。"
          : "任何人用 LINE 登入後都可以送出志工申請，由管理員審核。全隊都加入網站後，可以切換為僅限邀請，之後新夥伴透過邀請連結加入。"}</span>
      </div>
      <div className="actions">
        <button className={"btn" + (closed ? "" : " btn-danger")} type="button" disabled={busy} onClick={() => void toggle()}>
          {closed ? "切換為自由申請" : "切換為僅限邀請"}
        </button>
      </div>
      <Feedback state={fb.feedback} at="gate" />
    </div>
  );
}
