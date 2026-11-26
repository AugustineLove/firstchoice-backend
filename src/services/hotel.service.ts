// src/services/hotel.service.ts
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { BookingStatus, Prisma, RoomStatus } from '@prisma/client';
import { prisma } from '../config/prisma';
import { notifyAdmins, notifyUser } from '../socket/socket.manager';
import { sendCustomerMessage } from './message.service';
import { LOGISTICS_MANAGER_NUMBERS } from '../utils/constants';
import * as NotificationService from './notification.service';

/* ═══════════════════════ HELPERS ═══════════════════════ */

type Db = Prisma.TransactionClient | typeof prisma;

const DAY = 86_400_000;
// Bookings in these states hold inventory.
const BLOCKING: BookingStatus[] = ['PENDING', 'CONFIRMED', 'CHECKED_IN'];
const MAX_NIGHTS = 30;
const MAX_ADVANCE_DAYS = 365;
const MAX_PENDING_PER_CUSTOMER = 3;

const TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  PENDING: ['CONFIRMED', 'REJECTED', 'CANCELLED'],
  CONFIRMED: ['CHECKED_IN', 'CANCELLED', 'NO_SHOW'],
  CHECKED_IN: ['COMPLETED'],
  COMPLETED: [],
  CANCELLED: [],
  REJECTED: [],
  NO_SHOW: [],
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const iso = (d: Date) => d.toISOString().slice(0, 10);
const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const pick = (src: Record<string, any>, keys: string[]) =>
  Object.fromEntries(keys.filter((k) => src[k] !== undefined).map((k) => [k, src[k]]));
const strArr = (v: unknown) => (Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean) : []);
const safe = (fn: () => unknown) => {
  try { Promise.resolve(fn()).catch(() => {}); } catch { /* never block a booking on an SMS/socket */ }
};

/** Ghana is UTC+0, so UTC midnight == local midnight. */
export function todayUTC() {
  const n = new Date();
  return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), n.getUTCDate()));
}

