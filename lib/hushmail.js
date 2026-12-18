// lib/hushmail.js
//
// Sends and reads mail as sean@realskincare.com through Hushmail's standard
// mail servers, so creator outreach comes from Sean's real address and every
// reply lands in his real inbox.
//
//   SMTP  smtp.hushmail.com:465  SSL     send
//   IMAP  imap.hushmail.com:993  SSL     read the inbox
//
// Verified against help.hushmail.com 2026-10-02. Two things that are easy to
// get wrong:
//
//  - The plan must include "Desktop Access". Without it the servers refuse the
//    login, which looks exactly like a wrong password.
//  - With two-step verification on, the PASSWORD is "<password> <20-char code>"
//    (the code from Preferences > Security, spaces included). Mail programs have
//    no way to enter a rotating code, so Hushmail issues this fixed one.
//
// Hushmail saves its own encrypted copy of anything sent over SMTP to the Sent
// folder. Mail to a non-Hushmail address goes out unencrypted, like any
// ordinary email.
//
// ── THE PRODUCTION SERVER CANNOT USE SMTP, so it sends through RESEND ──────────
//
// DigitalOcean blocks outbound 465 and 587 on the droplet (verified 2026-10-02:
// both time out; IMAP 993 is open). So `sendMail` has two transports:
//
//   via 'smtp'    Hushmail SMTP. Works from a Mac, not from the server.
//   via 'resend'  Resend's HTTPS API, From sean@realskincare.com. The domain is
//                 verified in Resend (DKIM on resend._domainkey, return path on
//                 send.realskincare.com), so DMARC aligns on DKIM. Replies still
//                 come to Hushmail because the From address is Sean's.
//
// Over Resend nothing lands in Hushmail's Sent folder by itself, so the exact
// RFC 822 message (same Message-ID) is APPENDED to Sent over IMAP. That append
// is the one write this module makes to the mailbox, and it only ever adds a
// copy of mail Sean's address genuinely sent. A failed append is reported, never
// fatal: the creator already has the email.
//
// READING NEVER CHANGES THE MAILBOX. Messages are fetched with BODY.PEEK, so
// nothing is marked read, moved, flagged or deleted. This is Sean's whole
// inbox, not a dedicated one; what has been handled is tracked in the caller's
// own state file, keyed by Message-ID, never by touching his mail.

export const SMTP_HOST = 'smtp.hushmail.com';
export const SMTP_PORT = 465;
export const IMAP_HOST = 'imap.hushmail.com';
export const IMAP_PORT = 993;
/** Stamped on every message the agent sends, so its Sent copies are never mistaken for Sean's. */
export const AGENT_HEADER = 'X-RSC-Agent';

/**
 * The Message-ID shape composeMessage mints: <base36 time>.<random>@<our domain>.
 * Matching it catches the agent's Sent copies from before AGENT_HEADER existed;
 * Hushmail webmail and desktop clients mint IDs of a different shape.
 */
export function isAgentMessageId(id) {
  return /^<[0-9a-z]{6,12}\.[0-9a-z]{1,10}@realskincare\.com>$/.test(String(id || ''));
}


// ── TRANSIENT CONNECTION DROPS ────────────────────────────────────────────────
//
// imap.hushmail.com occasionally resets the TLS handshake (ECONNRESET, "socket
// disconnected before secure TLS connection was established"). Measured
// 2026-10-03: 3 of ~40 runs in a day, each one isolated, the next run fine. An
// ImapFlow instance cannot be reconnected after a failed connect, so a retry
// builds a fresh client each time.
const TRANSIENT_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EPIPE', 'EAI_AGAIN', 'ESOCKET', 'ECONNECTION', 'NoConnection']);

/** True for a network blip worth retrying, never for an auth or protocol failure. */
export function isTransientNetworkError(err) {
  if (!err) return false;
  if (TRANSIENT_CODES.has(err.code)) return true;
  return /socket disconnected before secure TLS|connection timeout|socket hang up|ECONNRESET|ETIMEDOUT/i.test(String(err.message || ''));
}

/**
 * Connect an IMAP client, retrying a transient drop with a fresh client.
 * `makeClient` returns a new, unconnected client on each call.
 */
export async function connectImap(makeClient, { attempts = 3, delayMs = 5000, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    const client = await makeClient();
    try {
      await client.connect();
      return client;
    } catch (err) {
      lastErr = err;
      try { client.close?.(); } catch { /* already closed */ }
      if (!isTransientNetworkError(err) || i === attempts) throw err;
      await sleep(delayMs * i);
    }
  }
  throw lastErr;
}

