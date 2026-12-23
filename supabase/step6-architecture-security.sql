-- =========================================================================
-- DINE360 POS - STEP 6: ARCHITECTURE, OWNER AUTH, RLS & SERVER-SIDE PRICING
-- Run this script once in Supabase Dashboard -> SQL Editor before onboarding
-- live restaurants. Safe & idempotent (re-runnable).
-- =========================================================================

-- 1. Metadata & Audit Columns (restaurant_id + created_by + created_at)
ALTER TABLE public.restaurants ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES auth.users(id);
ALTER TABLE public.restaurants ADD COLUMN IF NOT EXISTS owner_email TEXT;
CREATE INDEX IF NOT EXISTS idx_restaurants_owner_id ON public.restaurants(owner_id);

ALTER TABLE public.inventory ADD COLUMN IF NOT EXISTS created_by TEXT;
ALTER TABLE public.sales_tickets ADD COLUMN IF NOT EXISTS created_by TEXT;
ALTER TABLE public.sales_ticket_items ADD COLUMN IF NOT EXISTS created_by TEXT;
ALTER TABLE public.subscriptions_payments ADD COLUMN IF NOT EXISTS created_by TEXT;

ALTER TABLE public.restaurant_orders ADD COLUMN IF NOT EXISTS pickup_code VARCHAR(16);
ALTER TABLE public.restaurant_orders ADD COLUMN IF NOT EXISTS pickup_eta VARCHAR(64);
ALTER TABLE public.restaurant_orders ADD COLUMN IF NOT EXISTS otp_verified BOOLEAN DEFAULT FALSE;
ALTER TABLE public.restaurant_orders ADD COLUMN IF NOT EXISTS server_verified BOOLEAN DEFAULT FALSE;

-- Expand order status constraint for Takeaway lifecycle:
-- Placed -> Accepted -> Preparing -> Ready -> Picked up (plus legacy Pending/KOT_Printed/Completed/Cancelled)
DO $$
DECLARE
    c_name TEXT;
BEGIN
    SELECT conname INTO c_name
    FROM pg_constraint
    WHERE conrelid = 'public.restaurant_orders'::regclass
      AND contype = 'c'
      AND pg_get_constraintdef(oid) ILIKE '%status%';

    IF c_name IS NOT NULL THEN
        EXECUTE format('ALTER TABLE public.restaurant_orders DROP CONSTRAINT %I', c_name);
    END IF;
END $$;

ALTER TABLE public.restaurant_orders DROP CONSTRAINT IF EXISTS chk_restaurant_orders_status;

ALTER TABLE public.restaurant_orders
ADD CONSTRAINT chk_restaurant_orders_status
CHECK (status IN (
    'Pending', 'Placed', 'Accepted', 'Confirmed',
    'Preparing', 'Ready', 'KOT_Printed', 'Picked up',
    'Completed', 'Cancelled'
));

-- 2. Owner-Scoped RLS Helper (Authenticated Owner -> auth.uid())
CREATE OR REPLACE FUNCTION public.is_restaurant_owner(target_res_id VARCHAR)
RETURNS BOOLEAN
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT EXISTS (
        SELECT 1
        FROM public.restaurants r
        WHERE r.restaurant_id = target_res_id
          AND r.owner_id = auth.uid()
    );
$$;

REVOKE ALL ON FUNCTION public.is_restaurant_owner(VARCHAR) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.is_restaurant_owner(VARCHAR) TO authenticated, anon;

-- 3. Drop Interim/Permissive & Existing Step 6 Policies (100% Idempotent)
DROP POLICY IF EXISTS "Allow terminal access for restaurant_tables" ON public.restaurant_tables;
DROP POLICY IF EXISTS "Allow terminal access for restaurants" ON public.restaurants;
DROP POLICY IF EXISTS "Allow terminal access for subscriptions" ON public.subscriptions_payments;
DROP POLICY IF EXISTS "Allow terminal access for inventory" ON public.inventory;
DROP POLICY IF EXISTS "Allow terminal access for tickets" ON public.sales_tickets;
DROP POLICY IF EXISTS "Allow terminal access for ticket_items" ON public.sales_ticket_items;
DROP POLICY IF EXISTS "Allow public order creation and terminal access" ON public.restaurant_orders;
DROP POLICY IF EXISTS "Allow public bookings and terminal access" ON public.table_reservations;

DROP POLICY IF EXISTS "restaurants_select" ON public.restaurants;
DROP POLICY IF EXISTS "restaurants_insert" ON public.restaurants;
DROP POLICY IF EXISTS "restaurants_update" ON public.restaurants;
DROP POLICY IF EXISTS "restaurants_owner_all" ON public.restaurants;
DROP POLICY IF EXISTS "restaurants_public_read_profile" ON public.restaurants;