export function parseDay(v: unknown): Date {
  const s = String(v ?? '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) throw new Error('Dates must be in YYYY-MM-DD format');
  const d = new Date(`${s}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime())) throw new Error('Invalid date');
  return d;
}

function stayNights(checkIn: Date, checkOut: Date): Date[] {
  const n = Math.round((+checkOut - +checkIn) / DAY);
  if (n < 1) throw new Error('Check-out must be after check-in');
  if (n > MAX_NIGHTS) throw new Error(`Maximum stay is ${MAX_NIGHTS} nights`);
  return Array.from({ length: n }, (_, i) => new Date(+checkIn + i * DAY));
}

function assertBookableDates(checkIn: Date, checkOut: Date, allowToday = true) {
  const today = todayUTC();
  if (+checkIn < +today || (!allowToday && +checkIn === +today)) throw new Error('Check-in cannot be in the past');
  if (+checkIn > +today + MAX_ADVANCE_DAYS * DAY) throw new Error('Bookings open up to a year ahead');
  stayNights(checkIn, checkOut);
}

async function newBookingCode(db: Db): Promise<string> {
  const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
  for (let attempt = 0; attempt < 6; attempt++) {
    const code =
      'FC-H-' + Array.from(crypto.randomBytes(6)).map((b) => alphabet[b % alphabet.length]).join('');
    if (!(await db.hotelBooking.findUnique({ where: { code }, select: { id: true } }))) return code;
  }
  throw new Error('Could not generate a booking code, please try again');
}

/* ═══════════════════════ AVAILABILITY & PRICING ═══════════════════════ */

/** Rooms free for every night in [checkIn, checkOut). */
async function nightlyAvailability(
  db: Db,
  roomType: { id: string; totalRooms: number },
  checkIn: Date,
  checkOut: Date,
  excludeBookingId?: string,
) {
  const nights = stayNights(checkIn, checkOut);
  const lastNight = nights[nights.length - 1];
  const [bookings, blocks] = await Promise.all([
    db.hotelBooking.findMany({
      where: {
        roomTypeId: roomType.id,
        status: { in: BLOCKING },
        checkIn: { lt: checkOut },
        checkOut: { gt: checkIn },
        ...(excludeBookingId && { id: { not: excludeBookingId } }),
      },
      select: { checkIn: true, checkOut: true, rooms: true },
    }),
    db.roomBlock.findMany({
      where: { roomTypeId: roomType.id, startDate: { lte: lastNight }, endDate: { gte: checkIn } },
      select: { startDate: true, endDate: true, quantity: true },
    }),
  ]);

  return nights.map((n) => {
    const t = +n;
    const booked = bookings.filter((b) => +b.checkIn <= t && +b.checkOut > t).reduce((s, b) => s + b.rooms, 0);
    const blocked = blocks.filter((b) => +b.startDate <= t && +b.endDate >= t).reduce((s, b) => s + b.quantity, 0);
    return { date: iso(n), available: Math.max(0, roomType.totalRooms - booked - blocked) };
  });
}

async function priceStay(
  db: Db,
  roomType: { id: string; pricePerNight: number },
  hotel: { serviceChargePercent: number; taxPercent: number },
  nights: Date[],
  rooms: number,
) {
  const rates = await db.roomRate.findMany({
    where: { roomTypeId: roomType.id, startDate: { lte: nights[nights.length - 1] }, endDate: { gte: nights[0] } },
    orderBy: { createdAt: 'desc' }, // newest override wins
  });
  const breakdown = nights.map((n) => {
    const r = rates.find((x) => +x.startDate <= +n && +x.endDate >= +n);
    return { date: iso(n), price: r ? r.price : roomType.pricePerNight, label: r?.label ?? null };
  });
  const subtotal = round2(breakdown.reduce((s, b) => s + b.price, 0) * rooms);
  const serviceCharge = round2((subtotal * hotel.serviceChargePercent) / 100);
  const taxAmount = round2(((subtotal + serviceCharge) * hotel.taxPercent) / 100);
  return { breakdown, subtotal, serviceCharge, taxAmount, totalAmount: round2(subtotal + serviceCharge + taxAmount) };
}

async function prepareStay(
  db: Db,
  p: { hotelId: string; roomTypeId: string; checkIn: Date; checkOut: Date; guests: number; rooms: number },
) {
  const hotel = await db.hotel.findFirst({ where: { id: p.hotelId, status: 'ACTIVE' } });
  if (!hotel) throw new Error('Hotel not found');
  const roomType = await db.roomType.findFirst({ where: { id: p.roomTypeId, hotelId: p.hotelId, available: true } });
  if (!roomType) throw new Error('Room type not available');
  if (p.guests > roomType.capacity * p.rooms)
    throw new Error(`${roomType.name} sleeps ${roomType.capacity} per room. Add more rooms for ${p.guests} guests`);

  const nights = stayNights(p.checkIn, p.checkOut);
  const avail = await nightlyAvailability(db, roomType, p.checkIn, p.checkOut);
  const minAvail = Math.min(...avail.map((a) => a.available));
  const price = await priceStay(db, roomType, hotel, nights, p.rooms);
  return { hotel, roomType, nights, minAvail, avail, price };
}

function readStayInput(d: Record<string, any>) {
  const rooms = Number(d.rooms ?? 1);
  const guests = Number(d.guests ?? 1);
  if (!Number.isInteger(rooms) || rooms < 1 || rooms > 10) throw new Error('Rooms must be between 1 and 10');
  if (!Number.isInteger(guests) || guests < 1 || guests > 50) throw new Error('Guests must be between 1 and 50');
  const checkIn = parseDay(d.checkIn);
  const checkOut = parseDay(d.checkOut);
  return { rooms, guests, checkIn, checkOut };
}

/* ═══════════════════════ CUSTOMER: BROWSE ═══════════════════════ */

const hotelCardSelect = {
  id: true, name: true, area: true, address: true, images: true, amenities: true,
  rating: true, reviewCount: true, latitude: true, longitude: true, isFeatured: true,
  instantBooking: true, checkInTime: true, checkOutTime: true,
  roomTypes: {
    where: { available: true },
    select: { id: true, name: true, pricePerNight: true, capacity: true, totalRooms: true },
  },
} satisfies Prisma.HotelSelect;

export async function searchHotels(q: {
  search?: string; area?: string; checkIn?: string; checkOut?: string; guests?: number; rooms?: number;
  minPrice?: number; maxPrice?: number; amenities?: string[]; minRating?: number; sort?: string;
  page?: number; limit?: number;
}) {
  const page = q.page || 1;
  const limit = Math.min(q.limit || 20, 50);
  const search = q.search?.trim();
  const dated = !!(q.checkIn && q.checkOut);
  const checkIn = dated ? parseDay(q.checkIn) : null;
  const checkOut = dated ? parseDay(q.checkOut) : null;
  if (checkIn && checkOut) assertBookableDates(checkIn, checkOut);
  const guests = q.guests || 1;
  const rooms = q.rooms || 1;

  const hotels = await prisma.hotel.findMany({
    where: {
      status: 'ACTIVE',
      ...(q.area && { area: { equals: q.area, mode: 'insensitive' } }),
      ...(q.minRating && { rating: { gte: q.minRating } }),
      ...(q.amenities?.length && { amenities: { hasEvery: q.amenities } }),
      ...(search && {
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { area: { contains: search, mode: 'insensitive' } },
          { address: { contains: search, mode: 'insensitive' } },
        ],
      }),
    },
    select: hotelCardSelect,
    take: 200,
  });

  const cards = await Promise.all(
    hotels.map(async (h) => {
      let types = h.roomTypes.filter((t) => t.capacity * rooms >= guests);
      if (checkIn && checkOut) {
        const checked = await Promise.all(
          types.map(async (t) => {
            const a = await nightlyAvailability(prisma, t, checkIn, checkOut);
            return Math.min(...a.map((x) => x.available)) >= rooms ? t : null;
          }),
        );
        types = checked.filter(Boolean) as typeof types;
      }
      const { roomTypes, ...rest } = h;
      return {
        ...rest,
        startingPrice: types.length ? Math.min(...types.map((t) => t.pricePerNight)) : null,
        roomTypesAvailable: types.length,
        soldOut: types.length === 0,
      };
    }),
  );

  let out = cards.filter((c) => (dated ? !c.soldOut : c.startingPrice !== null));
  if (q.minPrice != null) out = out.filter((c) => (c.startingPrice ?? 0) >= q.minPrice!);
  if (q.maxPrice != null) out = out.filter((c) => (c.startingPrice ?? Infinity) <= q.maxPrice!);

  out.sort((a, b) => {
    if (q.sort === 'price_asc') return (a.startingPrice ?? 0) - (b.startingPrice ?? 0);
    if (q.sort === 'price_desc') return (b.startingPrice ?? 0) - (a.startingPrice ?? 0);
    if (q.sort === 'rating') return b.rating - a.rating || b.reviewCount - a.reviewCount;
    return Number(b.isFeatured) - Number(a.isFeatured) || b.rating - a.rating; // recommended
  });

  const total = out.length;
  return {
    hotels: out.slice((page - 1) * limit, page * limit),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

export async function getHotel(
  id: string,
  q: { checkIn?: string; checkOut?: string; guests?: number; rooms?: number } = {},
) {
  const hotel = await prisma.hotel.findFirst({
    where: { id, status: 'ACTIVE' },
    select: {
      id: true, name: true, description: true, address: true, area: true, latitude: true, longitude: true,
      phone: true, whatsapp: true, images: true, amenities: true, rating: true, reviewCount: true,
      checkInTime: true, checkOutTime: true, freeCancellationHours: true, instantBooking: true, policies: true,
      serviceChargePercent: true, taxPercent: true,
      roomTypes: { where: { available: true }, orderBy: [{ sortOrder: 'asc' }, { pricePerNight: 'asc' }] },
      reviews: {
        orderBy: { createdAt: 'desc' }, take: 20,
        select: { id: true, rating: true, comment: true, reply: true, repliedAt: true, createdAt: true, customer: { select: { name: true } } },
      },
    },
  });
  if (!hotel) throw new Error('Hotel not found');

  const dated = !!(q.checkIn && q.checkOut);
  const checkIn = dated ? parseDay(q.checkIn) : null;
  const checkOut = dated ? parseDay(q.checkOut) : null;
  const rooms = q.rooms || 1;

  const roomTypes = await Promise.all(
    hotel.roomTypes.map(async (t) => {
      if (!checkIn || !checkOut) return { ...t, roomsLeft: null, quote: null };
      const a = await nightlyAvailability(prisma, t, checkIn, checkOut);
      const price = await priceStay(prisma, t, hotel, stayNights(checkIn, checkOut), rooms);
      return { ...t, roomsLeft: Math.min(...a.map((x) => x.available)), quote: price };
    }),
  );

  return {
    ...hotel,
    roomTypes,
    reviews: hotel.reviews.map((r) => ({
      id: r.id, rating: r.rating, comment: r.comment, reply: r.reply, repliedAt: r.repliedAt, createdAt: r.createdAt,
      guestName: (r.customer?.name || 'Guest').split(' ')[0], // first name only
    })),
  };
}

export async function quoteStay(d: Record<string, any>) {
  const { rooms, guests, checkIn, checkOut } = readStayInput(d);
  assertBookableDates(checkIn, checkOut);
  const s = await prepareStay(prisma, { hotelId: String(d.hotelId), roomTypeId: String(d.roomTypeId), checkIn, checkOut, guests, rooms });
  return {
    hotelId: s.hotel.id, roomTypeId: s.roomType.id, roomTypeName: s.roomType.name,
    checkIn: iso(checkIn), checkOut: iso(checkOut), nights: s.nights.length, rooms, guests,
    roomsLeft: s.minAvail, bookable: s.minAvail >= rooms,
    serviceChargePercent: s.hotel.serviceChargePercent, taxPercent: s.hotel.taxPercent,
    ...s.price,
  };
}

/* ═══════════════════════ BOOKINGS (shared create) ═══════════════════════ */

const bookingInclude = {
  hotel: {
    select: {
      id: true, name: true, address: true, area: true, phone: true, whatsapp: true, images: true,
      latitude: true, longitude: true, checkInTime: true, checkOutTime: true, freeCancellationHours: true,
    },
  },
  roomType: { select: { id: true, name: true, images: true, capacity: true, bedType: true } },
  review: { select: { rating: true, comment: true, reply: true } },
};

export async function createBooking(
  actor: { customerId: string | null; source: 'APP' | 'WALK_IN' | 'PHONE'; hotelId?: string },
  d: Record<string, any>,
) {
  const hotelId = actor.hotelId ?? String(d.hotelId || '');
  const roomTypeId = String(d.roomTypeId || '');
  if (!hotelId || !roomTypeId) throw new Error('hotelId and roomTypeId are required');

  const { rooms, guests, checkIn, checkOut } = readStayInput(d);
  assertBookableDates(checkIn, checkOut);

  let guestName = String(d.guestName || '').trim();
  let guestPhone = String(d.guestPhone || '').trim();
  if (actor.customerId && (!guestName || !guestPhone)) {
    const u = await prisma.user.findUnique({ where: { id: actor.customerId }, select: { name: true, phone: true } });
    guestName ||= u?.name || '';
    guestPhone ||= u?.phone || '';
  }
  if (!guestName || !guestPhone) throw new Error('Guest name and phone are required');

  if (actor.customerId) {
    const open = await prisma.hotelBooking.count({ where: { customerId: actor.customerId, status: 'PENDING' } });
    if (open >= MAX_PENDING_PER_CUSTOMER) throw new Error('You have several bookings awaiting confirmation. Please wait for the hotel to respond');
  }

  const paymentMethod = d.paymentMethod === 'MOMO' ? 'MOMO' : 'CASH';

  const booking = await prisma.$transaction(
    async (tx) => {
      // Serialize concurrent bookings for this room type so two guests can't take the last room.
      await tx.$queryRaw`SELECT id FROM "RoomType" WHERE id = ${roomTypeId} FOR UPDATE`;

      const s = await prepareStay(tx, { hotelId, roomTypeId, checkIn, checkOut, guests, rooms });
      if (s.minAvail < rooms) {
        throw new Error(s.minAvail === 0 ? 'Sorry, this room is sold out for those dates' : `Only ${s.minAvail} room(s) left for those dates`);
      }

      const status: BookingStatus = actor.source !== 'APP' || s.hotel.instantBooking ? 'CONFIRMED' : 'PENDING';

      return tx.hotelBooking.create({
        data: {
          code: await newBookingCode(tx),
          source: actor.source,
          customerId: actor.customerId,
          hotelId, roomTypeId, checkIn, checkOut, nights: s.nights.length, guests, rooms,
          guestName, guestPhone,
          guestEmail: String(d.guestEmail || '').trim() || null,
          specialRequests: String(d.specialRequests || '').trim().slice(0, 500) || null,
          priceBreakdown: s.price.breakdown as any,
          subtotal: s.price.subtotal, serviceCharge: s.price.serviceCharge,
          taxAmount: s.price.taxAmount, totalAmount: s.price.totalAmount,
          paymentMethod, status,
        },
        include: bookingInclude,
      });
    },
    { timeout: 15000, maxWait: 15000 },
  );

  const owner = await prisma.hotel.findUnique({ where: { id: hotelId }, select: { ownerId: true, phone: true } });
  if (owner && actor.source === 'APP') {
    notifyUser(owner.ownerId, 'hotel:new_booking', { bookingId: booking.id, code: booking.code, timestamp: new Date() });
    notifyAdmins('admin:hotel_booking', { bookingId: booking.id, hotelId, timestamp: new Date() });
    const sms = `New hotel booking ${booking.code}: ${booking.guestName}, ${booking.roomType.name} x${booking.rooms}, ${iso(booking.checkIn)} to ${iso(booking.checkOut)}. Total GHS ${booking.totalAmount.toFixed(2)}. Open your FirstChoice Hotel dashboard to respond.`;
    // The hotel phone isn't a logistics manager — adjust `messageTo` to match your sendCustomerMessage signature.
    safe(() => sendCustomerMessage({ messageTo: owner.phone as any, messageFrom: 'FirstChoice', message: sms }));
    // safe(() => sendCustomerMessage({ messageTo: owner.phone, messageFrom: 'FirstChoice', message: `[Hotel] ${sms}` }));
    safe(() => NotificationService.notifyHotelNewBooking(booking.id));
    if (booking.status === 'CONFIRMED') {
      safe(() => NotificationService.notifyHotelBookingStatusChange(booking.id, 'CONFIRMED'));
    }
  }
  return booking;
}

/* ═══════════════════════ CUSTOMER: MY BOOKINGS ═══════════════════════ */

export async function myBookings(customerId: string) {
  return prisma.hotelBooking.findMany({
    where: { customerId }, orderBy: { createdAt: 'desc' }, take: 50, include: bookingInclude,
  });
}

export async function getMyBooking(id: string, customerId: string) {
  const b = await prisma.hotelBooking.findFirst({ where: { id, customerId }, include: bookingInclude });
  if (!b) throw new Error('Booking not found');
  return b;
}

export async function cancelMyBooking(id: string, customerId: string, reason?: string) {
  const b = await prisma.hotelBooking.findFirst({ where: { id, customerId }, include: { hotel: true } });
  if (!b) throw new Error('Booking not found');
  if (!['PENDING', 'CONFIRMED'].includes(b.status)) throw new Error('This booking can no longer be cancelled');

  const hoursToArrival = (+b.checkIn - Date.now()) / 3_600_000;
  const late = b.status === 'CONFIRMED' && hoursToArrival < b.hotel.freeCancellationHours;

  const updated = await prisma.hotelBooking.update({
    where: { id },
    data: {
      status: 'CANCELLED', cancelledAt: new Date(), cancelledBy: 'CUSTOMER',
      cancelReason: reason?.trim().slice(0, 300) || null, lateCancellation: late,
    },
    include: bookingInclude,
  });
  notifyUser(b.hotel.ownerId, 'hotel:booking_cancelled', { bookingId: id, code: b.code, late, timestamp: new Date() });
    safe(() => NotificationService.notifyHotelGuestCancelled(id, late));
  return { ...updated, lateCancellationNotice: late ? `Cancelled inside the ${b.hotel.freeCancellationHours}h free-cancellation window. The hotel may apply its policy.` : null };
}

export async function reviewBooking(customerId: string, bookingId: string, d: { rating: number; comment?: string }) {
  const rating = Number(d.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw new Error('Rating must be 1 to 5');
  const b = await prisma.hotelBooking.findFirst({ where: { id: bookingId, customerId } });
  if (!b) throw new Error('Booking not found');
  if (b.status !== 'COMPLETED') throw new Error('You can review a hotel after your stay is completed');
  const comment = d.comment?.trim().slice(0, 600) || null;

  await prisma.$transaction(async (tx) => {
    await tx.hotelReview.upsert({
      where: { bookingId },
      create: { hotelId: b.hotelId, customerId, bookingId, rating, comment },
      update: { rating, comment },
    });
    const agg = await tx.hotelReview.aggregate({ where: { hotelId: b.hotelId }, _avg: { rating: true }, _count: { id: true } });
    await tx.hotel.update({
      where: { id: b.hotelId },
      data: { rating: Math.round((agg._avg.rating ?? 0) * 10) / 10, reviewCount: agg._count.id },
    });
  });
  return getMyBooking(bookingId, customerId);
}

/** Cron helper: auto-cancel PENDING bookings the hotel never answered. Call every ~15 min. */
export async function expireStaleBookings(hours = 6) {
  const cutoff = new Date(Date.now() - hours * 3_600_000);
  const stale = await prisma.hotelBooking.findMany({
    where: { status: 'PENDING', createdAt: { lt: cutoff } }, select: { id: true, customerId: true, code: true },
  });
  if (!stale.length) return 0;
  await prisma.hotelBooking.updateMany({
    where: { id: { in: stale.map((s) => s.id) } },
    data: { status: 'CANCELLED', cancelledBy: 'SYSTEM', cancelledAt: new Date(), cancelReason: 'Hotel did not respond in time' },
  });
    for (const s of stale) {
    if (s.customerId) {
      notifyUser(s.customerId, 'hotel:booking_update', { bookingId: s.id, code: s.code, status: 'CANCELLED', timestamp: new Date() });
      safe(() => NotificationService.notifyHotelBookingExpired(s.id));
    }
  }
  return stale.length;
}

/* ═══════════════════════ HOTEL PORTAL ═══════════════════════ */

const portalBookingInclude = {
  customer: { select: { id: true, name: true, phone: true } },
  roomType: { select: { id: true, name: true } },
  review: { select: { rating: true, comment: true, reply: true } },
};

export async function getMyHotel(hotelId: string) {
  const hotel = await prisma.hotel.findUnique({ where: { id: hotelId } });
  if (!hotel) throw new Error('Hotel not found');
  return hotel;
}

export async function updateMyHotel(hotelId: string, d: Record<string, any>) {
  const payload = pick(d, [
    'name', 'description', 'address', 'area', 'phone', 'whatsapp', 'email', 'checkInTime', 'checkOutTime', 'policies', 'instantBooking',
  ]);
  if (d.images !== undefined) (payload as any).images = strArr(d.images);
  if (d.amenities !== undefined) (payload as any).amenities = strArr(d.amenities);
  for (const k of ['latitude', 'longitude']) if (d[k] !== undefined) (payload as any)[k] = num(d[k]);
  for (const k of ['serviceChargePercent', 'taxPercent']) {
    if (d[k] !== undefined) {
      const n = num(d[k]);
      if (n == null || n < 0 || n > 100) throw new Error(`${k} must be between 0 and 100`);
      (payload as any)[k] = n;
    }
  }
  if (d.freeCancellationHours !== undefined) {
    const n = num(d.freeCancellationHours);
    if (n == null || n < 0 || n > 720) throw new Error('Free cancellation hours must be 0 to 720');
    (payload as any).freeCancellationHours = Math.round(n);
  }
  for (const k of ['checkInTime', 'checkOutTime'])
    if ((payload as any)[k] !== undefined && !/^\d{2}:\d{2}$/.test((payload as any)[k])) throw new Error(`${k} must be HH:MM`);
  if ((payload as any).name !== undefined && !String((payload as any).name).trim()) throw new Error('Hotel name is required');
  // status/isFeatured/rating are admin-only and deliberately not editable here.
  return prisma.hotel.update({ where: { id: hotelId }, data: payload });
}

export async function hotelDashboard(hotelId: string) {
  const today = todayUTC();
  const tomorrow = new Date(+today + DAY);
  const monthStart = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 1));
  const since = new Date(+today - 13 * DAY);

  const [roomTypes, arrivals, departures, inHouse, pending, monthAgg, recent, upcoming] = await Promise.all([
    prisma.roomType.findMany({ where: { hotelId, available: true }, select: { totalRooms: true } }),
    prisma.hotelBooking.findMany({
      where: { hotelId, checkIn: today, status: { in: ['PENDING', 'CONFIRMED'] } },
      include: portalBookingInclude, orderBy: { createdAt: 'asc' },
    }),
    prisma.hotelBooking.findMany({
      where: { hotelId, checkOut: today, status: 'CHECKED_IN' }, include: portalBookingInclude,
    }),
    prisma.hotelBooking.aggregate({ where: { hotelId, status: 'CHECKED_IN' }, _sum: { rooms: true, guests: true }, _count: { id: true } }),
    prisma.hotelBooking.count({ where: { hotelId, status: 'PENDING' } }),
    prisma.hotelBooking.aggregate({
      where: { hotelId, status: { in: ['CHECKED_IN', 'COMPLETED'] }, checkIn: { gte: monthStart } },
      _sum: { totalAmount: true, amountPaid: true }, _count: { id: true },
    }),
    prisma.hotelBooking.findMany({
      where: { hotelId, createdAt: { gte: since } }, select: { createdAt: true, totalAmount: true, status: true },
    }),
    prisma.hotelBooking.findMany({
      where: { hotelId, status: { in: ['CONFIRMED', 'CHECKED_IN'] }, checkIn: { lt: new Date(+today + 7 * DAY) }, checkOut: { gt: today } },
      select: { checkIn: true, checkOut: true, rooms: true },
    }),
  ]);

  const capacity = roomTypes.reduce((s, r) => s + r.totalRooms, 0);
  const forecast = Array.from({ length: 7 }, (_, i) => {
    const t = +today + i * DAY;
    const booked = upcoming.filter((b) => +b.checkIn <= t && +b.checkOut > t).reduce((s, b) => s + b.rooms, 0);
    return { date: iso(new Date(t)), roomsBooked: booked, occupancyPercent: capacity ? Math.min(100, Math.round((booked / capacity) * 100)) : 0 };
  });

  const trend = Array.from({ length: 14 }, (_, i) => {
    const d = new Date(+since + i * DAY);
    const day = recent.filter((b) => iso(b.createdAt) === iso(d) && !['CANCELLED', 'REJECTED'].includes(b.status));
    return { date: iso(d), bookings: day.length, value: round2(day.reduce((s, b) => s + b.totalAmount, 0)) };
  });

  return {
    totalRooms: capacity,
    occupiedTonight: forecast[0].roomsBooked,
    occupancyPercent: forecast[0].occupancyPercent,
    inHouse: { bookings: inHouse._count.id, rooms: inHouse._sum.rooms ?? 0, guests: inHouse._sum.guests ?? 0 },
    pendingRequests: pending,
    arrivalsToday: arrivals,
    departuresToday: departures,
    month: { stays: monthAgg._count.id, revenue: monthAgg._sum.totalAmount ?? 0, collected: monthAgg._sum.amountPaid ?? 0 },
    forecast,
    trend,
    tomorrow: iso(tomorrow),
  };
}

export async function listHotelBookings(
  hotelId: string | null,
  f: { status?: string; from?: string; to?: string; q?: string; roomTypeId?: string; page?: number; limit?: number },
) {
  const page = f.page || 1;
  const limit = Math.min(f.limit || 25, 100);
  const q = f.q?.trim();
  if (f.status && !(Object.keys(TRANSITIONS) as string[]).includes(f.status)) throw new Error('Invalid status');
  const where: Prisma.HotelBookingWhereInput = {
    ...(hotelId && { hotelId }),
    ...(f.status && { status: f.status as BookingStatus }),
    ...(f.roomTypeId && { roomTypeId: f.roomTypeId }),
    ...((f.from || f.to) && { checkIn: { ...(f.from && { gte: parseDay(f.from) }), ...(f.to && { lte: parseDay(f.to) }) } }),
    ...(q && {
      OR: [
        { code: { contains: q, mode: 'insensitive' } },
        { guestName: { contains: q, mode: 'insensitive' } },
        { guestPhone: { contains: q } },
      ],
    }),
  };
  const [bookings, total] = await Promise.all([
    prisma.hotelBooking.findMany({
      where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit,
      include: { ...portalBookingInclude, hotel: { select: { id: true, name: true } } },
    }),
    prisma.hotelBooking.count({ where }),
  ]);
  return { bookings, pagination: { total, page, limit, totalPages: Math.ceil(total / limit) } };
}

async function ownBooking(hotelId: string, id: string) {
  const b = await prisma.hotelBooking.findFirst({ where: { id, hotelId } });
  if (!b) throw new Error('Booking not found');
  return b;
}

export async function getHotelBooking(hotelId: string, id: string) {
  const b = await prisma.hotelBooking.findFirst({
    where: { id, hotelId }, include: { ...portalBookingInclude, hotel: { select: { id: true, name: true } } },
  });
  if (!b) throw new Error('Booking not found');
  const rooms = b.assignedRoomIds.length
    ? await prisma.room.findMany({ where: { id: { in: b.assignedRoomIds } }, select: { id: true, number: true } })
    : [];
  return { ...b, assignedRooms: rooms };
}

export async function updateBookingStatus(
  hotelId: string, id: string, newStatus: string,
  opts: { reason?: string; roomIds?: string[]; markPaid?: boolean; notes?: string } = {},
) {
  if (!(Object.keys(TRANSITIONS) as string[]).includes(newStatus)) throw new Error('Invalid status');
  const status = newStatus as BookingStatus;
  const b = await ownBooking(hotelId, id);
  if (!TRANSITIONS[b.status].includes(status)) throw new Error(`Cannot move a booking from ${b.status} to ${status}`);
  const today = todayUTC();
  if (status === 'CHECKED_IN' && +b.checkIn > +today) throw new Error('Guest cannot check in before the arrival date');
  if (status === 'NO_SHOW' && +b.checkIn > +today) throw new Error('Arrival date has not passed yet');
  if (['REJECTED', 'CANCELLED'].includes(status) && !opts.reason?.trim()) throw new Error('Please give a reason so the guest understands');

  const updated = await prisma.$transaction(async (tx) => {
    const data: Prisma.HotelBookingUpdateInput = { status };
    if (opts.notes !== undefined) data.notes = opts.notes.trim().slice(0, 500) || null;

    if (status === 'CHECKED_IN') {
      const ids = Array.from(new Set(opts.roomIds ?? []));
      if (ids.length) {
        if (ids.length !== b.rooms) throw new Error(`Assign exactly ${b.rooms} room(s)`);
        const found = await tx.room.findMany({ where: { id: { in: ids }, hotelId, roomTypeId: b.roomTypeId } });
        if (found.length !== ids.length) throw new Error('One or more rooms do not match this room type');
        const bad = found.find((r) => r.status === 'OCCUPIED' || r.status === 'MAINTENANCE');
        if (bad) throw new Error(`Room ${bad.number} is ${bad.status.toLowerCase()}`);
        await tx.room.updateMany({ where: { id: { in: ids } }, data: { status: 'OCCUPIED' } });
        data.assignedRoomIds = ids;
      }
      data.checkedInAt = new Date();
    }

    if (status === 'COMPLETED') {
      data.checkedOutAt = new Date();
      if (b.assignedRoomIds.length) await tx.room.updateMany({ where: { id: { in: b.assignedRoomIds } }, data: { status: 'DIRTY' } });
      if (opts.markPaid !== false && b.paymentStatus !== 'PAID') {
        data.amountPaid = b.totalAmount;
        data.paymentStatus = 'PAID';
      }
    }

    if (['CANCELLED', 'REJECTED', 'NO_SHOW'].includes(status)) {
      data.cancelledAt = new Date();
      data.cancelledBy = 'HOTEL';
      data.cancelReason = opts.reason?.trim().slice(0, 300) || (status === 'NO_SHOW' ? 'Guest did not arrive' : null);
    }

    return tx.hotelBooking.update({ where: { id }, data, include: portalBookingInclude });
  });

  if (updated.customer) {
    notifyUser(updated.customer.id, 'hotel:booking_update', {
      bookingId: id, code: b.code, status, reason: opts.reason ?? null, timestamp: new Date(),
    });
  }
    safe(() => NotificationService.notifyHotelBookingStatusChange(id, status, opts.reason));
  return updated;
}

export async function saveBookingNotes(hotelId: string, id: string, notes: unknown) {
  await ownBooking(hotelId, id);
  return prisma.hotelBooking.update({ where: { id }, data: { notes: String(notes ?? '').trim().slice(0, 500) || null } });
}

export async function recordPayment(hotelId: string, id: string, d: { amount: unknown; method?: string }) {
  const b = await ownBooking(hotelId, id);
  const amount = num(d.amount);
  if (amount == null || amount <= 0) throw new Error('Enter a payment amount above 0');
  if (['CANCELLED', 'REJECTED', 'NO_SHOW'].includes(b.status)) throw new Error('This booking is not payable');
  const paid = round2(b.amountPaid + amount);
  if (paid > b.totalAmount + 0.001) throw new Error(`That is more than the balance (GHS ${(b.totalAmount - b.amountPaid).toFixed(2)})`);
  return prisma.hotelBooking.update({
    where: { id },
    data: {
      amountPaid: paid,
      paymentStatus: paid >= b.totalAmount ? 'PAID' : 'PENDING',
      ...(d.method && { paymentMethod: d.method === 'MOMO' ? 'MOMO' : 'CASH' }),
    },
    include: portalBookingInclude,
  });
}

export async function createWalkIn(hotelId: string, d: Record<string, any>) {
  return createBooking({ customerId: null, source: d.source === 'PHONE' ? 'PHONE' : 'WALK_IN', hotelId }, d);
}

/* ── Room types ── */

async function ownRoomType(hotelId: string, id: string) {
  const rt = await prisma.roomType.findFirst({ where: { id, hotelId } });
  if (!rt) throw new Error('Room type not found');
  return rt;
}

function roomTypePayload(d: Record<string, any>, creating: boolean) {
  const p: Record<string, any> = pick(d, ['name', 'description', 'bedType', 'breakfastIncluded', 'available']);
  if (d.images !== undefined) p.images = strArr(d.images);
  if (d.amenities !== undefined) p.amenities = strArr(d.amenities);
  const ints: [string, number][] = [['capacity', 1], ['totalRooms', 1], ['sizeSqm', 1], ['sortOrder', 0]];
  for (const [k, min] of ints) {
    if (d[k] === undefined || (d[k] === null && k === 'sizeSqm')) { if (d[k] === null) p[k] = null; continue; }
    const n = num(d[k]);
    if (n == null || !Number.isInteger(n) || n < min) throw new Error(`${k} must be a whole number of ${min} or more`);
    p[k] = n;
  }
  if (d.pricePerNight !== undefined) {
    const n = num(d.pricePerNight);
    if (n == null || n <= 0) throw new Error('Price per night must be above 0');
    p.pricePerNight = n;
  }
  if (creating) {
    if (!String(p.name || '').trim()) throw new Error('Room type name is required');
    if (p.pricePerNight == null) throw new Error('Price per night is required');
  }
  if (p.name !== undefined) p.name = String(p.name).trim();
  return p;
}

export const listRoomTypes = (hotelId: string) =>
  prisma.roomType.findMany({
    where: { hotelId }, orderBy: [{ sortOrder: 'asc' }, { pricePerNight: 'asc' }],
    include: { _count: { select: { rooms: true } } },
  });

export const createRoomType = (hotelId: string, d: Record<string, any>) =>
  prisma.roomType.create({ data: { ...(roomTypePayload(d, true) as any), hotelId } });

export async function updateRoomType(hotelId: string, id: string, d: Record<string, any>) {
  await ownRoomType(hotelId, id);
  return prisma.roomType.update({ where: { id }, data: roomTypePayload(d, false) });
}

export async function deleteRoomType(hotelId: string, id: string) {
  await ownRoomType(hotelId, id);
  const used = await prisma.hotelBooking.count({ where: { roomTypeId: id } });
  if (used) {
    // History must stay intact — hide it from sale instead.
    await prisma.roomType.update({ where: { id }, data: { available: false } });
    return { deleted: false, hidden: true, message: 'This room type has booking history, so it was hidden from guests instead of deleted' };
  }
  await prisma.roomType.delete({ where: { id } });
  return { deleted: true };
}

/* ── Physical rooms & housekeeping ── */

export const listRooms = (hotelId: string) =>
  prisma.room.findMany({
    where: { hotelId }, orderBy: [{ number: 'asc' }],
    include: { roomType: { select: { id: true, name: true } } },
  });

export async function createRooms(hotelId: string, d: { roomTypeId: string; numbers: string[]; floor?: string }) {
  await ownRoomType(hotelId, d.roomTypeId);
  const numbers = Array.from(new Set(strArr(d.numbers)));
  if (!numbers.length) throw new Error('Give at least one room number');
  if (numbers.length > 200) throw new Error('Add up to 200 rooms at a time');
  const r = await prisma.room.createMany({
    data: numbers.map((number) => ({ hotelId, roomTypeId: d.roomTypeId, number, floor: d.floor?.trim() || null })),
    skipDuplicates: true,
  });
  return { created: r.count, skipped: numbers.length - r.count };
}

export async function updateRoom(hotelId: string, id: string, d: Record<string, any>) {
  const room = await prisma.room.findFirst({ where: { id, hotelId } });
  if (!room) throw new Error('Room not found');
  const p: Record<string, any> = pick(d, ['number', 'floor', 'notes']);
  if (d.status !== undefined) {
    if (!['CLEAN', 'DIRTY', 'OCCUPIED', 'MAINTENANCE'].includes(d.status)) throw new Error('Invalid room status');
    p.status = d.status as RoomStatus;
  }
  if (d.roomTypeId !== undefined) { await ownRoomType(hotelId, d.roomTypeId); p.roomTypeId = d.roomTypeId; }
  return prisma.room.update({ where: { id }, data: p });
}

export async function deleteRoom(hotelId: string, id: string) {
  const room = await prisma.room.findFirst({ where: { id, hotelId } });
  if (!room) throw new Error('Room not found');
  if (room.status === 'OCCUPIED') throw new Error('Room is occupied right now');
  await prisma.room.delete({ where: { id } });
  return { deleted: true };
}

/* ── Seasonal rates & blocks ── */

function readRange(d: Record<string, any>) {
  const startDate = parseDay(d.startDate);
  const endDate = parseDay(d.endDate);
  if (+endDate < +startDate) throw new Error('End date must be on or after the start date');
  if (+endDate - +startDate > 366 * DAY) throw new Error('Range is too long');
  return { startDate, endDate };
}

export async function listRates(hotelId: string, roomTypeId: string) {
  await ownRoomType(hotelId, roomTypeId);
  return prisma.roomRate.findMany({ where: { roomTypeId, endDate: { gte: todayUTC() } }, orderBy: { startDate: 'asc' } });
}
export async function addRate(hotelId: string, roomTypeId: string, d: Record<string, any>) {
  await ownRoomType(hotelId, roomTypeId);
  const price = num(d.price);
  if (price == null || price <= 0) throw new Error('Price must be above 0');
  return prisma.roomRate.create({ data: { roomTypeId, label: d.label?.trim() || null, price, ...readRange(d) } });
}
export async function deleteRate(hotelId: string, id: string) {
  const r = await prisma.roomRate.findFirst({ where: { id, roomType: { hotelId } } });
  if (!r) throw new Error('Rate not found');
  await prisma.roomRate.delete({ where: { id } });
  return { deleted: true };
}

export async function listBlocks(hotelId: string, roomTypeId: string) {
  await ownRoomType(hotelId, roomTypeId);
  return prisma.roomBlock.findMany({ where: { roomTypeId, endDate: { gte: todayUTC() } }, orderBy: { startDate: 'asc' } });
}
export async function addBlock(hotelId: string, roomTypeId: string, d: Record<string, any>) {
  const rt = await ownRoomType(hotelId, roomTypeId);
  const quantity = Math.round(num(d.quantity) ?? rt.totalRooms);
  if (quantity < 1 || quantity > rt.totalRooms) throw new Error(`Quantity must be 1 to ${rt.totalRooms}`);
  return prisma.roomBlock.create({ data: { roomTypeId, quantity, reason: d.reason?.trim() || null, ...readRange(d) } });
}
export async function deleteBlock(hotelId: string, id: string) {
  const r = await prisma.roomBlock.findFirst({ where: { id, roomType: { hotelId } } });
  if (!r) throw new Error('Block not found');
  await prisma.roomBlock.delete({ where: { id } });
  return { deleted: true };
}

/* ── Availability calendar ── */

export async function hotelCalendar(hotelId: string, fromStr: string, toStr: string) {
  const from = parseDay(fromStr);
  const toInclusive = parseDay(toStr);
  const checkOut = new Date(+toInclusive + DAY);
  if (Math.round((+checkOut - +from) / DAY) > 62) throw new Error('Calendar range is limited to 62 days');
  const hotel = await prisma.hotel.findUniqueOrThrow({ where: { id: hotelId } });
  const types = await prisma.roomType.findMany({ where: { hotelId }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] });

  return Promise.all(
    types.map(async (t) => {
      const nights = stayNights(from, checkOut);
      const [avail, price] = await Promise.all([
        nightlyAvailability(prisma, t, from, checkOut),
        priceStay(prisma, t, hotel, nights, 1),
      ]);
      return {
        roomTypeId: t.id, name: t.name, totalRooms: t.totalRooms, available: t.available,
        days: avail.map((a, i) => ({ date: a.date, roomsLeft: a.available, price: price.breakdown[i].price, rateLabel: price.breakdown[i].label })),
      };
    }),
  );
}

/* ── Reviews ── */

export const listHotelReviews = (hotelId: string) =>
  prisma.hotelReview.findMany({
    where: { hotelId }, orderBy: { createdAt: 'desc' }, take: 100,
    select: {
      id: true, rating: true, comment: true, reply: true, repliedAt: true, createdAt: true,
      customer: { select: { name: true } }, booking: { select: { code: true } },
    },
  });

export async function replyToReview(hotelId: string, reviewId: string, reply: string) {
  const text = String(reply || '').trim().slice(0, 500);
  if (!text) throw new Error('Reply cannot be empty');
  const r = await prisma.hotelReview.findFirst({ where: { id: reviewId, hotelId } });
  if (!r) throw new Error('Review not found');
  return prisma.hotelReview.update({ where: { id: reviewId }, data: { reply: text, repliedAt: new Date() } });
}

/* ═══════════════════════ ADMIN ═══════════════════════ */

export async function adminCreateHotel(d: Record<string, any>) {
  const name = String(d.name || '').trim();
  const phone = String(d.phone || '').trim();
  const address = String(d.address || '').trim();
  const ownerEmail = String(d.ownerEmail || '').trim().toLowerCase();
  const ownerPassword = String(d.ownerPassword || '');
  if (!name || !phone || !address) throw new Error('Hotel name, phone and address are required');
  if (!/^\S+@\S+\.\S+$/.test(ownerEmail)) throw new Error('A valid owner email is required (it is the hotel login)');
  if (ownerPassword.length < 8) throw new Error('Password must be at least 8 characters');

  const ownerPhone = String(d.ownerPhone || phone).trim();
  if (await prisma.user.findFirst({ where: { OR: [{ email: { equals: ownerEmail, mode: 'insensitive' } }, { phone: ownerPhone }] } }))
    throw new Error('That email or phone is already registered to another account');

  const passwordHash = await bcrypt.hash(ownerPassword, 10);
  return prisma.$transaction(async (tx) => {
    const owner = await tx.user.create({
      data: { name: String(d.ownerName || name).trim(), phone: ownerPhone, email: ownerEmail, passwordHash, role: 'HOTEL' },
    });
    return tx.hotel.create({
      data: {
        ownerId: owner.id, name, phone, address,
        area: d.area?.trim() || null, description: d.description?.trim() || null,
        email: ownerEmail, whatsapp: d.whatsapp?.trim() || null,
        latitude: num(d.latitude), longitude: num(d.longitude),
        status: d.status === 'ACTIVE' ? 'ACTIVE' : 'DRAFT',
      },
      include: { owner: { select: { id: true, name: true, email: true } } },
    });
  });
}

export const adminListHotels = (status?: string) =>
  prisma.hotel.findMany({
    where: status ? { status: status as any } : {}, orderBy: { createdAt: 'desc' },
    include: { owner: { select: { name: true, email: true, phone: true } }, _count: { select: { roomTypes: true, bookings: true } } },
  });

export async function adminGetHotel(id: string) {
  const hotel = await prisma.hotel.findUnique({
    where: { id },
    include: {
      owner: { select: { id: true, name: true, email: true, phone: true, status: true } },
      roomTypes: { orderBy: { pricePerNight: 'asc' }, select: { id: true, name: true, pricePerNight: true, capacity: true, totalRooms: true, available: true } },
      _count: { select: { rooms: true, reviews: true } },
    },
  });
  if (!hotel) throw new Error('Hotel not found');
  const [byStatus, revenue] = await Promise.all([
    prisma.hotelBooking.groupBy({ by: ['status'], where: { hotelId: id }, _count: { id: true } }),
    prisma.hotelBooking.aggregate({ where: { hotelId: id, status: { in: ['CHECKED_IN', 'COMPLETED'] } }, _sum: { totalAmount: true } }),
  ]);
  return {
    ...hotel,
    bookingsByStatus: Object.fromEntries(byStatus.map((g) => [g.status, g._count.id])),
    revenue: revenue._sum.totalAmount ?? 0,
  };
}

export async function adminUpdateHotel(id: string, d: Record<string, any>) {
  const p: Record<string, any> = pick(d, ['name', 'description', 'address', 'area', 'phone', 'whatsapp', 'isFeatured', 'instantBooking']);
  if (d.status !== undefined) {
    if (!['DRAFT', 'ACTIVE', 'INACTIVE'].includes(d.status)) throw new Error('Invalid status');
    if (d.status === 'ACTIVE') {
      const sellable = await prisma.roomType.count({ where: { hotelId: id, available: true } });
      if (!sellable) throw new Error('Add at least one room type before activating the hotel');
    }
    p.status = d.status;
  }
  return prisma.hotel.update({ where: { id }, data: p });
}

export async function adminResetHotelPassword(hotelId: string, newPassword: string) {
  if (String(newPassword || '').length < 8) throw new Error('Password must be at least 8 characters');
  const hotel = await prisma.hotel.findUnique({ where: { id: hotelId }, select: { ownerId: true } });
  if (!hotel) throw new Error('Hotel not found');
  await prisma.user.update({ where: { id: hotel.ownerId }, data: { passwordHash: await bcrypt.hash(newPassword, 10) } });
  return { reset: true };
}