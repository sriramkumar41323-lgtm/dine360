-- =========================================================================
-- DINE360 - FIX OWNER LINK AFTER LOGOUT (2026-12-25)
-- Problem: step6 RLS is owner-only (owner_id = auth.uid()). ID/phone login
-- creates no Supabase Auth session, and old rows may have owner_id NULL /
-- owner_email empty, so cloud writes fail even after owner-email login.
--
-- HOW TO RUN (Supabase Dashboard -> SQL Editor):
--   1. First run ONLY the read-only checks in section 0 (uncomment them).
--   2. Then run this whole file once. It is safe / idempotent (re-runnable).
--      It does NOT delete any restaurant, menu, bill or order data.
--   3. If owner_email is empty/wrong for your restaurant, run the commented
--      backfill in section 3 after replacing <OWNER_EMAIL>.
--   4. In Dine360: Logout device -> login with OWNER EMAIL + password.
--      The app will call claim_restaurant_by_email() to set owner_id.
-- =========================================================================

-- -------------------------------------------------------------------------
-- 0. READ-ONLY CHECKS (commented - uncomment and run these first)
-- -------------------------------------------------------------------------
-- SELECT restaurant_id, name, phone, owner_id, owner_email, is_active
-- FROM public.restaurants
-- WHERE restaurant_id = 'D360-AND-6061';
--
-- -- Does an Auth user exist for the owner email you will login with?
-- SELECT id, email, email_confirmed_at, created_at
-- FROM auth.users
-- WHERE lower(email) = lower('<OWNER_EMAIL>');
--
-- -- Current policies on restaurants (expect owner-only from step6):
-- SELECT policyname, cmd, roles, qual, with_check
-- FROM pg_policies
-- WHERE schemaname = 'public' AND tablename = 'restaurants'
-- ORDER BY policyname;
--
-- -- How many cloud menu items exist for this restaurant?
-- SELECT count(*) AS inventory_items
-- FROM public.inventory
-- WHERE restaurant_id = 'D360-AND-6061';

-- -------------------------------------------------------------------------
-- 1. Ensure owner columns exist (no-op if step6 already ran)
-- -------------------------------------------------------------------------
ALTER TABLE public.restaurants ADD COLUMN IF NOT EXISTS owner_id UUID REFERENCES auth.users(id);
ALTER TABLE public.restaurants ADD COLUMN IF NOT EXISTS owner_email TEXT;
CREATE INDEX IF NOT EXISTS idx_restaurants_owner_id ON public.restaurants(owner_id);
CREATE INDEX IF NOT EXISTS idx_restaurants_owner_email_lower
    ON public.restaurants (lower(owner_email));

-- -------------------------------------------------------------------------
-- 2a. Authenticated read: own row OR owner_email matches the JWT email.
--     This only widens SELECT for the matching owner email, so the app can
--     find its row before claiming. Writes still need owner_id = auth.uid()
--     (step6 "restaurants_owner_all"), which the claim RPC below sets.
--     Anon/public website read policy from step6 is left untouched.
-- -------------------------------------------------------------------------
DROP POLICY IF EXISTS "restaurants_authenticated_read_own_or_email" ON public.restaurants;
CREATE POLICY "restaurants_authenticated_read_own_or_email"
    ON public.restaurants
    FOR SELECT
    TO authenticated
    USING (
        owner_id = auth.uid()
        OR (
            owner_email IS NOT NULL
            AND length(trim(owner_email)) > 0
            AND lower(trim(owner_email)) = lower(coalesce(auth.jwt() ->> 'email', ''))
        )
    );

-- -------------------------------------------------------------------------
-- 2b. Claim RPC: logged-in owner claims rows whose owner_email matches
--     their Auth email, only when owner_id is NULL or already theirs.
--     A row already owned by a DIFFERENT user is never taken over.
--     Optional p_restaurant_id restricts the claim to one restaurant.
--     Returns the claimed row(s); empty result = no matching owner_email.
-- -------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.claim_restaurant_by_email(p_restaurant_id TEXT DEFAULT NULL)
RETURNS SETOF public.restaurants
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_uid   UUID := auth.uid();
    v_email TEXT := lower(trim(coalesce(auth.jwt() ->> 'email', '')));
BEGIN
    IF v_uid IS NULL OR v_email = '' THEN
        RAISE EXCEPTION 'Owner email login required to claim a restaurant';
    END IF;

    RETURN QUERY
    UPDATE public.restaurants r
       SET owner_id = v_uid
     WHERE r.owner_email IS NOT NULL
       AND lower(trim(r.owner_email)) = v_email
       AND (r.owner_id IS NULL OR r.owner_id = v_uid)
       AND (p_restaurant_id IS NULL OR r.restaurant_id = p_restaurant_id)
    RETURNING r.*;
END;
$$;

REVOKE ALL ON FUNCTION public.claim_restaurant_by_email(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.claim_restaurant_by_email(TEXT) FROM anon;
GRANT EXECUTE ON FUNCTION public.claim_restaurant_by_email(TEXT) TO authenticated;

-- -------------------------------------------------------------------------
-- 3. BACKFILL TEMPLATE (commented - only if section 0 shows owner_email
--    empty or wrong). Replace <OWNER_EMAIL> with the exact email the owner
--    will login with in Dine360, uncomment, run, and check "1 row updated".
--    Do NOT run with the placeholder still in it.
-- -------------------------------------------------------------------------
-- UPDATE public.restaurants
--    SET owner_email = '<OWNER_EMAIL>'
--  WHERE restaurant_id = 'D360-AND-6061'
--    AND (owner_email IS NULL OR lower(trim(owner_email)) <> lower('<OWNER_EMAIL>'));
--
-- -- Optional direct owner_id backfill (only if claim login still fails and
-- -- section 0 shows exactly one auth.users row for that email):
-- UPDATE public.restaurants r
--    SET owner_id = u.id,
--        owner_email = '<OWNER_EMAIL>'
--   FROM auth.users u
--  WHERE r.restaurant_id = 'D360-AND-6061'
--    AND lower(u.email) = lower('<OWNER_EMAIL>')
--    AND (r.owner_id IS NULL OR r.owner_id = u.id);

-- -------------------------------------------------------------------------
-- 4. VERIFY AFTER OWNER-EMAIL LOGIN IN THE APP (commented, read-only)
-- -------------------------------------------------------------------------
-- SELECT restaurant_id, name, owner_id, owner_email
-- FROM public.restaurants
-- WHERE restaurant_id = 'D360-AND-6061';
-- -- Expected: owner_id is NOT NULL and owner_email = your login email.
