import { useId, useState } from "react";
import type { ReactNode } from "react";
import { DurationFields } from "./ShiftForm";
import type { ShiftLike } from "./ShiftForm";
import { HALF_HOUR_OPTIONS, HOUR_OPTIONS, WEEKDAY_NAMES, addDays, snapTime, taipeiParts, toIso, todayTaipei, weekdayOf } from "./scheduleFormat";

// R18 (2026-12-04): create many similar shifts at once — a date range, the days of the week, one or more start times,
// and the same length / places / notes for all of them. Also used by "複製" on a shift (prefilled from that shift).
// Single dates can be left out in the preview (e.g. a public holiday). The server takes at most 60 shifts at a time.

export type BatchPayload = {
  startAts: string[];
  durationHours: number;
  durationMaxHours: number | null;
  capacity: number;
  location: string;
  note: string;
  signupOpensAt: string | null;
};

export const MAX_BATCH_SHIFTS = 60;
const MAX_TIMES = 6;
const MAX_RANGE_DAYS = 92;
const WEEK_ORDER = [1, 2, 3, 4, 5, 6, 0];

type Draft = {
  from: string; to: string; days: boolean[]; times: string[];
  hours: number; range: boolean; maxHours: number; capacity: string; location: string; note: string;
  opensMode: "now" | "custom"; opensDate: string; opensTime: string;
};

function draftFrom(shift: ShiftLike | null, defaultDate: string): Draft {
  const today = todayTaipei();
  const workdays = [false, true, true, true, true, true, false];
  if (!shift) {
    const from = defaultDate > today ? defaultDate : today;
    return {
      from, to: addDays(from, 13), days: workdays, times: ["09:00"], hours: 3, range: false, maxHours: 4,
      capacity: "5", location: "", note: "", opensMode: "now", opensDate: today, opensTime: "20:00",
    };
  }
  // copying a shift: same settings, starting the day after it (or today), for two weeks of working days
  const start = taipeiParts(shift.startAt);
  const next = addDays(start.date, 1);
  const from = next > today ? next : today;
  return {
    from, to: addDays(from, 13), days: workdays, times: [snapTime(start.time, 30)],
    hours: shift.durationHours, range: shift.durationMaxHours !== null, maxHours: shift.durationMaxHours ?? shift.durationHours + 1,
    capacity: String(shift.capacity), location: shift.location, note: shift.note, opensMode: "now", opensDate: today, opensTime: "20:00",
  };
}

/** Dates between from and to (inclusive) on the chosen days of the week. */
export function batchDates(from: string, to: string, days: boolean[]): string[] {
  const out: string[] = [];
  if (!from || !to || to < from) return out;
  for (let date = from, n = 0; date <= to && n <= MAX_RANGE_DAYS; date = addDays(date, 1), n++) {
    if (days[weekdayOf(date)]) out.push(date);
  }
  return out;
}

const shortDate = (date: string) => `${Number(date.slice(5, 7))}/${date.slice(8, 10)}（${WEEKDAY_NAMES[weekdayOf(date)]}）`;

