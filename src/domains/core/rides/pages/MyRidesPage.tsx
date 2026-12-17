import { useState, useEffect, useCallback, useRef } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  ridesRepository,
  bookingsRepository,
  paymentsRepository,
  rideRequestsRepository,
  reviewsRepository,
  withTimeout,
  checkSessionHealth,
  forceLogout,
  RequestTimeoutError,
} from '@/shared/services/database'
import { useAuth } from '@/domains/core/auth/AuthContext'
import { Button } from '@/shared/ui/button'
import { Card, CardContent } from '@/shared/ui/card'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/shared/ui/tabs'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/shared/ui/dialog'
import { useOptionalMapShell, type PreviewableRide } from '@/domains/core/rides/map/MapShellContext'
import { usePayments } from '@/shared/contexts/AppSettingsContext'
import { useBookingRequests } from '@/domains/core/rides/requests/BookingRequestsContext'
import { useOpenRequestCount } from '@/domains/core/rides/hooks/useOpenRequestCount'
import { useToast } from '@/shared/hooks/use-toast'
import { PageContainer } from '@/shared/components/PageContainer'
import { ReviewDialog } from '@/domains/core/rides/components/ReviewDialog'
import { formatCurrency, formatDate, countSuffix, getErrorMessage } from '@/shared/lib/utils'
import { Calendar, Users, Plus, X, Phone, MessageCircle, Wallet, Star, CheckCircle, ArrowRight, Check, Minus, Pencil, MessageSquare, Archive, ArchiveRestore } from 'lucide-react'
import type { RideRequest } from '@/shared/types'

type RideWithBookings = ridesRepository.RideWithBookings
type BookingWithRide = bookingsRepository.BookingWithRideAndDriver

