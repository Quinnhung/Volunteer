import type { ReactNode } from "react";
import { lineContact, telHref } from "./siteConfig";
import type { SiteSettings } from "./siteConfig";

// R22 (2026-12-05): the parts of the page that come from 網站設定. The home page uses them, and so does the
// preview in 網站設定 (with the settings being edited), so the preview is the real layout.

export function BrandMark({ mark }: { mark: string }) {
  return <span className={"brand-mark" + (Array.from(mark).length > 1 ? " brand-mark-2" : "")} aria-hidden="true">{mark}</span>;
}

/** Phone, LINE official account and Email, each only when filled in. */
export function ContactLinks({ settings, compact = false }: { settings: SiteSettings; compact?: boolean }) {
  const tel = settings.phone ? telHref(settings.phone) : null;
  const line = lineContact(settings.lineId);
  const items: ReactNode[] = [];
  if (settings.phone) items.push(tel ? <a key="tel" href={tel}>電話 {settings.phone}</a> : <span key="tel">電話 {settings.phone}</span>);
  if (line) items.push(<a key="line" href={line.href} target="_blank" rel="noopener noreferrer">LINE {line.text}</a>);
  if (settings.email) items.push(<a key="mail" href={"mailto:" + settings.email}>{compact ? "Email" : settings.email}</a>);
  if (items.length === 0) return null;
  return compact
    ? <span className="contact-inline">{items}</span>
    : <p className="landing-contact"><strong>聯絡我們</strong>{items}</p>;
}

const FEATURE_ICONS = [
  <svg key="a" viewBox="0 0 24 24" aria-hidden="true"><rect x="3.5" y="5" width="17" height="15" rx="2.5" /><path d="M3.5 10h17M8 3v4M16 3v4" /></svg>,
  <svg key="b" viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></svg>,
  <svg key="c" viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8.5A2.5 2.5 0 0 1 6.5 6h1.8l1.4-2h4.6l1.4 2h1.8A2.5 2.5 0 0 1 20 8.5v9a2.5 2.5 0 0 1-2.5 2.5h-11A2.5 2.5 0 0 1 4 17.5z" /><circle cx="12" cy="13" r="3.5" /></svg>,
];

/** The home page card. `login` is the login button (or a stand-in in the preview). */
export function LandingCard({ settings, login, status, headingId = "landing-title" }: { settings: SiteSettings; login: ReactNode; status?: ReactNode; headingId?: string }) {
  const features = [1, 2, 3].map(n => ({ n, title: settings["f" + n + "Title"], text: settings["f" + n + "Text"] })).filter(f => f.title || f.text);
  return (
    <main className="landing-card" aria-labelledby={headingId}>
      <div className="landing-brand">
        <BrandMark mark={settings.mark} />
        {settings.subtitle ? <span>{settings.subtitle}</span> : null}
      </div>
      <h1 id={headingId}>{settings.siteName}</h1>
      {settings.orgName ? <p className="landing-org">{settings.orgName}</p> : null}
      {settings.lead ? <p className="landing-lead pre-line">{settings.lead}</p> : null}
      {status}
      {login}
      {settings.firstUse ? <p className="landing-first pre-line">{settings.firstUse}</p> : null}
      {/* R52 (D-094): each title and text can be set to 不顯示; a feature with neither is left out */}
      {features.length ? (
        <ul className="landing-features">
          {features.map(({ n, title, text }) => (
            <li key={n}>
              {FEATURE_ICONS[n - 1]}
              <span>{title ? <strong>{title}</strong> : null}{text ? <small>{text}</small> : null}</span>
            </li>
          ))}
        </ul>
      ) : null}
      <ContactLinks settings={settings} />
    </main>
  );
}

/** Bottom line of every page: problem report, unit name, footer text (and contact details after login). */
export function SiteFooter({ settings, className, onIssue, contact = false }: { settings: SiteSettings; className: string; onIssue: () => void; contact?: boolean }) {
  return (
    <footer className={className}>
      <button className="footer-link" type="button" onClick={onIssue}>問題回報</button>
      {settings.orgName ? <span>{settings.orgName}</span> : null}
      {contact ? <ContactLinks settings={settings} compact /> : null}
      {settings.footer ? <span>{settings.footer}</span> : null}
    </footer>
  );
}
