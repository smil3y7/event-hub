// api/admin/subscribers.js — merged subscriber list + CSV export + send-invite
// Routed by ?format= (default: json list, ?format=csv: file download) for GET,
// and ?action=send-invite / ?action=send-resource for POST — all operate on the
// same subscriber data, so keeping them together saves a function slot.
import { kv } from '../_kv.js';
import { cors, verifyJWT, ok, err, normalizeRecord, pipelineHgetall, sendEmail, escapeHtml, logAudit, shapeResource, getOrigin, excerpt } from '../_lib.js';

// Prefix values that start with =,+,-,@ with a leading apostrophe so
// spreadsheet apps (Excel/Sheets) treat them as literal text instead of
// executing them as a formula (CSV/"formula injection" hardening).
const csvEscape = v => {
  let s = String(v || '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
};

// Resend's practical per-call recipient limit can change — check their
// current docs if you have a very large subscriber list before relying on
// this chunk size. Sending in chunks means a single oversized list can't
// silently fail the whole invite in one go.
const EMAIL_CHUNK_SIZE = 45;

// Strips embedded HTML (e.g. intentional <a href> links admin put in the
// description) before truncating — cutting raw HTML by character count risks
// slicing through a tag and leaving broken/dangling markup in the email
// (unlike the website, there's no way to "click through" a broken email to
// see the fixed version). The event page linked at the bottom has the full
// formatted description with any links intact.
function truncateAtWord(text, maxLen) {
  const plain = String(text || '').replace(/<[^>]+>/g, '');
  if (plain.length <= maxLen) return plain;
  const cut = plain.substring(0, maxLen);
  const lastSpace = cut.lastIndexOf(' ');
  return (lastSpace > maxLen * 0.6 ? cut.substring(0, lastSpace) : cut) + '…';
}

// Sends one message to all subscribers in BCC chunks. Shared by the event
// invite and the library announcement so the chunking logic exists once.
async function sendToAll(emails, subject, html) {
  let sent = 0;
  for (let i = 0; i < emails.length; i += EMAIL_CHUNK_SIZE) {
    const chunk = emails.slice(i, i + EMAIL_CHUNK_SIZE);
    const result = await sendEmail(chunk, subject, html);
    if (!result.ok) return { ok: false, error: result.error, sent };
    sent += chunk.length;
  }
  return { ok: true, sent };
}

// Unsubscribe link for every outgoing mail (stand-alone /unsubscribe page).
const emailFooter = (origin) =>
  `<p style="font-family:Arial,sans-serif;font-size:0.75rem;color:#8a87a3;text-align:center;margin:1.2rem 0 0"><a href="${origin}/unsubscribe" style="color:#8a87a3">Odjava od obvestil</a></p>`;

const KIND_LABELS = { video: 'Video', article: 'Članek', document: 'Dokument', link: 'Povezava' };

export default async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') return res.status(200).end();

  let caller;
  try { caller = verifyJWT(req); } catch { return err(res, 'Unauthorized', 401); }
  // Subscriber emails are personal data — reserved for admin/master, not editor.
  if (caller.role !== 'admin' && caller.role !== 'master') return err(res, 'Forbidden', 403);

  if (req.method === 'POST' && req.query?.action === 'send-invite') {
    const { eventId, dryRun } = req.body || {};
    if (!eventId) return err(res, 'Missing eventId');

    const ev = await kv.hgetall(`event:${eventId}`);
    if (!ev) return err(res, 'Event not found', 404);

    const emails = await kv.smembers('subscribers');
    if (!emails?.length) return err(res, 'Ni naročnikov, ki bi jim lahko poslal vabilo.');

    const origin = getOrigin(req);
    const eventUrl = `${origin}/events?id=${encodeURIComponent(eventId)}`;
    const subject = `Vabilo: ${ev.title || 'Dogodek'}`;
    const description = truncateAtWord(ev.description || '', 900);
    const html = `<!DOCTYPE html>
<html><body style="margin:0;padding:24px;background:#f2f0f9">
  <div style="font-family:Georgia,'Times New Roman',serif;max-width:520px;margin:0 auto;padding:2.2rem 1.8rem;color:#2a2a35;background:#ffffff;border-radius:12px">
    <h1 style="font-size:1.4rem;font-weight:400;margin:0 0 0.6rem;line-height:1.3">${escapeHtml(ev.title)}</h1>
    <p style="color:#7c6dfa;font-size:0.85rem;font-family:Arial,sans-serif;margin:0 0 1.3rem">${escapeHtml(ev.date || '')}${ev.time ? ' · ' + escapeHtml(ev.time) : ''}${ev.location ? ' · ' + escapeHtml(ev.location) : ''}</p>
    <p style="line-height:1.7;font-size:0.95rem;white-space:pre-line;margin:0 0 1.6rem">${escapeHtml(description)}</p>
    <p style="margin:0">
      <a href="${eventUrl}" style="display:inline-block;background:#7c6dfa;color:#ffffff;text-decoration:none;padding:0.7rem 1.5rem;border-radius:8px;font-family:Arial,sans-serif;font-size:0.9rem">Več informacij in prijava →</a>
    </p>
  </div>
  ${emailFooter(origin)}
</body></html>`;

    // Dry run assembles the exact same subject/html/recipient list as a real
    // send, just without ever calling sendEmail() — lets the whole pipeline
    // (event lookup, HTML generation, subscriber count) be verified with no
    // email provider configured at all.
    if (dryRun) {
      return ok(res, { preview: true, subject, html, recipientCount: emails.length });
    }

    const result = await sendToAll(emails, subject, html);
    if (!result.ok) return err(res, result.error);

    await logAudit(caller.username, 'invite.send', `${ev.title} → ${result.sent} naročnikov`);
    return ok(res, { sent: result.sent });
  }

  // ── Announce a library entry to all subscribers ────────────────────────────
  if (req.method === 'POST' && req.query?.action === 'send-resource') {
    const { resourceId, note, dryRun } = req.body || {};
    if (!resourceId) return err(res, 'Missing resourceId');

    const raw = await kv.hgetall(`resource:${resourceId}`);
    if (!raw) return err(res, 'Vnos ne obstaja.', 404);
    const r = shapeResource(raw);
    if (!r.published) return err(res, 'Vnos še ni objavljen — najprej ga objavi, nato obvesti naročnike.');

    const emails = await kv.smembers('subscribers');
    if (!emails?.length) return err(res, 'Ni naročnikov, ki bi jim lahko poslal obvestilo.');

    let summary = r.description;
    if (!summary && r.source === 'internal') {
      const stored = await kv.get(`resource_body:${r.id}`);
      summary = excerpt(typeof stored === 'string' ? stored : stored?.md, 500);
    }
    if (summary.length > 700) {
      const cut = summary.substring(0, 700);
      summary = cut.substring(0, Math.max(cut.lastIndexOf(' '), 500)) + '…'; // the full text is one click away
    }
    const intro = String(note || '').trim().substring(0, 600);
    const origin = getOrigin(req);
    const link = `${origin}/l/${encodeURIComponent(r.slug)}`; // share URL: preview-friendly if forwarded
    const subject = `Novo v knjižnici: ${r.title}`;
    const html = `<!DOCTYPE html>
<html><body style="margin:0;padding:24px;background:#f2f0f9">
  <div style="font-family:Georgia,'Times New Roman',serif;max-width:520px;margin:0 auto;padding:2.2rem 1.8rem;color:#2a2a35;background:#ffffff;border-radius:12px">
    ${intro ? `<p style="line-height:1.7;font-size:0.95rem;white-space:pre-line;margin:0 0 1.4rem">${escapeHtml(intro)}</p>` : ''}
    <p style="color:#7c6dfa;font-size:0.8rem;font-family:Arial,sans-serif;margin:0 0 0.5rem;text-transform:uppercase;letter-spacing:0.08em">${escapeHtml(KIND_LABELS[r.kind] || 'Knjižnica')}</p>
    <h1 style="font-size:1.4rem;font-weight:400;margin:0 0 0.8rem;line-height:1.3">${escapeHtml(r.title)}</h1>
    ${summary ? `<p style="line-height:1.7;font-size:0.95rem;white-space:pre-line;margin:0 0 1.6rem">${escapeHtml(summary)}</p>` : ''}
    <p style="margin:0">
      <a href="${link}" style="display:inline-block;background:#7c6dfa;color:#ffffff;text-decoration:none;padding:0.7rem 1.5rem;border-radius:8px;font-family:Arial,sans-serif;font-size:0.9rem">Odpri →</a>
    </p>
  </div>
  ${emailFooter(origin)}
</body></html>`;

    if (dryRun) return ok(res, { preview: true, subject, html, recipientCount: emails.length });

    const result = await sendToAll(emails, subject, html);
    if (!result.ok) return err(res, result.error);

    await logAudit(caller.username, 'library.send', `${r.title} → ${result.sent} naročnikov`);
    return ok(res, { sent: result.sent });
  }

  if (req.method !== 'GET') return err(res, 'Method not allowed', 405);

  const emails = await kv.smembers('subscribers');
  const records = emails?.length
    ? (await pipelineHgetall(emails.map(e => `subscriber:${e}`))).filter(Boolean).map(r => normalizeRecord(r))
    : [];

  if (req.query?.format === 'csv') {
    records.sort((a, b) => (a.subscribedAt || '').localeCompare(b.subscribedAt || ''));
    const lines = ['email,name,subscribedAt'];
    for (const r of records) {
      lines.push([csvEscape(r.email), csvEscape(r.name), csvEscape(r.subscribedAt)].join(','));
    }
    const filename = `subscribers_${new Date().toISOString().split('T')[0]}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send('\uFEFF' + lines.join('\n')); // BOM for Excel UTF-8
  }

  records.sort((a, b) => (b.subscribedAt || '').localeCompare(a.subscribedAt || '')); // newest first
  return ok(res, { subscribers: records });
}
