import { useCallback, useEffect, useState } from "react";
import { Feedback, StatusChip, useFeedback } from "./Feedback";
import { errorOf, formatDateTime, getJson, postJson } from "./scheduleFormat";
import { defaultTabName } from "./siteConfig";
import { tabName } from "./siteState";

// R26 (D-066): LINE 機器人狀態 (super admin, 系統設定). Shows whether the bot is set up, whether LINE sends its
// messages to this site, and which group is bound; the group can be unbound here.

// R38 (D-079): the rich menu should send the default names — the bot always understands them, even after 網站設定 renames a tab
const defaultMenuWords = [defaultTabName("mine"), defaultTabName("open"), "我的時數", "最新公告", defaultTabName("photos"), "功能選單"].join("、");

type Status = {
  configured: boolean;
  webhookUrl: string;
  tokenOk: boolean | null;
  bot: { name: string; basicId: string } | null;
  webhook: { endpoint: string; active: boolean; matches: boolean } | null;
  group: { status: "bound" | "left"; boundAt: string | null; leftAt: string | null; name: string | null } | null;
  lastEventAt: string | null;
  lastReplyAt: string | null;
  lastReplyOk: boolean | null;
};

export default function LineBotPanel({ csrfToken }: { csrfToken: string }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const fb = useFeedback();

  const load = useCallback(async () => {
    try { setStatus(await getJson<Status>("/api/admin/line-bot/status")); } catch (caught) { fb.error("line", errorOf(caught)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function copyUrl() {
    if (!status) return;
    try { await navigator.clipboard.writeText(status.webhookUrl); fb.ok("line", "已複製 Webhook 網址"); }
    catch { fb.error("line", "無法自動複製，請手動選取網址"); }
  }
  async function unbind() {
    if (!window.confirm("確定要解除綁定這個群組嗎？解除後群組裡的指令不再回覆，要重新在群組傳 /綁定群組。")) return;
    setBusy(true);
    try { await postJson("/api/admin/line-bot/unbind", csrfToken); await load(); fb.ok("line", "已解除綁定"); }
    catch (caught) { fb.error("line", errorOf(caught)); }
    finally { setBusy(false); }
  }

  if (!status) return <div className="card"><p className="hint">載入中…</p><Feedback state={fb.feedback} at="line" /></div>;
  const webhookOk = status.webhook?.matches === true && status.webhook.active;
  return (
    <div className="card" id="line-bot">
      <div className="card-head">
        <strong>LINE 機器人</strong>
        {!status.configured ? <StatusChip tone="gray">未設定</StatusChip>
          : status.tokenOk === false ? <StatusChip tone="red">無法連線</StatusChip>
          : webhookOk ? <StatusChip tone="green">運作中</StatusChip> : <StatusChip tone="red">需要設定 Webhook</StatusChip>}
      </div>
      {!status.configured ? (
        <p className="hint">還沒有設定。請照操作手冊「LINE 機器人」一節建立官方帳號，並在 Cloudflare 設定 LINE_MESSAGING_CHANNEL_SECRET 與 LINE_MESSAGING_ACCESS_TOKEN 兩個密鑰。</p>
      ) : (
        <dl className="facts">
          <dt>官方帳號</dt>
          <dd>{status.bot ? `${status.bot.name}（${status.bot.basicId}）` : "無法讀取，請確認 Channel access token 是否正確"}</dd>
          <dt>Webhook</dt>
          <dd>{status.webhook ? (webhookOk ? "已設定為本站" : !status.webhook.matches ? "LINE 後台的 Webhook URL 不是本站，請改成下面的網址" : "LINE 後台的「Use webhook」沒有開啟") : "無法讀取"}</dd>
          <dt>綁定的群組</dt>
          <dd>{status.group ? (
            status.group.status === "left"
              ? `機器人已離開群組${status.group.leftAt ? `（${formatDateTime(status.group.leftAt)}）` : ""}；重新邀請後在群組傳 /綁定群組`
              : `${status.group.name || "（群組名稱無法讀取）"}　${status.group.boundAt ? formatDateTime(status.group.boundAt) + " 綁定" : ""}`
          ) : "尚未綁定：把機器人邀請進群組後，由超級管理員在群組傳 /綁定群組"}</dd>
          <dt>最近回覆</dt>
          <dd>{status.lastEventAt ? `${formatDateTime(status.lastEventAt)}　${status.lastReplyOk === false ? "失敗" : "成功"}` : "—"}</dd>
        </dl>
      )}
      <p className="hint">Webhook 網址（貼到 LINE Developers 的 Messaging API 設定）：</p>
      <p className="mono-line">{status.webhookUrl}</p>
      <div className="actions">
        <button className="btn btn-small" type="button" onClick={() => void copyUrl()}>複製網址</button>
        <button className="btn btn-small" type="button" onClick={() => void load()}>重新檢查</button>
        {status.group ? <button className="btn btn-small btn-danger" type="button" disabled={busy} onClick={() => void unbind()}>解除綁定</button> : null}
      </div>
      <Feedback state={fb.feedback} at="line" />
      <p className="hint">群組指令（只有綁定的群組、管理員傳才回覆）：/今日班表、/明日班表、/本週班表、/下週班表、/有名額班次（舊的 /缺額班次 也可以用）、/群組指令。一對一聊天：志工與管理員可用「{tabName("mine")}」「{tabName("open")}」「我的時數」「最新公告」「{tabName("photos")}」「功能選單」；管理員另有 /待辦、/查志工 姓名或編號（只在私訊回覆，群組裡不回）。其他人會收到歡迎訊息，說明此帳號提供本隊成員使用。機器人只回覆、不主動發訊息，不用到每月則數。機器人卡片上的分頁名稱與網站設定的功能表名稱相同。</p>
      <p className="hint">圖文選單建議（在 LINE 官方帳號管理後台設定，動作選「文字」）：{defaultMenuWords}。這些預設名稱在網站設定改名後仍然有效；舊的「可登記班次」也可以用。</p>
    </div>
  );
}
