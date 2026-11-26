import * as admin from 'firebase-admin';
import { prisma } from '../config/prisma';
import path from 'path';
import { notifyRiders } from '../socket/socket.manager';
// import { sendTelegramToMany } from './telegram.service';

const app =
  admin.apps.length > 0
    ? admin.app()
    : // This converts the string to a valid JSON object
    admin.initializeApp({
      credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_KEY!)) 
    });


export default app;

// ─── Core send function ───────────────────────────────────

interface PushPayload {
  title: string;
  body: string;
  data?: Record<string, string>;
  imageUrl?: string;
}

function cleanString(str: any): string {
  if (typeof str !== 'string') return String(str || '');

  return str
    // 1. Normalize unicode characters into standard forms
    .normalize("NFC")
    // 2. Replace stylistic em-dashes or en-dashes with a standard plain hyphen
    .replace(/[\u2014\u2013]/g, "-")
    // 3. Strip out invisible control characters (ASCII 0-31 and 127)
    .replace(/[\x00-\x1F\x7F]/g, "")
    .trim();
}

async function sendToUser(userId: string, payload: PushPayload) {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { fcmToken: true, webFcmToken: true },
  });

  const tokens = [user?.fcmToken, user?.webFcmToken].filter(Boolean).map(cleanString);
  if (!tokens.length) return false;

  const safeTitle = cleanString(payload.title);
  const safeBody = cleanString(payload.body);
  const safeData: Record<string, string> = {};
  if (payload.data) {
    for (const [k, v] of Object.entries(payload.data)) {
      safeData[k] = cleanString(v);
    }
  }

  // Save first so the push can carry the notification id.
  // A failed save must never block the push itself.
  let notificationId: string | undefined;
  try {
    const saved = await prisma.notification.create({
      data: {
        userId,
        type: safeData.type ?? null,
        title: safeTitle,
        body: safeBody,
        data: { ...safeData },
      },
      select: { id: true },
    });
    notificationId = saved.id;
  } catch (e) {
    console.error('[notif] save failed', e);
  }

  // FCM data values must be strings; this goes only in the push, not the DB row
  const pushData: Record<string, string> = notificationId
    ? { ...safeData, notificationId }
    : safeData;

  const results = await Promise.allSettled(tokens.map((token) =>
    app.messaging().send({
      token,
      notification: { title: safeTitle, body: safeBody },
      data: pushData,
      android: { priority: 'high', notification: { channelId: 'firstchoice_channel', priority: 'high' } },
      apns: { payload: { aps: { sound: 'default', badge: 1 } } },
      webpush: { fcmOptions: { link: safeData.screen ? `/${safeData.screen}` : '/' } },
    })
  ));

  results.forEach((r, i) => {
    if (r.status === 'rejected') {
      console.error(`[push] send failed for user ${userId}, token ${tokens[i]?.slice(0, 12)}...:`, r.reason?.code, r.reason?.message);
      if (r.reason?.code === 'messaging/registration-token-not-registered') {
        const field = tokens[i] === user!.fcmToken ? 'fcmToken' : 'webFcmToken';
        prisma.user.update({ where: { id: userId }, data: { [field]: null } }).catch(() => {});
      }
    } else {
      console.log(`[push] sent OK to user ${userId}, token ${tokens[i]?.slice(0, 12)}...`);
    }
  });

  return results.some((r) => r.status === 'fulfilled');
}

const hotelBookingData = (bookingId: string, code: string, status: string) => ({
  type: 'HOTEL_BOOKING_STATUS',
  bookingId,
  code,
  status,
  screen: 'hotel_booking_detail',
});

