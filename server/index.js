import 'dotenv/config';
import express from 'express';
import crypto from 'node:crypto';
import path from 'node:path';
import { createClient } from '@supabase/supabase-js';
import { Bachs, webhooks, BachsWebhookError, BachsApiError } from '@bachs/sdk';
import { TIME_SLOTS, MIN_ORDER, priceOrder } from '../shared/catalog.js';

// ---------- Settings ----------
const BACHS_API_KEY = process.env.BACHS_API_KEY; // sk_sandbox_... while testing, sk_live_... when live
const BACHS_WEBHOOK_SECRET = process.env.BACHS_WEBHOOK_SECRET; // whsec_...
const CURRENCY = 'USD';
const PAYMENT_METHODS = (process.env.BACHS_PAYMENT_METHODS || 'USD_CARD')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
// Where Bachs sends customers after paying or cancelling. Netlify provides URL automatically.
const SITE_URL = (process.env.SITE_URL || process.env.URL || 'http://localhost:5173').replace(/\/$/, '');
const PORT = process.env.PORT || 3001;

// True when running inside a Netlify Function (or any AWS Lambda-style host).
const SERVERLESS =
  process.env.NETLIFY === 'true' || Boolean(process.env.AWS_LAMBDA_FUNCTION_NAME);

// Log missing env vars but DO NOT exit — that kills Netlify Functions.
if (!BACHS_API_KEY) console.error('WARNING: BACHS_API_KEY is not set.');
if (!BACHS_WEBHOOK_SECRET) console.error('WARNING: BACHS_WEBHOOK_SECRET is not set.');
if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
  console.error('WARNING: Supabase credentials are not set.');
}

// ---------- Clients (created only when configured, so the module always loads) ----------
const bachs = BACHS_API_KEY ? new Bachs({ apiKey: BACHS_API_KEY }) : null;
const supabase =
  process.env.SUPABASE_URL && process.env.SUPABASE_SERVICE_ROLE_KEY
    ? createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
        auth: { persistSession: false },
      })
    : null;

function requireBachs() {
  if (!bachs) throw new Error('BACHS_API_KEY is not configured on the server.');
  return bachs;
}
function requireSupabase() {
  if (!supabase) throw new Error('Supabase is not configured on the server.');
  return supabase;
}

// Bachs money values are decimal strings like "17.50", never cents.
const toDecimal = (minor) => (minor / 100).toFixed(2);
const toMinor = (decimal) => Math.round(Number(decimal) * 100);

// ---------- Supabase order helpers ----------
async function loadOrder(reference) {
  const { data, error } = await requireSupabase()
    .from('orders').select('*').eq('reference', reference).maybeSingle();
  if (error) throw error;
  return data;
}

async function loadOrderByCheckoutId(checkoutId) {
  const { data, error } = await requireSupabase()
    .from('orders').select('*').eq('checkout_id', checkoutId).maybeSingle();
  if (error) throw error;
  return data;
}

async function saveOrder(order) {
  const { error } = await requireSupabase()
    .from('orders').upsert(order, { onConflict: 'reference' });
  if (error) throw error;
}

async function listOrders() {
  const { data, error } = await requireSupabase()
    .from('orders').select('*').order('created_at', { ascending: false });
  if (error) throw error;
  return data;
}

// Marks an order paid only if the amount and currency match what we asked Bachs to charge.
async function markPaid(order, paid) {
  if (!order) return null;
  if (order.status === 'paid') return order;
  const matches = paid.amountMinor === order.amount_minor && paid.currency === order.currency;
  const merged = matches
    ? { ...order, status: 'paid', paid_at: paid.paidAt || new Date().toISOString(), channel: 'card' }
    : { ...order, status: 'amount_mismatch' };
  await saveOrder(merged);
  return merged;
}

const app = express();

// ---------- Webhook (needs the raw body to check the signature) ----------
app.post('/api/bachs/webhook', express.raw({ type: '*/*' }), async (req, res) => {
  try {
    if (!BACHS_WEBHOOK_SECRET || !Buffer.isBuffer(req.body)) return res.sendStatus(400);

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') headers.set(key, value);
      else if (Array.isArray(value)) headers.set(key, value.join(', '));
    }

    let event;
    try {
      event = webhooks.constructEvent(req.body.toString('utf8'), headers, BACHS_WEBHOOK_SECRET);
    } catch (err) {
      if (err instanceof BachsWebhookError) {
        console.error('webhook rejected:', err.message);
        return res.sendStatus(400);
      }
      throw err;
    }

    const type = event.type ?? event.event_type;
    const data = event.data || {};
    if (type === 'checkout.completed' && data.payment_status === 'paid' && data.reference) {
      const order = await loadOrder(data.reference);
      await markPaid(order, { amountMinor: toMinor(data.amount), currency: data.currency });
    }
    res.sendStatus(200);
  } catch (err) {
    console.error('webhook error:', err.message);
    res.sendStatus(500); // Bachs will retry
  }
});

app.use(express.json({ limit: '50kb' }));

app.get('/api/config', (_req, res) => {
  res.json({
    currency: CURRENCY,
    bachsConfigured: Boolean(bachs),
    supabaseConfigured: Boolean(supabase),
  });
});

const clean = (v, max = 200) => String(v ?? '').trim().slice(0, max);

