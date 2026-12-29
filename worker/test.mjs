// node worker/test.mjs  (uses a stub for cloudflare:sockets via the loader below)
import { register } from 'node:module';
register('data:text/javascript,' + encodeURIComponent(`export async function resolve(s,c,n){ if(s==='cloudflare:sockets') return {url:'data:text/javascript,export const connect=()=>{throw new Error("no sockets")}',shortCircuit:true}; return n(s,c); }`), import.meta.url);
const { verifyStripe, kespiEmail, handleWebhook, sendSmtp, firstName } = await import('./index.js');
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
const env = { STRIPE_WEBHOOK_SECRET: 'whsec_test', GMAIL_APP_PASSWORD: 'abcd efgh', GMAIL_USER: 'me@gmail.com', KESPI_PAYMENT_LINK: 'plink_1', KESPI_MAC_URL: 'https://m', KESPI_WIN_URL: 'https://w' };
const sign = (body, t = Math.floor(Date.now() / 1000), secret = env.STRIPE_WEBHOOK_SECRET) => `t=${t},v1=${createHmac('sha256', secret).update(`${t}.${body}`).digest('hex')}`;
const ev = (o = {}, type = 'checkout.session.completed') => JSON.stringify({ type, data: { object: { payment_link: 'plink_1', payment_status: 'paid', customer_details: { email: 'buyer@example.com', name: 'ana maria lopez' }, ...o } } });
const req = (body, sig) => new Request('https://x/api/kespi/stripe-webhook', { method: 'POST', body, headers: sig ? { 'stripe-signature': sig } : {} });
let sent = []; const send = async (m) => { sent.push(m); };
// signature
assert.equal(await verifyStripe('a', sign('a'), 'whsec_test'), true);
assert.equal(await verifyStripe('a', sign('b'), 'whsec_test'), false);
assert.equal(await verifyStripe('a', sign('a', 1000), 'whsec_test'), false);
assert.equal(firstName('ana maria'), 'Ana'); assert.equal(firstName(''), '');
// happy path
let b = ev(); let r = await handleWebhook(req(b, sign(b)), env, send);
assert.equal(r.status, 200); assert.equal(sent.length, 1); assert.equal(sent[0].to, 'buyer@example.com');
const body64 = sent[0].data.split('\r\n\r\n')[1].replace(/\r\n/g, ''); const text = Buffer.from(body64, 'base64').toString();
assert.match(text, /^Hi Ana,/); assert.match(text, /Kespi for Mac: https:\/\/m/); assert.match(text, /Kespi for Windows: https:\/\/w/); assert.match(text, /Cheers,\r\nRuben/);
assert.match(sent[0].data, /^From: Ruben Camacho <me@gmail.com>\r\nTo: <buyer@example.com>\r\nSubject: Your copy of Kespi/);
// rejections
sent = []; r = await handleWebhook(req(b, 't=1,v1=00'), env, send); assert.equal(r.status, 400);
r = await handleWebhook(req(b), env, send); assert.equal(r.status, 400);
b = ev({ payment_link: 'plink_other' }); r = await handleWebhook(req(b, sign(b)), env, send); assert.equal((await r.json()).ignored, 'not kespi');
b = ev({ payment_status: 'unpaid' }); r = await handleWebhook(req(b, sign(b)), env, send); assert.equal((await r.json()).ignored, 'not paid yet');
b = ev({}, 'charge.succeeded'); r = await handleWebhook(req(b, sign(b)), env, send); assert.equal((await r.json()).ignored, 'event type');
b = ev({ customer_details: { email: 'x@y.com\r\nBcc: evil@z.com' } }); r = await handleWebhook(req(b, sign(b)), env, send); assert.equal(sent.length, 0);
r = await handleWebhook(req(b, sign(b)), { ...env, GMAIL_APP_PASSWORD: '' }, send); assert.equal(r.status, 503);
b = ev(); r = await handleWebhook(req(b, sign(b)), env, async () => { throw new Error('boom'); }); assert.equal(r.status, 500);
// no name
b = ev({ customer_details: { email: 'b@c.io' } }); await handleWebhook(req(b, sign(b)), env, send);
assert.match(Buffer.from(sent[0].data.split('\r\n\r\n')[1].replace(/\r\n/g, ''), 'base64').toString(), /^Hi there,/);
// SMTP conversation against a fake server
const script = ['220 hi\r\n', '250-a\r\n250 b\r\n', '334 u\r\n', '334 p\r\n', '235 ok\r\n', '250 ok\r\n', '250 ok\r\n', '354 go\r\n', '250 queued\r\n'];
const got = []; let push;
const readable = new ReadableStream({ start(c) { push = () => { const s = script.shift(); if (s) c.enqueue(new TextEncoder().encode(s)); }; push(); } });
const writable = new WritableStream({ write(chunk) { got.push(new TextDecoder().decode(chunk)); push(); } });
await sendSmtp({ host: 'h', port: 465, user: 'me@gmail.com', pass: 'abcd efgh', from: 'me@gmail.com', to: 'b@c.io', data: 'Subject: x\r\n\r\n.dot\r\n' }, () => ({ readable, writable, close: async () => {} }));
assert.equal(got[0], 'EHLO rbncreates.com\r\n'); assert.equal(got[3], Buffer.from('abcdefgh').toString('base64') + '\r\n');
assert.equal(got[4], 'MAIL FROM:<me@gmail.com>\r\n'); assert.equal(got[5], 'RCPT TO:<b@c.io>\r\n'); assert.match(got[7], /\r\n\.\.dot\r\n\r\n\.\r\n$/);
console.log('all tests passed');