/** Customer push whenever the hotel changes a booking's status. Walk-ins (no customerId) are skipped. */
export async function notifyHotelBookingStatusChange(
  bookingId: string,
  newStatus: string,
  reason?: string | null,
): Promise<void> {
  const b = await prisma.hotelBooking.findUnique({
    where: { id: bookingId },
    select: {
      id: true, code: true, customerId: true,
      hotel: { select: { name: true } },
    },
  });
  if (!b || !b.customerId) return;

  const hotel = b.hotel.name;
  const why = reason?.trim() ? ` Reason: ${reason.trim()}` : '';

  const MESSAGES: Record<string, { title: string; body: string }> = {
    CONFIRMED:  { title: '✅ Booking Confirmed', body: `${hotel} confirmed your booking ${b.code}. See you soon!` },
    REJECTED:   { title: '❌ Booking Declined', body: `${hotel} could not accept booking ${b.code}.${why}` },
    CANCELLED:  { title: '❌ Booking Cancelled', body: `${hotel} cancelled booking ${b.code}.${why}` },
    CHECKED_IN: { title: '🏨 Checked In', body: `Welcome to ${hotel}! Enjoy your stay.` },
    COMPLETED:  { title: '🎉 Stay Completed', body: `Thanks for staying at ${hotel}. Tap to leave a review.` },
    NO_SHOW:    { title: '⚠️ Marked as No-Show', body: `${hotel} marked booking ${b.code} as a no-show.` },
  };

  const msg = MESSAGES[newStatus];
  if (!msg) return;

  await sendToUser(b.customerId, { ...msg, data: hotelBookingData(b.id, b.code, newStatus) });
}

/** Customer push when the system auto-cancels a booking the hotel never answered. */
export async function notifyHotelBookingExpired(bookingId: string): Promise<void> {
  const b = await prisma.hotelBooking.findUnique({
    where: { id: bookingId },
    select: { id: true, code: true, customerId: true, hotel: { select: { name: true } } },
  });
  if (!b?.customerId) return;
  await sendToUser(b.customerId, {
    title: '⏱️ Booking Expired',
    body: `${b.hotel.name} did not respond to booking ${b.code} in time, so it was cancelled. Try another room or hotel.`,
    data: hotelBookingData(b.id, b.code, 'CANCELLED'),
  });
}

/** Hotel owner push: new app booking. */
export async function notifyHotelNewBooking(bookingId: string): Promise<void> {
  const b = await prisma.hotelBooking.findUnique({
    where: { id: bookingId },
    select: {
      id: true, code: true, guestName: true, rooms: true, status: true,
      roomType: { select: { name: true } },
      hotel: { select: { ownerId: true } },
    },
  });
  if (!b) return;
  await sendToUser(b.hotel.ownerId, {
    title: b.status === 'PENDING' ? '🏨 New Booking Request' : '🏨 New Booking',
    body: `${b.guestName} booked ${b.roomType.name} x${b.rooms} (${b.code})`,
    data: { type: 'HOTEL_NEW_BOOKING', bookingId: b.id, code: b.code, screen: 'hotel_bookings' },
  });
}

/** Hotel owner push: guest cancelled. */
export async function notifyHotelGuestCancelled(bookingId: string, late: boolean): Promise<void> {
  const b = await prisma.hotelBooking.findUnique({
    where: { id: bookingId },
    select: { id: true, code: true, guestName: true, hotel: { select: { ownerId: true } } },
  });
  if (!b) return;
  await sendToUser(b.hotel.ownerId, {
    title: '❌ Booking Cancelled by Guest',
    body: `${b.guestName} cancelled ${b.code}${late ? ' (inside the free-cancellation window)' : ''}.`,
    data: { type: 'HOTEL_BOOKING_CANCELLED', bookingId: b.id, code: b.code, screen: 'hotel_bookings' },
  });
}

async function sendToMany(userIds: string[], payload: PushPayload): Promise<void> {
  await Promise.allSettled(userIds.map(id => sendToUser(id, payload)));
}

async function sendToRole(role: 'VENDOR' | 'RIDER' | 'ADMIN', payload: PushPayload): Promise<void> {
  const users = await prisma.user.findMany({
    where: { role, status: 'ACTIVE', fcmToken: { not: null } },
    select: { id: true },
  });
  await sendToMany(users.map(u => u.id), payload);
}

// ─── ORDER NOTIFICATIONS ──────────────────────────────────

