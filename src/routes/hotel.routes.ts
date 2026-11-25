// src/routes/hotel.routes.ts
import { NextFunction, Response, Router } from 'express';
import { prisma } from '../config/prisma';
import { AuthRequest } from '../interface/auth-request.interface.ts';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { requireService } from '../services/service-flags.service';
import { logAdminAction } from '../services/adminLog.service';
import * as H from '../services/hotel.service';

type HReq = AuthRequest & { hotelId?: string };

const h =
  (fn: (req: HReq) => Promise<unknown>, okStatus = 200) =>
  async (req: HReq, res: Response) => {
    try {
      res.status(okStatus).json({ success: true, data: await fn(req) });
    } catch (e: any) {
      console.error('[hotel]', e?.message);
      res.status(400).json({ success: false, message: e.message || 'Something went wrong' });
    }
  };

const qs = (v: unknown) => (typeof v === 'string' && v ? v : undefined);
const qn = (v: unknown) => (v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : undefined);

/** Resolves the hotel owned by the signed-in HOTEL user and pins every portal query to it. */
async function requireHotel(req: HReq, res: Response, next: NextFunction) {
  const hotel = await prisma.hotel.findUnique({ where: { ownerId: req.user!.id }, select: { id: true } });
  if (!hotel) {
    res.status(403).json({ success: false, message: 'No hotel is linked to this account' });
    return;
  }
  req.hotelId = hotel.id;
  next();
}

/* ═══════════════════════ CUSTOMER  →  app.use('/api/hotels', hotelRouter) ═══════════════════════ */

export const hotelRouter = Router();
// Same gating you use for other 2.0 services (BETA users only until you flip it to LIVE).
hotelRouter.use(authenticate, requireService('HOTEL'));

hotelRouter.get('/', h((req) => H.searchHotels({
  search: qs(req.query.search), area: qs(req.query.area),
  checkIn: qs(req.query.checkIn), checkOut: qs(req.query.checkOut),
  guests: qn(req.query.guests), rooms: qn(req.query.rooms),
  minPrice: qn(req.query.minPrice), maxPrice: qn(req.query.maxPrice), minRating: qn(req.query.minRating),
  amenities: qs(req.query.amenities)?.split(',').filter(Boolean),
  sort: qs(req.query.sort), page: qn(req.query.page), limit: qn(req.query.limit),
})));

hotelRouter.post('/quote', h((req) => H.quoteStay(req.body)));

// static paths first, '/:id' last
hotelRouter.get('/bookings/mine', h((req) => H.myBookings(req.user!.id)));
hotelRouter.get('/bookings/:id', h((req) => H.getMyBooking(req.params.id as string, req.user!.id)));
hotelRouter.post('/bookings', authorize('CUSTOMER'),
  h((req) => H.createBooking({ customerId: req.user!.id, source: 'APP' }, req.body), 201));
hotelRouter.post('/bookings/:id/cancel', authorize('CUSTOMER'),
  h((req) => H.cancelMyBooking(req.params.id as string, req.user!.id, req.body?.reason)));
hotelRouter.post('/bookings/:id/review', authorize('CUSTOMER'),
  h((req) => H.reviewBooking(req.user!.id, req.params.id as string, req.body)));

hotelRouter.get('/:id', h((req) => H.getHotel(req.params.id as string, {
  checkIn: qs(req.query.checkIn), checkOut: qs(req.query.checkOut), rooms: qn(req.query.rooms),
})));

/* ═══════════════════════ HOTEL PORTAL  →  app.use('/api/hotel-portal', hotelPortalRouter) ═══════════════════════ */

export const hotelPortalRouter = Router();
hotelPortalRouter.use(authenticate, authorize('HOTEL'), requireHotel);
const hid = (req: HReq) => req.hotelId!;
const pid = (req: HReq) => req.params.id as string;

hotelPortalRouter.get('/me', h((req) => H.getMyHotel(hid(req))));
hotelPortalRouter.patch('/me', h((req) => H.updateMyHotel(hid(req), req.body)));
hotelPortalRouter.get('/dashboard', h((req) => H.hotelDashboard(hid(req))));
hotelPortalRouter.get('/calendar', h((req) => H.hotelCalendar(hid(req), qs(req.query.from) ?? '', qs(req.query.to) ?? '')));

