import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  senderOf, ignoreReason, realeSignal, rscOrderNumbers, trackingAnswerable, decide,
  realeReplyText, trackingReplyText, forwardText,
} from '../../lib/support-inbox.js';

const NOW = new Date('2026-12-18T12:00:00Z');
const msg = (o) => ({ from: 'pat@example.com', fromName: 'Pat Doe', subject: '', text: '', ...o });
const shipped = {
  name: '#2447', email: 'pat@example.com', createdAt: '2026-12-10T00:00:00Z', displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'FULFILLED',
  fulfillments: [{ createdAt: '2026-12-15T00:00:00Z', trackingInfo: [{ company: 'UPS', number: '1Z1', url: 'https://ups.example/1Z1' }] }],
};
const fresh = { name: '#2500', email: 'pat@example.com', createdAt: '2026-12-17T00:00:00Z', displayFinancialStatus: 'PAID', displayFulfillmentStatus: 'UNFULFILLED', fulfillments: [] };
const LINKS = { help_center: 'https://realeactives.com/pages/help-center', contact_form: 'https://realeactives.com/pages/contact-form' };

test('Reale Actives order numbers and the name are detected; ours are not', () => {
  assert.match(realeSignal(msg({ subject: 'Order #RA345951' })), /RA345951/);
  assert.match(realeSignal(msg({ text: 'I ordered from Reale Actives' })), /mentions/);
  assert.equal(realeSignal(msg({ subject: 'Order #2447 confirmed', text: 'real skin care' })), null);
  assert.deepEqual(rscOrderNumbers(msg({ subject: 'Re: Order #2447 confirmed' })), ['2447']);
});

test('Shopify contact form: the customer is the Reply-To, the comment is the text', () => {
  const m = msg({ from: 'mailer@shopify.com', replyTo: 'maria@example.com', text: "You received a new message from your online store's contact form.\nName:\nMaria\nEmail:\nmaria@example.com\nComment:\nCan I buy just the refill?" });
  assert.deepEqual(senderOf(m), { email: 'maria@example.com', name: 'Maria', contactForm: true });
  assert.equal(ignoreReason(m), null);
  assert.equal(ignoreReason(msg({ from: 'mailer@shopify.com', text: 'Your payout is on the way' })), 'Shopify notification');
});

test('never answers ourselves or automated senders', () => {
  assert.equal(ignoreReason(msg({ from: 'support@realskincare.com' })), 'our own address');
  assert.equal(ignoreReason(msg({ from: 'no-reply@shop.example' })), 'automated sender');
  assert.equal(ignoreReason(msg({ autoSubmitted: true })), 'auto-submitted');
});

test('Reale customer with no RSC order gets the redirect, once per 30 days', () => {
  const m = msg({ subject: 'Cancel RA345951' });
  assert.equal(decide({ msg: m, now: NOW }).action, 'reale');
  assert.equal(decide({ msg: m, now: NOW, history: { realeRepliedAt: '2026-12-10T00:00:00Z' } }).action, 'ignore');
});

test('a Reale signal from someone WITH our orders is never turned away', () => {
  assert.equal(decide({ msg: msg({ text: 'is this reale actives?' }), orders: [shipped], now: NOW }).action, 'forward');
  assert.equal(decide({ msg: msg({}), orders: [shipped], model: { category: 'reale' }, now: NOW }).action, 'forward');
});

test('order status: answered only for shipped-with-tracking or recent unshipped orders', () => {
  const model = { category: 'order_status', order_number: '2447' };
  const d = decide({ msg: msg({}), orders: [shipped], model, now: NOW });
  assert.equal(d.action, 'tracking'); assert.equal(d.kind, 'shipped');
  assert.equal(decide({ msg: msg({}), orders: [fresh], model: { category: 'order_status' }, now: NOW }).kind, 'preparing');
  const stuck = { ...fresh, createdAt: '2026-12-01T00:00:00Z' };
  assert.match(decide({ msg: msg({}), orders: [stuck], model: { category: 'order_status' }, now: NOW }).why, /has not shipped/);
  assert.equal(decide({ msg: msg({}), orders: [], model, now: NOW }).action, 'forward');
  assert.equal(decide({ msg: msg({}), orders: [{ ...shipped, cancelledAt: '2026-12-11' }], model, now: NOW }).action, 'forward');
  assert.equal(trackingAnswerable({ ...shipped, fulfillments: [] }).ok, false);
});

test('asking again after an automatic status reply goes to Sean', () => {
  const d = decide({ msg: msg({}), orders: [shipped], model: { category: 'order_status', order_number: '2447' }, history: { trackingRepliedAt: { '#2447': '2026-12-18T00:00:00Z' } }, now: NOW });
  assert.equal(d.action, 'forward');
});

