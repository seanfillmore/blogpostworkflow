// lib/support-inbox.js
//
// Pure policy for agents/support-inbox: who sent a message, whether it is a
// Reale Actives customer, whether an order-status question can be answered from
// Shopify data, and the exact text of every reply. No I/O here.
//
// Four outcomes per message:
//   reale       a Reale Actives customer (a different company). Fixed reply
//               pointing to their support. Only when the sender has NO Real Skin
//               Care order, so one of our customers is never turned away.
//   tracking    an order-status question about an order Shopify has. Reply built
//               from the order's own data, only for the two plain cases:
//               shipped with tracking, or placed recently and not yet shipped.
//   forward     everything else a real person wrote: to Sean with context.
//   ignore      our own mail, automated mail, and solicitations from senders
//               with no order. Never a customer.
//
// Sean, 2026-12-17: "An agent should analyze the email and provide a response if
// they are looking for tracking or something simple. If there is something
// else, the email should be forwarded to sean@realskincare.com and provide me
// with any information related to the request so I can make a decision."

import { ESCALATE_PATTERNS } from './creator-outreach.js';
import { checkSeoCopyFields, COMMERCIAL_SURFACE } from './seo-copy-health-gate.js';
import { ingredientGroundingCheck } from './ingredient-grounding.js';
import { otherBrandCheck } from './other-brand-guard.js';