// bookings
hotelPortalRouter.get('/bookings', h((req) => H.listHotelBookings(hid(req), {
  status: qs(req.query.status), from: qs(req.query.from), to: qs(req.query.to), q: qs(req.query.q),
  roomTypeId: qs(req.query.roomTypeId), page: qn(req.query.page), limit: qn(req.query.limit),
})));
hotelPortalRouter.post('/bookings/walk-in', h((req) => H.createWalkIn(hid(req), req.body), 201));
hotelPortalRouter.get('/bookings/:id', h((req) => H.getHotelBooking(hid(req), pid(req))));
hotelPortalRouter.patch('/bookings/:id/status', h((req) =>
  H.updateBookingStatus(hid(req), pid(req), req.body?.status, {
    reason: req.body?.reason, roomIds: req.body?.roomIds, markPaid: req.body?.markPaid, notes: req.body?.notes,
  })));
hotelPortalRouter.patch('/bookings/:id/notes', h((req) => H.saveBookingNotes(hid(req), pid(req), req.body?.notes)));
hotelPortalRouter.post('/bookings/:id/payments', h((req) => H.recordPayment(hid(req), pid(req), req.body)));

// room types
hotelPortalRouter.get('/room-types', h((req) => H.listRoomTypes(hid(req))));
hotelPortalRouter.post('/room-types', h((req) => H.createRoomType(hid(req), req.body), 201));
hotelPortalRouter.patch('/room-types/:id', h((req) => H.updateRoomType(hid(req), pid(req), req.body)));
hotelPortalRouter.delete('/room-types/:id', h((req) => H.deleteRoomType(hid(req), pid(req))));
hotelPortalRouter.get('/room-types/:id/rates', h((req) => H.listRates(hid(req), pid(req))));
hotelPortalRouter.post('/room-types/:id/rates', h((req) => H.addRate(hid(req), pid(req), req.body), 201));
hotelPortalRouter.get('/room-types/:id/blocks', h((req) => H.listBlocks(hid(req), pid(req))));
hotelPortalRouter.post('/room-types/:id/blocks', h((req) => H.addBlock(hid(req), pid(req), req.body), 201));
hotelPortalRouter.delete('/rates/:id', h((req) => H.deleteRate(hid(req), pid(req))));
hotelPortalRouter.delete('/blocks/:id', h((req) => H.deleteBlock(hid(req), pid(req))));

// physical rooms + housekeeping
hotelPortalRouter.get('/rooms', h((req) => H.listRooms(hid(req))));
hotelPortalRouter.post('/rooms', h((req) => H.createRooms(hid(req), req.body), 201));
hotelPortalRouter.patch('/rooms/:id', h((req) => H.updateRoom(hid(req), pid(req), req.body)));
hotelPortalRouter.delete('/rooms/:id', h((req) => H.deleteRoom(hid(req), pid(req))));

// reviews
hotelPortalRouter.get('/reviews', h((req) => H.listHotelReviews(hid(req))));
hotelPortalRouter.post('/reviews/:id/reply', h((req) => H.replyToReview(hid(req), pid(req), req.body?.reply)));

/* ═══════════════════════ ADMIN  →  registerHotelAdminRoutes(adminRouter) ═══════════════════════
   call once in admin.routes.ts after adminRouter.use(authenticate, authorize('ADMIN')) */

export function registerHotelAdminRoutes(adminRouter: Router) {
  adminRouter.get('/hotels', h((req) => H.adminListHotels(qs(req.query.status))));

  adminRouter.get('/hotels/:id', h((req) => H.adminGetHotel(pid(req))));

  adminRouter.post('/hotels', h(async (req) => {
    const hotel = await H.adminCreateHotel(req.body);
    await logAdminAction({
      adminId: req.user!.id, action: 'HOTEL_CREATED' as any, targetType: 'Hotel', targetId: hotel.id,
      summary: `Created hotel "${hotel.name}"`, metadata: { ownerEmail: hotel.owner.email },
    });
    return hotel;
  }, 201));

  adminRouter.patch('/hotels/:id', h(async (req) => {
    const hotel = await H.adminUpdateHotel(pid(req), req.body);
    if (req.body?.status) {
      await logAdminAction({
        adminId: req.user!.id, action: 'HOTEL_STATUS_CHANGE' as any, targetType: 'Hotel', targetId: hotel.id,
        summary: `Set hotel "${hotel.name}" to ${hotel.status}`, metadata: { status: hotel.status },
      });
    }
    return hotel;
  }));

  adminRouter.post('/hotels/:id/reset-password', h(async (req) => {
    const r = await H.adminResetHotelPassword(pid(req), req.body?.password);
    await logAdminAction({
      adminId: req.user!.id, action: 'USER_PASSWORD_RESET' as any, targetType: 'Hotel', targetId: pid(req),
      summary: 'Reset hotel login password', metadata: {},
    });
    return r;
  }));

  adminRouter.get('/hotel-bookings', h((req) => H.listHotelBookings(qs(req.query.hotelId) ?? null, {
    status: qs(req.query.status), q: qs(req.query.q), page: qn(req.query.page), limit: qn(req.query.limit),
  })));
}