DROP POLICY IF EXISTS "subscriptions_select" ON public.subscriptions_payments;
DROP POLICY IF EXISTS "subscriptions_insert" ON public.subscriptions_payments;
DROP POLICY IF EXISTS "subscriptions_update" ON public.subscriptions_payments;
DROP POLICY IF EXISTS "subscriptions_owner_select" ON public.subscriptions_payments;
DROP POLICY IF EXISTS "subscriptions_owner_insert" ON public.subscriptions_payments;

DROP POLICY IF EXISTS "inventory_select" ON public.inventory;
DROP POLICY IF EXISTS "inventory_insert" ON public.inventory;
DROP POLICY IF EXISTS "inventory_update" ON public.inventory;
DROP POLICY IF EXISTS "inventory_delete" ON public.inventory;
DROP POLICY IF EXISTS "inventory_owner_all" ON public.inventory;
DROP POLICY IF EXISTS "inventory_public_read_active" ON public.inventory;

DROP POLICY IF EXISTS "tickets_select" ON public.sales_tickets;
DROP POLICY IF EXISTS "tickets_insert" ON public.sales_tickets;
DROP POLICY IF EXISTS "tickets_update" ON public.sales_tickets;
DROP POLICY IF EXISTS "tickets_owner_all" ON public.sales_tickets;

DROP POLICY IF EXISTS "ticket_items_select" ON public.sales_ticket_items;
DROP POLICY IF EXISTS "ticket_items_insert" ON public.sales_ticket_items;
DROP POLICY IF EXISTS "ticket_items_delete" ON public.sales_ticket_items;
DROP POLICY IF EXISTS "ticket_items_owner_all" ON public.sales_ticket_items;

DROP POLICY IF EXISTS "tables_select" ON public.restaurant_tables;
DROP POLICY IF EXISTS "tables_insert" ON public.restaurant_tables;
DROP POLICY IF EXISTS "tables_update" ON public.restaurant_tables;
DROP POLICY IF EXISTS "tables_delete" ON public.restaurant_tables;
DROP POLICY IF EXISTS "tables_owner_all" ON public.restaurant_tables;
DROP POLICY IF EXISTS "tables_public_read" ON public.restaurant_tables;

DROP POLICY IF EXISTS "orders_select" ON public.restaurant_orders;
DROP POLICY IF EXISTS "orders_insert" ON public.restaurant_orders;
DROP POLICY IF EXISTS "orders_update" ON public.restaurant_orders;
DROP POLICY IF EXISTS "orders_owner_all" ON public.restaurant_orders;
DROP POLICY IF EXISTS "orders_customer_insert" ON public.restaurant_orders;
DROP POLICY IF EXISTS "orders_customer_select" ON public.restaurant_orders;

DROP POLICY IF EXISTS "reservations_select" ON public.table_reservations;
DROP POLICY IF EXISTS "reservations_insert" ON public.table_reservations;
DROP POLICY IF EXISTS "reservations_update" ON public.table_reservations;
DROP POLICY IF EXISTS "reservations_delete" ON public.table_reservations;
DROP POLICY IF EXISTS "reservations_owner_all" ON public.table_reservations;
DROP POLICY IF EXISTS "reservations_customer_insert" ON public.table_reservations;
DROP POLICY IF EXISTS "reservations_public_select" ON public.table_reservations;

-- RESTAURANTS: Owners manage only their own row; anon can read basic store profile (for QR/website)
CREATE POLICY "restaurants_owner_all" ON public.restaurants
    FOR ALL TO authenticated
    USING (owner_id = auth.uid())
    WITH CHECK (owner_id = auth.uid());

CREATE POLICY "restaurants_public_read_profile" ON public.restaurants
    FOR SELECT TO anon
    USING (is_active = true);

-- SUBSCRIPTIONS: Strictly owner-scoped
CREATE POLICY "subscriptions_owner_select" ON public.subscriptions_payments
    FOR SELECT TO authenticated
    USING (public.is_restaurant_owner(restaurant_id));

CREATE POLICY "subscriptions_owner_insert" ON public.subscriptions_payments
    FOR INSERT TO authenticated
    WITH CHECK (public.is_restaurant_owner(restaurant_id));

-- INVENTORY: Owners manage only their restaurant's menu; anon website sees active items only
CREATE POLICY "inventory_owner_all" ON public.inventory
    FOR ALL TO authenticated
    USING (public.is_restaurant_owner(restaurant_id))
    WITH CHECK (public.is_restaurant_owner(restaurant_id));

CREATE POLICY "inventory_public_read_active" ON public.inventory
    FOR SELECT TO anon
    USING (is_active = true);

