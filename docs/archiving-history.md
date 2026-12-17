# Archiving old history

Needs migration [`22_archive_history.sql`](../supabase/migrations/22_archive_history.sql).

Rides, bookings and ride requests are never deleted — see
[ride-editing.md](ride-editing.md#what-a-driver-can-do-to-their-own-ride) (reviews, payments and the other
person's own history all reference them). But My Rides never stopped showing a finished one either, so it only
ever grows. This adds a personal "Archive" a user can put on their own finished items, to get them out of the
way without touching the underlying record.

## What it is

- **Archive**, not delete: sets `archived_at` on the row (`now()`, or `null` to bring it back). Nothing is
  removed from the database, and nobody else's view of it changes — a driver archiving a completed ride doesn't
  affect what a passenger who rode it still sees in their own Bookings tab, and vice versa.
- Each of the three My Rides tabs (Bookings, Requests, Driving) works independently and only on **finished**
  items: a completed/cancelled booking, a non-open request (cancelled, matched or expired), a completed/cancelled
  ride. There's never an Archive button on anything still active — archiving is for clearing out things that are
  over, not for hiding something you'd still need to act on.

## How a user sees it

- A small **Archive** icon on each finished card's badge, next to it in the Driving tab.
- **"Archive all finished"** — a one-tap link above the list, shown once there's more than one finished,
  not-yet-archived item in that tab.
- **"Archived (N)"** — a collapsed section at the bottom of each tab, off by default. Opening it shows the same
  items in a compact row with an **Unarchive** button, so nothing archived is ever out of reach, just out of the
  way.

## Data

One nullable `archived_at timestamptz` column each on `rides`, `bookings` and `ride_requests`. No trigger or
check constraint restricts it to finished rows — the app itself only ever shows the control there, and archiving
an active item by hand through the API would only confuse the person doing it to their own list, nothing unsafe
or visible to anyone else.

`ride_requests` needed one more fix alongside the new column: its UPDATE policy's `USING` clause required
`status = 'open'`, so a passenger could only ever update a request while it was still open — exactly the one
state that never needs archiving. Migration 22 drops that restriction (same shape of bug migration 20 fixed on
this table's `WITH CHECK`, just on `USING` this time), so a passenger can now update their own request whatever
its status. `rides` and `bookings` already allowed this (their UPDATE policies key off the owner id only), so
nothing needed to change there.

## Code

- `shared/services/database/ridesRepository.ts` — `setRideArchived(rideId, archived)`.
- `shared/services/database/bookingsRepository.ts` — `setBookingArchived(bookingId, archived)`.
- `shared/services/database/rideRequestsRepository.ts` — `setRideRequestArchived(requestId, archived)`.
- `src/domains/core/rides/pages/MyRidesPage.tsx` — the Archive/Unarchive controls, the "Archive all finished"
  bulk action, and the collapsed Archived section, once per tab.
