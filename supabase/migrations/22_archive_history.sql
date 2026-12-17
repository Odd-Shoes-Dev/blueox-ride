-- Step 22 — Let a user archive their own finished rides/bookings/requests
-- Run this in Supabase Dashboard -> SQL Editor (after 21_passenger_location_sharing.sql)
--
-- Nothing is deleted: rides/bookings/requests stay in the database forever (the other party's
-- own history, reviews and payment records all reference them). This just adds a per-row
-- "archived_at" the owner can set to hide a finished item from their own list, and clear to
-- bring it back — purely a personal view preference, not a data change anyone else sees.
--
-- No CHECK constraint restricting this to finished (completed/cancelled) rows: the app only
-- ever shows the Archive button on finished items, and archiving an active one by hand (e.g.
-- directly via the API) would only confuse the person doing it to their own list, nothing
-- unsafe or shared with anyone else.

ALTER TABLE public.rides ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE public.bookings ADD COLUMN IF NOT EXISTS archived_at timestamptz;
ALTER TABLE public.ride_requests ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- `rides` and `bookings` already allow their owner to UPDATE any status (01_schema.sql's
-- "Drivers can update own rides" / "Users can update own bookings" USING clauses key off the
-- owner id only, not status), so archiving a finished row already works there.
--
-- `ride_requests` is the exception: its UPDATE policy's USING clause requires status = 'open'
-- (07_ride_requests.sql), so a passenger could only ever update a request while it was still
-- open — exactly the one state that never needs archiving. The same shape of bug 20 fixed on
-- this table's WITH CHECK (a mutable status value baked into the policy), just on the USING
-- side this time. Drop that restriction so a passenger can archive/unarchive their own request
-- whatever its status; WITH CHECK (ownership only) already covers the other half correctly.
DROP POLICY IF EXISTS "Passengers can update own open requests" ON public.ride_requests;

CREATE POLICY "Passengers can update own requests"
  ON public.ride_requests FOR UPDATE
  USING (passenger_id = auth.uid())
  WITH CHECK (passenger_id = auth.uid());
