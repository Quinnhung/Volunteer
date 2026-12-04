import { useId, useState } from "react";
import type { ReactNode } from "react";
import { HALF_HOUR_OPTIONS, HOUR_OPTIONS, MAX_DURATION_HOURS, addDays, snapTime, taipeiParts, toIso, todayTaipei } from "./scheduleFormat";

export type ShiftLike = {
  startAt: string;
  durationHours: number;
  durationMaxHours: number | null;
  capacity: number;
  location: string;
  note: string;
  signupOpensAt: string | null;
  signupClosesAt: string | null;
};

export type ShiftPayload = {
  startAt: string;
  durationHours: number;
  durationMaxHours: number | null;
  capacity: number;
  location: string;
  note: string;
  signupOpensAt: string | null;
  signupClosesAt: string | null;
};

type Draft = {
  date: string; time: string; hours: number; range: boolean; maxHours: number; capacity: string; location: string; note: string;
  opensMode: "now" | "custom"; opensDate: string; opensTime: string;
  closesMode: "none" | "custom"; closesDate: string; closesTime: string;
};

function draftFrom(shift: ShiftLike | null, defaultDate: string): Draft {
  if (!shift) {
    return {
      date: defaultDate, time: "09:00", hours: 3, range: false, maxHours: 4, capacity: "5", location: "", note: "",
      opensMode: "now", opensDate: todayTaipei(), opensTime: "20:00",
      closesMode: "none", closesDate: addDays(defaultDate, -1), closesTime: "20:00",
    };
  }
  const start = taipeiParts(shift.startAt);
  const opens = shift.signupOpensAt ? taipeiParts(shift.signupOpensAt) : null;
  const closes = shift.signupClosesAt ? taipeiParts(shift.signupClosesAt) : null;
  return {
    date: start.date, time: snapTime(start.time, 30),
    hours: shift.durationHours, range: shift.durationMaxHours !== null,
    maxHours: shift.durationMaxHours ?? Math.min(MAX_DURATION_HOURS, shift.durationHours + 1),
    capacity: String(shift.capacity), location: shift.location, note: shift.note,
    opensMode: opens ? "custom" : "now", opensDate: opens?.date ?? todayTaipei(), opensTime: opens ? snapTime(opens.time, 60) : "20:00",
    closesMode: closes ? "custom" : "none", closesDate: closes?.date ?? addDays(start.date, -1), closesTime: closes ? snapTime(closes.time, 60) : "20:00",
  };
}

const HOURS = Array.from({ length: MAX_DURATION_HOURS }, (_, i) => i + 1);

type Duration = { hours: number; range: boolean; maxHours: number };

/** Time length of a shift: fixed ("3 小時") or a range ("2～3 小時"). R18: shared with the batch form. */
export function DurationFields({ hours, range, maxHours, onChange }: Duration & { onChange: (patch: Partial<Duration>) => void }) {
  return (
    <fieldset className="field-group">
      <legend>時間長度</legend>
      <div className="inline-fields">
        <select className="input input-short" aria-label="時間長度（小時）" value={hours}
          onChange={event => { const next = Number(event.target.value); onChange({ hours: next, maxHours: Math.max(maxHours, Math.min(MAX_DURATION_HOURS, next + 1)) }); }}>
          {HOURS.map(h => <option key={h} value={h}>{h}</option>)}
        </select>
        {range ? (
          <>
            <span>～</span>
            <select className="input input-short" aria-label="時間長度上限（小時）" value={maxHours} onChange={event => onChange({ maxHours: Number(event.target.value) })}>
              {HOURS.filter(h => h > hours).map(h => <option key={h} value={h}>{h}</option>)}
            </select>
          </>
        ) : null}
        <span>小時</span>
      </div>
      <label className="check">
        <input type="checkbox" checked={range} disabled={hours >= MAX_DURATION_HOURS}
          onChange={event => onChange({ range: event.target.checked, maxHours: Math.max(maxHours, hours + 1) })} />
        <span>時間不固定，填一個區間（例如 2～3 小時）</span>
      </label>
    </fieldset>
  );
}

