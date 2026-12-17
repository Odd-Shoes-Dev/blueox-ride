-- Step 23 — Bot drivers (OFF by default)
-- Run this in Supabase Dashboard -> SQL Editor (after 22_archive_history.sql)
--
-- Adds the tables and the switch behind a scheduled Edge Function
-- (supabase/functions/run-bot-drivers) that lets a handful of bot accounts create a ride,
-- "drive" it (broadcasting a moving position like a real driver's phone would), mark it
-- completed, and repeat — so the app shows live-looking activity on the map and in search
-- while there are only a few real users. A bot ride is always inserted with
-- available_seats = 0, so it shows up everywhere a real ride does but can never actually be
-- booked (enforced twice: the UI's own seats-left gate, and request_booking()'s seat check
-- from migration 10). The bot signs in as a real account and goes through the same rides
-- table and RLS a human driver does — nothing here bypasses either.
--
-- This migration only adds the schema and leaves it OFF. See docs/bot-drivers.md for the
-- full "do by hand" setup list (seeding routes, creating bot accounts, deploying the
-- function, setting up the cron trigger) before turning it on.
--
-- To turn it on later:
--   UPDATE public.app_settings SET value = 'true'::jsonb WHERE key = 'bot_drivers_enabled';
-- To turn it off again:
--   UPDATE public.app_settings SET value = 'false'::jsonb WHERE key = 'bot_drivers_enabled';

-- =====================
-- 1. THE SWITCH
-- =====================

INSERT INTO public.app_settings (key, value)
VALUES ('bot_drivers_enabled', 'false'::jsonb)
ON CONFLICT (key) DO NOTHING;

CREATE OR REPLACE FUNCTION public.bot_drivers_enabled()
RETURNS BOOLEAN AS $$
  SELECT COALESCE(
    (SELECT value = 'true'::jsonb FROM public.app_settings WHERE key = 'bot_drivers_enabled'),
    false
  );
$$ LANGUAGE sql STABLE;

-- =====================
-- 2. MARK WHICH ACCOUNTS ARE BOTS
-- =====================
-- Not read by any booking/visibility rule — a bot ride is indistinguishable from a real
-- fully-booked one on purpose. This is for your own audit/cleanup queries (find every
-- bot-owned row), for keeping bots out of real growth analytics later, and as the hook a
-- future booking-bot would use to only ever book another bot's ride, never a real user's.

ALTER TABLE public.users ADD COLUMN IF NOT EXISTS is_bot BOOLEAN NOT NULL DEFAULT false;
CREATE INDEX IF NOT EXISTS idx_users_is_bot ON public.users(is_bot) WHERE is_bot = true;

-- =====================
-- 3. ROUTES A BOT CAN DRIVE
-- =====================
-- A small, admin-curated pool the Edge Function picks from at random. Seed rows by hand
-- (see docs/bot-drivers.md) — kept out of this migration so you can add/retire routes
-- without a new migration each time.

CREATE TABLE IF NOT EXISTS public.bot_routes (
  id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
  origin_name TEXT NOT NULL,
  origin_lat DECIMAL(10, 8) NOT NULL,
  origin_lng DECIMAL(11, 8) NOT NULL,
  destination_name TEXT NOT NULL,
  destination_lat DECIMAL(10, 8) NOT NULL,
  destination_lng DECIMAL(11, 8) NOT NULL,
  typical_price INTEGER NOT NULL CHECK (typical_price > 0),
  typical_seats INTEGER NOT NULL CHECK (typical_seats > 0 AND typical_seats <= 8),
  car_brand TEXT,
  car_model TEXT,
  car_year INTEGER,
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.bot_routes ENABLE ROW LEVEL SECURITY;
-- No policies: only the Edge Function's service-role key can read/write this, same as
-- app_settings has no insert/update policy — changed by hand or by a trusted server key only.

-- =====================
-- 4. WHERE EACH BOT IS IN ITS CYCLE
-- =====================
-- One row per bot. The Edge Function is woken up fresh by cron every tick — it has no
-- memory of what happened last time — so this table is that memory: which ride it's on,
-- the route it cached from OSRM so it doesn't refetch every tick, and when it's next due
-- for any action (lets the function skip a bot that's mid-cooldown without touching it).

CREATE TYPE bot_driver_phase AS ENUM ('idle', 'driving', 'finishing');

CREATE TABLE IF NOT EXISTS public.bot_driver_state (
  driver_id UUID PRIMARY KEY REFERENCES public.users(id) ON DELETE CASCADE,
  phase bot_driver_phase NOT NULL DEFAULT 'idle',
  ride_id UUID REFERENCES public.rides(id) ON DELETE SET NULL,
  route_polyline JSONB,
  departure_time TIMESTAMPTZ,
  duration_min INTEGER,
  next_action_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE public.bot_driver_state ENABLE ROW LEVEL SECURITY;
-- No policies: service-role (the Edge Function) only, same reasoning as bot_routes above.