// ---------- Create order + Bachs checkout ----------
app.post('/api/checkout', async (req, res) => {
  try {
    const b = req.body || {};
    const customer = {
      name: clean(b.name, 80),
      email: clean(b.email, 120).toLowerCase(),
      phone: clean(b.phone, 30),
      address: clean(b.address, 250),
      notes: clean(b.notes, 400),
    };
    const pickupDate = clean(b.pickupDate, 10);
    const pickupSlot = clean(b.pickupSlot, 20);
    const wantsExpress = Boolean(b.express);

    const errors = {};
    if (customer.name.length < 2) errors.name = 'Enter your full name.';
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) errors.email = 'Enter a valid email address.';
    if (customer.phone.replace(/\D/g, '').length < 7) errors.phone = 'Enter a phone number we can call.';
    if (customer.address.length < 6) errors.address = 'Enter the pickup address.';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(pickupDate) || pickupDate <= new Date().toISOString().slice(0, 10)) {
      errors.pickupDate = 'Choose a pickup date from tomorrow onward.';
    }
    if (!TIME_SLOTS.includes(pickupSlot)) errors.pickupSlot = 'Choose a pickup time.';

    const items = Array.isArray(b.items) ? b.items.map((i) => ({ id: i?.id, qty: Number(i?.qty) })) : [];
    const priced = priceOrder(items, wantsExpress);
    if (priced.subtotal < MIN_ORDER * 100) errors.items = `The minimum order is ${MIN_ORDER} ${CURRENCY}.`;

    if (Object.keys(errors).length) {
      return res.status(400).json({ error: 'Please fix the highlighted fields.', fields: errors });
    }

    const reference = `SB-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

    const session = await requireBachs().checkoutSessions.create(
      {
        pricing: { currency: CURRENCY, amount: toDecimal(priced.total) },
        customer: { email: customer.email, name: customer.name },
        payment_method_types: PAYMENT_METHODS,
        reference,
        success_url: `${SITE_URL}/`, // Bachs appends ?checkout_id=...
        cancel_url: `${SITE_URL}/?payment=cancelled`,
        expires_in_minutes: 60,
        metadata: {
          phone: customer.phone,
          pickup_date: pickupDate,
          pickup_slot: pickupSlot,
          express: String(wantsExpress),
        },
      },
      { idempotencyKey: `checkout-${reference}` },
    );

    await saveOrder({
      reference,
      checkout_id: session.checkout_id,
      status: 'pending',
      created_at: new Date().toISOString(),
      currency: CURRENCY,
      amount_minor: priced.total,
      pricing: priced,
      express: wantsExpress,
      pickup_date: pickupDate,
      pickup_slot: pickupSlot,
      customer,
    });

    res.json({ reference, checkoutUrl: session.checkout_url });
  } catch (err) {
    console.error('checkout error:', err.message);
    if (err instanceof BachsApiError) {
      console.error('bachs error:', err.statusCode, err.errorCode, JSON.stringify(err.fieldErrors || []));
    }
    res.status(502).json({
      error: 'We could not start the payment. Please try again in a moment.',
      debug: process.env.NODE_ENV !== 'production' ? err.message : undefined,
    });
  }
});

// ---------- Confirm a payment when the customer returns from Bachs ----------
app.get('/api/verify', async (req, res) => {
  try {
    const checkoutId = clean(req.query.checkout_id, 80);
    let order = checkoutId ? await loadOrderByCheckoutId(checkoutId) : null;
    if (!order) return res.status(404).json({ error: 'Order not found.' });

    // The webhook normally marks the order paid first. If it has not arrived yet, ask Bachs directly.
    if (order.status !== 'paid') {
      const session = await requireBachs().checkoutSessions.get(checkoutId);
      const completed =
        session.status === 'completed' &&
        (session.payment_status === undefined || session.payment_status === 'paid');
      if (completed) {
        order = await markPaid(order, {
          amountMinor: session.amount !== undefined ? toMinor(session.amount) : order.amount_minor,
          currency: session.currency ?? order.currency,
        });
      }
    }

    res.json({
      status: order.status,
      reference: order.reference,
      total: order.amount_minor,
      currency: order.currency,
      name: order.customer?.name || '',
      date: order.pickup_date,
      slot: order.pickup_slot,
    });
  } catch (err) {
    console.error('verify error:', err.message);
    res.status(502).json({ error: 'We could not confirm the payment yet.' });
  }
});

// ---------- Simple order list for you (protected by ADMIN_KEY) ----------
app.get('/api/admin/orders', async (req, res) => {
  const key = process.env.ADMIN_KEY;
  if (!key || req.headers['x-admin-key'] !== key) return res.sendStatus(401);
  try {
    res.json(await listOrders());
  } catch (err) {
    console.error('admin error:', err.message);
    res.status(500).json({ error: 'Could not load orders.' });
  }
});

// ---------- Serve the built site in production (own server only, not serverless) ----------
if (process.env.NODE_ENV === 'production' && !SERVERLESS) {
  const here = path.dirname(new URL(import.meta.url).pathname);
  const dist = path.join(here, '..', 'dist');
  app.use(express.static(dist));
  app.get('*', (_req, res) => res.sendFile(path.join(dist, 'index.html')));
}

export default app;

if (!SERVERLESS) {
  app.listen(PORT, () => console.log(`Soapbox server running on http://localhost:${PORT}`));
}