test('solicitations are ignored, unless the sender is a customer; unclassified goes to Sean', () => {
  assert.equal(decide({ msg: msg({}), model: { category: 'ignore' }, now: NOW }).action, 'ignore');
  assert.equal(decide({ msg: msg({}), orders: [shipped], model: { category: 'ignore' }, now: NOW }).action, 'forward');
  assert.equal(decide({ msg: msg({}), model: null, now: NOW }).action, 'forward');
  assert.equal(decide({ msg: msg({}), model: { category: 'needs_sean', reason: 'wants to cancel' }, now: NOW }).why, 'wants to cancel');
});

test('reply texts: no em dashes, correct links and facts', () => {
  const r = realeReplyText('Ava Smith', LINKS);
  assert.match(r, /^Hi Ava,/); assert.ok(r.includes(LINKS.help_center) && r.includes(LINKS.contact_form));
  const t = trackingReplyText('pat', shipped, 'shipped');
  assert.match(t, /#2447 shipped on December 1[45] with UPS/); assert.ok(t.includes('https://ups.example/1Z1'));
  assert.match(trackingReplyText('', fresh, 'preparing'), /^Hi there,[\s\S]*1 to 2 business days/);
  for (const s of [r, t]) assert.ok(!/[\u2014]/.test(s));
});

test('forward carries the orders, the reason and a not-sent suggested reply', () => {
  const f = forwardText({ msg: msg({ subject: 'Cancel', text: 'please cancel' }), sender: { email: 'pat@example.com', name: 'Pat' }, why: 'wants to cancel', summary: 'Pat wants to cancel #2447.', suggestedReply: 'Hi Pat, done. Sean', orders: [shipped], receivedAt: NOW });
  for (const s of ['Pat wants to cancel #2447.', '#2447', 'wants to cancel', 'NOT sent', '> please cancel', 'Reply-To']) assert.ok(f.includes(s), s);
});

test('the agent claims a message before sending and never imports the SDK', () => {
  const src = readFileSync(new URL('../../agents/support-inbox/index.js', import.meta.url), 'utf8');
  assert.ok(src.indexOf("status: 'claimed'") < src.indexOf('await sendMail('));
  assert.ok(!src.includes('@anthropic-ai/sdk'));
  assert.match(src, /isDirectRun\(import\.meta\.url\)/);
});

import { answerProblems, customerEscalations, answerReplyText } from '../../lib/support-inbox.js';

const FACTS = JSON.stringify({ products: [{ title: 'Coconut Oil Deodorant', variants: ['Calming Lavender: $15.00'] }], standing_brand_facts: ['Free US shipping on orders over $45'] });

test('simple questions are answered unless the customer raises a reaction, damage, legal or a complaint', () => {
  const q = (text) => decide({ msg: msg({ text }), model: { category: 'simple_question', reason: 'scents' }, now: NOW });
  assert.equal(q('What scents does the deodorant come in?').action, 'answer');
  assert.equal(q('I got a rash, what scents are gentler?').action, 'forward');
  assert.equal(q('My jar arrived broken, do you sell a bigger size?').action, 'forward');
  assert.deepEqual(customerEscalations(msg({ text: 'Can I pay with PayPal?' })), []);
});

test('answer checks: facts-only numbers, no promises, no outside links, no claims, no other brands', () => {
  assert.deepEqual(answerProblems('Our deodorant is $15.00 and shipping is free over $45. See https://www.realskincare.com/products/coconut-oil-deodorant', FACTS), []);
  assert.match(answerProblems('It is $12.00 today.', FACTS).join(), /12\.00/);
  assert.match(answerProblems('We can send you a replacement.', FACTS).join(), /replacement/);
  assert.match(answerProblems('Here is a discount code for you.', FACTS).join(), /discount/);
  assert.match(answerProblems('See https://amazon.com/x', FACTS).join(), /outside realskincare/);
  assert.match(answerProblems('Our lotion heals eczema.', FACTS).join(), /health claim/);
  assert.match(answerProblems('Unlike Weleda, ours is simple.', FACTS).join(), /other brand/);
  assert.match(answerProblems('Sure \u2014 yes.', FACTS).join(), /em dash/);
  assert.deepEqual(answerProblems('', FACTS), ['empty answer']);
});

test('answer is wrapped with greeting and sign-off in code', () => {
  assert.match(answerReplyText('maria', 'Yes, it is.'), /^Hi Maria,\n\nYes, it is\.\n\nReal Skin Care Support/);
});
