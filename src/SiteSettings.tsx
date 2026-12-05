import { useCallback, useEffect, useMemo, useState } from "react";
import RichTextEditor from "./RichTextEditor";
import { Feedback, useFeedback } from "./Feedback";
import { RichBody } from "./AnnouncementViews";
import { LandingCard, SiteFooter } from "./SiteViews";
import { errorOf, getJson, postJson } from "./scheduleFormat";
import { BRAND_FIELDS, DEFAULT_PRIVACY_HTML, DEFAULT_THEME, HOME_FIELDS, MENU_FIELDS, PRIVACY_TEXT_MAX, THEMES, cleanField, isTheme, mergeSettings } from "./siteConfig";
import type { FieldDef, SiteSettings, ThemeId } from "./siteConfig";
import { markSiteSaved } from "./siteState";

// R22 (2026-12-05): 網站設定 (super admin). Five parts: brand, colours, home page, menu names, privacy notice.
// Every field shows its default; empty means "use the default" (some fields can be hidden instead).
// The first four parts are saved together; the privacy notice is saved on its own because each change becomes a
// new version that applicants agree to.

type AdminView = {
  overrides: Record<string, string>;
  updatedAt: string | null;
  updatedByName: string;
  privacy: { version: string; html: string; isDefault: boolean; updatedAt: string | null; updatedByName: string };
  history: Array<{ version: string; createdAt: string | null; builtIn: boolean; createdByName: string }>;
};

const when = (iso: string | null) => iso ? new Date(iso).toLocaleString("zh-TW", { timeZone: "Asia/Taipei", hour12: false }) : "—";
const chars = (text: string) => Array.from(text).length;

function fieldError(field: FieldDef, value: string): string {
  if (value.trim() === "") return "";
  if (chars(value.trim()) > field.max) return `最多 ${field.max} 個字`;
  if (cleanField(field, value) === null) {
    if (field.kind === "mark") return "不能有空白";
    if (field.kind === "phone") return "只能用數字、空白、+ - ( ) # 和「轉」「分機」";
    if (field.kind === "lineId") return "請填 @ 開頭的 ID，或 https://lin.ee/ 開頭的網址";
    if (field.kind === "email") return "Email 格式不正確";
    return "不能有特殊控制字元";
  }
  return "";
}

function textHtmlLength(html: string): number {
  const box = document.createElement("div");
  box.innerHTML = html;
  return chars((box.textContent ?? "").trim());
}

