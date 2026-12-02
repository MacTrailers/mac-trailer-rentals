# MAC Trailer Rental — Stripe payment + deposit hold system

Built for MAC's actual flow: **request → Joe approves quote → customer pays rental → deposit HOLD at pickup → release/capture at return.**
Rental rates stay quote-only, and the boat trailer still requires fit approval before anyone can pay.

## The deposit: a hold, not a charge

| Trailer | Deposit |
|---|---|
| 6 x 12 dump (2-ft sides) | $500 hold |
| 12-ft enclosed | $250 hold |
| Aluminum boat trailer | $500 hold |

- The hold is created in Stripe with `capture_method: manual` (see `server.js`, step 2).
- **Release it** (trailer back clean/on time): cancel the hold in Admin. No money ever moved, no Stripe fee, no refund to wait for. The pending hold drops off the customer's card per their bank, typically 1–5 business days.
- **Keep part of it** (documented damage / late / cleaning / missing gear): capture just that amount in Admin. Stripe automatically releases the rest. You pay Stripe's fee only on the amount captured.
- **Never** charge the deposit and refund it as your normal process — Stripe does not return its processing fee on refunds (2.9% + 30¢ = $14.80 lost on a $500 deposit).

## Timing rule — read this

Standard online card holds last **about 7 days**. Place the deposit hold **at pickup (or the day before)**, not when the customer books weeks ahead, or it will expire before the trailer returns.

For weekly/longer rentals, in order of preference:
1. Ask Stripe Support for **extended authorization** for a rental business (up to 10 days for equipment/boat rental categories on Visa, up to 30 days for vehicle rental / Mastercard — card and category dependent) and set `REQUEST_EXTENDED_AUTHORIZATION=true`. Always check the real expiry shown on the booking (`capture_before`) — never assume.
2. Re-authorize a new hold before the old one expires, using the card saved at checkout (the renter must consent to this in the signed rental agreement).
3. Only as a fallback, charge the deposit and refund it, knowing the fee cost above.

## Go live — 20 minutes

### 1. Create your Stripe account
- Sign up at stripe.com under MAC Trailer Rental, complete business verification, and connect your bank account for payouts.
- In Settings, make sure your business category / MCC reflects trailer/equipment rental — this affects extended-hold eligibility.
- Optional but recommended: email/chat Stripe Support: *"I'm a trailer rental business. I need extended authorization holds for security deposits — can you enable it / advise on IC+ pricing for my account?"*

### 2. Get your TEST keys first
Stripe Dashboard → Developers → API keys → copy the **test** Secret key (`sk_test_...`).

### 3. Run it
```bash
cd mac-trailers-rentals
cp .env.example .env     # paste your test key, invent an ADMIN_KEY, set BASE_URL
npm install
npm start                # http://localhost:3000
```
- Homepage: `/` — request form
- Admin: `/admin.html` — enter ADMIN_KEY, create a booking from an approved quote, copy the payment link
- Customer link: `/pay.html?id=...` — Step 1 pay rental, Step 2 authorize deposit hold
- Test cards in Stripe test mode: `4242 4242 4242 4242`, any future date / CVC.
- Back in Admin, test both endings: **Release full deposit** and **Capture that amount only**.

Without any keys the site runs in **DEMO mode** — the whole flow is simulated so you can preview it. A banner says so, and nothing is charged.

### 4. Add the webhook (before going live)
Stripe Dashboard → Developers → Webhooks → Add endpoint:
- URL: `https://YOUR-DOMAIN/webhook`
- Events: `checkout.session.completed`, `payment_intent.canceled`
- Copy its Signing secret (`whsec_...`) into `.env` as `STRIPE_WEBHOOK_SECRET`.

This is what marks a booking paid/held even if the customer closes the browser right after paying.

### 5. Deploy + swap to live keys
Host it anywhere that runs Node (Render, Railway, Fly.io, a VPS):
- Set the same environment variables in the host's settings (don't upload `.env`).
- Set `BASE_URL` to the real https domain.
- Persistent bookings: on Render, attach a 1 GB disk mounted at `/opt/render/project/src/data` (no extra setting needed). On Railway, attach a volume mounted at `/data` and set `DATA_FILE=/data/bookings.json`. Without this, bookings are lost on redeploy/restart. See `~/workspace/mac-hosting-comparison.md` for the verified costs ($7.25/mo Render all-in, $5/mo Railway).
- Replace the test key with the **live** Secret key (`sk_live_...`), create a live webhook as above, and do one real $1-style test booking of your own before sending a link to a customer (use a real low-value quote, then release the hold).

## What this does NOT do yet (on purpose)
- No instant public checkout with fixed rental prices — MAC's rates are quote-only and boat fit must be approved first.
- Bookings are stored in `data/bookings.json` (right-sized for 3 trailers). Back that file up; move to a real database if the fleet grows.
- The signed rental agreement itself: the agreement must state the deposit amount, what can be captured, re-authorization consent, and release timing *before* the customer authorizes the hold. Have your agreement say that explicitly.

## Files
- `server.js` — all payment logic, heavily commented at the deposit-hold step
- `public/index.html` — homepage / request form
- `public/pay.html` — customer 2-step checkout page
- `public/admin.html` — Joe's booking + deposit release/capture page
- `.env.example` — every setting explained
