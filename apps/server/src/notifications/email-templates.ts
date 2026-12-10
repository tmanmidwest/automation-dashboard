/**
 * Cerebro's alert emails: the morning digest and the single "right away" alert.
 * Table layout with inline styles so mail clients draw them the same, in
 * Cerebro's layered dark look: darkest ground, lighter panel, lighter section
 * header, a coloured edge per section, one button per row.
 */
import type { AlertFact, NotificationSeverity } from '@cerebro/shared';
import type { Digest, DigestItem, DigestLink, DigestSection } from './digest-logic';

const C = {
  g0: '#0b0f17',
  g1: '#111827',
  g2: '#162033',
  g3: '#1d2a42',
  line: '#26344f',
  ink: '#eef2f8',
  mut: '#9aa8bf',
  dim: '#6f7d95',
  red: '#ef3b5a',
  amb: '#f5a524',
  cyan: '#2cb5ec',
  grn: '#3ecf8e',
};
const FONT = "font-family:Inter,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const HEAD = "font-family:Antonio,'Arial Narrow',Arial,sans-serif";

export function esc(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export function appUrl(): string {
  return (process.env.APP_URL ?? '').replace(/\/$/, '');
}

function href(link: DigestLink, base: string): string | null {
  return base ? `${base}${link.path}` : null;
}

const SECTION: Record<DigestSection, { title: string; note: string; edge: string; btn: string; btnInk: string }> = {
  needs: { title: 'Needs you', note: 'worst first', edge: C.amb, btn: C.amb, btnInk: '#1a1205' },
  updates: { title: 'Updates ready', note: 'one row per thing, not per host', edge: C.cyan, btn: C.cyan, btnInk: '#04121a' },
  fyi: { title: 'Handled on their own', note: 'no action', edge: C.grn, btn: C.g2, btnInk: C.ink },
};

const SEV_PILL: Record<NotificationSeverity, { bg: string; fg: string; label: string }> = {
  critical: { bg: '#3a1420', fg: '#ff7d93', label: 'Critical' },
  warning: { bg: '#3a2a10', fg: C.amb, label: 'Warning' },
  info: { bg: '#0f2a3a', fg: C.cyan, label: 'Info' },
};

function pill(text: string, sev: NotificationSeverity): string {
  const p = SEV_PILL[sev];
  return `<span style="display:inline-block;padding:2px 8px;border-radius:99px;background:${p.bg};color:${p.fg};font-size:11px;font-weight:700;white-space:nowrap">${esc(text)}</span>`;
}

function factsHtml(facts: AlertFact[]): string {
  if (!facts.length) return '';
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:8px;font-size:13px">${facts
    .slice(0, 8)
    .map(
      (f) =>
        `<tr><td style="padding:2px 12px 2px 0;color:${C.dim};white-space:nowrap;vertical-align:top">${esc(f.label)}</td><td style="padding:2px 0;color:${C.ink};font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;word-break:break-all">${esc(f.value)}</td></tr>`,
    )
    .join('')}</table>`;
}

function chipsHtml(chips: string[]): string {
  if (!chips.length) return '';
  const shown = chips.slice(0, 24);
  return `<div style="margin-top:8px;line-height:2">${shown
    .map(
      (c) =>
        `<span style="display:inline-block;margin:0 4px 0 0;padding:1px 8px;border-radius:6px;background:${C.g2};border:1px solid ${C.line};color:${C.ink};font-size:12px;white-space:nowrap">${esc(c)}</span>`,
    )
    .join('')}${chips.length > shown.length ? `<span style="font-size:12px;color:${C.mut}"> and ${chips.length - shown.length} more</span>` : ''}</div>`;
}

function goodPill(text: string): string {
  return `<span style="display:inline-block;padding:2px 8px;border-radius:99px;background:#103a28;color:${C.grn};font-size:11px;font-weight:700;white-space:nowrap">${esc(text)}</span>`;
}

function button(link: DigestLink | null, base: string, bg: string, ink: string): string {
  if (!link) return '';
  const url = href(link, base);
  if (!url) return `<p style="margin:8px 0 0;font-size:12px;color:${C.dim}">In Cerebro: ${esc(link.path)}</p>`;
  return `<a href="${esc(url)}" style="display:inline-block;margin-top:8px;background:${bg};color:${ink};font-weight:700;font-size:13px;padding:8px 14px;border-radius:8px;text-decoration:none;border:1px solid ${C.line}">${esc(link.label)}</a>`;
}

function itemHtml(i: DigestItem, base: string): string {
  const s = SECTION[i.section];
  const tag = i.tag ?? (i.section === 'needs' ? SEV_PILL[i.severity].label : '');
  const names = i.names.length
    ? `<p style="margin:4px 0 0;font-size:13px;color:${C.mut};line-height:1.5">${esc(i.names.slice(0, 8).join(', '))}${i.names.length > 8 ? ` and ${i.names.length - 8} more` : ''}</p>`
    : '';
  const lines = i.lines.map((l) => `<p style="margin:4px 0 0;font-size:13px;color:${C.mut};line-height:1.5">${esc(l)}</p>`).join('');
  const showBtn = i.section !== 'fyi';
  return `<tr><td style="padding:12px 14px 14px 16px;border-top:1px solid ${C.line}">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="${FONT};font-size:15px;font-weight:600;color:${C.ink}">${esc(i.title)}</td>
<td align="right" style="padding-left:8px;vertical-align:top">${tag ? (i.section === 'fyi' ? goodPill(tag) : pill(tag, i.severity)) : ''}</td>
</tr></table>${lines}${factsHtml(i.facts)}${chipsHtml(i.chips)}${names}${showBtn ? button(i.link, base, s.btn, s.btnInk) : ''}</td></tr>`;
}

function sectionHtml(section: DigestSection, items: DigestItem[], base: string): string {
  if (!items.length) return '';
  const s = SECTION[section];
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:14px;background:${C.g1};border:1px solid ${C.line};border-left:4px solid ${s.edge};border-radius:12px">
<tr><td style="background:${C.g3};padding:10px 14px;border-radius:10px 10px 0 0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="${HEAD};font-size:19px;font-weight:600;color:${C.ink}">${s.title}</td>
<td align="right" style="${FONT};font-size:12px;color:${C.mut}">${s.note}</td></tr></table></td></tr>
${items.map((i) => itemHtml(i, base)).join('\n')}
</table>`;
}

