# Bot drivers

Needs migration [`23_bot_drivers.sql`](../supabase/migrations/23_bot_drivers.sql) and the Edge Function
[`run-bot-drivers`](../supabase/functions/run-bot-drivers/index.ts), on a schedule.

**Off by default.** The migration only adds the schema — see [Setting it up](#setting-it-up-do-by-hand) for
everything that has to happen before a bot actually does anything.

## What it is and why

With only a few real users, the app can look empty — nothing on the map, nothing in search. Bot driver accounts
create a ride, "drive" it, and complete it, on a repeating loop, so real users see live-looking activity without
ever being able to book one.

The bots aren't a separate, fake code path bolted on: each one signs in as a real Supabase Auth account and goes
through the same `rides` table, the same RLS, and the same live-location channel a real driver's phone uses. A
bot run that breaks is a real bug in the real flow, not a cosmetic glitch — which is the point: this doubles as a
small, continuous smoke test of the create-ride → drive → complete path.

**Booking bots (fake passengers) are not part of this.** Only driver-side rides. A real booking bot would risk a
fake passenger showing up as someone a real driver expects to pick up, which is a different, harder problem — see
[future-ideas.md](future-ideas.md) if that gets picked up later. `users.is_bot` exists now as the hook it would
need (so a booking bot could be restricted to only ever book another bot's ride), without building it yet.

## The rule that makes this safe: always full, never bookable

A bot ride is inserted with **`status: 'active'`, `available_seats: 0`** — never `status: 'full'`. That distinction
matters: every real feed (home, search, the map) only shows `status = 'active'` rides, so a `'full'` ride would be
invisible everywhere, defeating the purpose. With `available_seats: 0` and `status: 'active'`, a bot ride shows up
exactly like a real one, and reads as a normal, legitimately sold-out ride — "0 of N seats left," booking
disabled — with no special-casing anywhere in the UI.

This is enforced twice, not just by convention:
- **UI**: the booking button is disabled whenever `available_seats <= 0` (`RideDetailsPage.tsx`).
- **Database**: `request_booking()` independently rejects a request once `available_seats < p_seats`
  (`10_booking_requests.sql`) — even if someone bypassed the UI, the database still refuses.

## How it works

A cron trigger calls `run-bot-drivers` every ~1-2 minutes. The function is otherwise stateless — it's woken up
fresh each time — so `bot_driver_state` (one row per bot) is its memory of where each bot is in its cycle:

1. **Gate**: the function's very first check is `app_settings.bot_drivers_enabled`. Off means it does nothing at
   all — doesn't touch bot credentials, OSRM, or any table.
2. **idle** — pick a random row from `bot_routes`, fetch the route from OSRM, insert a `rides` row (0 seats,
   departure a few minutes out), cache the route's polyline, move to `driving`.
3. **driving** — each tick, broadcast one interpolated position along the cached route on the same private
   channel (`ride-location-<ride id>`) and payload shape a real driver's browser uses. Once elapsed time passes
   the route's estimated duration, move to `finishing`.
4. **finishing** — mark the ride `completed` (and any bookings, though a bot ride has none) — the same two
   updates as a real driver's `markRideCompleted`. Reset to `idle` with a randomized 5-30 minute cooldown, so
   bots don't all start new rides in lockstep.

Each bot signs in fresh every tick (`signInWithPassword`) rather than keeping a cached session — simplest for a
function that's cold-started on each invocation, and it's what makes the `rides` insert/update and the realtime
broadcast go through real RLS instead of a service-role bypass.

## Setting it up (do by hand)

1. Run `23_bot_drivers.sql` in the Supabase SQL Editor.
2. Seed a few rows into `bot_routes` by hand — realistic origin/destination pairs, typical price and seats.
3. Create one or more real Supabase Auth accounts for the bots (normal sign-up, or Dashboard → Authentication →
   Add user), then `UPDATE public.users SET role = 'driver', is_bot = true WHERE email = '<bot email>';`.
4. Set the `BOT_ACCOUNTS` secret on the Edge Function — a JSON array of `{ "email", "password", "driver_id" }`.
5. Deploy the function: `supabase functions deploy run-bot-drivers`.
6. Create a Supabase Scheduled Trigger (Dashboard → Database → Cron Jobs) calling the function's URL every
   1-2 minutes.
7. Turn it on:

```sql
-- on
UPDATE public.app_settings SET value = 'true'::jsonb WHERE key = 'bot_drivers_enabled';
-- off
UPDATE public.app_settings SET value = 'false'::jsonb WHERE key = 'bot_drivers_enabled';
```

## If a run leaves something stuck

Same manual fix as a real driver's stuck ride — `cancelRide`'s own SQL, no new tooling:

```sql
UPDATE public.rides SET status = 'cancelled' WHERE id = '<ride id>';
UPDATE public.bot_driver_state SET phase = 'idle', ride_id = NULL, next_action_at = NOW() WHERE driver_id = '<bot id>';
```

## Code

- `supabase/functions/run-bot-drivers/index.ts` — the whole cycle.
- `supabase/migrations/23_bot_drivers.sql` — `is_bot`, `bot_routes`, `bot_driver_state`, the switch.
- `src/shared/services/database/ridesRepository.ts` — `createRide`/`markRideCompleted`, the shape the function's
  insert/update calls mirror.
- `src/shared/services/database/locationRepository.ts` — the private broadcast channel contract the function
  reuses (`ride-location-<ride id>`, `{lat, lng, heading, timestamp}`).
- `src/shared/services/routing/osrm.ts` — the routing call the function duplicates (Deno can't import this
  Vite-bundled module directly).

## Known limits

- Movement is cosmetic: one interpolated point every ~90 seconds, not a real GPS trace — fine for a map that
  itself only polls every 30 seconds, but not a real driving simulation.
- No frontend changes back this — the flag only gates the Edge Function. A visible "demo" indicator or an
  admin toggle in the app itself isn't built; see [future-ideas.md](future-ideas.md) if that's wanted later.
- If `BOT_ACCOUNTS` or `bot_routes` is empty, or OSRM fails, that bot's tick is skipped and logged — it tries
  again next tick rather than failing the whole cron run for every other bot.
