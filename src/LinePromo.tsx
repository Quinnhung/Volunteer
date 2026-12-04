import { useRef, useState } from "react";
import { buildPromo } from "./promoText";
import type { PromoItem } from "./promoText";

// R18 (2026-12-04): LINE promotion text with the sign-up link (this site + "/#open"). The text is a draft: edit it in
// the box, then copy and paste it into LINE. With several tasks, tick the ones to include.

export type PromoOption = { id: string; item: PromoItem };

export default function LinePromo({ options, title, onClose }: { options: PromoOption[]; title: string; onClose: () => void }) {
  const link = window.location.origin + "/#open";
  const [chosen, setChosen] = useState<string[]>(() => options.map(option => option.id));
  const make = (ids: string[]) => buildPromo(options.filter(option => ids.includes(option.id)).map(option => option.item), link);
  const [text, setText] = useState(() => make(options.map(option => option.id)));
  const [copied, setCopied] = useState("");
  const box = useRef<HTMLTextAreaElement>(null);

  function choose(id: string, on: boolean) {
    const ids = options.map(option => option.id).filter(value => value === id ? on : chosen.includes(value));
    setChosen(ids);
    setText(make(ids));
    setCopied("");
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(text);
      setCopied("已複製，可以貼到 LINE 了");
    } catch {
      // older in-app browsers: select the text so it can be copied by hand
      box.current?.focus();
      box.current?.select();
      setCopied("無法自動複製，文字已選取，請長按或按 Ctrl+C 複製");
    }
  }

  return (
    <div className="form-card promo-card">
      <h4>{title}</h4>
      {options.length > 1 ? (
        <fieldset className="field-group">
          <legend>要放進訊息的任務</legend>
          {options.map(option => (
            <label className="check" key={option.id}>
              <input type="checkbox" checked={chosen.includes(option.id)} onChange={event => choose(option.id, event.target.checked)} />
              <span>{option.item.task.title}</span>
            </label>
          ))}
        </fieldset>
      ) : null}
      <p className="hint">依目前開放登記的班次自動產生，可以直接在框內修改後再複製。改勾選任務或按「重新產生」會蓋掉修改的內容。</p>
      <textarea ref={box} className="input promo-text" rows={14} value={text} onChange={event => { setText(event.target.value); setCopied(""); }} aria-label="LINE 宣傳訊息" />
      <div className="actions">
        <button className="btn btn-primary" type="button" disabled={!text.trim()} onClick={() => void copy()}>複製訊息</button>
        <button className="btn" type="button" onClick={() => { setText(make(chosen)); setCopied(""); }}>重新產生</button>
        <button className="btn" type="button" onClick={onClose}>關閉</button>
      </div>
      {copied ? <p className={"feedback " + (copied.startsWith("已") ? "feedback-ok" : "feedback-error")} role="status">{copied}</p> : null}
    </div>
  );
}