async function imapClientFactory(creds) {
  const { ImapFlow } = await import('imapflow');
  return () => new ImapFlow({
    host: IMAP_HOST, port: IMAP_PORT, secure: true, auth: { user: creds.user, pass: creds.pass }, logger: false,
  });
}

/** The credentials, or null when they are not configured on this machine. */
export function hushmailCredentials(env = {}) {
  const user = env.HUSHMAIL_USER || process.env.HUSHMAIL_USER;
  const pass = env.HUSHMAIL_PASSWORD || process.env.HUSHMAIL_PASSWORD;
  return user && pass ? { user, pass } : null;
}

/**
 * Optional attachments are `{ filename, content: Buffer }`. Both transports and
 * the Sent copy carry the same bytes, so what the creator receives is what
 * Sean sees in Hushmail Sent.
 */
export function validateAttachments(attachments) {
  if (attachments == null) return;
  if (!Array.isArray(attachments)) throw new Error('hushmail: attachments must be an array');
  for (const a of attachments) {
    if (!a?.filename || !Buffer.isBuffer(a.content) || a.content.length === 0) {
      throw new Error('hushmail: each attachment needs a filename and a non-empty Buffer');
    }
  }
}
function toNodemailerAttachments(list) {
  return list.map((a) => ({ filename: a.filename, content: a.content, ...(a.contentType ? { contentType: a.contentType } : {}) }));
}
function toResendAttachments(list) {
  return list.map((a) => ({ filename: a.filename, content: a.content.toString('base64') }));
}

/**
 * Send one message: plain text always, plus optional `html` and `cc`. Threading headers are set when replying so the
 * creator sees one conversation.
 * @returns {Promise<{messageId: string, sentCopy?: string}>}
 */
export async function sendMail(creds, message, opts = {}) {
  if (!creds) throw new Error('hushmail: no HUSHMAIL_USER / HUSHMAIL_PASSWORD');
  if (!message.to || !message.subject || !message.text) throw new Error('hushmail: to, subject and text are required');
  validateAttachments(message.attachments);
  const msg = { ...message, agent: message.agent ?? opts.agent ?? 'creator-outreach' };
  if (opts.via === 'resend') return sendViaResend(creds, msg, opts);
  return sendViaSmtp(creds, msg, opts);
}

/** `cc` may be a string or an array; normalised to an array, or null when absent. */
function ccList(cc) {
  const list = [].concat(cc || []).filter(Boolean);
  return list.length ? list : null;
}

async function sendViaSmtp(creds, { to, cc, html, subject, text, inReplyTo, references, attachments, fromName = 'Sean at Real Skin Care', agent = 'creator-outreach' }, { transportImpl } = {}) {
  const transport = transportImpl || (await import('nodemailer')).default.createTransport({
    host: SMTP_HOST, port: SMTP_PORT, secure: true, auth: { user: creds.user, pass: creds.pass },
  });
  const info = await transport.sendMail({
    from: { name: fromName, address: creds.user },
    to,
    ...(ccList(cc) ? { cc: ccList(cc) } : {}),
    subject,
    text,
    ...(html ? { html } : {}),
    headers: { [AGENT_HEADER]: agent },
    ...(inReplyTo ? { inReplyTo, references: references || inReplyTo } : {}),
    ...(attachments?.length ? { attachments: toNodemailerAttachments(attachments) } : {}),
  });
  return { messageId: info.messageId };
}

/** The exact message, as RFC 822 bytes, with a Message-ID we choose. */
export async function composeMessage(creds, { to, cc, html, subject, text, inReplyTo, references, attachments, fromName = 'Sean at Real Skin Care', agent = 'creator-outreach' }) {
  const { default: MailComposer } = await import('nodemailer/lib/mail-composer/index.js');
  const domain = creds.user.split('@')[1];
  const messageId = `<${Date.now().toString(36)}.${Math.random().toString(36).slice(2, 10)}@${domain}>`;
  const raw = await new MailComposer({
    from: { name: fromName, address: creds.user }, to, subject, text, messageId,
    ...(ccList(cc) ? { cc: ccList(cc) } : {}),
    ...(html ? { html } : {}),
    headers: { [AGENT_HEADER]: agent },
    ...(inReplyTo ? { inReplyTo, references: references || inReplyTo } : {}),
    ...(attachments?.length ? { attachments: toNodemailerAttachments(attachments) } : {}),
  }).compile().build();
  return { raw, messageId };
}

