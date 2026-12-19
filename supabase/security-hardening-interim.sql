-- Dine360 INTERIM RLS hardening (step 1 of 2)
-- Run this once in Supabase Dashboard -> SQL Editor, then test the app.
--
-- What this does: replaces each "FOR ALL" policy with only the operations
-- the app actually uses, so anonymous users can no longer DELETE
-- restaurants, subscription payments, sales tickets, or QR orders.
--
-- What this does NOT do: the POS still uses the anonymous key with no
-- Supabase Auth login, so anyone with the anon key can still read/update
-- rows. That is only fixed by step 2 (Supabase Auth per restaurant +
-- owner-scoped policies). See supabase/SECURITY_PLAN.md.
-- Do not give Dine360 to a real restaurant until step 2 is done.

-- Drop the old full-access policies
DROP POLICY IF EXISTS "Allow terminal access for restaurant_tables" ON public.restaurant_tables;
DROP POLICY IF EXISTS "Allow terminal access for restaurants" ON public.restaurants;
DROP POLICY IF EXISTS "Allow terminal access for subscriptions" ON public.subscriptions_payments;
DROP POLICY IF EXISTS "Allow terminal access for inventory" ON public.inventory;
DROP POLICY IF EXISTS "Allow terminal access for tickets" ON public.sales_tickets;
DROP POLICY IF EXISTS "Allow terminal access for ticket_items" ON public.sales_ticket_items;
DROP POLICY IF EXISTS "Allow public order creation and terminal access" ON public.restaurant_orders;
DROP POLICY IF EXISTS "Allow public bookings and terminal access" ON public.table_reservations;

-- restaurants: register/login/update, never delete from the app
CREATE POLICY "restaurants_select" ON public.restaurants FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "restaurants_insert" ON public.restaurants FOR INSERT TO anon, authenticated WITH CHECK (true);
CREATE POLICY "restaurants_update" ON public.restaurants FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);

-- subscriptions_payments: insert/upsert/read, never delete
CREATE POLICY "subscriptions_select" ON public.subscriptions_payments FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "subscriptions_insert" ON public.subscriptions_payments FOR INSERT TO anon, authenticated WITH CHECK (true);
CREATE POLICY "subscriptions_update" ON public.subscriptions_payments FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);

-- inventory: POS manages items incl. delete; QR page reads
CREATE POLICY "inventory_select" ON public.inventory FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "inventory_insert" ON public.inventory FOR INSERT TO anon, authenticated WITH CHECK (true);
CREATE POLICY "inventory_update" ON public.inventory FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);
CREATE POLICY "inventory_delete" ON public.inventory FOR DELETE TO anon, authenticated USING (true);

-- sales_tickets: upsert/read, never delete
CREATE POLICY "tickets_select" ON public.sales_tickets FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "tickets_insert" ON public.sales_tickets FOR INSERT TO anon, authenticated WITH CHECK (true);
CREATE POLICY "tickets_update" ON public.sales_tickets FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);

-- sales_ticket_items: read/insert, delete only to rewrite a ticket's items
CREATE POLICY "ticket_items_select" ON public.sales_ticket_items FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "ticket_items_insert" ON public.sales_ticket_items FOR INSERT TO anon, authenticated WITH CHECK (true);
CREATE POLICY "ticket_items_delete" ON public.sales_ticket_items FOR DELETE TO anon, authenticated USING (true);

-- restaurant_tables: POS manages tables incl. delete; QR page reads
CREATE POLICY "tables_select" ON public.restaurant_tables FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "tables_insert" ON public.restaurant_tables FOR INSERT TO anon, authenticated WITH CHECK (true);
CREATE POLICY "tables_update" ON public.restaurant_tables FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);
CREATE POLICY "tables_delete" ON public.restaurant_tables FOR DELETE TO anon, authenticated USING (true);

-- restaurant_orders: customers insert, POS reads/updates, never delete
CREATE POLICY "orders_select" ON public.restaurant_orders FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "orders_insert" ON public.restaurant_orders FOR INSERT TO anon, authenticated WITH CHECK (true);
CREATE POLICY "orders_update" ON public.restaurant_orders FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);

-- table_reservations: customers book, dashboard reads/updates/deletes
CREATE POLICY "reservations_select" ON public.table_reservations FOR SELECT TO anon, authenticated USING (true);
CREATE POLICY "reservations_insert" ON public.table_reservations FOR INSERT TO anon, authenticated WITH CHECK (true);
CREATE POLICY "reservations_update" ON public.table_reservations FOR UPDATE TO anon, authenticated USING (true) WITH CHECK (true);
CREATE POLICY "reservations_delete" ON public.table_reservations FOR DELETE TO anon, authenticated USING (true);
