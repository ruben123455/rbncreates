// rbncreates.com worker: serves the static site and delivers Kespi after a Stripe purchase.
// Secrets (set in the Cloudflare dashboard, never in this repo): STRIPE_WEBHOOK_SECRET, GMAIL_APP_PASSWORD
import { connect } from 'cloudflare:sockets';

const enc = new TextEncoder();
const dec = new TextDecoder();

const b64 = (str) => {
  const bytes = enc.encode(str);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const b64Lines = (str) => b64(str).replace(/(.{76})/g, '$1\r\n');
const encWord = (str) => (/^[\x20-\x7e]*$/.test(str) ? str : `=?UTF-8?B?${b64(str)}?=`);

async function hmacHex(secret, payload) {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(payload));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
export async function verifyStripe(body, header, secret, nowSec = Math.floor(Date.now() / 1000)) {
  if (!header || !secret) return false;
  let t = '';
  const v1 = [];
  for (const part of header.split(',')) {
    const i = part.indexOf('=');
    const k = part.slice(0, i).trim(), v = part.slice(i + 1).trim();
    if (k === 't') t = v;
    if (k === 'v1') v1.push(v);
  }
  if (!t || !v1.length || Math.abs(nowSec - Number(t)) > 300) return false;
  const expected = await hmacHex(secret, `${t}.${body}`);
  return v1.some((s) => safeEqual(s, expected));
}

export function firstName(name) {
  const n = String(name || '').replace(/[\r\n<>]/g, ' ').trim().split(/\s+/)[0] || '';
  return n ? n.charAt(0).toUpperCase() + n.slice(1) : '';
}

export function kespiEmail(env, to, name) {
  const first = firstName(name);
  const text = [
    `Hi ${first || 'there'},`,
    '',
    'Thank you so much for buying Kespi! You can download it here for both Windows and Mac:',
    '',
    `Kespi for Mac: ${env.KESPI_MAC_URL}`,
    `Kespi for Windows: ${env.KESPI_WIN_URL}`,
    '',
    "Kespi is built by a one-man band (that's me), so a bug or two may still be hiding in there. If you spot one, just reply to this email. It's a passion project, so I'll usually get it fixed the same day.",
    '',
    'Have a great time with Kespi!',
    '',
    'Cheers,',
    'Ruben',
    '',
  ].join('\r\n');
  const from = env.GMAIL_USER;
  const id = `${crypto.randomUUID()}@rbncreates.com`;
  return [
    `From: ${encWord(env.FROM_NAME || 'Ruben Camacho')} <${from}>`,
    `To: <${to}>`,
    `Subject: ${encWord('Your copy of Kespi')}`,
    `Date: ${new Date().toUTCString().replace('GMT', '+0000')}`,
    `Message-ID: <${id}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64Lines(text),
    '',
  ].join('\r\n');
}

// Minimal SMTP client over implicit TLS (smtp.gmail.com:465).
export async function sendSmtp({ host, port, user, pass, from, to, data }, connectFn = connect) {
  const socket = connectFn({ hostname: host, port }, { secureTransport: 'on', allowHalfOpen: false });
  const writer = socket.writable.getWriter();
  const reader = socket.readable.getReader();
  let buf = '';
  const reply = async () => {
    for (;;) {
      const lines = buf.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          const out = lines.slice(0, i + 1).join('\n');
          buf = lines.slice(i + 1).join('\r\n');
          return { code: Number(lines[i].slice(0, 3)), text: out };
        }
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('SMTP connection closed');
      buf += dec.decode(value, { stream: true });
    }
  };
  const cmd = async (line, expect, label) => {
    if (line !== null) await writer.write(enc.encode(line + '\r\n'));
    const r = await reply();
    if (r.code !== expect) throw new Error(`SMTP ${label} failed (${r.code})`);
    return r;
  };
  try {
    await cmd(null, 220, 'greeting');
    await cmd('EHLO rbncreates.com', 250, 'EHLO');
    await cmd('AUTH LOGIN', 334, 'AUTH');
    await cmd(b64(user), 334, 'AUTH user');
    await cmd(b64(pass.replace(/\s+/g, '')), 235, 'AUTH password');
    await cmd(`MAIL FROM:<${from}>`, 250, 'MAIL FROM');
    await cmd(`RCPT TO:<${to}>`, 250, 'RCPT TO');
    await cmd('DATA', 354, 'DATA');
    await cmd(data.replace(/\r\n\./g, '\r\n..') + '\r\n.', 250, 'message');
    try { await writer.write(enc.encode('QUIT\r\n')); } catch (_) {}
  } finally {
    try { await socket.close(); } catch (_) {}
  }
}

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
const EMAIL_RE = /^[^\s@<>"',;:\\]+@[^\s@<>"',;:\\]+\.[^\s@<>"',;:\\]+$/;

export async function handleWebhook(request, env, send = sendSmtp) {
  if (request.method !== 'POST') return json({ error: 'method not allowed' }, 405);
  if (!env.STRIPE_WEBHOOK_SECRET || !env.GMAIL_APP_PASSWORD) return json({ error: 'not configured' }, 503);
  const body = await request.text();
  if (!(await verifyStripe(body, request.headers.get('stripe-signature'), env.STRIPE_WEBHOOK_SECRET))) return json({ error: 'bad signature' }, 400);
  let event;
  try { event = JSON.parse(body); } catch (_) { return json({ error: 'bad json' }, 400); }
  if (event.type !== 'checkout.session.completed' && event.type !== 'checkout.session.async_payment_succeeded') return json({ ok: true, ignored: 'event type' });
  const s = (event.data && event.data.object) || {};
  if (s.payment_link !== env.KESPI_PAYMENT_LINK) return json({ ok: true, ignored: 'not kespi' });
  if (s.payment_status !== 'paid') return json({ ok: true, ignored: 'not paid yet' });
  const d = s.customer_details || {};
  const to = String(d.email || s.customer_email || '').trim();
  if (!EMAIL_RE.test(to)) return json({ error: 'no buyer email' }, 200);
  try {
    await send({ host: 'smtp.gmail.com', port: 465, user: env.GMAIL_USER, pass: env.GMAIL_APP_PASSWORD, from: env.GMAIL_USER, to, data: kespiEmail(env, to, d.name) });
  } catch (err) {
    console.error('kespi email failed', String(err && err.message));
    return json({ error: 'email failed' }, 500);   // Stripe retries on a 5xx
  }
  return json({ ok: true, sent: true });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === '/api/kespi/stripe-webhook') return handleWebhook(request, env);
    if (url.pathname === '/api/kespi/health') return json({ ok: true, webhookSecret: !!env.STRIPE_WEBHOOK_SECRET, gmailPassword: !!env.GMAIL_APP_PASSWORD, paymentLink: !!env.KESPI_PAYMENT_LINK });
    if (url.pathname.startsWith('/api/')) return json({ error: 'not found' }, 404);
    return env.ASSETS.fetch(request);
  },
};