async function sendViaResend(creds, msg, { resendKey, fetchImpl = fetch, appendSent = appendToSent } = {}) {
  if (!resendKey) throw new Error('hushmail: via resend needs RESEND_API_KEY');
  const { raw, messageId } = await composeMessage(creds, msg);
  const headers = { 'Message-ID': messageId, [AGENT_HEADER]: msg.agent || 'creator-outreach' };
  if (msg.inReplyTo) {
    headers['In-Reply-To'] = msg.inReplyTo;
    headers.References = msg.references || msg.inReplyTo;
  }
  const res = await fetchImpl('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: `${msg.fromName || 'Sean at Real Skin Care'} <${creds.user}>`,
      to: [msg.to], subject: msg.subject, text: msg.text, reply_to: msg.replyTo || creds.user, headers,
      ...(ccList(msg.cc) ? { cc: ccList(msg.cc) } : {}),
      ...(msg.html ? { html: msg.html } : {}),
      ...(msg.attachments?.length ? { attachments: toResendAttachments(msg.attachments) } : {}),
    }),
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`resend: HTTP ${res.status}: ${body.slice(0, 200)}`);
  let sentCopy = 'saved to Sent';
  try { await appendSent(creds, raw); } catch (err) { sentCopy = `NOT saved to Sent: ${err.message}`; }
  return { messageId, resendId: JSON.parse(body).id, sentCopy };
}

/** Add a copy to the mailbox's Sent folder (found by its \\Sent special-use flag). */
export async function appendToSent(creds, raw, { clientImpl } = {}) {
  const client = await connectImap(clientImpl ? () => clientImpl : await imapClientFactory(creds), clientImpl ? { attempts: 1 } : {});
  try {
    const boxes = await client.list();
    const sent = boxes.find((b) => b.specialUse === '\\Sent') || boxes.find((b) => /^sent( (items|mail))?$/i.test(b.name));
    if (!sent) throw new Error('no Sent folder found');
    await client.append(sent.path, raw, ['\\Seen']);
  } finally {
    await client.logout().catch(() => {});
  }
}

/**
 * Inbox messages FROM any of `senders`, received on or after `since`.
 * Read-only: BODY.PEEK via imapflow's `source` fetch, no flag changes.
 *
 * @param {{user, pass}} creds
 * @param {{senders: string[], since: Date}} q
 * @returns {Promise<Array<{messageId, inReplyTo, references, from, subject, date, text}>>}
 */
export async function fetchInboxFrom(creds, { senders, since }, { clientImpl, parseImpl } = {}) {
  if (!creds) throw new Error('hushmail: no HUSHMAIL_USER / HUSHMAIL_PASSWORD');
  const wanted = new Set((senders || []).map((s) => s.toLowerCase()));
  if (!wanted.size) return [];
  const parse = parseImpl || (await import('mailparser')).simpleParser;
  const client = await connectImap(clientImpl ? () => clientImpl : await imapClientFactory(creds), clientImpl ? { attempts: 1 } : {});
  try {
    const rows = await readMailboxFrom(client, 'INBOX', wanted, since, parse);
    // creator-outreach's row shape predates `folder`; keep it byte-identical.
    for (const r of rows) delete r.folder;
    return rows;
  } finally {
    await client.logout().catch(() => {});
  }
}

