/**
 * MAC Trailer Rental — payment server
 *
 * THE MODEL (important):
 *  - Rental fee  = a normal Stripe charge. Captured immediately, paid before pickup.
 *  - Deposit     = a Stripe AUTHORIZATION HOLD, not a charge.
 *                  capture_method: "manual" reserves $250/$500 on the renter's card.
 *                  Money never moves unless Joe captures some/all of it for damage,
 *                  late return, cleaning, or missing equipment.
 *                  Releasing = cancelling the PaymentIntent. $0 fee, no refund needed.
 *                  Partial capture = capture $X, Stripe automatically releases the rest.
 *
 *  Two separate payments are required because one PaymentIntent cannot be
 *  part-captured-now and part-held. So checkout is a clear 2-step flow.
 *
 *  Hold timing: standard online holds last ~7 days. Place the hold at pickup
 *  (or the day before), NOT when the customer first books weeks ahead.
 *  See README.md for extended authorization (10-30 days for rental categories).
 *
 *  DEMO MODE: if STRIPE_SECRET_KEY is empty, payments are simulated locally so
 *  the whole flow can be previewed/tested. Nothing is charged in demo mode.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// --- tiny .env loader (avoids a dotenv dependency) ---
try {
  const envFile = path.join(__dirname, '.env');
  if (fs.existsSync(envFile)) {
    for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*)\s*$/i);
      if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
    }
  }
} catch (_) {}

const express = require('express');

const PORT = process.env.PORT || 3000;
const BASE_URL = (process.env.BASE_URL || `http://localhost:${PORT}`).replace(/\/$/, '');
const ADMIN_KEY = process.env.ADMIN_KEY || 'change-me';
// --- email alerts for new rental requests (Resend, free tier) ---
// Set RESEND_API_KEY in Render to switch alerts on; with no key the site
// works exactly as before and requests just sit in the admin page.
// IMPORTANT: the free sender onboarding@resend.dev can only email the
// address the Resend account signed up with — so sign up with the same
// address as NOTIFY_EMAIL (mactrailerrentals@yahoo.com). To send from
// requests@mactrailerrentals.com later, verify that domain in Resend
// and set EMAIL_FROM to it. Free tier: 3,000 emails/month, 100/day.
const RESEND_API_KEY = process.env.RESEND_API_KEY || '';
const NOTIFY_EMAIL = process.env.NOTIFY_EMAIL || 'mactrailerrentals@yahoo.com';
const EMAIL_FROM = process.env.EMAIL_FROM || 'MAC Trailer Rental <onboarding@resend.dev>';
const DEMO = !process.env.STRIPE_SECRET_KEY;
const EXTENDED = String(process.env.REQUEST_EXTENDED_AUTHORIZATION || 'false') === 'true';

let stripe = null;
if (!DEMO) stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);

// --- catalogue: deposits are FIXED here so a customer can never edit them ---
const TRAILERS = {
  dump:     { id: 'dump',     name: '6 x 12 Dump Trailer — 2-ft sides', depositCents: 50000 },
  enclosed: { id: 'enclosed', name: '12-foot Enclosed Trailer',         depositCents: 25000 },
  boat:     { id: 'boat',     name: 'Aluminum Boat Trailer',             depositCents: 50000 },
};

// --- very small JSON store (fine for a 3-trailer fleet; swap for a DB if you grow) ---
// DATA_FILE can point at a persistent disk/volume mount (e.g. Railway: /data/bookings.json).
// Default keeps the existing ./data/bookings.json, so Render (disk mounted at
// /opt/render/project/src/data) needs no extra setting.
const DATA_FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'bookings.json');
function loadData() {
  try { return JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')); }
  catch (_) { return { bookings: [], requests: [] }; }
}
function saveData(d) {
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  fs.writeFileSync(DATA_FILE, JSON.stringify(d, null, 2));
}
if (!fs.existsSync(DATA_FILE)) saveData(loadData());

const app = express();

// --- Stripe webhook MUST see the raw body, so it is registered before express.json() ---
app.post('/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  if (DEMO || !process.env.STRIPE_WEBHOOK_SECRET) return res.json({ received: true, demo: true });
  let event;
  try {
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    return res.status(400).send(`Webhook error: ${err.message}`);
  }
  const data = loadData();
  const bySession = (sid) => data.bookings.find(b => b.rentalSessionId === sid || b.depositSessionId === sid);
  if (event.type === 'checkout.session.completed') {
    const s = event.data.object;
    const b = bySession(s.id);
    if (b) {
      if (b.rentalSessionId === s.id) { b.rentalStatus = 'paid'; b.rentalPaymentIntentId = s.payment_intent; }
      if (b.depositSessionId === s.id) {
        b.depositStatus = 'held';
        b.depositPaymentIntentId = s.payment_intent;
        // Read the real expiry Stripe/card network granted — never assume 7 or 30 days.
        try {
          const pi = await stripe.paymentIntents.retrieve(s.payment_intent, { expand: ['latest_charge'] });
          b.depositCaptureBefore = pi.latest_charge?.payment_method_details?.card?.capture_before || null;
        } catch (_) {}
      }
      b.updatedAt = new Date().toISOString();
      saveData(data);
    }
  }
  if (event.type === 'payment_intent.canceled') {
    const pi = event.data.object;
    const b = data.bookings.find(x => x.depositPaymentIntentId === pi.id);
    if (b && b.depositStatus !== 'captured') { b.depositStatus = 'released'; b.updatedAt = new Date().toISOString(); saveData(data); }
  }
  res.json({ received: true });
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const id = () => crypto.randomBytes(6).toString('hex');
const now = () => new Date().toISOString();
function publicBooking(b) {
  const t = TRAILERS[b.trailerId];
  return {
    id: b.id, trailer: t, customerName: b.customerName, startDate: b.startDate, endDate: b.endDate,
    rentalAmountCents: b.rentalAmountCents, depositCents: t.depositCents,
    rentalStatus: b.rentalStatus, depositStatus: b.depositStatus,
    depositCapturedCents: b.depositCapturedCents || 0, depositCaptureBefore: b.depositCaptureBefore || null,
    demo: DEMO,
  };
}
function requireAdmin(req, res, next) {
  if ((req.headers['x-admin-key'] || '') !== ADMIN_KEY) return res.status(401).json({ error: 'Wrong admin key' });
  next();
}

// ---------- email alert when a new rental request comes in ----------
// Fire-and-forget on purpose: the request is saved BEFORE this runs, and
// a failed email must never lose or block a customer's request.
function escapeHtml(s) {
  return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
async function sendRequestAlert(r) {
  if (!RESEND_API_KEY) { console.log('[email] RESEND_API_KEY not set — alert disabled, request saved in admin page.'); return; }
  const t = TRAILERS[r.trailerId];
  const subject = `New trailer request — ${t.name} — ${r.startDate || '?'} to ${r.endDate || '?'} — ${r.name}`;
  const text = [
    `New rental request for MAC Trailer Rental:`,
    ``,
    `Customer: ${r.name}`,
    `Phone: ${r.phone || '(none given)'}`,
    `Email: ${r.email || '(none given)'}`,
    `Trailer: ${t.name}`,
    `Dates: ${r.startDate || '?'} to ${r.endDate || '?'}`,
    `Details: ${r.details || '(none)'}`,
    `Received: ${r.createdAt}`,
    ``,
    `Create the booking (and its pay link) in the admin page: ${BASE_URL}/admin.html`,
  ].join('\n');
  const mark = (status) => {
    try {
      const data = loadData();
      const found = data.requests.find((x) => x.id === r.id);
      if (found) { found.emailAlert = status; saveData(data); }
    } catch (_) {}
  };
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: EMAIL_FROM,
        to: [NOTIFY_EMAIL],
        subject,
        text,
        html: `<p><strong>New rental request — ${escapeHtml(t.name)}</strong></p><p>Customer: ${escapeHtml(r.name)}<br>Phone: ${escapeHtml(r.phone || '(none given)')}<br>Email: ${escapeHtml(r.email || '(none given)')}<br>Dates: ${escapeHtml(r.startDate || '?')} to ${escapeHtml(r.endDate || '?')}<br>Details: ${escapeHtml(r.details || '(none)')}</p><p>Create the booking in the admin page: <a href="${escapeHtml(BASE_URL)}/admin.html">${escapeHtml(BASE_URL)}/admin.html</a></p>`,
      }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${await res.text()}`);
    console.log(`[email] Alert sent for request ${r.id} to ${NOTIFY_EMAIL}`);
    mark('sent');
  } catch (err) {
    // Never fail the request over email — it is already saved; Joe can
    // still see it in the admin page. Log so the failure is visible in Render.
    console.error(`[email] Alert FAILED for request ${r.id} (request is saved, check RESEND_API_KEY): ${err.message}`);
    mark('failed');
  }
}

// ---------- public: rental request (no payment taken at this stage) ----------
app.post('/api/requests', (req, res) => {
  const { name, email, phone, trailerId, startDate, endDate, details } = req.body || {};
  if (!name || !(email || phone) || !TRAILERS[trailerId]) return res.status(400).json({ error: 'Name, a contact, and a valid trailer are required.' });
  const data = loadData();
  const r = { id: id(), name, email: email || '', phone: phone || '', trailerId, startDate: startDate || '', endDate: endDate || '', details: details || '', createdAt: now(), status: 'new', emailAlert: RESEND_API_KEY ? 'sending' : 'disabled' };
  data.requests.push(r); saveData(data);
  sendRequestAlert(r); // async, never awaited — a slow/failed email can't block the reply
  res.json({ ok: true, request: r });
});

// ---------- admin: turn an approved request/quote into a pay-able booking ----------
app.post('/api/admin/bookings', requireAdmin, (req, res) => {
  const { customerName, customerEmail, trailerId, startDate, endDate, rentalAmountCents, notes } = req.body || {};
  if (!customerName || !TRAILERS[trailerId] || !Number.isInteger(rentalAmountCents) || rentalAmountCents <= 0) {
    return res.status(400).json({ error: 'Customer, valid trailer, and the quoted rental amount (in cents) are required.' });
  }
  const data = loadData();
  const b = {
    id: id(), customerName, customerEmail: customerEmail || '', trailerId,
    startDate: startDate || '', endDate: endDate || '', rentalAmountCents, notes: notes || '',
    rentalStatus: 'unpaid', depositStatus: 'not_placed',
    rentalSessionId: null, depositSessionId: null, rentalPaymentIntentId: null, depositPaymentIntentId: null,
    depositCapturedCents: 0, depositCaptureBefore: null, createdAt: now(), updatedAt: now(),
  };
  data.bookings.push(b); saveData(data);
  res.json({ ok: true, booking: publicBooking(b), payUrl: `${BASE_URL}/pay.html?id=${b.id}`, demo: DEMO });
});

app.get('/api/admin/bookings', requireAdmin, (req, res) => {
  const data = loadData();
  res.json({ bookings: data.bookings.map(publicBooking), requests: data.requests, demo: DEMO });
});

app.get('/api/bookings/:id', (req, res) => {
  const b = loadData().bookings.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  res.json({ booking: publicBooking(b) });
});

// ---------- step 1: rental fee (captured now) ----------
app.post('/api/bookings/:id/pay-rental', async (req, res) => {
  const data = loadData();
  const b = data.bookings.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  if (b.rentalStatus === 'paid') return res.json({ ok: true, alreadyPaid: true });
  const t = TRAILERS[b.trailerId];

  if (DEMO) {
    b.rentalStatus = 'paid'; b.rentalPaymentIntentId = 'demo_pi_' + id(); b.updatedAt = now(); saveData(data);
    return res.json({ ok: true, demo: true, message: 'DEMO: rental marked paid. Add Stripe keys to charge for real.' });
  }
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: b.customerEmail || undefined,
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: b.rentalAmountCents,
        product_data: { name: `MAC Trailer Rental — ${t.name}`, description: `Rental ${b.startDate} to ${b.endDate}` } } }],
      success_url: `${BASE_URL}/pay.html?id=${b.id}&rental=done`,
      cancel_url: `${BASE_URL}/pay.html?id=${b.id}&rental=cancelled`,
      metadata: { bookingId: b.id, kind: 'rental' },
    });
    b.rentalSessionId = session.id; b.updatedAt = now(); saveData(data);
    res.json({ ok: true, url: session.url });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------- step 2: deposit HOLD (authorized now, captured only if Joe claims it) ----------
app.post('/api/bookings/:id/place-deposit-hold', async (req, res) => {
  const data = loadData();
  const b = data.bookings.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  if (b.rentalStatus !== 'paid') return res.status(400).json({ error: 'Rental fee must be paid before placing the deposit hold.' });
  if (b.depositStatus === 'held') return res.json({ ok: true, alreadyHeld: true });
  const t = TRAILERS[b.trailerId];

  if (DEMO) {
    b.depositStatus = 'held'; b.depositPaymentIntentId = 'demo_pi_' + id();
    b.depositCaptureBefore = Math.floor(Date.now() / 1000) + 7 * 24 * 3600; b.updatedAt = now(); saveData(data);
    return res.json({ ok: true, demo: true, message: 'DEMO: deposit hold placed. Add Stripe keys to hold a real card.' });
  }
  try {
    const session = await stripe.checkout.sessions.create({
      mode: 'payment',
      customer_email: b.customerEmail || undefined,
      line_items: [{ quantity: 1, price_data: { currency: 'usd', unit_amount: t.depositCents,
        product_data: { name: `Refundable security deposit HOLD — ${t.name}`,
          description: 'This is a temporary hold, not a charge. It is released in full after the trailer is returned undamaged, on time, and clean — unless part is captured for damage, late return, cleaning, or missing equipment under your signed rental agreement.' } } }],
      payment_intent_data: {
        capture_method: 'manual', // <<< THE HOLD. Do not remove this line.
        // Save the card (with the renter's consent in the agreement) so an expired
        // hold can be re-authorized, or a documented charge made after release.
        setup_future_usage: 'off_session',
        description: `MAC security deposit hold, booking ${b.id}`,
        metadata: { bookingId: b.id, kind: 'deposit_hold' },
        ...(EXTENDED ? { payment_method_options: { card: { request_extended_authorization: 'if_available' } } } : {}),
      },
      success_url: `${BASE_URL}/pay.html?id=${b.id}&deposit=done`,
      cancel_url: `${BASE_URL}/pay.html?id=${b.id}&deposit=cancelled`,
      metadata: { bookingId: b.id, kind: 'deposit_hold' },
    });
    b.depositSessionId = session.id; b.updatedAt = now(); saveData(data);
    res.json({ ok: true, url: session.url });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ---------- admin: return the deposit (release the hold, $0 fee) ----------
app.post('/api/admin/bookings/:id/release-deposit', requireAdmin, async (req, res) => {
  const data = loadData();
  const b = data.bookings.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  if (b.depositStatus !== 'held') return res.status(400).json({ error: `Deposit is not held (it is: ${b.depositStatus})` });
  if (!DEMO) {
    try { await stripe.paymentIntents.cancel(b.depositPaymentIntentId); }
    catch (err) { return res.status(500).json({ error: err.message }); }
  }
  b.depositStatus = 'released'; b.updatedAt = now(); saveData(data);
  res.json({ ok: true, booking: publicBooking(b), message: 'Hold released. The renter was never charged; their bank will drop the pending hold (typically 1-5 business days).' });
});

// ---------- admin: keep part/all of the deposit for a documented reason ----------
app.post('/api/admin/bookings/:id/capture-deposit', requireAdmin, async (req, res) => {
  const data = loadData();
  const b = data.bookings.find(x => x.id === req.params.id);
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  if (b.depositStatus !== 'held') return res.status(400).json({ error: `Deposit is not held (it is: ${b.depositStatus})` });
  const amount = Number(req.body?.amountCents);
  const max = TRAILERS[b.trailerId].depositCents;
  if (!Number.isInteger(amount) || amount <= 0 || amount > max) return res.status(400).json({ error: `amountCents must be between 1 and ${max}` });
  if (!DEMO) {
    try { await stripe.paymentIntents.capture(b.depositPaymentIntentId, { amount_to_capture: amount }); }
    catch (err) { return res.status(500).json({ error: err.message }); }
  }
  b.depositStatus = 'captured'; b.depositCapturedCents = amount; b.captureReason = String(req.body?.reason || ''); b.updatedAt = now(); saveData(data);
  res.json({ ok: true, booking: publicBooking(b), message: `Captured $${(amount / 100).toFixed(2)}. The remaining $${((max - amount) / 100).toFixed(2)} of the hold is automatically released by Stripe.` });
});

app.get('/health', (req, res) => res.json({ ok: true, demo: DEMO, extendedAuthorization: EXTENDED }));

app.listen(PORT, () => {
  console.log(`MAC Trailer Rental running at ${BASE_URL}  (${DEMO ? 'DEMO mode — no Stripe keys, nothing will be charged' : 'LIVE Stripe mode'})`);
});