function tile(n: number, label: string, color: string): string {
  return `<td width="33%" style="padding:0 4px"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.g2};border:1px solid ${C.line};border-radius:10px"><tr><td style="padding:10px 12px">
<div style="${HEAD};font-size:26px;font-weight:600;color:${color};line-height:1">${n}</div>
<div style="${FONT};font-size:12px;color:${C.mut};margin-top:4px">${label}</div></td></tr></table></td>`;
}

function shell(inner: string, preheader: string): string {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="dark"><meta name="supported-color-schemes" content="dark"></head>
<body style="margin:0;padding:0;background:${C.g0}">
<div style="display:none;max-height:0;overflow:hidden;color:${C.g0}">${esc(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="${C.g0}" style="background:${C.g0}"><tr><td align="center" style="padding:20px 12px">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:640px;${FONT};color:${C.ink}">
<tr><td style="font-size:13px;color:${C.mut}"><span style="display:inline-block;width:24px;height:24px;line-height:24px;text-align:center;border-radius:7px;background:${C.red};color:#fff;${HEAD};font-weight:700;margin-right:8px">C</span>${inner.startsWith('<!--digest-->') ? 'Cerebro morning digest' : 'Cerebro'}</td></tr>
<tr><td>${inner}</td></tr>
</table></td></tr></table></body></html>`;
}

export function renderDigest(d: Digest, opts: { since: Date; next: string | null; base?: string }): { subject: string; html: string; text: string } {
  const base = opts.base ?? appUrl();
  const by = (s: DigestSection) => d.items.filter((i) => i.section === s);
  const settings = base ? `<a href="${esc(base)}/settings/notifications" style="color:${C.mut}">Change what goes in the digest</a>` : 'Change what goes in the digest in Settings → Notifications';
  const inner = `<!--digest-->
<h1 style="${HEAD};font-size:30px;line-height:1.1;font-weight:600;margin:16px 0 4px;color:${C.ink}">${esc(d.headline)}</h1>
<p style="margin:0 0 14px;font-size:14px;color:${C.mut}">${d.events} alert${d.events === 1 ? '' : 's'} since ${esc(opts.since.toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' }))}, grouped into ${d.items.length} row${d.items.length === 1 ? '' : 's'}.</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
${tile(d.needs, 'Need you', C.amb)}${tile(d.updates, 'Updates ready', C.cyan)}${tile(d.fyi, 'Handled on their own', C.grn)}
</tr></table>
${sectionHtml('needs', by('needs'), base)}
${sectionHtml('updates', by('updates'), base)}
${sectionHtml('fyi', by('fyi'), base)}
<p style="margin:18px 0 0;font-size:12px;color:${C.dim};line-height:1.6">${opts.next ? `Next digest ${esc(opts.next)}. ` : ''}Urgent alerts still come right away.<br>${settings}</p>`;
  const text = [
    d.headline,
    '',
    ...(['needs', 'updates', 'fyi'] as DigestSection[]).flatMap((s) => {
      const list = by(s);
      if (!list.length) return [];
      return [
        `== ${SECTION[s].title} ==`,
        ...list.map((i) => {
          const url = i.link && base ? ` ${base}${i.link.path}` : '';
          const extra = [
            ...i.lines.slice(0, 1),
            ...i.facts.map((f) => `${f.label}: ${f.value}`),
            ...(i.chips.length ? [`(${i.chips.join(', ')})`] : []),
            ...(i.names.length ? [i.names.join(', ')] : []),
          ].join(' · ');
          return `- ${i.title}${i.tag ? ` [${i.tag}]` : ''}${extra ? `: ${extra}` : ''}${s !== 'fyi' ? url : ''}`;
        }),
        '',
      ];
    }),
  ].join('\n');
  return { subject: d.subject, html: shell(inner, d.subject), text };
}

/** One alert sent right away, in the same row layout as the digest. */
export function renderAlert(p: {
  title: string;
  body: string;
  severity: NotificationSeverity;
  source?: string;
  link: DigestLink | null;
  facts?: AlertFact[];
  chips?: string[];
  base?: string;
}): string {
  const base = p.base ?? appUrl();
  const edge = p.severity === 'critical' ? C.red : p.severity === 'warning' ? C.amb : C.cyan;
  const btnInk = p.severity === 'critical' ? '#fff' : p.severity === 'warning' ? '#1a1205' : '#04121a';
  const paras = p.body
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => `<p style="margin:6px 0 0;font-size:14px;color:${C.mut};line-height:1.55">${esc(l)}</p>`)
    .join('');
  const inner = `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin-top:16px;background:${C.g1};border:1px solid ${C.line};border-left:4px solid ${edge};border-radius:12px">
<tr><td style="background:${C.g3};padding:10px 14px;border-radius:10px 10px 0 0">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td style="${HEAD};font-size:19px;font-weight:600;color:${C.ink}">${esc(p.source ?? 'Alert')}</td>
<td align="right">${pill(SEV_PILL[p.severity].label, p.severity)}</td></tr></table></td></tr>
<tr><td style="padding:12px 14px 16px 16px">
<div style="font-size:16px;font-weight:600;color:${C.ink}">${esc(p.title)}</div>${paras}${factsHtml(p.facts ?? [])}${chipsHtml(p.chips ?? [])}
${button(p.link, base, edge, btnInk)}</td></tr></table>
<p style="margin:16px 0 0;font-size:12px;color:${C.dim}">Sent right away. Everything that can wait goes in the morning digest.</p>`;
  return shell(inner, p.title);
}
