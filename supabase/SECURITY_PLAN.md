# Dine360 security plan

## Done in code (2026-12-19)
- PIN screen no longer shows default PINs.
- Hardcoded PINs removed from the web bundle; PIN login only in desktop app.
- PIN pad locks for 30 seconds after 5 wrong PINs.
- Card number / CVV / net-banking inputs removed from PaymentScreen.
- Hardcoded promo codes removed (they were readable in the public repo).
- `security-hardening-interim.sql`: least-privilege RLS operations (no anon DELETE on restaurants, payments, tickets, orders). Run once in Supabase SQL Editor, then test.

## Still required before a real restaurant uses Dine360

### 1. Supabase Auth per restaurant (the real RLS fix)
Today the POS uses only the anon key + restaurant_id, and restaurant
passwords are SHA-256 hashes in a table anon can read. Anyone with the
anon key (it ships in the app) can read/update every restaurant's data.
Fix: owner signs in with Supabase Auth (email/password); add
`owner_id uuid references auth.users` to restaurants; policies become
`restaurant_id in (select restaurant_id from restaurants where owner_id = auth.uid())`
for POS tables. QR customer access becomes insert-only for orders/
reservations and read-only for menu/tables of that one restaurant,
ideally through an Edge Function that validates the table token and
recomputes prices server-side (today the client sends total_amount).

### 2. First-run staff PIN setup
Default staff PINs are still seeded for new installs and there is no
change-PIN screen. Add first-run setup: owner creates manager PIN,
then adds cashier PINs; store salted hashes (bcrypt/scrypt), not plain
SHA-256. Existing installs keep working until PINs are changed.

### 3. Real payment gateway for subscriptions
PaymentScreen currently unlocks the license when "Complete Payment" is
clicked, without verifying any payment, and the UPI QR is a mock.
Integrate Razorpay (or similar): create order server-side, verify
webhook signature, only then extend plan_expiry_date. Promo codes must
be validated server-side too.

### 4. Repo hygiene
The GitHub repo is public and contains the Supabase anon key, default
PINs in git history, and promo codes in history. After steps 1-3,
rotate the anon key / PINs and consider making the repo private.