-- SALES TICKETS & ITEMS: Strictly owner-scoped (zero public/anon access)
CREATE POLICY "tickets_owner_all" ON public.sales_tickets
    FOR ALL TO authenticated
    USING (public.is_restaurant_owner(restaurant_id))
    WITH CHECK (public.is_restaurant_owner(restaurant_id));

CREATE POLICY "ticket_items_owner_all" ON public.sales_ticket_items
    FOR ALL TO authenticated
    USING (public.is_restaurant_owner(restaurant_id))
    WITH CHECK (public.is_restaurant_owner(restaurant_id));

-- RESTAURANT TABLES: Owners manage; anon QR page reads active tables
CREATE POLICY "tables_owner_all" ON public.restaurant_tables
    FOR ALL TO authenticated
    USING (public.is_restaurant_owner(restaurant_id))
    WITH CHECK (public.is_restaurant_owner(restaurant_id));

CREATE POLICY "tables_public_read" ON public.restaurant_tables
    FOR SELECT TO anon
    USING (is_active = true);

-- RESTAURANT ORDERS: Owners read/update; customers read active orders on their table/website & insert
CREATE POLICY "orders_owner_all" ON public.restaurant_orders
    FOR ALL TO authenticated
    USING (public.is_restaurant_owner(restaurant_id))
    WITH CHECK (public.is_restaurant_owner(restaurant_id));

CREATE POLICY "orders_customer_select" ON public.restaurant_orders
    FOR SELECT TO anon
    USING (status IN ('Pending', 'Placed', 'Accepted', 'Confirmed', 'Preparing', 'Ready', 'KOT_Printed'));

CREATE POLICY "orders_customer_insert" ON public.restaurant_orders
    FOR INSERT TO anon
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM public.restaurants r
            WHERE r.restaurant_id = restaurant_orders.restaurant_id AND r.is_active = true
        )
    );

-- TABLE RESERVATIONS: Owners read/update/delete; website checks active bookings & inserts
CREATE POLICY "reservations_owner_all" ON public.table_reservations
    FOR ALL TO authenticated
    USING (public.is_restaurant_owner(restaurant_id))
    WITH CHECK (public.is_restaurant_owner(restaurant_id));

CREATE POLICY "reservations_public_select" ON public.table_reservations
    FOR SELECT TO anon
    USING (true);

CREATE POLICY "reservations_customer_insert" ON public.table_reservations
    FOR INSERT TO anon
    WITH CHECK (true);