export async function notifyNewOrder(orderId: string): Promise<void> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      vendor:   { include: { user: { select: { id: true } } } },
      customer: { select: { name: true } },
      items:    { include: { product: { select: { name: true } } } },
    },
  });
  if (!order) return;

  const itemSummary = order.items
    .slice(0, 2)
    .map(i => i.product.name)
    .join(', ')
    + (order.items.length > 2 ? ` +${order.items.length - 2} more` : '');

  await sendToUser(order.vendor.user.id, {
    title: 'New Order',
    body:  `${order.customer.name} ordered ${itemSummary} GHS ${order.subtotal.toFixed(2)}`,
    data:  { type: 'NEW_ORDER', orderId, screen: 'orders' },
  });

  // → Admin
  await sendToRole('ADMIN', {
    title: '📦 New Order Received',
    body:  `From ${order.customer.name} at ${order.vendor.businessName} — GHS ${order.totalAmount.toFixed(2)}`,
    data:  { type: 'NEW_ORDER', orderId, screen: 'admin_orders' },
  });
}
  

    function notifyRidersOfJob(order: {
      id: string;
      deliveryAddress: string;
      notes: string | null;
      deliveryFee: number;
      paymentMethod: string;
      recipientName: string | null;
      recipientPhone: string | null;
      createdAt: Date;
    }, vendorAddress: string | null | undefined) {
      notifyRiders('delivery:new_request', {
        type: 'NEW_DELIVERY',
        orderId: order.id,
        pickupAddress: vendorAddress,
        destinationAddress: order.deliveryAddress,
        itemDescription: order.notes,
        estimatedFee: order.deliveryFee,
        paymentMethod: order.paymentMethod,
        customer: {
          name: order.recipientName,
          phone: order.recipientPhone,
        },
        createdAt: order.createdAt,
      });
    }

export async function notifyOrderStatusChange(
  orderId: string,
  newStatus: string
): Promise<void> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      customer: { select: { id: true, name: true } },
      vendor:   { include: { user: { select: { id: true } } } },
      rider:    { include: { user: { select: { id: true, name: true } } } },
      items:    { include: { product: { select: { name: true } } } },
    },
  });
  if (!order) return;

  const STATUS_MESSAGES: Record<string, { title: string; body: string }> = {
  ACCEPTED:         { title: '✅ Order Accepted', body: `${order.vendor.businessName} accepted your order!` },
  PREPARING:        { title: '👨‍🍳 Being Prepared', body: `${order.vendor.businessName} is preparing your order.` },
  READY_FOR_PICKUP: { title: '📦 Ready for Pickup', body: 'Your order is ready and waiting for a rider.' },
  RIDER_ASSIGNED:   { title: '🛵 Rider Assigned', body: `${order.rider?.user.name ?? 'A rider'} is coming to pick up your order!` },
  PICKED_UP:        { title: '🛵 Order Picked Up', body: 'Your order has been picked up and is on the way!' },
  IN_TRANSIT:      { title: '🛵 Order Coming To You', body: 'Your order is on the way to you.'},
  ARRIVED:          { title: '📍 Rider Has Arrived', body: 'Your rider is outside — please come collect your order!' }, // ← new
  DELIVERED:        { title: '🎉 Order Delivered!', body: `Your order from ${order.vendor.businessName} has been delivered. Enjoy!` },
  CANCELLED:        { title: '❌ Order Cancelled', body: `Your order from ${order.vendor.businessName} was cancelled.` },
};

  const msg = STATUS_MESSAGES[newStatus];
  if (!msg) return;

  const baseData = { type: 'ORDER_STATUS', orderId, status: newStatus, screen: 'order_detail' };

  // → Customer always gets notified
  await sendToUser(order.customerId, {
    ...msg,
    data: baseData,
  });

  const itemSummary = order.items.slice(0, 2).map(i => i.product.name).join(', ')
    + (order.items.length > 2 ? ` +${order.items.length - 2} more` : '');


  const admins = await prisma.user.findMany({
    where: { role: 'ADMIN', telegramChatId: { not: null } },
    select: { telegramChatId: true },
  });
  // await sendTelegramToMany(
  //   admins.map(a => a.telegramChatId!),
  //   `📦 <b>New Order</b>\nFrom ${order.customer.name} at ${order.vendor.businessName}\nItems: ${itemSummary}\nTotal: GHS ${order.totalAmount.toFixed(2)}\nOrder #${orderId.slice(-6).toUpperCase()}`
  // );

  // → Vendor gets notified on rider assignment, pickup, delivery, cancel
  if (['RIDER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED', 'DELIVERED', 'CANCELLED'].includes(newStatus)) {
  const vendorMessages: Record<string, { title: string; body: string }> = {
    RIDER_ASSIGNED: { title: '🛵 Rider On The Way', body: `${order.rider?.user.name} is heading to pick up order #${orderId.slice(-6).toUpperCase()}` },
    PICKED_UP:      { title: '✅ Order Picked Up', body: `Order #${orderId.slice(-6).toUpperCase()} has been picked up.` },
    IN_TRANSIT:      { title: '✅ Order Coming To You', body: `Order #${orderId.slice(-6).toUpperCase()} has been picked up and is on the way to you.` },
    ARRIVED:         { title: '📍 Rider Arrived', body: `Rider has arrived with order #${orderId.slice(-6).toUpperCase()}.` }, // ← new
    DELIVERED:      { title: '🎉 Order Delivered', body: `Order #${orderId.slice(-6).toUpperCase()} was delivered successfully!` },
    CANCELLED:      { title: '❌ Order Cancelled', body: `Order #${orderId.slice(-6).toUpperCase()} was cancelled.` },
  };
  const vendorMsg = vendorMessages[newStatus];
  if (vendorMsg) {
    await sendToUser(order.vendor.user.id, { ...vendorMsg, data: { ...baseData, screen: 'vendor_orders' } });
  }
}

  // → Rider gets notified when assigned
  if (newStatus === 'RIDER_ASSIGNED' && order.rider) {
    await sendToUser(order.rider.user.id, {
      title: '🛒 New Delivery Job!',
      body:  `You've been assigned to deliver order #${orderId.slice(-6).toUpperCase()}. Head to ${order.vendor.businessName} now!`,
      data:  { type: 'RIDER_ASSIGNED', orderId, screen: 'active_jobs' },
    });
  }
}