async function readMailboxFrom(client, path, wanted, since, parse) {
  const out = [];
  const lock = await client.getMailboxLock(path, { readOnly: true });
  try {
    // Headers first, bodies only for wanted senders: the inbox holds thousands of
    // messages and this runs every 30 minutes.
    const uids = [];
    for await (const msg of client.fetch({ since }, { envelope: true, uid: true })) {
      const from = msg.envelope?.from?.[0]?.address?.toLowerCase();
      if (from && (wanted === null || wanted.has(from))) uids.push(msg.uid);
    }
    if (!uids.length) return out;
    for await (const msg of client.fetch(uids, { envelope: true, source: true }, { uid: true })) {
      const from = msg.envelope?.from?.[0]?.address?.toLowerCase();
      const parsed = await parse(msg.source);
      out.push({
        messageId: parsed.messageId || msg.envelope.messageId,
        inReplyTo: parsed.inReplyTo || null,
        references: [].concat(parsed.references || []),
        from,
        subject: parsed.subject || msg.envelope.subject || '',
        date: (parsed.date || msg.envelope.date || new Date()).toISOString(),
        text: stripQuoted(parsed.text || ''),
        // The whole body, quoted history included, so our answer can carry the
        // conversation underneath it the way a mail client's reply does.
        fullText: String(parsed.text || '').trim(),
        fromName: parsed.from?.value?.[0]?.name || '',
        replyTo: parsed.replyTo?.value?.[0]?.address?.toLowerCase() || null,
        // Plain text of the HTML part, for HTML-only mail whose `text` is empty.
        htmlText: parsed.text ? '' : String(parsed.html || '').replace(/<(style|script)[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<br\s*\/?>|<\/(p|div|li|tr|h\d)>/gi, '\n').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n').trim(),
        uid: msg.uid,
        emojiReaction: isEmojiReaction(parsed),
        autoSubmitted: /auto-(generated|replied|notified)/i.test(String(parsed.headers?.get?.('auto-submitted') || ''))
          || Boolean(parsed.headers?.has?.('x-autoreply') || parsed.headers?.has?.('x-autorespond')),
        folder: path,
      });
    }
  } finally {
    lock.release();
  }
  return out;
}

/**
 * Mail from ANY sender in the named folders (missing folders are skipped),
 * received on or after `since`. Read-only like every reader here. Built for a
 * shared support mailbox, where the senders are not known in advance.
 */
export async function fetchMailbox(creds, { folders = ['INBOX'], since }, { clientImpl, parseImpl } = {}) {
  if (!creds) throw new Error('hushmail: no credentials');
  const parse = parseImpl || (await import('mailparser')).simpleParser;
  const client = await connectImap(clientImpl ? () => clientImpl : await imapClientFactory(creds), clientImpl ? { attempts: 1 } : {});
  const out = [];
  try {
    const paths = new Set((await client.list()).map((b) => b.path));
    for (const f of folders) {
      if (!paths.has(f)) continue;
      out.push(...await readMailboxFrom(client, f, null, since, parse));
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return out;
}

const SKIP_SPECIAL = new Set(['\\Sent', '\\Drafts', '\\Trash']);
const SKIP_NAMES = /^(sent( (items|mail))?|drafts?|trash|deleted( items)?)$/i;

/**
 * Mail FROM any of `senders` in EVERY folder except Sent, Drafts and Trash.
 * agents/inbox-sorter files mail out of the Inbox, so a writer's reply can sit
 * in "Cold Pitches"; reading the Inbox alone would read that as silence and
 * send them a follow-up. Read-only, same as fetchInboxFrom.
 */
export async function fetchFromAllFolders(creds, { senders, since }, { clientImpl, parseImpl } = {}) {
  if (!creds) throw new Error('hushmail: no HUSHMAIL_USER / HUSHMAIL_PASSWORD');
  const wanted = new Set((senders || []).map((s) => s.toLowerCase()));
  if (!wanted.size) return [];
  const parse = parseImpl || (await import('mailparser')).simpleParser;
  const client = await connectImap(clientImpl ? () => clientImpl : await imapClientFactory(creds), clientImpl ? { attempts: 1 } : {});
  const out = [];
  try {
    const boxes = await client.list();
    for (const b of boxes) {
      if (SKIP_SPECIAL.has(b.specialUse) || SKIP_NAMES.test(b.name) || b.flags?.has?.('\\Noselect')) continue;
      out.push(...await readMailboxFrom(client, b.path, wanted, since, parse));
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return out;
}

/**
 * Messages in the Sent folder addressed TO any of `recipients`, on or after
 * `since`. Envelopes only, read-only. This is how the agent sees that Sean has
 * answered a flagged creator himself.
 * Messages carrying AGENT_HEADER are the agent's own and are left out.
 * @returns {Promise<Array<{to: string[], date: string, messageId: string}>>}
 */
export async function fetchSentTo(creds, { recipients, since }, { clientImpl } = {}) {
  if (!creds) throw new Error('hushmail: no HUSHMAIL_USER / HUSHMAIL_PASSWORD');
  const wanted = new Set((recipients || []).map((s) => s.toLowerCase()));
  if (!wanted.size) return [];
  const out = [];
  const client = await connectImap(clientImpl ? () => clientImpl : await imapClientFactory(creds), clientImpl ? { attempts: 1 } : {});
  try {
    const boxes = await client.list();
    const sent = boxes.find((b) => b.specialUse === '\\Sent') || boxes.find((b) => /^sent( (items|mail))?$/i.test(b.name));
    if (!sent) throw new Error('no Sent folder found');
    const lock = await client.getMailboxLock(sent.path, { readOnly: true });
    try {
      for await (const msg of client.fetch({ since }, { envelope: true, uid: true, headers: [AGENT_HEADER] })) {
        if (new RegExp(`^${AGENT_HEADER}:`, 'im').test(String(msg.headers || '')) || isAgentMessageId(msg.envelope?.messageId)) continue;
        const to = [...(msg.envelope?.to || []), ...(msg.envelope?.cc || [])].map((a) => String(a.address || '').toLowerCase());
        if (!to.some((a) => wanted.has(a))) continue;
        out.push({ to, subject: msg.envelope.subject || '', date: new Date(msg.envelope.date || 0).toISOString(), messageId: msg.envelope.messageId || null });
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return out;
}

/**
 * Messages in the Sent folder addressed TO any of `recipients`, on or after
 * `since`, WITH their plain-text body (quoted history stripped). Press
 * outreach reads the original pitch from here when it has no draft file for
 * it (the September pitches Sean sent by hand), so a follow-up can be written
 * against what the writer actually received.
 *
 * Read-only, like every reader here: the Sent folder is locked readOnly,
 * envelopes are fetched first and bodies (imapflow `source`, BODY.PEEK) only
 * for matching messages. Nothing is flagged, moved or appended. Unlike
 * fetchSentTo this does NOT drop the agent's own copies: an agent-sent pitch
 * is still the original pitch.
 * @returns {Promise<Array<{to: string[], subject: string, date: string, messageId: string|null, text: string}>>}
 */
export async function fetchSentBodiesTo(creds, { recipients, since }, { clientImpl, parseImpl } = {}) {
  if (!creds) throw new Error('hushmail: no HUSHMAIL_USER / HUSHMAIL_PASSWORD');
  const wanted = new Set((recipients || []).map((s) => String(s).toLowerCase()));
  if (!wanted.size) return [];
  const parse = parseImpl || (await import('mailparser')).simpleParser;
  const out = [];
  const client = await connectImap(clientImpl ? () => clientImpl : await imapClientFactory(creds), clientImpl ? { attempts: 1 } : {});
  try {
    const boxes = await client.list();
    const sent = boxes.find((b) => b.specialUse === '\\Sent') || boxes.find((b) => /^sent( (items|mail))?$/i.test(b.name));
    if (!sent) throw new Error('no Sent folder found');
    const lock = await client.getMailboxLock(sent.path, { readOnly: true });
    try {
      const uids = [];
      for await (const msg of client.fetch({ since }, { envelope: true, uid: true })) {
        const to = [...(msg.envelope?.to || []), ...(msg.envelope?.cc || [])].map((a) => String(a.address || '').toLowerCase());
        if (to.some((a) => wanted.has(a))) uids.push(msg.uid);
      }
      if (uids.length) {
        for await (const msg of client.fetch(uids, { envelope: true, source: true }, { uid: true })) {
          const parsed = await parse(msg.source);
          out.push({
            to: [...(msg.envelope?.to || []), ...(msg.envelope?.cc || [])].map((a) => String(a.address || '').toLowerCase()),
            subject: msg.envelope?.subject || parsed.subject || '',
            date: new Date(msg.envelope?.date || parsed.date || 0).toISOString(),
            messageId: msg.envelope?.messageId || parsed.messageId || null,
            text: stripQuoted(parsed.text || ''),
          });
        }
      }
    } finally {
      lock.release();
    }
  } finally {
    await client.logout().catch(() => {});
  }
  return out;
}

/**
 * A Gmail emoji reaction (the creator tapped a heart on our email). Gmail sends
 * it as a message whose body reads "<Name> reacted via Gmail", and that word
 * once escalated a heart as a skin reaction (2026-10-03). The JSON part is the
 * reliable signal; the body line is the fallback for a client that drops it.
 */
export function isEmojiReaction(parsed) {
  if ((parsed?.attachments || []).some((a) => /email-reaction\+json/i.test(a.contentType || ''))) return true;
  return /\breacted via Gmail\b/i.test(String(parsed?.text || ''));
}

/**
 * Drop the quoted history under a reply, so only the new words are judged.
 * Gmail wraps a long attribution across two lines ("On Fri, ... <sean@...>"
 * then "wrote:"), so the "On" line counts when "wrote:" closes it within the
 * next two lines.
 */
export function stripQuoted(text) {
  const lines = String(text).split(/\r?\n/);
  const isAttribution = (i) => {
    const l = lines[i].trim();
    if (/^-{2,}\s*Original Message/i.test(l) || /^From:\s/.test(lines[i])) return true;
    if (!/^On\s/.test(l)) return false;
    return [l, lines[i + 1], lines[i + 2]].some((x) => /wrote:\s*$/.test(String(x || '').trim()));
  };
  const cut = lines.findIndex((_, i) => isAttribution(i));
  return (cut === -1 ? lines : lines.slice(0, cut)).filter((l) => !l.startsWith('>')).join('\n').trim();
}