-- 4. Server-Side Customer Order Verification & Pricing RPC
-- Customer phone sends ONLY { item_id, qty }; server looks up inventory.price
-- & inventory.is_active, rejects disabled items, calculates total + 5% GST,
-- and generates a Takeaway Pickup Token (TK-XXXX).
CREATE OR REPLACE FUNCTION public.place_customer_order(
    p_restaurant_id VARCHAR,
    p_order_type VARCHAR,
    p_table_id VARCHAR,
    p_table_name VARCHAR,
    p_customer_name VARCHAR,
    p_customer_phone VARCHAR,
    p_pickup_eta VARCHAR,
    p_items JSONB
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_is_open BOOLEAN;
    v_clean_items JSONB := '[]'::jsonb;
    v_subtotal NUMERIC(10,2) := 0;
    v_tax NUMERIC(10,2) := 0;
    v_total NUMERIC(10,2) := 0;
    v_pickup_code VARCHAR(16) := NULL;
    v_order_id UUID;
    v_entry JSONB;
    v_inv RECORD;
    v_qty INTEGER;
BEGIN
    SELECT is_active INTO v_is_open
    FROM public.restaurants
    WHERE restaurant_id = p_restaurant_id;

    IF v_is_open IS NULL OR v_is_open = FALSE THEN
        RAISE EXCEPTION 'Restaurant is currently closed or unavailable.';
    END IF;

    IF p_items IS NULL OR jsonb_array_length(p_items) = 0 THEN
        RAISE EXCEPTION 'Order must contain at least one item.';
    END IF;

    FOR v_entry IN SELECT * FROM jsonb_array_elements(p_items)
    LOOP
        v_qty := GREATEST(1, COALESCE((v_entry->>'qty')::INTEGER, (v_entry->>'quantity')::INTEGER, 1));

        SELECT item_id, name, price, category, is_active
        INTO v_inv
        FROM public.inventory
        WHERE restaurant_id = p_restaurant_id
          AND item_id = (v_entry->>'item_id')::INTEGER
          AND is_active = TRUE
        LIMIT 1;

        IF NOT FOUND THEN
            RAISE EXCEPTION 'Requested item (%) is unavailable or turned off.', COALESCE(v_entry->>'name', v_entry->>'item_id');
        END IF;

        v_subtotal := v_subtotal + (v_inv.price * v_qty);
        v_clean_items := v_clean_items || jsonb_build_object(
            'item_id', v_inv.item_id,
            'name', v_inv.name,
            'category', v_inv.category,
            'price', v_inv.price,
            'qty', v_qty
        );
    END LOOP;

    v_tax := ROUND(v_subtotal * 0.05, 2);
    v_total := ROUND(v_subtotal + v_tax, 2);

    IF LOWER(COALESCE(p_order_type, '')) IN ('takeaway', 'website', 'delivery') THEN
        v_pickup_code := 'TK-' || LPAD((FLOOR(1000 + RANDOM() * 9000))::TEXT, 4, '0');
    END IF;

    INSERT INTO public.restaurant_orders (
        restaurant_id, table_id, table_name, order_type, items,
        total_amount, status, customer_name, customer_phone,
        pickup_code, pickup_eta, server_verified
    ) VALUES (
        p_restaurant_id,
        p_table_id,
        p_table_name,
        COALESCE(NULLIF(p_order_type, ''), 'Dine-In'),
        v_clean_items,
        v_total,
        'Placed',
        p_customer_name,
        p_customer_phone,
        v_pickup_code,
        p_pickup_eta,
        TRUE
    )
    RETURNING id INTO v_order_id;

    RETURN jsonb_build_object(
        'order_id', v_order_id,
        'pickup_code', v_pickup_code,
        'status', 'Placed',
        'subtotal', v_subtotal,
        'tax', v_tax,
        'total_amount', v_total,
        'items', v_clean_items
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.place_customer_order(VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, VARCHAR, JSONB) TO anon, authenticated;

-- 5. Customer Order Live Status Tracker RPC (Placed -> Accepted -> Preparing -> Ready -> Picked up)
CREATE OR REPLACE FUNCTION public.get_customer_order_status(p_order_id UUID)
RETURNS TABLE (
    id UUID,
    status VARCHAR,
    pickup_code VARCHAR,
    total_amount NUMERIC,
    updated_at TIMESTAMPTZ
)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public
AS $$
    SELECT o.id, o.status, o.pickup_code, o.total_amount, o.updated_at
    FROM public.restaurant_orders o
    WHERE o.id = p_order_id;
$$;

GRANT EXECUTE ON FUNCTION public.get_customer_order_status(UUID) TO anon, authenticated;

-- 6. Server-Side Restaurant Registration RPC (works even when Email Confirmation leaves auth.session NULL)
CREATE OR REPLACE FUNCTION public.register_restaurant_cloud(
    p_restaurant_id VARCHAR,
    p_name VARCHAR,
    p_phone VARCHAR,
    p_owner_name VARCHAR,
    p_owner_email TEXT,
    p_owner_id UUID,
    p_branch VARCHAR,
    p_location TEXT,
    p_password_hash TEXT,
    p_hardware_id TEXT DEFAULT NULL
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_resolved_owner UUID;
BEGIN
    v_resolved_owner := COALESCE(p_owner_id, auth.uid());
    IF v_resolved_owner IS NULL AND p_owner_email IS NOT NULL AND LENGTH(TRIM(p_owner_email)) > 0 THEN
        SELECT id INTO v_resolved_owner
        FROM auth.users
        WHERE LOWER(email) = LOWER(TRIM(p_owner_email))
        LIMIT 1;
    END IF;

    INSERT INTO public.restaurants (
        restaurant_id, owner_id, owner_email, name, phone, owner_name,
        branch, location, password_hash, plan_status, plan_validity_days,
        trial_start_date, trial_end_date, plan_expiry_date, hardware_id, is_active
    ) VALUES (
        p_restaurant_id, v_resolved_owner, NULLIF(TRIM(p_owner_email), ''), p_name, p_phone, p_owner_name,
        COALESCE(NULLIF(p_branch, ''), 'Main Branch'), COALESCE(NULLIF(p_location, ''), 'India'),
        p_password_hash, 'trial', 7, NOW(), NOW() + INTERVAL '7 days', NOW() + INTERVAL '7 days',
        p_hardware_id, TRUE
    )
    ON CONFLICT (restaurant_id) DO UPDATE SET
        owner_id = COALESCE(EXCLUDED.owner_id, public.restaurants.owner_id),
        owner_email = COALESCE(EXCLUDED.owner_email, public.restaurants.owner_email),
        name = EXCLUDED.name,
        updated_at = NOW();

    RETURN jsonb_build_object(
        'success', TRUE,
        'restaurant_id', p_restaurant_id,
        'owner_id', v_resolved_owner
    );
END;
$$;

GRANT EXECUTE ON FUNCTION public.register_restaurant_cloud(VARCHAR, VARCHAR, VARCHAR, VARCHAR, TEXT, UUID, VARCHAR, TEXT, TEXT, TEXT) TO anon, authenticated;