export default function SiteSettingsPage({ csrfToken, onSaved }: { csrfToken: string; onSaved: (settings: SiteSettings) => void }) {
  const fb = useFeedback();
  const [view, setView] = useState<AdminView | null>(null);
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const [theme, setTheme] = useState<ThemeId>(DEFAULT_THEME);
  const [saving, setSaving] = useState(false);
  const [preview, setPreview] = useState(false);
  const [privacyHtml, setPrivacyHtml] = useState("");
  const [editorKey, setEditorKey] = useState(0);
  const [privacySaving, setPrivacySaving] = useState(false);
  const [openVersion, setOpenVersion] = useState<{ version: string; html: string } | null>(null);

  const load = useCallback(async () => {
    try {
      const result = await getJson<AdminView>("/api/admin/site-settings");
      setView(result);
      const nextDraft: Record<string, string> = {};
      const nextHidden: Record<string, boolean> = {};
      for (const field of [...BRAND_FIELDS, ...HOME_FIELDS, ...MENU_FIELDS]) {
        const stored = result.overrides[field.key];
        if (stored === "" && field.blankable) nextHidden[field.key] = true;
        nextDraft[field.key] = stored ?? "";
      }
      setDraft(nextDraft);
      setHidden(nextHidden);
      setTheme(isTheme(result.overrides.theme) ? result.overrides.theme : DEFAULT_THEME);
      setPrivacyHtml(result.privacy.html);
      setEditorKey(key => key + 1);
    } catch (error) {
      fb.error("site-load", errorOf(error));
    }
    // fb only shows a message
  }, []);
  useEffect(() => { void load(); }, [load]);

  /** What would be saved: hidden → "", empty → default (null). */
  const values = useMemo(() => {
    const result: Record<string, string | null> = {};
    for (const field of [...BRAND_FIELDS, ...HOME_FIELDS, ...MENU_FIELDS]) {
      result[field.key] = hidden[field.key] ? "" : (draft[field.key] ?? "").trim() === "" ? null : draft[field.key];
    }
    return result;
  }, [draft, hidden]);
  const draftSettings = useMemo(() => mergeSettings({ ...values, theme }), [values, theme]);
  const errors = useMemo(() => {
    const result: Record<string, string> = {};
    for (const field of [...BRAND_FIELDS, ...HOME_FIELDS, ...MENU_FIELDS]) {
      const message = hidden[field.key] ? "" : fieldError(field, draft[field.key] ?? "");
      if (message) result[field.key] = message;
    }
    return result;
  }, [draft, hidden]);
  const errorCount = Object.keys(errors).length;

  const setField = (key: string, value: string) => setDraft(current => ({ ...current, [key]: value }));
  function resetFields(fields: FieldDef[]) {
    setDraft(current => ({ ...current, ...Object.fromEntries(fields.map(field => [field.key, ""])) }));
    setHidden(current => ({ ...current, ...Object.fromEntries(fields.map(field => [field.key, false])) }));
  }

  async function save() {
    if (errorCount > 0) { fb.error("site-save", "有欄位格式不正確或超過字數，請先修正標紅色的欄位"); return; }
    setSaving(true);
    fb.clear();
    try {
      const result = await postJson("/api/admin/site-settings", csrfToken, { values, theme });
      markSiteSaved();
      onSaved(mergeSettings(result.settings));
      fb.ok("site-save", "已儲存。目前這個畫面已套用；其他人的畫面約 1 分鐘內更新（已開著的頁面重新整理後生效）。");
      await load();
    } catch (error) {
      fb.error("site-save", errorOf(error));
    } finally {
      setSaving(false);
    }
  }

  const privacyLength = useMemo(() => (privacyHtml ? textHtmlLength(privacyHtml) : 0), [privacyHtml]);
  const privacyChanged = view !== null && privacyHtml !== view.privacy.html;
  async function savePrivacy() {
    if (privacyLength === 0 || privacyLength > PRIVACY_TEXT_MAX) { fb.error("privacy", `個資告知要有內容，最多 ${PRIVACY_TEXT_MAX} 字`); return; }
    setPrivacySaving(true);
    fb.clear();
    try {
      const result = await postJson("/api/admin/site-settings/privacy", csrfToken, { html: privacyHtml });
      fb.ok("privacy", result.changed ? `已儲存為新版本 ${String(result.version)}。之後送出的申請會記錄這個版本；已經同意的人不用重新同意。` : "內容沒有變更，版本不變");
      await load();
    } catch (error) {
      fb.error("privacy", errorOf(error));
    } finally {
      setPrivacySaving(false);
    }
  }
  function restorePrivacyDefault() {
    setPrivacyHtml(DEFAULT_PRIVACY_HTML);
    setEditorKey(key => key + 1);
    fb.ok("privacy", "已換回預設文字，按「儲存並產生新版本」才會生效");
  }
  async function toggleVersion(version: string) {
    if (openVersion?.version === version) { setOpenVersion(null); return; }
    try {
      const result = await getJson<{ version: string; html: string }>("/api/admin/site-settings/privacy/" + version);
      setOpenVersion({ version, html: result.html });
    } catch (error) {
      fb.error("privacy-history", errorOf(error));
    }
  }

  function fieldRow(field: FieldDef) {
    const value = draft[field.key] ?? "";
    const isHidden = Boolean(hidden[field.key]);
    const custom = value.trim() !== "" || isHidden;
    const error = errors[field.key];
    const inputProps = {
      id: "site-" + field.key, className: "input" + (error ? " input-error" : ""), value, disabled: isHidden, placeholder: field.def || "（空白，不顯示）",
      "aria-invalid": error ? true : undefined, "aria-describedby": "site-" + field.key + "-note",
      onChange: (event: { target: { value: string } }) => setField(field.key, event.target.value),
    };
    return (
      <div className="site-field" key={field.key}>
        <div className="site-field-head">
          <label htmlFor={"site-" + field.key}>{field.label}</label>
          <span className={"site-count" + (error ? " site-count-over" : "")}>{chars(value.trim())}/{field.max}</span>
        </div>
        {field.kind === "multiline" ? <textarea {...inputProps} rows={2} /> : <input {...inputProps} type={field.kind === "email" ? "email" : "text"} />}
        <div className="site-field-foot" id={"site-" + field.key + "-note"}>
          {error ? <span className="site-error">{error}</span> : <span className="site-default">預設：{field.def || "（空白）"}{field.hint ? `　${field.hint}` : ""}</span>}
          <span className="site-field-actions">
            {field.blankable ? (
              <label className="check check-inline">
                <input type="checkbox" checked={isHidden} onChange={event => setHidden(current => ({ ...current, [field.key]: event.target.checked }))} />
                <span>不顯示</span>
              </label>
            ) : null}
            {custom ? <button className="link-button link-small" type="button" onClick={() => resetFields([field])}>恢復預設</button> : null}
          </span>
        </div>
      </div>
    );
  }

  if (!view) return <div className="stack"><p className="hint">載入網站設定中…</p><Feedback state={fb.feedback} at="site-load" /></div>;

  return (
    <div className="stack site-settings">
      <p className="section-intro">
        這裡的設定會套用到整個網站，每個欄位留空就用預設值。上面四區一起儲存；個資告知另外儲存並產生新版本。
        最後修改：{when(view.updatedAt)}{view.updatedByName ? `（${view.updatedByName}）` : ""}
      </p>

      <section className="settings-section">
        <div className="toolbar"><h2 className="section-title">品牌</h2><button className="link-button link-small" type="button" onClick={() => resetFields(BRAND_FIELDS)}>這區全部恢復預設</button></div>
        <div className="site-grid">{BRAND_FIELDS.map(fieldRow)}</div>
      </section>

      <section className="settings-section">
        <h2 className="section-title">主題色</h2>
        <p className="hint">選一組配色。每組都已確認文字和底色的對比清楚；三個功能組（{draftSettings.groupVolunteer}、{draftSettings.groupAdmin}、{draftSettings.groupSuper}）各有自己的顏色。</p>
        <div className="theme-options" role="radiogroup" aria-label="配色">
          {THEMES.map(option => (
            <label key={option.id} className={"theme-option" + (theme === option.id ? " theme-option-on" : "")} data-theme={option.id}>
              <input type="radio" name="site-theme" value={option.id} checked={theme === option.id} onChange={() => setTheme(option.id)} />
              <span className="theme-swatches" aria-hidden="true">
                <span className="swatch swatch-brand" /><span className="swatch swatch-vol" /><span className="swatch swatch-adm" /><span className="swatch swatch-sup" />
              </span>
              <span className="theme-name">{option.name}{option.note ? <small>{option.note}</small> : null}</span>
            </label>
          ))}
        </div>
      </section>

      <section className="settings-section">
        <div className="toolbar">
          <h2 className="section-title">首頁</h2>
          <span className="actions">
            <button className="link-button link-small" type="button" onClick={() => resetFields(HOME_FIELDS)}>這區全部恢復預設</button>
            <button className="btn btn-small" type="button" aria-expanded={preview} onClick={() => setPreview(!preview)}>{preview ? "收起預覽" : "預覽首頁"}</button>
          </span>
        </div>
        <p className="hint">聯絡方式會公開顯示在首頁和每頁最下方，請填可以公開的電話、帳號與信箱。三個特色的圖示固定不變。</p>
        <div className="site-grid">{HOME_FIELDS.map(fieldRow)}</div>
      </section>

      {preview ? (
        <section className="site-preview" data-theme={theme} aria-label="首頁預覽（尚未儲存）">
          <p className="site-preview-label">首頁預覽（尚未儲存；登入按鈕不能按）</p>
          <div className="landing landing-preview">
            <LandingCard settings={draftSettings} headingId="preview-title"
              login={<span className="line-button line-button-disabled" aria-hidden="true"><span className="line-icon">LINE</span><span>使用 LINE 登入</span></span>} />
            <SiteFooter settings={draftSettings} className="landing-footer" onIssue={() => undefined} />
          </div>
        </section>
      ) : null}

      <section className="settings-section">
        <div className="toolbar"><h2 className="section-title">功能表名稱</h2><button className="link-button link-small" type="button" onClick={() => resetFields(MENU_FIELDS)}>這區全部恢復預設</button></div>
        <p className="hint">左側選單（手機是上方分頁）的名稱，網站裡提到這些名稱的說明也會跟著改。操作手冊與給志工的說明仍用預設名稱，溝通時可對照下方的預設值。</p>
        <div className="site-grid site-grid-menu">{MENU_FIELDS.map(fieldRow)}</div>
      </section>

      <div className="site-savebar">
        <button className="btn btn-primary" type="button" disabled={saving} onClick={save}>{saving ? "儲存中…" : "儲存網站設定"}</button>
        {errorCount > 0 ? <span className="site-error">有 {errorCount} 個欄位要修正</span> : null}
        <Feedback state={fb.feedback} at="site-save" />
      </div>

      <section className="settings-section" id="privacy-notice">
        <h2 className="section-title">個資告知</h2>
        <p className="hint">
          顯示在「{draftSettings.tabApply}」頁，申請者勾選同意後才能送出。目前版本 <strong>{view.privacy.version}</strong>
          {view.privacy.isDefault ? "（預設文字）" : `，${when(view.privacy.updatedAt)}${view.privacy.updatedByName ? `（${view.privacy.updatedByName}）` : ""}`}。
        </p>
        <p className="feedback feedback-warn">每次儲存都會產生新版本並保留全文；每份申請會記錄當時同意的版本，已經同意的人不需要重新同意。若要增加蒐集的資料或改變用途，可能需要請已同意的人重新同意，修改前請先確認。</p>
        <RichTextEditor key={editorKey} initialHtml={privacyHtml} onChange={setPrivacyHtml} label="個資告知內容" />
        <div className="actions">
          <button className="btn btn-primary" type="button" disabled={privacySaving || !privacyChanged} onClick={savePrivacy}>{privacySaving ? "儲存中…" : "儲存並產生新版本"}</button>
          <button className="btn" type="button" onClick={restorePrivacyDefault}>恢復預設文字</button>
          <span className={"site-count" + (privacyLength > PRIVACY_TEXT_MAX ? " site-count-over" : "")}>{privacyLength}/{PRIVACY_TEXT_MAX} 字</span>
        </div>
        <Feedback state={fb.feedback} at="privacy" />
        {view.history.length ? (
          <div className="stack-tight">
            <h3 className="site-subtitle">歷史版本</h3>
            <ul className="record-list privacy-history">
              {view.history.map(item => (
                <li key={item.version} className="record-row-wrap">
                  <div className="record-row">
                    <span className="record-main">
                      <strong>{item.version}</strong>
                      <small className="hint">{item.builtIn ? "預設文字" : `${when(item.createdAt)}${item.createdByName ? `（${item.createdByName}）` : ""}`}{item.version === view.privacy.version ? "・目前使用中" : ""}</small>
                    </span>
                    <button className="btn btn-small" type="button" aria-expanded={openVersion?.version === item.version} onClick={() => void toggleVersion(item.version)}>
                      {openVersion?.version === item.version ? "收起" : "查看全文"}
                    </button>
                  </div>
                  {openVersion?.version === item.version ? <div className="application-privacy privacy-version"><RichBody html={openVersion.html} /></div> : null}
                </li>
              ))}
            </ul>
            <Feedback state={fb.feedback} at="privacy-history" />
          </div>
        ) : null}
      </section>
    </div>
  );
}
