import { useEffect, useRef, useState } from "react";
import type { ClipboardEvent, MouseEvent } from "react";

// R17 (2026-12-04): simple HTML editor for announcements: bold, italic, underline, small heading, lists, links,
// clear formatting. Uses the browser's built-in editing; pasting inserts plain text (no hidden styles from Word or
// LINE). The server cleans the HTML again on save (worker/html.ts), so only the allowed formatting is kept.
type Command = { label: string; title: string; run: () => void; className?: string };

// R22: also used for the privacy notice in 網站設定 (label names the editing area for screen readers)
export default function RichTextEditor({ initialHtml, onChange, placeholder, label = "公告內容" }: { initialHtml: string; onChange: (html: string) => void; placeholder?: string; label?: string }) {
  const area = useRef<HTMLDivElement | null>(null);
  const saved = useRef<Range | null>(null);
  const [linking, setLinking] = useState(false);
  const [link, setLink] = useState("https://");
  const [linkError, setLinkError] = useState("");

  // set the starting content once; after that the browser owns the editing area (keeps the cursor in place)
  useEffect(() => {
    // start with an empty paragraph so every line becomes a <p>
    if (area.current) area.current.innerHTML = initialHtml.trim() ? initialHtml : "<p><br></p>";
    try { document.execCommand("defaultParagraphSeparator", false, "p"); } catch { /* older browsers */ }
  }, []);

  const emit = () => onChange(area.current?.innerHTML ?? "");
  function exec(command: string, value?: string) {
    area.current?.focus();
    document.execCommand(command, false, value);
    emit();
  }
  function rememberSelection() {
    const selection = window.getSelection();
    saved.current = selection && selection.rangeCount > 0 && area.current?.contains(selection.anchorNode) ? selection.getRangeAt(0).cloneRange() : null;
  }
  function applyLink() {
    const url = link.trim();
    if (!/^(https?:\/\/[^\s]+|mailto:[^\s]+)$/i.test(url)) { setLinkError("請輸入 https:// 開頭的網址，或 mailto: 開頭的信箱"); return; }
    area.current?.focus();
    const selection = window.getSelection();
    if (saved.current && selection) { selection.removeAllRanges(); selection.addRange(saved.current); }
    if (selection && !selection.isCollapsed) {
      document.execCommand("createLink", false, url);
    } else if (selection && selection.rangeCount > 0 && area.current?.contains(selection.anchorNode)) {
      // nothing selected: insert the address itself as a link (DOM insert, no inline styles from the browser)
      const range = selection.getRangeAt(0);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.textContent = url;
      range.insertNode(anchor);
      const space = document.createTextNode("\u00a0");
      anchor.after(space);
      range.setStartAfter(space);
      range.collapse(true);
      selection.removeAllRanges();
      selection.addRange(range);
    }
    setLinking(false);
    setLinkError("");
    emit();
  }
  function onPaste(event: ClipboardEvent<HTMLDivElement>) {
    event.preventDefault();
    document.execCommand("insertText", false, event.clipboardData.getData("text/plain"));
    emit();
  }
  // keep the text selection when a toolbar button is pressed
  const keep = (event: MouseEvent) => event.preventDefault();

  const commands: Command[] = [
    { label: "B", title: "粗體", run: () => exec("bold"), className: "rte-bold" },
    { label: "I", title: "斜體", run: () => exec("italic"), className: "rte-italic" },
    { label: "U", title: "底線", run: () => exec("underline"), className: "rte-underline" },
    { label: "小標題", title: "把這一段變成小標題", run: () => exec("formatBlock", "h3") },
    { label: "內文", title: "把這一段變回一般文字", run: () => exec("formatBlock", "p") },
    { label: "• 清單", title: "項目清單", run: () => exec("insertUnorderedList") },
    { label: "1. 清單", title: "編號清單", run: () => exec("insertOrderedList") },
    { label: "連結", title: "加入連結", run: () => { rememberSelection(); setLink("https://"); setLinkError(""); setLinking(true); } },
    { label: "清除格式", title: "清除選取文字的格式", run: () => { exec("removeFormat"); exec("unlink"); } },
  ];

  return (
    <div className="rte">
      <div className="rte-toolbar" role="toolbar" aria-label="文字格式">
        {commands.map(command => (
          <button key={command.title} type="button" className={"rte-btn " + (command.className ?? "")} title={command.title} aria-label={command.title} onMouseDown={keep} onClick={command.run}>
            {command.label}
          </button>
        ))}
      </div>
      {linking ? (
        <div className="rte-link">
          <input className="input" type="url" autoFocus value={link} onChange={event => setLink(event.target.value)} aria-label="連結網址"
            onKeyDown={event => { if (event.key === "Enter") { event.preventDefault(); applyLink(); } if (event.key === "Escape") setLinking(false); }} />
          <button className="btn btn-small btn-primary" type="button" onClick={applyLink}>加入</button>
          <button className="btn btn-small" type="button" onClick={() => setLinking(false)}>取消</button>
          {linkError ? <p className="feedback feedback-error">{linkError}</p> : <p className="hint">先選取文字再加連結，文字就會變成連結；沒選取會直接放上網址。</p>}
        </div>
      ) : null}
      <div ref={area} className="rte-area rich" contentEditable suppressContentEditableWarning role="textbox" aria-multiline="true" aria-label={label}
        data-placeholder={placeholder ?? ""} onInput={emit} onBlur={emit} onPaste={onPaste} />
    </div>
  );
}