// ─── DELIVERY NOTIFICATIONS ───────────────────────────────

export async function notifyNewDelivery(deliveryId: string): Promise<void> {
  const delivery = await prisma.deliveryRequest.findUnique({
    where: { id: deliveryId },
    include: { customer: { select: { name: true } } },
  });
  if (!delivery) return;

  // → All online riders
  const onlineRiders = await prisma.rider.findMany({
    where: { availability: 'ONLINE' },
    include: { user: { select: { id: true } } },
  });

  await sendToMany(onlineRiders.map(r => r.user.id), {
    title: '🚀 New Delivery Request!',
    body:  `${delivery.itemDescription} — GHS ${delivery.estimatedFee.toFixed(2)} • Tap to accept`,
    data:  { type: 'NEW_DELIVERY', deliveryId, screen: 'available_deliveries' },
  });

  // → Admin
  await sendToRole('ADMIN', {
    title: '📦 New Delivery Request',
    body:  `From ${delivery.customer.name} — ${delivery.pickupAddress} → ${delivery.destinationAddress}`,
    data:  { type: 'NEW_DELIVERY', deliveryId, screen: 'admin_deliveries' },
  });
}

export async function notifyDeliveryStatusChange(
  deliveryId: string,
  newStatus: string
): Promise<void> {
  const delivery = await prisma.deliveryRequest.findUnique({
    where: { id: deliveryId },
    include: {
      customer: { select: { id: true, name: true } },
      rider:    { include: { user: { select: { id: true, name: true } } } },
    },
  });
  if (!delivery) return;

  const DELIVERY_MESSAGES: Record<string, { title: string; body: string }> = {
    ACCEPTED:   { title: '🛵 Rider Accepted!', body: `${delivery.rider?.user.name ?? 'A rider'} accepted your delivery request!` },
    PICKED_UP:  { title: '📦 Item Picked Up', body: 'Your item has been picked up and is on the way!' },
    IN_TRANSIT: { title: '🛵 In Transit', body: 'Your delivery is on the way to you!' },
    DELIVERED:  { title: '✅ Delivered!', body: 'Your delivery has been completed successfully!' },
    CANCELLED:  { title: '❌ Delivery Cancelled', body: 'Your delivery request was cancelled.' },
  };

  const msg = DELIVERY_MESSAGES[newStatus];
  if (!msg) return;

  await sendToUser(delivery.customerId, {
    ...msg,
    data: { type: 'DELIVERY_STATUS', deliveryId, status: newStatus, screen: 'delivery_detail' },
  });

   const [onlineRiders, admins] = await Promise.all([
    prisma.rider.findMany({
      where: { availability: 'ONLINE', user: { telegramChatId: { not: null } } },
      include: { user: { select: { telegramChatId: true } } },
    }),
    prisma.user.findMany({
      where: { role: 'ADMIN', telegramChatId: { not: null } },
      select: { telegramChatId: true },
    }),
  ]);

  const chatIds = [
    ...onlineRiders.map(r => r.user.telegramChatId!),
    ...admins.map(a => a.telegramChatId!),
  ];

  // await sendTelegramToMany(
  //   chatIds,
  //   `🚀 <b>New Delivery Request</b>\nFrom ${delivery.customer.name}\n${delivery.pickupAddress} → ${delivery.destinationAddress}\nFee: GHS ${delivery.estimatedFee.toFixed(2)}\nTap to accept in the app.`
  // );

}

