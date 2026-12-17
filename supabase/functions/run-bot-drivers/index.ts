// Blue Ox - Bot Drivers Edge Function
//
// Invoked on a schedule (Supabase Dashboard -> Database -> Cron Jobs, roughly every
// 1-2 minutes). Each tick, every bot account moves one step through a simple cycle:
//   idle     -> pick a route, create a ride (0 seats available, so it's visible but
//               never bookable), move to "driving"
//   driving  -> broadcast one interpolated position along the route's polyline, the
//               same private channel and payload shape a real driver's phone uses
//   finishing -> mark the ride completed, reset to "idle" with a cooldown
//
// A bot signs in as a real Supabase Auth account and acts through that session, not
// the service-role key, for every rides/realtime write — so it goes through the exact
// same RLS a human driver would. The service-role client is only used for bookkeeping
// that has no RLS policy of its own (app_settings, bot_routes, bot_driver_state).
//
// See docs/bot-drivers.md for the one-time setup (seeding bot_routes, creating bot
// accounts, the BOT_ACCOUNTS secret, deploying this function, the cron trigger).
// See supabase/migrations/23_bot_drivers.sql for the schema this relies on.

import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import { createClient } from 'https://esm.sh/@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
}

const TICK_SECONDS = 90
const MIN_COOLDOWN_MIN = 5
const MAX_COOLDOWN_MIN = 30
const MIN_LEAD_MIN = 5
const MAX_LEAD_MIN = 15

interface BotAccount {
  email: string
  password: string
  driver_id?: string
}

interface LatLng {
  lat: number
  lng: number
}

// Same formula as src/domains/core/rides/lib/routeProgress.ts (not importable here —
// this function runs on Deno, that module is part of the Vite/React bundle).
function haversineKm(a: LatLng, b: LatLng): number {
  const EARTH_RADIUS_KM = 6371
  const toRad = (deg: number) => (deg * Math.PI) / 180
  const dLat = toRad(b.lat - a.lat)
  const dLng = toRad(b.lng - a.lng)
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h))
}

function bearingDegrees(from: LatLng, to: LatLng): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180
  const dLng = toRad(to.lng - from.lng)
  const y = Math.sin(dLng) * Math.cos(toRad(to.lat))
  const x =
    Math.cos(toRad(from.lat)) * Math.sin(toRad(to.lat)) -
    Math.sin(toRad(from.lat)) * Math.cos(toRad(to.lat)) * Math.cos(dLng)
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360
}

// Same OSRM call as src/shared/services/routing/osrm.ts (duplicated for the same
// reason as above — Deno can't import that Vite-bundled module directly).
async function getRoute(origin: LatLng, destination: LatLng) {
  const response = await fetch(
    `https://router.project-osrm.org/route/v1/driving/${origin.lng},${origin.lat};${destination.lng},${destination.lat}?overview=full&geometries=geojson`
  )
  if (!response.ok) throw new Error('OSRM routing failed')
  const data = await response.json()
  if (!data.routes || data.routes.length === 0) return null
  const route = data.routes[0]
  const polyline: [number, number][] = route.geometry.coordinates.map(
    (coord: [number, number]) => [coord[1], coord[0]] as [number, number]
  )
  return { polyline, distanceKm: route.distance / 1000, durationMin: route.duration / 60 }
}

// Point at `fraction` (0..1) of the way along the polyline, by distance (not by
// index, so a ride with uneven point spacing still moves at a steady pace).
function pointAtFraction(polyline: [number, number][], fraction: number) {
  if (polyline.length === 0) return null
  if (polyline.length === 1) return { lat: polyline[0][0], lng: polyline[0][1], heading: undefined }

  const cumKm: number[] = [0]
  for (let i = 1; i < polyline.length; i++) {
    const a = { lat: polyline[i - 1][0], lng: polyline[i - 1][1] }
    const b = { lat: polyline[i][0], lng: polyline[i][1] }
    cumKm.push(cumKm[i - 1] + haversineKm(a, b))
  }
  const totalKm = cumKm[cumKm.length - 1]
  const targetKm = Math.max(0, Math.min(1, fraction)) * totalKm

  for (let i = 1; i < cumKm.length; i++) {
    if (cumKm[i] >= targetKm || i === cumKm.length - 1) {
      const segStart = cumKm[i - 1]
      const segEnd = cumKm[i]
      const t = segEnd === segStart ? 0 : (targetKm - segStart) / (segEnd - segStart)
      const a = { lat: polyline[i - 1][0], lng: polyline[i - 1][1] }
      const b = { lat: polyline[i][0], lng: polyline[i][1] }
      return {
        lat: a.lat + (b.lat - a.lat) * t,
        lng: a.lng + (b.lng - a.lng) * t,
        heading: bearingDegrees(a, b),
      }
    }
  }
  const last = polyline[polyline.length - 1]
  return { lat: last[0], lng: last[1], heading: undefined }
}