export const REALE_ORDER_RE = /\bRA\s?-?\d{5,7}\b/i;
const REALE_NAME_RE = /\breale\b/i;
// Our order names are "#2447" style. A bare 4-5 digit number after "order" also counts.
const RSC_ORDER_RE = /(?:#|\border\s*(?:number|no\.?|num)?\s*:?\s*#?)\s*(\d{4,5})\b/gi;

const NEVER_REPLY_RE = /^(no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounce[s]?|notifications?)@/i;

/** The customer behind a message: Shopify's contact form sends from mailer@shopify.com with Reply-To set to the customer. */
export function senderOf(msg) {
  const from = String(msg.from || '').toLowerCase();
  if (from === 'mailer@shopify.com' && /contact form/i.test(bodyOf(msg))) {
    const email = msg.replyTo || (bodyOf(msg).match(/Email:\s*\n?\s*([^\s@]+@[^\s@]+\.[a-z]{2,})/i) || [])[1];
    const name = (bodyOf(msg).match(/Name:\s*\n?\s*([^\n]+)/i) || [])[1];
    return { email: String(email || '').toLowerCase() || null, name: (name || '').trim(), contactForm: true };
  }
  return { email: from || null, name: String(msg.fromName || '').trim(), contactForm: false };
}

export function bodyOf(msg) {
  return String(msg.text || msg.htmlText || '').trim();
}

/** For a contact-form notice, just the customer's comment; otherwise the body. */
export function customerText(msg) {
  const body = bodyOf(msg);
  const m = body.match(/Comment:\s*\n?([\s\S]*)$/i);
  return (senderOf(msg).contactForm && m ? m[1] : body).trim();
}

/** Code-level reasons a message is never answered or forwarded. */
export function ignoreReason(msg, { ownDomain = 'realskincare.com' } = {}) {
  const s = senderOf(msg);
  if (!s.email) return 'no sender address';
  if (s.email.endsWith(`@${ownDomain}`)) return 'our own address';
  if (NEVER_REPLY_RE.test(s.email)) return 'automated sender';
  if (msg.autoSubmitted) return 'auto-submitted';
  if (String(msg.from || '').toLowerCase() === 'mailer@shopify.com' && !s.contactForm) return 'Shopify notification';
  if (msg.emojiReaction) return 'emoji reaction';
  return null;
}

export function realeSignal(msg) {
  const t = `${msg.subject || ''}\n${customerText(msg)}`;
  const order = t.match(REALE_ORDER_RE);
  if (order) return `Reale Actives order number ${order[0].replace(/\s|-/g, '').toUpperCase()}`;
  if (REALE_NAME_RE.test(t)) return 'mentions Reale Actives';
  return null;
}

export function rscOrderNumbers(msg) {
  const t = `${msg.subject || ''}\n${customerText(msg)}`;
  return [...new Set([...t.matchAll(RSC_ORDER_RE)].map((m) => m[1]))];
}

const DAY = 86400000;

/**
 * Can this order-status question be answered from the order alone?
 * Returns { ok: true, kind } or { ok: false, why }.
 */
export function trackingAnswerable(order, now = new Date(), { maxUnshippedDays = 3 } = {}) {
  if (!order) return { ok: false, why: 'no matching order found in Shopify' };
  if (order.cancelledAt) return { ok: false, why: `order ${order.name} was cancelled` };
  if (/refund/i.test(order.displayFinancialStatus || '')) return { ok: false, why: `order ${order.name} is ${order.displayFinancialStatus}` };
  const fs = String(order.displayFulfillmentStatus || '').toUpperCase();
  const tracked = (order.fulfillments || []).flatMap((f) => (f.trackingInfo || []).map((t) => ({ ...t, at: f.createdAt }))).filter((t) => t.url || t.number);
  if (fs === 'FULFILLED' && tracked.length) return { ok: true, kind: 'shipped' };
  if (fs === 'FULFILLED') return { ok: false, why: `order ${order.name} is marked shipped but has no tracking` };
  if (fs === 'UNFULFILLED') {
    const age = (now - new Date(order.createdAt)) / DAY;
    if (age <= maxUnshippedDays) return { ok: true, kind: 'preparing' };
    return { ok: false, why: `order ${order.name} was placed ${Math.floor(age)} days ago and has not shipped` };
  }
  return { ok: false, why: `order ${order.name} is ${fs.toLowerCase().replace(/_/g, ' ') || 'in an unusual state'}` };
}

function firstName(name) {
  const f = String(name || '').trim().split(/\s+/)[0] || '';
  return /^[A-Za-z][A-Za-z'.-]{0,30}$/.test(f) ? f[0].toUpperCase() + f.slice(1) : '';
}

function greeting(name) {
  const f = firstName(name);
  return f ? `Hi ${f},` : 'Hi there,';
}

const SIGN_OFF = 'Real Skin Care Support\nrealskincare.com';

export function realeReplyText(name, links) {
  return [
    greeting(name),
    '',
    'Thanks for reaching out. It looks like your order was placed with Reale Actives, which is a different company from Real Skin Care. We are not able to see, cancel or change Reale Actives orders.',
    '',
    'You can reach their support team here:',
    `Help center: ${links.help_center}`,
    `Contact form: ${links.contact_form}`,
    '',
    'Sorry for the mix-up, and we hope they get it sorted quickly.',
    '',
    SIGN_OFF,
  ].join('\n');
}

function fmtDate(iso) {
  return new Date(iso).toLocaleDateString('en-US', { month: 'long', day: 'numeric', timeZone: 'America/Los_Angeles' });
}

export function trackingReplyText(name, order, kind) {
  const lines = [greeting(name), ''];
  if (kind === 'shipped') {
    const t = (order.fulfillments || []).flatMap((f) => (f.trackingInfo || []).map((x) => ({ ...x, at: f.createdAt }))).filter((x) => x.url || x.number);
    const first = t[0];
    lines.push(`Your order ${order.name} shipped on ${fmtDate(first.at)}${first.company ? ` with ${first.company}` : ''}.`);
    for (const x of t) lines.push(x.url ? `Tracking: ${x.url}` : `Tracking number: ${x.number}`);
    lines.push('', 'Tracking can take a day to show movement after the label is created. If anything looks off, just reply to this email.');
  } else {
    lines.push(`Your order ${order.name} was placed on ${fmtDate(order.createdAt)} and is being prepared. We usually ship within 1 to 2 business days, and you will get an email with tracking as soon as it ships.`);
    lines.push('', 'If you need anything else, just reply to this email.');
  }
  lines.push('', SIGN_OFF);
  return lines.join('\n');
}

export function orderLine(o) {
  const items = (o.lineItems || []).map((li) => `${li.quantity}x ${li.title}${li.variantTitle ? ` (${li.variantTitle})` : ''}`).join(', ');
  const track = (o.fulfillments || []).flatMap((f) => f.trackingInfo || []).map((t) => t.url || t.number).filter(Boolean);
  return `${o.name} · ${fmtDate(o.createdAt)} · $${Number(o.total || 0).toFixed(2)} · ${String(o.displayFinancialStatus || '').toLowerCase()} · ${o.cancelledAt ? 'CANCELLED' : String(o.displayFulfillmentStatus || '').toLowerCase()}${items ? ` · ${items}` : ''}${track.length ? ` · tracking ${track.join(' ')}` : ''}`;
}

export function forwardText({ msg, sender, why, summary, suggestedReply, orders, receivedAt }) {
  const quoted = customerText(msg).split('\n').map((l) => `> ${l}`).join('\n');
  return [
    summary ? `${summary}` : 'A customer email needs your decision.',
    '',
    `From: ${sender.name ? `${sender.name} ` : ''}<${sender.email}>${sender.contactForm ? ' (via the website contact form)' : ''}`,
    `Received: ${new Date(receivedAt).toUTCString()}`,
    `Subject: ${msg.subject || '(none)'}`,
    `Why it came to you: ${why}`,
    '',
    'Their Real Skin Care orders:',
    ...(orders.length ? orders.map((o) => `- ${orderLine(o)}`) : ['- No orders found for this email address.']),
    '',
    ...(suggestedReply ? ['Suggested reply (NOT sent):', '', suggestedReply, ''] : []),
    'Their message:',
    quoted,
    '',
    'Reply to this email to answer the customer directly: Reply-To is set to their address.',
  ].join('\n');
}

/**
 * The decision. `model` is the classifier's answer ({ category, order_number,
 * summary, suggested_reply }) or null when it was not asked or failed.
 * `history` is per-sender memory from the state file.
 */
export function decide({ msg, orders = [], model = null, history = {}, now = new Date(), cfg = {} }) {
  const ign = ignoreReason(msg, cfg);
  if (ign) return { action: 'ignore', why: ign };
  const hasOrders = orders.length > 0;
  const reale = realeSignal(msg);
  const repeatDays = cfg.reale_repeat_days ?? 30;

  const isReale = (reale || model?.category === 'reale') && !hasOrders;
  if (isReale) {
    if (history.realeRepliedAt && (now - new Date(history.realeRepliedAt)) / DAY < repeatDays) {
      return { action: 'ignore', why: 'Reale Actives customer already sent their support links' };
    }
    return { action: 'reale', why: reale || 'classifier: Reale Actives customer' };
  }
  if (reale && hasOrders) {
    return { action: 'forward', why: `mentions Reale Actives (${reale}) but this email has Real Skin Care orders` };
  }
  if (!model) return { action: 'forward', why: 'could not classify automatically' };
  if (model.category === 'ignore') {
    return hasOrders ? { action: 'forward', why: 'looked like a solicitation, but this email has Real Skin Care orders' } : { action: 'ignore', why: 'solicitation or not a customer' };
  }
  if (model.category === 'order_status') {
    const wanted = String(model.order_number || '').replace(/\D/g, '');
    const order = wanted ? orders.find((o) => o.name.replace(/\D/g, '') === wanted) : orders[0];
    const ans = trackingAnswerable(order, now, { maxUnshippedDays: cfg.max_unshipped_days ?? 3 });
    if (!ans.ok) return { action: 'forward', why: `order-status question, but ${ans.why}` };
    if (history.trackingRepliedAt?.[order.name] && (now - new Date(history.trackingRepliedAt[order.name])) / DAY < 2) {
      return { action: 'forward', why: `asked again about ${order.name} after an automatic status reply` };
    }
    return { action: 'tracking', why: `status of ${order.name}`, order, kind: ans.kind };
  }
  if (model.category === 'simple_question') {
    const esc = customerEscalations(msg);
    if (esc.length) return { action: 'forward', why: `question mentions ${esc.join(' and ')}` };
    return { action: 'answer', why: model.reason || 'simple question' };
  }
  return { action: 'forward', why: model.reason || 'needs a decision' };
}

// ── simple questions (Sean, 2026-12-18: "The agent should be able to answer simple emails.") ──
//
// A question answerable from public store facts (ingredients, scents, sizes,
// prices, shipping, how to use, where to buy) is answered by a model given a
// closed fact pack, then checked in code. Anything touching a reaction, damage,
// legal language or a complaint goes to Sean regardless of what the model says,
// and an answer that fails a check twice is forwarded with the draft attached.

// Creator-outreach's "money or terms" trigger is about paying creators; a
// customer saying "pay" is ordering. Every other trigger applies as-is.
const CUSTOMER_ESCALATE = ESCALATE_PATTERNS.filter(([label]) => label !== 'money or terms');

/** Reasons a customer's own words must reach Sean, whatever the classifier said. */
export function customerEscalations(msg) {
  const t = `${msg.subject || ''}\n${customerText(msg)}`;
  return CUSTOMER_ESCALATE.filter(([, re]) => re.test(t)).map(([label]) => label);
}

const PROMISE_RE = /\b(refund\w*|reimburs\w*|discount\w*|coupon\w*|promo(tion)? code|code\b|store credit|credit (you|your)|replacement|replace (it|your)|resend|re-?ship|send (you )?(another|a new|more|extra)|free (product|gift|bottle|bar|jar|sample)s?|on the house|exception)\b/i;

/** Deterministic checks on a drafted customer answer. Empty array = may be sent. */
export function answerProblems(text, factsText) {
  const problems = [];
  const t = String(text || '');
  if (!t.trim()) return ['empty answer'];
  if (t.length > 1500) problems.push('too long (over 1500 characters)');
  if (/[\u2014]/.test(t)) problems.push('em dash');
  const promise = t.match(PROMISE_RE);
  if (promise) problems.push(`promises or offers something ("${promise[0]}"); only Sean may do that`);
  for (const url of t.match(/https?:\/\/[^\s)>\]]+/gi) || []) {
    if (!/^https?:\/\/(www\.)?realskincare\.com(\/|$)/i.test(url)) problems.push(`link outside realskincare.com: ${url}`);
  }
  const facts = String(factsText || '');
  for (const n of new Set(t.replace(/https?:\/\/\S+/g, ' ').match(/\d+(?:\.\d+)?/g) || [])) {
    if (!facts.includes(n)) problems.push(`the number ${n} is not in the store facts`);
  }
  const { blocking } = checkSeoCopyFields({ reply: t }, { surface: COMMERCIAL_SURFACE });
  if (blocking.length) problems.push(`health claim: ${[...new Set(blocking.map((b) => b.match))].join(', ')}`);
  for (const h of ingredientGroundingCheck({}).check({ reply: t })) problems.push(`ingredient: ${h.why}`);
  for (const h of otherBrandCheck().check({ reply: t })) problems.push(`other brand: ${h.why}`);
  return problems;
}

export function answerReplyText(name, body) {
  return [greeting(name), '', String(body).trim(), '', SIGN_OFF].join('\n');
}