// ─── VENDOR NOTIFICATIONS ─────────────────────────────────

export async function notifyVendorApproved(vendorUserId: string, businessName: string): Promise<void> {
  await sendToUser(vendorUserId, {
    title: '🎉 Store Approved!',
    body:  `${businessName} is now live on FirstChoice. Customers can find and order from you!`,
    data:  { type: 'VENDOR_APPROVED', screen: 'vendor_dashboard' },
  });
}

export async function notifyVendorPendingApproval(businessName: string): Promise<void> {
  await sendToRole('ADMIN', {
    title: '🏪 New Vendor Registration',
    body:  `${businessName} is waiting for approval. Review and approve from the admin panel.`,
    data:  { type: 'VENDOR_PENDING', screen: 'admin_vendors' },
  });
}

// ─── ERRAND NOTIFICATIONS ─────────────────────────────────

export async function notifyNewErrand(errandId: string): Promise<void> {
  const errand = await prisma.errand.findUnique({
    where: { id: errandId },
    include: { customer: { select: { name: true } } },
  });
  if (!errand) return;

  const onlineRiders = await prisma.rider.findMany({
    where: { availability: 'ONLINE' },
    include: { user: { select: { id: true } } },
  });

  await sendToMany(onlineRiders.map(r => r.user.id), {
    title: '🏃 New Errand Request!',
    body:  `${errand.description.slice(0, 60)} — Budget: GHS ${errand.budget.toFixed(2)}`,
    data:  { type: 'NEW_ERRAND', errandId, screen: 'errands' },
  });
}

export async function notifyErrandStatusChange(
  errandId: string,
  newStatus: string,
  customerId: string
): Promise<void> {
  const ERRAND_MESSAGES: Record<string, { title: string; body: string }> = {
    ACCEPTED:    { title: '✅ Errand Accepted', body: 'A rider accepted your errand request!' },
    IN_PROGRESS: { title: '🏃 Errand In Progress', body: 'Your errand is being handled!' },
    COMPLETED:   { title: '🎉 Errand Completed!', body: 'Your errand has been completed successfully!' },
    CANCELLED:   { title: '❌ Errand Cancelled', body: 'Your errand was cancelled.' },
  };

  const msg = ERRAND_MESSAGES[newStatus];
  if (msg) {
    await sendToUser(customerId, {
      ...msg,
      data: { type: 'ERRAND_STATUS', errandId, status: newStatus, screen: 'errands' },
    });
  }
}

// ─── FCM TOKEN MANAGEMENT ─────────────────────────────────

export async function updateFcmToken(userId: string, token: string): Promise<void> {
  await prisma.user.update({
    where: { id: userId },
    data: { fcmToken: token },
  });
}

// notification.service.ts
export async function notifyRidersNewOrder(orderId: string): Promise<void> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: { vendor: { select: { businessName: true } } },
  });
  if (!order) return;

  const onlineRiders = await prisma.rider.findMany({
    where: { availability: 'ONLINE' },
    include: { user: { select: { id: true } } },
  });
  if (!onlineRiders.length) return;

  await sendToMany(onlineRiders.map(r => r.user.id), {
    title: '🚀 New Order Request!',
    body: `${order.vendor.businessName} — GHS ${order.deliveryFee?.toFixed(2) ?? '0.00'} delivery fee • Tap to accept`,
    data: { type: 'NEW_DELIVERY', orderId: order.id, screen: 'available_deliveries' },
  });
}

// ─── BROADCAST NOTIFICATIONS ──────────────────────────────

export async function sendBroadcastNotification(payload: {
  title: string;
  body: string;
  role?: 'CUSTOMER' | 'VENDOR' | 'RIDER'; // omit = everyone
}): Promise<{ total: number }> {
  const users = await prisma.user.findMany({
    where: {
      status: 'ACTIVE',
      ...(payload.role && { role: payload.role }),
      OR: [{ webFcmToken: { not: null } }, { fcmToken: { not: null } }],
    },
    select: { id: true },
  });

  await sendToMany(users.map(u => u.id), {
    title: payload.title,
    body: payload.body,
    data: { type: 'BROADCAST', screen: 'home' },
  });

  return { total: users.length };
}