export default function BatchShiftForm(props: {
  initial: ShiftLike | null;
  defaultDate: string;
  title: string;
  busy: boolean;
  onSubmit: (payload: BatchPayload) => void;
  onCancel: () => void;
  feedback: ReactNode;
}) {
  const [d, setD] = useState<Draft>(() => draftFrom(props.initial, props.defaultDate));
  const [skipped, setSkipped] = useState<Set<string>>(() => new Set());
  const formId = useId();
  const set = (patch: Partial<Draft>) => setD(old => ({ ...old, ...patch }));

  const tooLong = !!d.from && !!d.to && addDays(d.from, MAX_RANGE_DAYS) < d.to;
  const dates = batchDates(d.from, d.to, d.days);
  const chosen = dates.filter(date => !skipped.has(date));
  const times = [...new Set(d.times)].sort();
  const total = chosen.length * times.length;
  const capacity = Number(d.capacity);
  const capacityOk = Number.isInteger(capacity) && capacity >= 1 && capacity <= 500;
  const problem = !d.from || !d.to ? "請選擇日期範圍"
    : d.to < d.from ? "結束日期要在開始日期之後"
    : tooLong ? `日期範圍最多 ${MAX_RANGE_DAYS} 天`
    : total === 0 ? "沒有符合的日期，請調整日期範圍或星期"
    : total > MAX_BATCH_SHIFTS ? `一次最多建立 ${MAX_BATCH_SHIFTS} 個班次，目前是 ${total} 個，請縮小日期範圍或分兩次建立`
    : !capacityOk ? "名額請填 1～500"
    : "";

  function toggleDay(day: number) {
    const days = d.days.slice();
    days[day] = !days[day];
    set({ days });
  }
  function toggleDate(date: string) {
    setSkipped(old => {
      const next = new Set(old);
      if (next.has(date)) next.delete(date); else next.add(date);
      return next;
    });
  }
  function setTime(index: number, value: string) {
    set({ times: d.times.map((time, i) => i === index ? value : time) });
  }
  function addTime() {
    const last = d.times[d.times.length - 1] ?? "09:00";
    const index = HALF_HOUR_OPTIONS.indexOf(last);
    const next = HALF_HOUR_OPTIONS[Math.min(HALF_HOUR_OPTIONS.length - 1, index + Math.max(2, d.hours * 2))];
    set({ times: [...d.times, next] });
  }

  function submit() {
    if (problem) return;
    props.onSubmit({
      startAts: chosen.flatMap(date => times.map(time => toIso(date, time))),
      durationHours: d.hours,
      durationMaxHours: d.range ? d.maxHours : null,
      capacity,
      location: d.location,
      note: d.note,
      signupOpensAt: d.opensMode === "custom" ? toIso(d.opensDate, d.opensTime) : null,
    });
  }

  return (
    <div className="form-card batch-form">
      <h4>{props.title}</h4>
      <div className="form-grid">
        <label className="field">從
          <input className="input" type="date" min={todayTaipei()} value={d.from} onChange={event => set({ from: event.target.value })} />
        </label>
        <label className="field">到
          <input className="input" type="date" min={d.from || todayTaipei()} value={d.to} onChange={event => set({ to: event.target.value })} />
        </label>
      </div>

      <fieldset className="field-group">
        <legend>星期</legend>
        <div className="weekday-row" role="group" aria-label="星期">
          {WEEK_ORDER.map(day => (
            <button key={day} type="button" aria-pressed={d.days[day]} className={"weekday" + (d.days[day] ? " weekday-on" : "")} onClick={() => toggleDay(day)}>
              {WEEKDAY_NAMES[day]}
            </button>
          ))}
        </div>
        <div className="inline-fields">
          <button className="link-button link-small" type="button" onClick={() => set({ days: [false, true, true, true, true, true, false] })}>週一～週五</button>
          <button className="link-button link-small" type="button" onClick={() => set({ days: [true, false, false, false, false, false, true] })}>週末</button>
          <button className="link-button link-small" type="button" onClick={() => set({ days: [true, true, true, true, true, true, true] })}>每天</button>
        </div>
      </fieldset>

      <fieldset className="field-group">
        <legend>開始時間（每一天都建立這些時段）</legend>
        <div className="inline-fields">
          {d.times.map((time, index) => (
            <span className="time-chip" key={index}>
              <select className="input input-short" aria-label={`第 ${index + 1} 個開始時間`} value={time} onChange={event => setTime(index, event.target.value)}>
                {HALF_HOUR_OPTIONS.map(option => <option key={option} value={option}>{option}</option>)}
              </select>
              {d.times.length > 1 ? (
                <button className="time-remove" type="button" aria-label={`移除 ${time}`} onClick={() => set({ times: d.times.filter((_, i) => i !== index) })}>×</button>
              ) : null}
            </span>
          ))}
          {d.times.length < MAX_TIMES ? <button className="btn btn-small" type="button" onClick={addTime}>＋ 再加一個時段</button> : null}
        </div>
      </fieldset>

      <DurationFields hours={d.hours} range={d.range} maxHours={d.maxHours} onChange={set} />

      <div className="form-grid">
        <label className="field">每個班次的名額
          <input className="input" type="number" min={1} max={500} inputMode="numeric" value={d.capacity} onChange={event => set({ capacity: event.target.value })} />
        </label>
        <label className="field">地點（選填，留空就用任務地點）
          <input className="input" maxLength={100} value={d.location} onChange={event => set({ location: event.target.value })} />
        </label>
      </div>
      <label className="field">說明（選填，例如「可自行安排到廠時間」）
        <input className="input" maxLength={200} value={d.note} onChange={event => set({ note: event.target.value })} />
      </label>

      <fieldset className="field-group">
        <legend>開始登記</legend>
        <label className="check"><input type="radio" name={formId + "-opens"} checked={d.opensMode === "now"} onChange={() => set({ opensMode: "now" })} /><span>立即開始（任務發布後就能登記）</span></label>
        <label className="check"><input type="radio" name={formId + "-opens"} checked={d.opensMode === "custom"} onChange={() => set({ opensMode: "custom" })} /><span>所有班次同一個時間開始登記</span></label>
        {d.opensMode === "custom" ? (
          <div className="inline-fields">
            <input className="input" type="date" aria-label="開始登記日期" value={d.opensDate} onChange={event => set({ opensDate: event.target.value })} />
            <select className="input input-short" aria-label="開始登記時間" value={d.opensTime} onChange={event => set({ opensTime: event.target.value })}>
              {HOUR_OPTIONS.map(option => <option key={option} value={option}>{option}</option>)}
            </select>
          </div>
        ) : null}
        <p className="hint">批次建立的班次不設登記截止時間；需要時可以之後個別編輯。</p>
      </fieldset>

      <div className="batch-preview">
        {dates.length > 0 ? (
          <>
            <p className="batch-count">共 <strong>{chosen.length}</strong> 天 × {times.length} 個時段 ＝ <strong>{total}</strong> 個班次</p>
            <p className="hint">點日期可以排除（例如國定假日），再點一次加回來。</p>
            <div className="date-chips">
              {dates.map(date => (
                <button key={date} type="button" aria-pressed={!skipped.has(date)} className={"date-chip" + (skipped.has(date) ? " date-chip-off" : "")} onClick={() => toggleDate(date)}>
                  {shortDate(date)}
                </button>
              ))}
            </div>
          </>
        ) : null}
        {problem ? <p className="feedback feedback-error">{problem}</p> : null}
      </div>

      <div className="actions">
        <button className="btn btn-primary" type="button" disabled={props.busy || !!problem} onClick={submit}>
          {props.busy ? "建立中…" : total > 0 ? `建立 ${total} 個班次` : "建立班次"}
        </button>
        <button className="btn" type="button" disabled={props.busy} onClick={props.onCancel}>取消</button>
      </div>
      {props.feedback}
    </div>
  );
}