export default function ShiftForm(props: {
  initial: ShiftLike | null;
  defaultDate: string;
  submitLabel: string;
  busy: boolean;
  onSubmit: (payload: ShiftPayload) => void;
  onCancel: () => void;
  feedback: ReactNode;
}) {
  const [d, setD] = useState<Draft>(() => draftFrom(props.initial, props.defaultDate));
  const formId = useId();
  const set = (patch: Partial<Draft>) => setD(old => ({ ...old, ...patch }));

  function submit() {
    props.onSubmit({
      startAt: toIso(d.date, d.time),
      durationHours: d.hours,
      durationMaxHours: d.range ? d.maxHours : null,
      capacity: Number(d.capacity),
      location: d.location,
      note: d.note,
      signupOpensAt: d.opensMode === "custom" ? toIso(d.opensDate, d.opensTime) : null,
      signupClosesAt: d.closesMode === "custom" ? toIso(d.closesDate, d.closesTime) : null,
    });
  }

  return (
    <div className="form-card">
      <div className="form-grid">
        <label className="field">日期
          <input className="input" type="date" value={d.date} onChange={event => set({ date: event.target.value })} />
        </label>
        <label className="field">開始時間（整點或半點）
          <select className="input" value={d.time} onChange={event => set({ time: event.target.value })}>
            {HALF_HOUR_OPTIONS.map(option => <option key={option} value={option}>{option}</option>)}
          </select>
        </label>
      </div>

      <DurationFields hours={d.hours} range={d.range} maxHours={d.maxHours} onChange={set} />

      <div className="form-grid">
        <label className="field">名額
          <input className="input" type="number" min={1} max={500} inputMode="numeric" value={d.capacity} onChange={event => set({ capacity: event.target.value })} />
        </label>
        <label className="field">地點（選填，留空就用任務地點）
          <input className="input" maxLength={100} value={d.location} onChange={event => set({ location: event.target.value })} />
        </label>
      </div>
      <label className="field">說明（選填，例如集合時間）
        <input className="input" maxLength={200} value={d.note} onChange={event => set({ note: event.target.value })} />
      </label>

      <fieldset className="field-group">
        <legend>開始登記</legend>
        <label className="check"><input type="radio" name={formId + "-opens"} checked={d.opensMode === "now"} onChange={() => set({ opensMode: "now" })} /><span>立即開始（任務發布後就能登記）</span></label>
        <label className="check"><input type="radio" name={formId + "-opens"} checked={d.opensMode === "custom"} onChange={() => set({ opensMode: "custom" })} /><span>自訂時間開始</span></label>
        {d.opensMode === "custom" ? (
          <div className="inline-fields">
            <input className="input" type="date" aria-label="開始登記日期" value={d.opensDate} onChange={event => set({ opensDate: event.target.value })} />
            <select className="input input-short" aria-label="開始登記時間" value={d.opensTime} onChange={event => set({ opensTime: event.target.value })}>
              {HOUR_OPTIONS.map(option => <option key={option} value={option}>{option}</option>)}
            </select>
          </div>
        ) : null}
      </fieldset>

      <fieldset className="field-group">
        <legend>登記截止</legend>
        <label className="check"><input type="radio" name={formId + "-closes"} checked={d.closesMode === "none"} onChange={() => set({ closesMode: "none" })} /><span>不設截止時間（到班次開始前都能登記）</span></label>
        <label className="check"><input type="radio" name={formId + "-closes"} checked={d.closesMode === "custom"} onChange={() => set({ closesMode: "custom" })} /><span>自訂截止時間</span></label>
        {d.closesMode === "custom" ? (
          <div className="inline-fields">
            <input className="input" type="date" aria-label="登記截止日期" value={d.closesDate} onChange={event => set({ closesDate: event.target.value })} />
            <select className="input input-short" aria-label="登記截止時間" value={d.closesTime} onChange={event => set({ closesTime: event.target.value })}>
              {HOUR_OPTIONS.map(option => <option key={option} value={option}>{option}</option>)}
            </select>
          </div>
        ) : null}
      </fieldset>

      <div className="actions">
        <button className="btn btn-primary" type="button" disabled={props.busy || !d.date} onClick={submit}>{props.busy ? "儲存中…" : props.submitLabel}</button>
        <button className="btn" type="button" disabled={props.busy} onClick={props.onCancel}>取消</button>
      </div>
      {props.feedback}
    </div>
  );
}