// Sends one position update on the same private channel/payload a real driver's
// browser uses (src/shared/services/database/locationRepository.ts), authenticated
// as the bot so migration 12's "only the ride's driver can send" rule is satisfied
// for real, not bypassed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function broadcastPosition(botClient: any, rideId: string, lat: number, lng: number, heading?: number) {
  await botClient.realtime.setAuth()
  const channel = botClient.channel(`ride-location-${rideId}`, { config: { private: true } })

  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Timed out joining location channel')), 5000)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    channel.subscribe((status: string, error: any) => {
      if (status === 'SUBSCRIBED') {
        clearTimeout(timeout)
        resolve()
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        clearTimeout(timeout)
        reject(error ?? new Error(`Location channel ${status}`))
      }
    })
  })

  channel.send({ type: 'broadcast', event: 'location', payload: { lat, lng, heading, timestamp: Date.now() } })
  await botClient.removeChannel(channel)
}

function randomMinutes(min: number, max: number): number {
  return min + Math.random() * (max - min)
}

serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders })
  }

  const processed: string[] = []
  const skipped: string[] = []
  const errors: { driverId?: string; email?: string; error: string }[] = []

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const supabaseSecretKey = Deno.env.get('SUPABASE_SECRET_KEY')!
    const supabasePublishableKey = Deno.env.get('SUPABASE_PUBLISHABLE_KEY')!

    const supabaseAdmin = createClient(supabaseUrl, supabaseSecretKey)

    // Bot drivers are switched off (app_settings.bot_drivers_enabled = false): do
    // nothing at all, whatever cron asks for.
    const { data: flag } = await supabaseAdmin
      .from('app_settings')
      .select('value')
      .eq('key', 'bot_drivers_enabled')
      .maybeSingle()
    if (flag?.value !== true) {
      return new Response(JSON.stringify({ success: true, skipped: 'bot_drivers_enabled is off' }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        status: 200,
      })
    }

    let bots: BotAccount[] = []
    try {
      bots = JSON.parse(Deno.env.get('BOT_ACCOUNTS') ?? '[]')
    } catch {
      throw new Error('BOT_ACCOUNTS secret is not valid JSON')
    }

    for (const bot of bots) {
      try {
        let driverId = bot.driver_id
        if (!driverId) {
          const { data: userRow } = await supabaseAdmin.from('users').select('id').eq('email', bot.email).single()
          driverId = userRow?.id
        }
        if (!driverId) {
          errors.push({ email: bot.email, error: 'No matching users row for this bot account' })
          continue
        }

        let { data: state } = await supabaseAdmin
          .from('bot_driver_state')
          .select('*')
          .eq('driver_id', driverId)
          .maybeSingle()

        if (!state) {
          const { data: created } = await supabaseAdmin
            .from('bot_driver_state')
            .insert({ driver_id: driverId, phase: 'idle', next_action_at: new Date().toISOString() })
            .select()
            .single()
          state = created
        }

        const now = Date.now()
        if (state && new Date(state.next_action_at).getTime() > now) {
          skipped.push(driverId)
          continue
        }

        const botClient = createClient(supabaseUrl, supabasePublishableKey)
        const { error: signInError } = await botClient.auth.signInWithPassword({
          email: bot.email,
          password: bot.password,
        })
        if (signInError) throw new Error(`Sign-in failed: ${signInError.message}`)

        if (state.phase === 'idle') {
          const { data: routes } = await supabaseAdmin
            .from('bot_routes')
            .select('*')
            .eq('is_active', true)
          if (!routes || routes.length === 0) throw new Error('No active bot_routes to pick from')
          const route = routes[Math.floor(Math.random() * routes.length)]

          const routeResult = await getRoute(
            { lat: Number(route.origin_lat), lng: Number(route.origin_lng) },
            { lat: Number(route.destination_lat), lng: Number(route.destination_lng) }
          )
          if (!routeResult) throw new Error('OSRM returned no route for this bot_routes row')

          const departureTime = new Date(now + randomMinutes(MIN_LEAD_MIN, MAX_LEAD_MIN) * 60_000)
          const durationMin = Math.max(1, Math.round(routeResult.durationMin))

          const { data: ride, error: insertError } = await botClient
            .from('rides')
            .insert({
              driver_id: driverId,
              origin_name: route.origin_name,
              origin_lat: route.origin_lat,
              origin_lng: route.origin_lng,
              destination_name: route.destination_name,
              destination_lat: route.destination_lat,
              destination_lng: route.destination_lng,
              departure_time: departureTime.toISOString(),
              price: route.typical_price,
              total_seats: route.typical_seats,
              available_seats: 0,
              distance_km: routeResult.distanceKm,
              duration_minutes: durationMin,
              car_brand: route.car_brand,
              car_model: route.car_model,
              car_year: route.car_year,
              status: 'active',
            })
            .select()
            .single()
          if (insertError) throw new Error(`Ride creation failed: ${insertError.message}`)

          await supabaseAdmin
            .from('bot_driver_state')
            .update({
              phase: 'driving',
              ride_id: ride.id,
              route_polyline: routeResult.polyline,
              departure_time: departureTime.toISOString(),
              duration_min: durationMin,
              next_action_at: departureTime.toISOString(),
              updated_at: new Date().toISOString(),
            })
            .eq('driver_id', driverId)

          processed.push(driverId)
          continue
        }

        if (state.phase === 'driving') {
          const departureMs = new Date(state.departure_time).getTime()
          const elapsedMs = Math.max(0, now - departureMs)
          const fraction = Math.min(1, elapsedMs / (state.duration_min * 60_000))
          const point = pointAtFraction(state.route_polyline, fraction)

          if (point) {
            await broadcastPosition(botClient, state.ride_id, point.lat, point.lng, point.heading)
          }

          if (fraction >= 1) {
            await supabaseAdmin
              .from('bot_driver_state')
              .update({ phase: 'finishing', next_action_at: new Date().toISOString() })
              .eq('driver_id', driverId)
          } else {
            await supabaseAdmin
              .from('bot_driver_state')
              .update({ next_action_at: new Date(now + TICK_SECONDS * 1000).toISOString() })
              .eq('driver_id', driverId)
          }

          processed.push(driverId)
          continue
        }

        if (state.phase === 'finishing') {
          // Same two updates as ridesRepository.ts's markRideCompleted — a bot ride
          // has no real bookings, but this keeps the code path identical.
          await botClient.from('rides').update({ status: 'completed' }).eq('id', state.ride_id)
          await botClient.from('bookings').update({ status: 'completed' }).eq('ride_id', state.ride_id).eq('status', 'confirmed')

          const cooldownMs = randomMinutes(MIN_COOLDOWN_MIN, MAX_COOLDOWN_MIN) * 60_000
          await supabaseAdmin
            .from('bot_driver_state')
            .update({
              phase: 'idle',
              ride_id: null,
              route_polyline: null,
              departure_time: null,
              duration_min: null,
              next_action_at: new Date(now + cooldownMs).toISOString(),
              updated_at: new Date().toISOString(),
            })
            .eq('driver_id', driverId)

          processed.push(driverId)
          continue
        }
      } catch (botError) {
        errors.push({ driverId: bot.driver_id, email: bot.email, error: (botError as Error).message })
      }
    }

    return new Response(JSON.stringify({ success: true, processed, skipped, errors }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 200,
    })
  } catch (error) {
    console.error('run-bot-drivers error:', error)
    return new Response(JSON.stringify({ success: false, error: (error as Error).message }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      status: 400,
    })
  }
})
