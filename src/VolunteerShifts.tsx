import { useCallback, useEffect, useState } from "react";
import { errorText, formatDate, formatDateTime, formatTime, getJson, postJson } from "./scheduleFormat";

type Shift = {
  id: string;
  taskTitle: string;
  taskDescription: string;
  location: string;
  note: string;
  startAt: string;
  endAt: string;
  capacity: number;
  registeredCount: number;
  remaining: number;
  waitlistCount: number;
  status: string;
  signupOpensAt: string | null;
  signupClosesAt: string | null;
  signupState: "open" | "not_yet" | "closed" | "started" | "unavailable";
  myStatus: "active" | "waitlisted" | null;
  cancelDeadline: string;
};

export default function VolunteerShifts({ csrfToken }: { csrfToken: string }) {
  const [items, setItems] = useState<Shift[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busyId, setBusyId] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const result = await getJson<{ items: Shift[] }>("/api/shifts");
      setItems(result.items);
    } catch (caught) {
      setError(errorText(caught instanceof Error ? caught.message : "SHIFT_LIST_FAILED"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function act(shift: Shift, action: "register" | "waitlist" | "cancel") {
    const label = `${shift.taskTitle}（${formatDate(shift.startAt)} ${formatTime(shift.startAt)}）`;
    if (action === "cancel" && !window.confirm(`確定要取消「${label}」？`)) return;
    if (action === "waitlist" && !window.confirm(`名額已滿。要加入「${label}」的候補名單嗎？有空位時由管理員安排遞補。`)) return;
    setBusyId(shift.id);
    setError("");
    setNotice("");
    try {
      if (action === "cancel") {
        await postJson(`/api/shifts/${shift.id}/cancel`, csrfToken);
        setNotice(`已取消：${label}`);
      } else {
        const result = await postJson(`/api/shifts/${shift.id}/register`, csrfToken, { allowWaitlist: action === "waitlist" });
        setNotice(result.status === "waitlisted" ? `已加入候補：${label}` : `報名成功：${label}`);
      }
    } catch (caught) {
      setError(errorText(caught instanceof Error ? caught.message : "REQUEST_FAILED"));
    } finally {
      setBusyId("");
      await load();
    }
  }

  const nowMs = Date.now();
  const mine = items.filter(item => item.myStatus !== null);
  const others = items.filter(item => item.myStatus === null);

  function card(item: Shift) {
    const busy = busyId !== "";
    const canCancelActive = nowMs <= Date.parse(item.cancelDeadline);
    let action = null;
    if (item.myStatus === "active") {
      action = canCancelActive
        ? <button className="drive-button application-reject-button" type="button" disabled={busy} onClick={() => void act(item, "cancel")}>取消報名</button>
        : <p className="drive-detail">開始前 24 小時內無法自行取消，如需異動請聯絡管理員。</p>;
    } else if (item.myStatus === "waitlisted") {
      action = <button className="drive-button application-reject-button" type="button" disabled={busy} onClick={() => void act(item, "cancel")}>取消候補</button>;
    } else if (item.signupState === "open") {
      action = item.remaining > 0
        ? <button className="drive-button" type="button" disabled={busy} onClick={() => void act(item, "register")}>報名</button>
        : <button className="drive-button" type="button" disabled={busy} onClick={() => void act(item, "waitlist")}>名額已滿，加入候補</button>;
    } else if (item.signupState === "not_yet") {
      action = <p className="drive-detail">報名將於 {formatDateTime(item.signupOpensAt)} 開放</p>;
    } else if (item.signupState === "closed") {
      action = <p className="drive-detail">報名已截止</p>;
    } else if (item.signupState === "started") {
      action = <p className="drive-detail">班次已開始</p>;
    }
    return (
      <div className="application-review-item" key={item.id}>
        <p className="application-person">
          <strong>{item.taskTitle}</strong>
          <span>
            {item.status === "cancelled" ? "（此班次已取消）" : item.myStatus === "active" ? "已報名" : item.myStatus === "waitlisted" ? "候補中" : ""}
          </span>
        </p>
        <p className="drive-detail">時間：{formatDate(item.startAt)} {formatTime(item.startAt)}–{formatTime(item.endAt)}</p>
        {item.location ? <p className="drive-detail">地點：{item.location}</p> : null}
        {item.note ? <p className="drive-detail">說明：{item.note}</p> : null}
        <p className="drive-detail">
          名額：{item.registeredCount}／{item.capacity}{item.remaining > 0 ? `（剩 ${item.remaining}）` : "（已額滿）"}
          {item.waitlistCount > 0 ? `，候補 ${item.waitlistCount} 人` : ""}
        </p>
        {item.signupClosesAt && item.signupState === "open" ? <p className="drive-detail">報名截止：{formatDateTime(item.signupClosesAt)}</p> : null}
        {item.myStatus === "active" && canCancelActive ? <p className="drive-detail">可自行取消至：{formatDateTime(item.cancelDeadline)}</p> : null}
        {item.taskDescription && item.myStatus === null ? <p className="drive-detail">{item.taskDescription}</p> : null}
        {item.status !== "cancelled" ? <div className="application-review-actions">{action}</div> : null}
      </div>
    );
  }

  return (
    <>
      <section className="drive-panel application-review-panel" aria-label="我的班表">
        <h3>我的班表</h3>
        {notice ? <p className="drive-detail" role="status">{notice}</p> : null}
        {error ? <p className="logout-error" role="alert">{error}</p> : null}
        {loading && items.length === 0 ? <p className="drive-detail">載入中…</p> : mine.length === 0 ? (
          <p className="drive-detail">目前沒有報名的班次</p>
        ) : mine.map(card)}
      </section>
      <section className="drive-panel application-review-panel" aria-label="可報名班次">
        <h3>可報名班次</h3>
        <p className="drive-detail">先報先贏；額滿可加入候補，由管理員安排遞補。班次開始前 24 小時內無法自行取消。</p>
        {loading && items.length === 0 ? null : others.length === 0 ? <p className="drive-detail">目前沒有開放的班次</p> : others.map(card)}
      </section>
    </>
  );
}