export default function MyRidesPage() {
  const { user } = useAuth()
  const navigate = useNavigate()
  const { toast } = useToast()
  const shell = useOptionalMapShell()
  // Payments off = bookings are free, so there is never anything to refund.
  const { paymentsEnabled } = usePayments()
  // Riders asking this driver for a seat (with their own stops / offer), waiting for an answer
  const { pendingCount: waitingRequests } = useBookingRequests()
  // "People who need a ride" — shown as a second, easier-to-reach way into /requests than the
  // home screen's quick-action card, since a driver checking their own rides is exactly the
  // moment "also browse who wants one" fits.
  const openRequestCount = useOpenRequestCount()

  // Tapping a card (but not the buttons/links inside it) shows that ride's route on
  // the map behind the panel; tapping it again hides it.
  const previewOnMap = (ride: PreviewableRide) => (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest('button, a, input, [role="button"]')) return
    shell?.previewRide(shell.previewedRideId === ride.id ? null : ride)
  }
  const previewClass = (rideId: string) =>
    `cursor-pointer transition-shadow ${shell?.previewedRideId === rideId ? 'ring-2 ring-primary' : 'hover:shadow-md'}`

  const [activeTab, setActiveTab] = useState('bookings')
  const [myRides, setMyRides] = useState<RideWithBookings[]>([])
  const [myBookings, setMyBookings] = useState<BookingWithRide[]>([])
  const [myRequests, setMyRequests] = useState<RideRequest[]>([])
  const [loading, setLoading] = useState(true)
  const [cancelDialog, setCancelDialog] = useState<{
    type: 'ride' | 'ride_didnt_happen' | 'booking' | 'request' | 'noshow'
    id: string
  } | null>(null)
  const [canceling, setCanceling] = useState(false)
  const [reviewedBookingIds, setReviewedBookingIds] = useState<Set<string>>(new Set())
  const [reviewTarget, setReviewTarget] = useState<{ bookingId: string; revieweeId: string; revieweeName: string } | null>(null)
  const [completingRideId, setCompletingRideId] = useState<string | null>(null)
  // Archived items (finished ones the owner has hidden from their own list) sit in a collapsed
  // section per tab, off by default, rather than being shown inline every time.
  const [showArchivedBookings, setShowArchivedBookings] = useState(false)
  const [showArchivedRequests, setShowArchivedRequests] = useState(false)
  const [showArchivedRides, setShowArchivedRides] = useState(false)

  const [error, setError] = useState<string | null>(null)
  const fetchInProgress = useRef(false)

  const fetchData = useCallback(async () => {
    // Prevent concurrent fetches
    if (fetchInProgress.current) return
    fetchInProgress.current = true

    setLoading(true)
    setError(null)

    try {
      // Check session health first
      const sessionHealth = await checkSessionHealth()
      if (!sessionHealth.valid) {
        console.error('Session invalid:', sessionHealth.error)
        forceLogout()
        return
      }

      if (!user?.id) return

      // Fetch rides I'm driving with timeout
      try {
        const ridesData = await withTimeout(ridesRepository.getRidesForDriver(user.id), 15000)
        setMyRides(ridesData)
      } catch (ridesError) {
        console.error('Error fetching rides:', ridesError)
        setError('Failed to load your rides. Please try again.')
      }

      // Fetch my bookings with timeout
      try {
        const bookingsData = await withTimeout(bookingsRepository.getBookingsForPassenger(user.id), 15000)
        // Defensive: a ride can come back null on the embed if RLS ever blocks it (migration 18
        // fixes the known case — a completed/cancelled ride used to be invisible to its own
        // passenger). Drop rather than crash the whole page on one bad row.
        setMyBookings(bookingsData.filter((booking) => booking.ride != null))
      } catch (bookingsError) {
        console.error('Error fetching bookings:', bookingsError)
        setError('Failed to load your bookings. Please try again.')
      }

      // Fetch my ride requests with timeout
      try {
        const requestsData = await withTimeout(rideRequestsRepository.getMyRideRequests(user.id), 15000)
        setMyRequests(requestsData)
      } catch (requestsError) {
        console.error('Error fetching ride requests:', requestsError)
      }

      // Fetch which completed bookings I've already reviewed
      try {
        const myReviews = await withTimeout(reviewsRepository.getMyReviewsAsReviewer(user.id), 15000)
        setReviewedBookingIds(new Set(myReviews.map((r) => r.booking_id)))
      } catch (reviewsError) {
        console.error('Error fetching reviews:', reviewsError)
      }
    } catch (err) {
      if (err instanceof RequestTimeoutError) {
        console.error('Request timed out')
        setError('Request timed out. Please check your connection and try again.')
      } else {
        console.error('Fetch error:', err)
        setError('An error occurred. Please try again.')
      }
    } finally {
      setLoading(false)
      fetchInProgress.current = false
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []) // No deps - uses user from closure, guarded by ref

  useEffect(() => {
    if (user?.id) {
      fetchData()
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]) // Only re-fetch when user ID changes

  // --- Driver's seat controls ---
  const handleAdjustSeats = async (rideId: string, delta: number) => {
    try {
      await ridesRepository.adjustSeats(rideId, delta)
      shell?.refreshMyRides()
      await fetchData()
    } catch (error) {
      toast({
        title: 'Could not change the seats',
        description: getErrorMessage(error),
        variant: 'destructive',
      })
    }
  }

  const handleTogglePickedUp = async (bookingId: string, pickedUp: boolean) => {
    try {
      await bookingsRepository.setPickedUp(bookingId, pickedUp)
      await fetchData()
    } catch (error) {
      toast({
        title: 'Could not update',
        description: getErrorMessage(error),
        variant: 'destructive',
      })
    }
  }

  const handleNoShow = async (bookingId: string) => {
    setCanceling(true)
    try {
      await bookingsRepository.markNoShow(bookingId)
      toast({
        title: 'Marked as a no-show',
        description: 'Their seat is free again.',
        variant: 'success',
      })
      shell?.refreshMyRides()
      await fetchData()
    } catch (error) {
      toast({
        title: 'Could not mark a no-show',
        description: getErrorMessage(error),
        variant: 'destructive',
      })
    }
    setCanceling(false)
    setCancelDialog(null)
  }

  const handleCancelRide = async (rideId: string) => {
    setCanceling(true)

    // Free bookings (no fee paid) have nothing to refund, but they still have to be cancelled.
    // Do that BEFORE cancelling the ride: cancelling a confirmed booking gives its seats back
    // and would otherwise reopen the ride the driver is cancelling.
    const rideToCancel = myRides.find((r) => r.id === rideId)
    const freeBookings = (rideToCancel?.bookings ?? []).filter(
      (b) => b.booking_fee === 0 && (b.status === 'confirmed' || b.status === 'pending_payment')
    )
    for (const freeBooking of freeBookings) {
      await bookingsRepository.cancelBooking(freeBooking.id, 'driver')
    }

    // Cancel the ride
    const { error } = await ridesRepository.cancelRide(rideId)

    if (error) {
      toast({
        title: 'Failed to cancel ride',
        description: error.message,
        variant: 'destructive',
      })
    } else {
      // Refund all confirmed bookings
      const ride = myRides.find(r => r.id === rideId)
      const confirmedBookings = ride?.bookings.filter(b => b.status === 'confirmed') || []
      // Only bookings that actually paid a fee have a refund to send.
      const paidBookings = confirmedBookings.filter(b => b.booking_fee > 0)

      for (const booking of paidBookings) {
        // Trigger refund via edge function
        await paymentsRepository.requestRefund(booking.id, 'driver')
      }

      toast({
        title: 'Ride cancelled',
        description: paidBookings.length > 0
          ? 'Passengers will be refunded.'
          : confirmedBookings.length > 0
            ? 'Your passengers will see that the ride is cancelled.'
            : 'Your ride has been cancelled.',
        variant: 'success',
      })
      shell?.refreshMyRides()
      fetchData()
    }

    setCanceling(false)
    setCancelDialog(null)
  }

  const handleCancelBooking = async (bookingId: string) => {
    setCanceling(true)

    const booking = myBookings.find(b => b.id === bookingId)

    // A booking with no fee paid (free) has nothing to refund: just cancel it, and the seats
    // go back on the ride. Only bookings that actually paid a fee go through the refund process.
    if (booking?.status === 'confirmed' && (paymentsEnabled || booking.booking_fee > 0)) {
      // Trigger refund via edge function
      let data: { success: boolean; error?: string; message?: string } | undefined
      let error: Error | undefined
      try {
        data = await paymentsRepository.requestRefund(bookingId, 'passenger')
      } catch (err) {
        error = err as Error
      }

      if (error || !data?.success) {
        toast({
          title: 'Cancellation failed',
          description: data?.error || error?.message || 'Please try again.',
          variant: 'destructive',
        })
        setCanceling(false)
        setCancelDialog(null)
        return
      }

      toast({
        title: 'Booking cancelled',
        description: data.message,
        variant: 'success',
      })
    } else {
      // Just cancel the booking without refund
      await bookingsRepository.cancelBookingWithoutRefund(bookingId)

      toast({
        title: 'Booking cancelled',
        variant: 'success',
      })
    }

    fetchData()
    setCanceling(false)
    setCancelDialog(null)
  }

  const handleCancelRequest = async (requestId: string) => {
    setCanceling(true)

    const { error } = await rideRequestsRepository.cancelRideRequest(requestId)

    if (error) {
      toast({
        title: 'Failed to cancel request',
        description: error.message,
        variant: 'destructive',
      })
    } else {
      toast({
        title: 'Request cancelled',
        variant: 'success',
      })
      fetchData()
    }

    setCanceling(false)
    setCancelDialog(null)
  }

  const handleMarkRideCompleted = async (rideId: string) => {
    setCompletingRideId(rideId)

    const { error } = await ridesRepository.markRideCompleted(rideId)

    if (error) {
      toast({
        title: 'Failed to mark trip completed',
        description: error.message,
        variant: 'destructive',
      })
    } else {
      toast({
        title: 'Trip marked completed',
        description: 'You and your passengers can now leave reviews.',
        variant: 'success',
      })
      shell?.refreshMyRides()
      fetchData()
    }

    setCompletingRideId(null)
  }

  // --- Archiving (hide a finished item from the owner's own list; nothing is deleted) ---
  const archiveErrorToast = (archived: boolean, error: Error) =>
    toast({
      title: archived ? 'Could not archive' : 'Could not unarchive',
      description: error.message,
      variant: 'destructive',
    })

  const handleArchiveBooking = async (bookingId: string, archived: boolean) => {
    const { error } = await bookingsRepository.setBookingArchived(bookingId, archived)
    if (error) archiveErrorToast(archived, error)
    else fetchData()
  }

  const handleArchiveRequest = async (requestId: string, archived: boolean) => {
    const { error } = await rideRequestsRepository.setRideRequestArchived(requestId, archived)
    if (error) archiveErrorToast(archived, error)
    else fetchData()
  }

  const handleArchiveRide = async (rideId: string, archived: boolean) => {
    const { error } = await ridesRepository.setRideArchived(rideId, archived)
    if (error) archiveErrorToast(archived, error)
    else fetchData()
  }

  const isBookingFinished = (booking: BookingWithRide) =>
    booking.status === 'completed' || booking.status === 'cancelled_by_passenger' || booking.status === 'cancelled_by_driver'
  const isRequestFinished = (request: RideRequest) => request.status !== 'open'

  const handleArchiveAllFinished = async (
    type: 'bookings' | 'requests' | 'rides',
    ids: string[]
  ) => {
    const archiveOne =
      type === 'bookings'
        ? bookingsRepository.setBookingArchived
        : type === 'requests'
          ? rideRequestsRepository.setRideRequestArchived
          : ridesRepository.setRideArchived
    await Promise.all(ids.map((id) => archiveOne(id, true)))
    fetchData()
  }

  const getStatusBadge = (status: string, noShow = false) => {
    const styles: Record<string, string> = {
      active: 'bg-green-100 text-green-800',
      full: 'bg-blue-100 text-blue-800',
      completed: 'bg-gray-100 text-gray-800',
      cancelled: 'bg-red-100 text-red-800',
      pending_payment: 'bg-yellow-100 text-yellow-800',
      confirmed: 'bg-green-100 text-green-800',
      cancelled_by_passenger: 'bg-red-100 text-red-800',
      cancelled_by_driver: 'bg-red-100 text-red-800',
      open: 'bg-blue-100 text-blue-800',
      matched: 'bg-green-100 text-green-800',
      expired: 'bg-gray-100 text-gray-800',
    }

    const labels: Record<string, string> = {
      active: 'Active',
      full: 'Full',
      completed: 'Completed',
      cancelled: 'Cancelled',
      pending_payment: 'Payment Pending',
      confirmed: 'Confirmed',
      cancelled_by_passenger: 'Cancelled',
      cancelled_by_driver: 'Cancelled by Driver',
      open: 'Waiting for a driver',
      matched: 'Matched!',
      expired: 'Expired',
    }

    return (
      <span className={`text-xs px-2 py-1 rounded-full font-medium ${styles[status] || 'bg-gray-100 text-gray-800'}`}>
        {status === 'cancelled_by_driver' && noShow ? 'No-show' : labels[status] || status}
      </span>
    )
  }

  if (loading) {
    return (
      <div className="min-h-[50dvh] flex items-center justify-center">
        <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary" />
      </div>
    )
  }

  if (error) {
    return (
      <div className="min-h-full bg-background pb-8">
        <div className="bg-header text-header-foreground pt-12 max-md:pt-6 pb-6 px-4">
          <PageContainer>
            <h1 className="text-xl font-semibold text-header-foreground">My Rides</h1>
          </PageContainer>
        </div>
        <div className="px-4 mt-6">
          <PageContainer>
            <Card>
              <CardContent className="p-8 text-center">
                <p className="text-destructive mb-4">{error}</p>
                <Button onClick={fetchData}>Try Again</Button>
              </CardContent>
            </Card>
          </PageContainer>
        </div>
      </div>
    )
  }

  // Rides that departed a while ago and are still sitting as Active/Full — nobody's tapped
  // "Mark Trip Completed" or "Didn't happen" yet. A nudge, not an automatic status change:
  // marking one "completed" is also an assertion that it genuinely happened, which should stay
  // a human decision (see docs/future-ideas.md #14). The 3-hour grace period is deliberately
  // generous, so a ride that's simply still in progress doesn't get flagged mid-trip.
  const CLOSURE_GRACE_MS = 3 * 60 * 60 * 1000
  const ridesNeedingClosure = myRides.filter(
    (ride) =>
      (ride.status === 'active' || ride.status === 'full') &&
      Date.now() - new Date(ride.departure_time).getTime() > CLOSURE_GRACE_MS
  )

  // The Driving tab: rides still in play (Active/Full) first, soonest departure first — then
  // finished ones (Completed/Cancelled) below, most recently departed first, so a done ride
  // never outranks one still coming up just because its departure time happens to be earlier.
  const isRideFinished = (ride: RideWithBookings) => ride.status === 'completed' || ride.status === 'cancelled'
  const sortedMyRides = [...myRides].sort((a, b) => {
    if (isRideFinished(a) !== isRideFinished(b)) return isRideFinished(a) ? 1 : -1
    const direction = isRideFinished(a) ? -1 : 1 // finished: newest first; not finished: soonest first
    return direction * (new Date(a.departure_time).getTime() - new Date(b.departure_time).getTime())
  })

  // Archived items (hidden by their own owner) drop out of the main list and into a collapsed
  // section per tab — see the Archiving handlers above. Nothing here is a status; it's purely a
  // personal view preference, so it's split off client-side rather than at the query.
  const visibleBookings = myBookings.filter((b) => !b.archived_at)
  const archivedBookings = myBookings.filter((b) => b.archived_at)
  const visibleRequests = myRequests.filter((r) => !r.archived_at)
  const archivedRequests = myRequests.filter((r) => r.archived_at)
  const visibleMyRides = sortedMyRides.filter((r) => !r.archived_at)
  const archivedRides = sortedMyRides.filter((r) => r.archived_at)

  // What the cancel dialog is actually about, when it's a booking — a pending-payment one never
  // held a seat, so the usual "goes back to the driver" / refund wording doesn't apply to it.
  const cancelDialogBooking =
    cancelDialog?.type === 'booking' ? myBookings.find((b) => b.id === cancelDialog.id) : undefined

  return (
    <div className="min-h-full bg-background pb-8">
      {/* Header */}
      <div className="bg-header text-header-foreground pt-12 max-md:pt-6 pb-6 px-4">
        <PageContainer>
          <h1 className="text-xl font-semibold text-header-foreground">My Rides</h1>
        </PageContainer>
      </div>

      <div className="px-4 mt-6">
        <PageContainer size="wide">
          {/* Booking requests: riders asking for a seat with their own stops or offer */}
          <Card className={waitingRequests > 0 ? 'border-primary mb-4' : 'mb-4'}>
            <CardContent className="p-3 flex items-center justify-between gap-3">
              <p className="text-sm">
                {waitingRequests > 0
                  ? `${waitingRequests} booking request${waitingRequests > 1 ? 's' : ''} waiting for your answer`
                  : 'Booking requests'}
              </p>
              <Button asChild size="sm" variant={waitingRequests > 0 ? 'default' : 'outline'}>
                <Link to="/booking-requests">Open</Link>
              </Button>
            </CardContent>
          </Card>

          {/* Nudge: a ride that departed a while ago and was never marked completed or "didn't
              happen" — see the note on ridesNeedingClosure above. */}
          {ridesNeedingClosure.length > 0 && (
            <Card className="border-primary mb-4">
              <CardContent className="p-3 flex items-center justify-between gap-3">
                <p className="text-sm">
                  {ridesNeedingClosure.length === 1
                    ? 'Did your ride happen?'
                    : `Did your ${ridesNeedingClosure.length} rides happen?`}
                </p>
                <Button size="sm" onClick={() => setActiveTab('driving')}>
                  Review
                </Button>
              </CardContent>
            </Card>
          )}

          <Tabs value={activeTab} onValueChange={setActiveTab}>
            <TabsList className="w-full">
              <TabsTrigger value="bookings" className="flex-1">
                Bookings{countSuffix(visibleBookings.length)}
              </TabsTrigger>
              <TabsTrigger value="requests" className="flex-1">
                Requests{countSuffix(visibleRequests.length)}
              </TabsTrigger>
              <TabsTrigger value="driving" className="flex-1">
                Driving{countSuffix(visibleMyRides.length)}
              </TabsTrigger>
            </TabsList>

            {/* My Bookings Tab */}
            <TabsContent value="bookings" className="mt-4">
              {visibleBookings.length === 0 && archivedBookings.length === 0 ? (
                <Card>
                  <CardContent className="p-8 text-center">
                    <p className="text-muted-foreground mb-4">No bookings yet</p>
                    <Button onClick={() => navigate('/')}>Find a Ride</Button>
                  </CardContent>
                </Card>
              ) : (
                <>
                {visibleBookings.filter(isBookingFinished).length > 1 && (
                  <button
                    type="button"
                    className="text-sm text-muted-foreground underline mb-3"
                    onClick={() =>
                      handleArchiveAllFinished('bookings', visibleBookings.filter(isBookingFinished).map((b) => b.id))
                    }
                  >
                    Archive all finished
                  </button>
                )}
                {visibleBookings.length === 0 ? (
                  <Card>
                    <CardContent className="p-8 text-center">
                      <p className="text-muted-foreground">All caught up — nothing active right now.</p>
                    </CardContent>
                  </Card>
                ) : (
                <div className="grid grid-cols-1 gap-3">
                {visibleBookings.map((booking) => (
                  <Card key={booking.id} className={previewClass(booking.ride.id)} onClick={previewOnMap(booking.ride)}>
                    <CardContent className="p-4">
                      <div className="flex justify-between items-start mb-3">
                        <div>
                          <div className="flex items-center gap-2 mb-1">
                            <div className="w-2 h-2 rounded-full bg-coral-500" />
                            <span className="text-sm font-medium">{booking.ride.origin_name}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <div className="w-2 h-2 rounded-full bg-destructive" />
                            <span className="text-sm font-medium">{booking.ride.destination_name}</span>
                          </div>
                        </div>
                        <div className="flex flex-col items-end gap-1">
                          {getStatusBadge(booking.status, booking.no_show)}
                          {isBookingFinished(booking) && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-6 w-6 text-muted-foreground"
                              aria-label="Archive this booking"
                              onClick={() => handleArchiveBooking(booking.id, true)}
                            >
                              <Archive className="w-3.5 h-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-4 text-sm text-muted-foreground mb-3">
                        <span className="flex items-center gap-1">
                          <Calendar className="w-4 h-4" />
                          {formatDate(booking.ride.departure_time)}
                        </span>
                        <span className="flex items-center gap-1">
                          <Users className="w-4 h-4" />
                          {booking.seats_booked} seat(s)
                        </span>
                      </div>
                      <Button asChild variant="outline" size="sm" className="w-full mt-3">
                        <Link to={`/rides/${booking.ride.id}`}>
                          Open details
                          <ArrowRight className="w-4 h-4 ml-1.5" />
                        </Link>
                      </Button>

                      {(booking.ride.car_brand || booking.ride.car_model) && (
                        <div className="text-xs text-muted-foreground mb-3">
                          {booking.ride.car_brand && booking.ride.car_model ? (
                            <p>{booking.ride.car_brand} {booking.ride.car_model} {booking.ride.car_year && `(${booking.ride.car_year})`}</p>
                          ) : (
                            <p>{booking.ride.car_brand || booking.ride.car_model}</p>
                          )}
                        </div>
                      )}

                      <div className="flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <div className="w-8 h-8 rounded-full bg-coral-100 flex items-center justify-center text-navy-800 text-xs font-medium">
                            {booking.ride.driver.full_name[0]}
                          </div>
                          <span className="text-sm">{booking.ride.driver.full_name}</span>
                        </div>
                        <span className="font-medium">{formatCurrency(booking.ride.price)}</span>
                      </div>

                      {/* Actions */}
                      <div className="mt-4 pt-4 border-t flex gap-2">
                        {booking.status === 'pending_payment' && (
                          <Button
                            className="flex-1"
                            onClick={() =>
                              paymentsEnabled ? navigate(`/bookings/${booking.id}/pay`) : navigate(`/rides/${booking.ride.id}`)
                            }
                          >
                            {paymentsEnabled ? 'Complete Payment' : 'Confirm my seat'}
                          </Button>
                        )}

                        {booking.status === 'confirmed' && (
                          <>
                            <a href={`tel:${booking.ride.driver.phone_number}`} className="flex-1">
                              <Button variant="outline" className="w-full">
                                <Phone className="w-4 h-4 mr-1" />
                                Call
                              </Button>
                            </a>
                            <a
                              href={`https://wa.me/${booking.ride.driver.phone_number?.replace(/\D/g, '')}`}
                              className="flex-1"
                            >
                              <Button variant="outline" className="w-full">
                                <MessageCircle className="w-4 h-4 mr-1" />
                                WhatsApp
                              </Button>
                            </a>
                          </>
                        )}

                        {/* Pending payment never held a seat (only a *confirmed* booking does),
                            so withdrawing one is a clean no-op whatever the departure time —
                            unlike a confirmed booking, which can only be cancelled ahead of it. */}
                        {(booking.status === 'pending_payment' ||
                          (booking.status === 'confirmed' && new Date(booking.ride.departure_time) > new Date())) && (
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => setCancelDialog({ type: 'booking', id: booking.id })}
                          >
                            <X className="w-4 h-4" />
                          </Button>
                        )}

                        {booking.status === 'completed' && (
                          reviewedBookingIds.has(booking.id) ? (
                            <span className="flex-1 flex items-center justify-center gap-1 text-sm text-muted-foreground">
                              <Star className="w-4 h-4 text-yellow-500 fill-yellow-500" />
                              You rated this driver
                            </span>
                          ) : (
                            <Button
                              className="flex-1"
                              variant="outline"
                              onClick={() => setReviewTarget({
                                bookingId: booking.id,
                                revieweeId: booking.ride.driver.id,
                                revieweeName: booking.ride.driver.full_name,
                              })}
                            >
                              <Star className="w-4 h-4 mr-1" />
                              Rate Driver
                            </Button>
                          )
                        )}
                      </div>
                    </CardContent>
                  </Card>
                ))}
                </div>
                )}

                {archivedBookings.length > 0 && (
                  <div className="mt-4">
                    <button
                      type="button"
                      className="text-sm text-muted-foreground underline mb-3"
                      onClick={() => setShowArchivedBookings((s) => !s)}
                    >
                      {showArchivedBookings ? 'Hide archived' : `Archived (${archivedBookings.length})`}
                    </button>
                    {showArchivedBookings && (
                      <div className="grid grid-cols-1 gap-3">
                        {archivedBookings.map((booking) => (
                          <Card key={booking.id} className="opacity-70">
                            <CardContent className="p-4 flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <p className="text-sm font-medium truncate">
                                  {booking.ride.origin_name} → {booking.ride.destination_name}
                                </p>
                                <p className="text-xs text-muted-foreground">{formatDate(booking.ride.departure_time)}</p>
                              </div>
                              <Button
                                variant="outline"
                                size="sm"
                                className="flex-shrink-0"
                                onClick={() => handleArchiveBooking(booking.id, false)}
                              >
                                <ArchiveRestore className="w-4 h-4 mr-1.5" />
                                Unarchive
                              </Button>
                            </CardContent>
                          </Card>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                </>
              )}
            </TabsContent>

            {/* My Ride Requests Tab */}
            <TabsContent value="requests" className="mt-4">
              <Button
                className="w-full mb-4"
                onClick={() => navigate('/requests/new')}
              >
                <Plus className="w-4 h-4 mr-2" />
                Post a Request
              </Button>

              {visibleRequests.length === 0 && archivedRequests.length === 0 ? (
                <Card>
                  <CardContent className="p-8 text-center">
                    <p className="text-muted-foreground">
                      You haven't posted any ride requests yet.
                    </p>
                  </CardContent>
                </Card>
              ) : (
                <>
                {visibleRequests.filter(isRequestFinished).length > 1 && (
                  <button
                    type="button"
                    className="text-sm text-muted-foreground underline mb-3"
                    onClick={() =>
                      handleArchiveAllFinished('requests', visibleRequests.filter(isRequestFinished).map((r) => r.id))
                    }
                  >
                    Archive all finished
                  </button>
                )}
                {visibleRequests.length === 0 ? (
                  <Card>
                    <CardContent className="p-8 text-center">
                      <p className="text-muted-foreground">Nothing waiting right now.</p>
                    </CardContent>
                  </Card>
                ) : (
                <div className="grid grid-cols-1 gap-3">
                {visibleRequests.map((request) => (
                  <Card key={request.id}>
                    <CardContent className="p-4">
                      <div className="flex justify-between items-start mb-3">
                        <div>
                          <div className="flex items-center gap-2 mb-1">
                            <div className="w-2 h-2 rounded-full bg-coral-500" />
                            <span className="text-sm font-medium">{request.origin_name}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <div className="w-2 h-2 rounded-full bg-destructive" />
                            <span className="text-sm font-medium">{request.destination_name}</span>
                          </div>
                        </div>
                        <div className="flex flex-col items-end gap-1">
                          {getStatusBadge(request.status)}
                          {isRequestFinished(request) && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-6 w-6 text-muted-foreground"
                              aria-label="Archive this request"
                              onClick={() => handleArchiveRequest(request.id, true)}
                            >
                              <Archive className="w-3.5 h-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-4 text-sm text-muted-foreground mb-3">
                        <span className="flex items-center gap-1">
                          <Calendar className="w-4 h-4" />
                          {formatDate(request.departure_time)}
                        </span>
                        <span className="flex items-center gap-1">
                          <Users className="w-4 h-4" />
                          {request.seats_needed} seat(s)
                        </span>
                      </div>

                      <div className="flex items-center justify-between">
                        <span className="flex items-center gap-1 font-medium">
                          <Wallet className="w-4 h-4" />
                          {formatCurrency(request.budget)}/seat
                        </span>
                        {request.status === 'open' && (
                          <Button
                            variant="ghost"
                            size="icon"
                            onClick={() => setCancelDialog({ type: 'request', id: request.id })}
                          >
                            <X className="w-4 h-4" />
                          </Button>
                        )}
                      </div>

                      {request.status === 'matched' && request.matched_booking_id && paymentsEnabled && (
                        <Button
                          className="w-full mt-3"
                          size="sm"
                          onClick={() => navigate(`/bookings/${request.matched_booking_id}/pay`)}
                        >
                          Complete Payment
                        </Button>
                      )}
                    </CardContent>
                  </Card>
                ))}
                </div>
                )}

                {archivedRequests.length > 0 && (
                  <div className="mt-4">
                    <button
                      type="button"
                      className="text-sm text-muted-foreground underline mb-3"
                      onClick={() => setShowArchivedRequests((s) => !s)}
                    >
                      {showArchivedRequests ? 'Hide archived' : `Archived (${archivedRequests.length})`}
                    </button>
                    {showArchivedRequests && (
                      <div className="grid grid-cols-1 gap-3">
                        {archivedRequests.map((request) => (
                          <Card key={request.id} className="opacity-70">
                            <CardContent className="p-4 flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <p className="text-sm font-medium truncate">
                                  {request.origin_name} → {request.destination_name}
                                </p>
                                <p className="text-xs text-muted-foreground">{formatDate(request.departure_time)}</p>
                              </div>
                              <Button
                                variant="outline"
                                size="sm"
                                className="flex-shrink-0"
                                onClick={() => handleArchiveRequest(request.id, false)}
                              >
                                <ArchiveRestore className="w-4 h-4 mr-1.5" />
                                Unarchive
                              </Button>
                            </CardContent>
                          </Card>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                </>
              )}
            </TabsContent>

            {/* My Rides (Driving) Tab */}
            <TabsContent value="driving" className="mt-4">
              <div className="flex gap-2 mb-4">
                <Button className="flex-1" onClick={() => navigate('/rides/create')}>
                  <Plus className="w-4 h-4 mr-2" />
                  Offer a Ride
                </Button>
                <Button asChild variant="outline" className="flex-1">
                  <Link to="/requests">
                    <MessageSquare className="w-4 h-4 mr-2" />
                    {openRequestCount ? `${openRequestCount} want a ride` : 'Ride requests'}
                  </Link>
                </Button>
              </div>

              {visibleMyRides.length === 0 && archivedRides.length === 0 ? (
                <Card>
                  <CardContent className="p-8 text-center">
                    <p className="text-muted-foreground">
                      You haven't offered any rides yet.
                    </p>
                  </CardContent>
                </Card>
              ) : (
                <>
                {visibleMyRides.filter(isRideFinished).length > 1 && (
                  <button
                    type="button"
                    className="text-sm text-muted-foreground underline mb-3"
                    onClick={() =>
                      handleArchiveAllFinished('rides', visibleMyRides.filter(isRideFinished).map((r) => r.id))
                    }
                  >
                    Archive all finished
                  </button>
                )}
                {visibleMyRides.length === 0 ? (
                  <Card>
                    <CardContent className="p-8 text-center">
                      <p className="text-muted-foreground">No active or upcoming rides right now.</p>
                    </CardContent>
                  </Card>
                ) : (
                <div className="grid grid-cols-1 gap-3">
                {visibleMyRides.map((ride) => (
                  <Card key={ride.id} className={previewClass(ride.id)} onClick={previewOnMap(ride)}>
                    <CardContent className="p-4">
                      <div className="flex justify-between items-start mb-3">
                        <div>
                          <div className="flex items-center gap-2 mb-1">
                            <div className="w-2 h-2 rounded-full bg-coral-500" />
                            <span className="text-sm font-medium">{ride.origin_name}</span>
                          </div>
                          <div className="flex items-center gap-2">
                            <div className="w-2 h-2 rounded-full bg-destructive" />
                            <span className="text-sm font-medium">{ride.destination_name}</span>
                          </div>
                        </div>
                        <div className="text-right">
                          {getStatusBadge(ride.status)}
                          <p className="text-sm font-medium mt-1">{formatCurrency(ride.price)}/seat</p>
                          {isRideFinished(ride) && (
                            <Button
                              variant="ghost"
                              size="icon"
                              className="h-6 w-6 text-muted-foreground mt-1"
                              aria-label="Archive this ride"
                              onClick={() => handleArchiveRide(ride.id, true)}
                            >
                              <Archive className="w-3.5 h-3.5" />
                            </Button>
                          )}
                        </div>
                      </div>

                      <div className="flex items-center gap-4 text-sm text-muted-foreground">
                        <span className="flex items-center gap-1">
                          <Calendar className="w-4 h-4" />
                          {formatDate(ride.departure_time)}
                        </span>
                        <span className="flex items-center gap-1">
                          <Users className="w-4 h-4" />
                          {ride.total_seats - ride.available_seats}/{ride.total_seats} seats taken
                        </span>
                      </div>

                      {/* Keep the seat count true: tap − when someone gets in on the road, + when a seat frees up */}
                      {(ride.status === 'active' || ride.status === 'full') && (
                        <div className="mt-3 flex items-center justify-between gap-3 rounded-lg bg-muted px-3 py-2">
                          <div className="min-w-0">
                            <p className="text-sm font-medium">Seats left</p>
                            <p className="text-xs text-muted-foreground">Picked someone up on the road? Tap −</p>
                          </div>
                          <div className="flex items-center gap-2 flex-shrink-0">
                            <Button
                              type="button"
                              size="icon"
                              variant="outline"
                              className="h-9 w-9"
                              disabled={ride.available_seats <= 0}
                              onClick={() => handleAdjustSeats(ride.id, -1)}
                              aria-label="One fewer seat left"
                            >
                              <Minus className="w-4 h-4" />
                            </Button>
                            <span className="w-12 text-center font-semibold">
                              {ride.available_seats}/{ride.total_seats}
                            </span>
                            <Button
                              type="button"
                              size="icon"
                              variant="outline"
                              className="h-9 w-9"
                              disabled={ride.available_seats >= ride.total_seats}
                              onClick={() => handleAdjustSeats(ride.id, 1)}
                              aria-label="One more seat left"
                            >
                              <Plus className="w-4 h-4" />
                            </Button>
                          </div>
                        </div>
                      )}
                      <div className="flex gap-2 mt-3">
                        <Button asChild variant="outline" size="sm" className="flex-1">
                          <Link to={`/rides/${ride.id}`}>
                            Open details
                            <ArrowRight className="w-4 h-4 ml-1.5" />
                          </Link>
                        </Button>
                        {ride.status !== 'completed' && (
                          <Button asChild variant="outline" size="sm" className="flex-1">
                            <Link to={`/rides/${ride.id}/edit`}>
                              <Pencil className="w-4 h-4 mr-1.5" />
                              Edit
                            </Link>
                          </Button>
                        )}
                      </div>

                      {/* Passengers */}
                      {ride.bookings.filter(b => b.status === 'confirmed').length > 0 && (
                        <div className="mt-4 pt-4 border-t">
                          <div className="flex items-center justify-between mb-2">
                            <p className="text-sm font-medium">Passengers</p>
                            <p className="text-xs text-muted-foreground">
                              {ride.bookings.filter(b => b.status === 'confirmed' && b.picked_up_at).reduce((sum, b) => sum + b.seats_booked, 0)}
                              {' of '}
                              {ride.bookings.filter(b => b.status === 'confirmed').reduce((sum, b) => sum + b.seats_booked, 0)} in the car
                            </p>
                          </div>
                          <div className="space-y-2">
                            {ride.bookings
                              .filter(b => b.status === 'confirmed')
                              .map((booking) => (
                                <div key={booking.id} className="flex items-center justify-between">
                                  <div className="flex items-center gap-2">
                                    <div className="w-8 h-8 rounded-full bg-coral-100 flex items-center justify-center text-navy-800 text-xs font-medium">
                                      {booking.passenger.full_name[0]}
                                    </div>
                                    <div>
                                      <p className="text-sm font-medium">{booking.passenger.full_name}</p>
                                      <p className="text-xs text-muted-foreground">
                                        {booking.seats_booked} seat(s)
                                      </p>
                                      {(booking.pickup_name || booking.dropoff_name) && (
                                        <p className="text-xs text-muted-foreground">
                                          Gets in: {booking.pickup_name ?? ride.origin_name} · off: {booking.dropoff_name ?? ride.destination_name}
                                        </p>
                                      )}
                                      {booking.agreed_price != null && booking.agreed_price !== ride.price && (
                                        <p className="text-xs text-muted-foreground">
                                          Agreed {formatCurrency(booking.agreed_price)}/seat
                                        </p>
                                      )}
                                    </div>
                                  </div>
                                  <div className="flex items-center gap-1">
                                    <Button
                                      type="button"
                                      variant={booking.picked_up_at ? 'default' : 'outline'}
                                      size="sm"
                                      onClick={() => handleTogglePickedUp(booking.id, !booking.picked_up_at)}
                                    >
                                      <Check className="w-4 h-4 mr-1" />
                                      {booking.picked_up_at ? 'In the car' : 'Picked up'}
                                    </Button>
                                    {!booking.picked_up_at && (
                                      <Button
                                        type="button"
                                        variant="ghost"
                                        size="sm"
                                        className="text-muted-foreground"
                                        onClick={() => setCancelDialog({ type: 'noshow', id: booking.id })}
                                      >
                                        No-show
                                      </Button>
                                    )}
                                    {booking.passenger.phone_number && (
                                      <a href={`tel:${booking.passenger.phone_number}`}>
                                        <Button variant="ghost" size="sm" aria-label="Call">
                                          <Phone className="w-4 h-4" />
                                        </Button>
                                      </a>
                                    )}
                                  </div>
                                </div>
                              ))}
                          </div>
                        </div>
                      )}

                      {/* Completed passengers - rate them */}
                      {ride.bookings.filter(b => b.status === 'completed').length > 0 && (
                        <div className="mt-4 pt-4 border-t">
                          <p className="text-sm font-medium mb-2">Passengers</p>
                          <div className="space-y-2">
                            {ride.bookings
                              .filter(b => b.status === 'completed')
                              .map((booking) => (
                                <div key={booking.id} className="flex items-center justify-between">
                                  <div className="flex items-center gap-2">
                                    <div className="w-8 h-8 rounded-full bg-coral-100 flex items-center justify-center text-navy-800 text-xs font-medium">
                                      {booking.passenger.full_name[0]}
                                    </div>
                                    <p className="text-sm font-medium">{booking.passenger.full_name}</p>
                                  </div>
                                  {reviewedBookingIds.has(booking.id) ? (
                                    <span className="flex items-center gap-1 text-xs text-muted-foreground">
                                      <Star className="w-3 h-3 text-yellow-500 fill-yellow-500" />
                                      Rated
                                    </span>
                                  ) : (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      onClick={() => setReviewTarget({
                                        bookingId: booking.id,
                                        revieweeId: booking.passenger.id,
                                        revieweeName: booking.passenger.full_name,
                                      })}
                                    >
                                      <Star className="w-3 h-3 mr-1" />
                                      Rate
                                    </Button>
                                  )}
                                </div>
                              ))}
                          </div>
                        </div>
                      )}

                      {/* Actions */}
                      {ride.status === 'active' && new Date(ride.departure_time) > new Date() && (
                        <div className="mt-4 pt-4 border-t">
                          <Button
                            variant="outline"
                            className="w-full text-destructive hover:text-destructive"
                            onClick={() => setCancelDialog({ type: 'ride', id: ride.id })}
                          >
                            Cancel Ride
                          </Button>
                        </div>
                      )}

                      {(ride.status === 'active' || ride.status === 'full') &&
                        new Date(ride.departure_time) <= new Date() && (
                        // Stacked, not side by side: this sits inside a panel that's never wider
                        // than 420px (phone sheet or desktop side panel alike), and these two
                        // labels don't fit next to each other at that width without cutting off
                        // — a viewport breakpoint wouldn't help either, since the panel's own
                        // width doesn't track the screen's.
                        <div className="mt-4 pt-4 border-t flex flex-col gap-2">
                          <Button
                            loading={completingRideId === ride.id}
                            onClick={() => handleMarkRideCompleted(ride.id)}
                          >
                            <CheckCircle className="w-4 h-4 mr-2" />
                            Mark Trip Completed
                          </Button>
                          <Button
                            variant="outline"
                            className="text-destructive hover:text-destructive"
                            onClick={() => setCancelDialog({ type: 'ride_didnt_happen', id: ride.id })}
                          >
                            Didn't happen
                          </Button>
                        </div>
                      )}
                    </CardContent>
                  </Card>
                ))}
                </div>
                )}

                {archivedRides.length > 0 && (
                  <div className="mt-4">
                    <button
                      type="button"
                      className="text-sm text-muted-foreground underline mb-3"
                      onClick={() => setShowArchivedRides((s) => !s)}
                    >
                      {showArchivedRides ? 'Hide archived' : `Archived (${archivedRides.length})`}
                    </button>
                    {showArchivedRides && (
                      <div className="grid grid-cols-1 gap-3">
                        {archivedRides.map((ride) => (
                          <Card key={ride.id} className="opacity-70">
                            <CardContent className="p-4 flex items-center justify-between gap-3">
                              <div className="min-w-0">
                                <p className="text-sm font-medium truncate">
                                  {ride.origin_name} → {ride.destination_name}
                                </p>
                                <p className="text-xs text-muted-foreground">{formatDate(ride.departure_time)}</p>
                              </div>
                              <Button
                                variant="outline"
                                size="sm"
                                className="flex-shrink-0"
                                onClick={() => handleArchiveRide(ride.id, false)}
                              >
                                <ArchiveRestore className="w-4 h-4 mr-1.5" />
                                Unarchive
                              </Button>
                            </CardContent>
                          </Card>
                        ))}
                      </div>
                    )}
                  </div>
                )}
                </>
              )}
            </TabsContent>
          </Tabs>
        </PageContainer>
      </div>

      {/* Cancel Dialog */}
      <Dialog open={!!cancelDialog} onOpenChange={() => setCancelDialog(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {cancelDialog?.type === 'noshow'
                ? 'Mark as a no-show?'
                : cancelDialog?.type === 'ride_didnt_happen'
                ? "This ride didn't happen?"
                : `Cancel ${cancelDialog?.type === 'ride' ? 'Ride' : cancelDialog?.type === 'request' ? 'Request' : 'Booking'}?`}
            </DialogTitle>
            <DialogDescription>
              {cancelDialog?.type === 'noshow'
                ? "This passenger didn't turn up. Their booking is cancelled and their seat goes back on the ride so someone else can take it."
                : cancelDialog?.type === 'ride' || cancelDialog?.type === 'ride_didnt_happen'
                ? paymentsEnabled
                  ? 'All confirmed passengers will be refunded their booking fees.'
                  : 'Passengers who booked this ride will see that it is cancelled.'
                : cancelDialog?.type === 'request'
                ? 'Drivers will no longer be able to accept this request.'
                : cancelDialogBooking?.status === 'pending_payment'
                  ? "This was never confirmed, so there's nothing to refund — it will simply be withdrawn."
                  : paymentsEnabled
                    ? 'Refund policy: Cancel more than 1 hour before departure for a full refund. Cancellations within 1 hour forfeit the booking fee to the driver.'
                    : 'Your seat goes back to the driver so someone else can take it. Please let the driver know you can\'t make it.'}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCancelDialog(null)}>
              {cancelDialog?.type === 'noshow'
                ? 'Not yet'
                : cancelDialog?.type === 'ride_didnt_happen'
                ? 'Never mind'
                : `Keep ${cancelDialog?.type === 'ride' ? 'Ride' : cancelDialog?.type === 'request' ? 'Request' : 'Booking'}`}
            </Button>
            <Button
              variant="destructive"
              loading={canceling}
              onClick={() => {
                if (cancelDialog?.type === 'ride' || cancelDialog?.type === 'ride_didnt_happen') {
                  handleCancelRide(cancelDialog.id)
                } else if (cancelDialog?.type === 'request') {
                  handleCancelRequest(cancelDialog.id)
                } else if (cancelDialog?.type === 'noshow') {
                  handleNoShow(cancelDialog.id)
                } else if (cancelDialog) {
                  handleCancelBooking(cancelDialog.id)
                }
              }}
            >
              {cancelDialog?.type === 'noshow'
                ? 'Mark no-show'
                : cancelDialog?.type === 'ride_didnt_happen'
                ? "Yes, it didn't happen"
                : `Cancel ${cancelDialog?.type === 'ride' ? 'Ride' : cancelDialog?.type === 'request' ? 'Request' : 'Booking'}`}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Review Dialog */}
      {reviewTarget && user && (
        <ReviewDialog
          open={!!reviewTarget}
          onOpenChange={(open) => !open && setReviewTarget(null)}
          bookingId={reviewTarget.bookingId}
          revieweeId={reviewTarget.revieweeId}
          revieweeName={reviewTarget.revieweeName}
          reviewerId={user.id}
          onSubmitted={() => {
            setReviewTarget(null)
            fetchData()
          }}
        />
      )}
    </div>
  )
}
