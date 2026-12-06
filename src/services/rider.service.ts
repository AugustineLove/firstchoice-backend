import { prisma } from '../config/prisma';
import { Router, Response } from 'express';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { AuthRequest } from '../interface/auth-request.interface.ts';


export async function registerRider(
  userId: string,
  data: {
    bikeType: string;
    licenseNumber?: string;
  }
) {
  const existingRider = await prisma.rider.findUnique({ where: { userId } });
  if (existingRider) throw new Error('You already have a rider profile');

  const rider = await prisma.$transaction(async (tx) => {
    const newRider = await tx.rider.create({
      data: {
        userId,
        bikeType: data.bikeType.trim(),
        licenseNumber: data.licenseNumber?.trim() || null,
      },
    });

    await tx.user.update({
      where: { id: userId },
      data: { role: 'RIDER' },
    });

    return newRider;
  });

  return rider;
}

export async function getRiderProfile(riderId: string) {
  const rider = await prisma.rider.findUnique({
    where: { id: riderId },
    include: {
      user: {
        select: {
          name: true,
          phone: true,
          email: true,
          profileImage: true,
          status: true,
        },
      },
    },
  });

  if (!rider) throw new Error('Rider not found');
  return rider;
}

export async function getMyRiderProfile(userId: string) {
  const rider = await prisma.rider.findUnique({
    where: { userId },
    include: {
      user: {
        select: {
          name: true,
          phone: true,
          email: true,
          profileImage: true,
        },
      },
    },
  });

  if (!rider) throw new Error('No rider profile found for this account');
  return rider;
}

export async function toggleAvailability(
  userId: string,
  availability: 'ONLINE' | 'OFFLINE'
) {
  const rider = await prisma.rider.findUnique({ where: { userId } });
  if (!rider) throw new Error('Rider profile not found');

  return prisma.rider.update({
    where: { userId },
    data: { availability },
  });
}

export async function updateRiderLocation(
  userId: string,
  data: { latitude: number; longitude: number }
) {
  const rider = await prisma.rider.findUnique({ where: { userId } });
  if (!rider) throw new Error('Rider profile not found');

  return prisma.rider.update({
    where: { userId },
    data: {
      currentLatitude: data.latitude,
      currentLongitude: data.longitude,
    },
  });
}

export async function getAvailableRiders() {
  return prisma.rider.findMany({
    where: { availability: 'ONLINE' },
    include: {
      user: {
        select: { name: true, phone: true, profileImage: true },
      },
    },
    orderBy: { rating: 'desc' },
  });
}

export async function getRiderEarnings(userId: string) {
  const rider = await prisma.rider.findUnique({ where: { userId } });
  if (!rider) throw new Error('Rider profile not found');

  const startOfToday = new Date();
  startOfToday.setHours(0, 0, 0, 0);

  const [allOrders, allDeliveries, todayOrders, todayDeliveries] = await Promise.all([
    prisma.order.findMany({
      where: { riderId: rider.id, orderStatus: 'DELIVERED' },
      select: { deliveryFee: true },
    }),
    prisma.deliveryRequest.findMany({
      where: { assignedRiderId: rider.id, status: 'DELIVERED' },
      select: { estimatedFee: true },
    }),
    prisma.order.findMany({
      where: { riderId: rider.id, orderStatus: 'DELIVERED', updatedAt: { gte: startOfToday } },
      select: { deliveryFee: true },
    }),
    prisma.deliveryRequest.findMany({
      where: { assignedRiderId: rider.id, status: 'DELIVERED', updatedAt: { gte: startOfToday } },
      select: { estimatedFee: true },
    }),
  ]);

  const sum = (arr: (number | null)[]) => arr.reduce((s: number, n) => s + (n ?? 0), 0);

  const allOrdersEarnings      = sum(allOrders.map(o => o.deliveryFee));
  const allDeliveriesEarnings  = sum(allDeliveries.map(d => d.estimatedFee));
  const todayOrdersEarnings    = sum(todayOrders.map(o => o.deliveryFee));
  const todayDeliveriesEarnings = sum(todayDeliveries.map(d => d.estimatedFee));

  return {
    rating: rider.rating,
    allTime: {
      total:           allOrdersEarnings + allDeliveriesEarnings,
      orders:          allOrdersEarnings,
      deliveries:      allDeliveriesEarnings,
      ordersCount:     allOrders.length,
      deliveriesCount: allDeliveries.length,
    },
    today: {
      total:           todayOrdersEarnings + todayDeliveriesEarnings,
      orders:          todayOrdersEarnings,
      deliveries:      todayDeliveriesEarnings,
      ordersCount:     todayOrders.length,
      deliveriesCount: todayDeliveries.length,
    },
  };
}

export async function getRiderActiveJobs(userId: string) {
  const rider = await prisma.rider.findUnique({ where: { userId } });
  if (!rider) throw new Error('Rider profile not found');

  const [activeOrders, activeDeliveries] = await Promise.all([
    prisma.order.findMany({
      where: {
        riderId: rider.id,
        orderStatus: { in: ['RIDER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED'] },
      },
      include: {
        customer: { select: { name: true, phone: true } },
        vendor: { select: { businessName: true, address: true } },
        items: { include: { product: { select: { name: true } } } },
      },
    }),
    prisma.deliveryRequest.findMany({
      where: {
        assignedRiderId: rider.id,
        status: { in: ['ACCEPTED', 'PICKED_UP', 'IN_TRANSIT'] },
      },
      include: {
        customer: { select: { name: true, phone: true } },
      },
    }),
  ]);

  return { activeOrders, activeDeliveries };
}

export async function getRiderJobHistory(userId: string) {
  const rider = await prisma.rider.findUnique({ where: { userId } });
  if (!rider) throw new Error('Rider profile not found');

  const [completedOrders, completedDeliveries] = await Promise.all([
    prisma.order.findMany({
      where: { riderId: rider.id, orderStatus: 'DELIVERED' },
      include: {
        customer: { select: { name: true, phone: true } },
        vendor:   { select: { businessName: true, address: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    }),
    prisma.deliveryRequest.findMany({
      where: { assignedRiderId: rider.id, status: 'DELIVERED' },
      include: {
        customer: { select: { name: true, phone: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 50,
    }),
  ]);

  return { completedOrders, completedDeliveries };
}

function startOfDay(d: Date) { const x = new Date(d); x.setHours(0, 0, 0, 0); return x; }
function daysAgo(n: number) { const d = new Date(); d.setDate(d.getDate() - n); return startOfDay(d); }

export async function getRiderInsights(riderId: string) {
  const rider = await prisma.rider.findUnique({
    where: { id: riderId },
    include: { user: { select: { name: true, phone: true, email: true, profileImage: true, status: true, createdAt: true } } },
  });
  if (!rider) throw new Error('Rider not found');

  const since30    = daysAgo(30);
  const startToday = startOfDay(new Date());
  const startWeek  = daysAgo(7);

  const [
    allOrders, allDeliveries,
    ordersLast30, deliveriesLast30,
    activeOrders, activeDeliveries,
    cancelledOrders, cancelledDeliveries,
  ] = await Promise.all([
    prisma.order.findMany({
      where: { riderId },
      select: { id: true, orderStatus: true, deliveryFee: true, createdAt: true, updatedAt: true,
        vendor: { select: { businessName: true } }, customer: { select: { name: true } } },
    }),
    prisma.deliveryRequest.findMany({
      where: { assignedRiderId: riderId },
      select: { id: true, status: true, estimatedFee: true, type: true, createdAt: true, updatedAt: true,
        customer: { select: { name: true } } },
    }),
    prisma.order.findMany({ where: { riderId, orderStatus: 'DELIVERED', updatedAt: { gte: since30 } }, select: { deliveryFee: true, updatedAt: true } }),
    prisma.deliveryRequest.findMany({ where: { assignedRiderId: riderId, status: 'DELIVERED', updatedAt: { gte: since30 } }, select: { estimatedFee: true, updatedAt: true } }),
    prisma.order.count({ where: { riderId, orderStatus: { in: ['RIDER_ASSIGNED', 'PICKED_UP'] } } }),
    prisma.deliveryRequest.count({ where: { assignedRiderId: riderId, status: { in: ['ACCEPTED', 'PICKED_UP', 'IN_TRANSIT'] } } }),
    prisma.order.count({ where: { riderId, orderStatus: 'CANCELLED' } }),
    prisma.deliveryRequest.count({ where: { assignedRiderId: riderId, status: 'CANCELLED' } }),
  ]);

  const deliveredOrders     = allOrders.filter(o => o.orderStatus === 'DELIVERED');
  const deliveredDeliveries = allDeliveries.filter(d => d.status === 'DELIVERED');

  const totalDelivered  = deliveredOrders.length + deliveredDeliveries.length;
  const totalCancelled  = cancelledOrders + cancelledDeliveries;
  const totalJobsEver   = allOrders.length + allDeliveries.length;
  const completionRate  = totalJobsEver > 0 ? Math.round((totalDelivered / totalJobsEver) * 1000) / 10 : 0;

  const sum = (arr: (number | null | undefined)[]) => arr.reduce((s: number, n) => s + (n ?? 0), 0);
  const totalEarnings = sum(deliveredOrders.map(o => o.deliveryFee)) + sum(deliveredDeliveries.map(d => d.estimatedFee));

  const todayEarnings =
    sum(deliveredOrders.filter(o => o.updatedAt >= startToday).map(o => o.deliveryFee)) +
    sum(deliveredDeliveries.filter(d => d.updatedAt >= startToday).map(d => d.estimatedFee));

  const weekEarnings =
    sum(deliveredOrders.filter(o => o.updatedAt >= startWeek).map(o => o.deliveryFee)) +
    sum(deliveredDeliveries.filter(d => d.updatedAt >= startWeek).map(d => d.estimatedFee));

  // ── Daily earnings, last 30 days ──
  const dayMap: Record<string, { date: string; orders: number; deliveries: number; total: number; jobCount: number }> = {};
  for (let i = 29; i >= 0; i--) {
    const key = daysAgo(i).toISOString().slice(0, 10);
    dayMap[key] = { date: key, orders: 0, deliveries: 0, total: 0, jobCount: 0 };
  }
  for (const o of ordersLast30) {
    const key = startOfDay(o.updatedAt).toISOString().slice(0, 10);
    if (dayMap[key]) { dayMap[key].orders += o.deliveryFee ?? 0; dayMap[key].total += o.deliveryFee ?? 0; dayMap[key].jobCount += 1; }
  }
  for (const d of deliveriesLast30) {
    const key = startOfDay(d.updatedAt).toISOString().slice(0, 10);
    if (dayMap[key]) { dayMap[key].deliveries += d.estimatedFee ?? 0; dayMap[key].total += d.estimatedFee ?? 0; dayMap[key].jobCount += 1; }
  }
  const dailyEarnings = Object.values(dayMap);

  // ── Weekday performance, all-time delivered ──
  const weekdayCounts = [0, 0, 0, 0, 0, 0, 0];
  for (const o of deliveredOrders) weekdayCounts[o.updatedAt.getDay()]++;
  for (const d of deliveredDeliveries) weekdayCounts[d.updatedAt.getDay()]++;
  const WEEKDAY_LABELS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const weekdayBreakdown = WEEKDAY_LABELS.map((label, i) => ({ day: label, jobs: weekdayCounts[i] }));

  // ── Job type breakdown ──
  const jobTypeBreakdown = [
    { type: 'Marketplace Orders', count: allOrders.length },
    { type: 'Pickup Deliveries',  count: allDeliveries.filter(d => d.type === 'PICKUP').length },
    { type: 'Errands',            count: allDeliveries.filter(d => d.type === 'ERRAND').length },
  ];

  // ── Current status breakdown ──
  const statusCounts: Record<string, number> = {};
  for (const o of allOrders) statusCounts[o.orderStatus] = (statusCounts[o.orderStatus] || 0) + 1;
  for (const d of allDeliveries) statusCounts[d.status] = (statusCounts[d.status] || 0) + 1;
  const statusBreakdown = Object.entries(statusCounts).map(([status, count]) => ({ status, count }));

  // ── Recent activity feed ──
  const recentActivity = [
    ...allOrders.map(o => ({ id: o.id, kind: 'order' as const, status: o.orderStatus, amount: o.deliveryFee, counterparty: o.customer?.name, note: o.vendor?.businessName, date: o.updatedAt })),
    ...allDeliveries.map(d => ({ id: d.id, kind: 'delivery' as const, status: d.status, amount: d.estimatedFee, counterparty: d.customer?.name, note: d.type, date: d.updatedAt })),
  ].sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, 10);

  return {
    profile: {
      id: rider.id,
      name: rider.user.name,
      phone: rider.user.phone,
      email: rider.user.email,
      profileImage: rider.user.profileImage,
      accountStatus: rider.user.status,
      joined: rider.user.createdAt,
      bikeType: rider.bikeType,
      licenseNumber: rider.licenseNumber,
      availability: rider.availability,
      rating: rider.rating,
      currentLatitude: rider.currentLatitude,
      currentLongitude: rider.currentLongitude,
    },
    summary: {
      totalEarnings, todayEarnings, weekEarnings,
      totalJobsEver, totalDelivered, totalCancelled, completionRate,
      activeJobs: activeOrders + activeDeliveries,
    },
    charts: { dailyEarnings, weekdayBreakdown, jobTypeBreakdown, statusBreakdown },
    recentActivity,
  };
}

// ─── ADMIN: PAGINATED, FILTERABLE JOB HISTORY (orders + deliveries merged) ──
export async function getRiderJobsPaginated(riderId: string, filters: {
  page?: number; limit?: number; kind?: 'order' | 'delivery'; status?: string;
}) {
  const page  = filters.page || 1;
  const limit = filters.limit || 20;

  const [orders, deliveries] = await Promise.all([
    filters.kind === 'delivery' ? [] : prisma.order.findMany({
      where: { riderId, ...(filters.status && { orderStatus: filters.status as any }) },
      include: { customer: { select: { name: true, phone: true } }, vendor: { select: { businessName: true } } },
      orderBy: { createdAt: 'desc' },
    }),
    filters.kind === 'order' ? [] : prisma.deliveryRequest.findMany({
      where: { assignedRiderId: riderId, ...(filters.status && { status: filters.status as any }) },
      include: { customer: { select: { name: true, phone: true } } },
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  const merged = [
    ...orders.map(o => ({
      id: o.id, kind: 'order' as const, status: o.orderStatus,
      amount: o.deliveryFee, totalAmount: o.totalAmount,
      customer: o.customer, counterparty: o.vendor?.businessName,
      from: o.vendorAddress, to: o.deliveryAddress,
      createdAt: o.createdAt, updatedAt: o.updatedAt,
    })),
    ...deliveries.map(d => ({
      id: d.id, kind: 'delivery' as const, status: d.status,
      amount: d.estimatedFee, totalAmount: d.estimatedFee,
      customer: d.customer, counterparty: d.type,
      from: d.pickupAddress, to: d.destinationAddress,
      createdAt: d.createdAt, updatedAt: d.updatedAt,
    })),
  ].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

  const total = merged.length;
  const start = (page - 1) * limit;

  return {
    jobs: merged.slice(start, start + limit),
    pagination: { total, page, limit, totalPages: Math.ceil(total / limit) },
  };
}

const DAY = 86_400_000;

export type HistoryFilters = {
  page?: string | number;
  limit?: string | number;
  kind?: 'order' | 'delivery' | 'all';
  status?: 'finished' | 'completed' | 'cancelled' | 'active' | 'all';
  payment?: string;
  q?: string;
  from?: string; // YYYY-MM-DD (inclusive)
  to?: string;   // YYYY-MM-DD (inclusive)
  sort?: 'newest' | 'oldest';
};

const ORDER_STATUS: Record<string, string[] | undefined> = {
  finished: ['DELIVERED', 'CANCELLED'],
  completed: ['DELIVERED'],
  cancelled: ['CANCELLED'],
  active: ['RIDER_ASSIGNED', 'PICKED_UP', 'IN_TRANSIT', 'ARRIVED'],
  all: undefined,
};
const DELIVERY_STATUS: Record<string, string[] | undefined> = {
  finished: ['DELIVERED', 'CANCELLED'],
  completed: ['DELIVERED'],
  cancelled: ['CANCELLED'],
  active: ['ACCEPTED', 'PICKED_UP', 'IN_TRANSIT'],
  all: undefined,
};

// ─── helpers ────────────────────────────────────────────

async function riderIdOf(userId: string) {
  const r = await prisma.rider.findUnique({ where: { userId }, select: { id: true } });
  if (!r) throw new Error('Rider profile not found');
  return r.id;
}

const isDay = (s?: string) => !!s && /^\d{4}-\d{2}-\d{2}$/.test(s);

// Ghana is GMT+0, so UTC day boundaries == local day boundaries.
function parseRange(from?: string, to?: string) {
  const f = isDay(from) ? new Date(`${from}T00:00:00.000Z`) : null;
  const t = isDay(to) ? new Date(`${to}T23:59:59.999Z`) : null;
  if (f && t && t < f) throw new Error('"to" cannot be before "from"');
  return { from: f, to: t };
}
const dateWhere = (r: { from: Date | null; to: Date | null }) =>
  r.from || r.to
    ? { updatedAt: { ...(r.from && { gte: r.from }), ...(r.to && { lte: r.to }) } }
    : {};

function buildWheres(riderId: string, f: HistoryFilters) {
  const status = f.status && f.status in ORDER_STATUS ? f.status : 'finished';
  const range = parseRange(f.from, f.to);
  const q = f.q?.trim();
  const ci = q ? { contains: q, mode: 'insensitive' as const } : null;
  const payment = f.payment === 'CASH' || f.payment === 'MOMO' ? { paymentMethod: f.payment } : {};

  const os = ORDER_STATUS[status];
  const ds = DELIVERY_STATUS[status];

  const order: any = {
    riderId, ...dateWhere(range), ...payment,
    ...(os && { orderStatus: { in: os } }),
    ...(ci && {
      OR: [
        { id: ci }, { deliveryAddress: ci }, { vendorAddress: ci }, { recipientName: ci }, { notes: ci },
        { customer: { name: ci } }, { customer: { phone: ci } }, { vendor: { businessName: ci } },
      ],
    }),
  };
  const delivery: any = {
    assignedRiderId: riderId, ...dateWhere(range), ...payment,
    ...(ds && { status: { in: ds } }),
    ...(ci && {
      OR: [
        { id: ci }, { pickupAddress: ci }, { destinationAddress: ci }, { itemDescription: ci }, { recipientName: ci },
        { customer: { name: ci } }, { customer: { phone: ci } },
      ],
    }),
  };
  return { order, delivery, range };
}

const orderInclude = {
  customer: { select: { name: true, phone: true } },
  vendor: { select: { businessName: true, address: true } },
};
const deliveryInclude = { customer: { select: { name: true, phone: true } } };

// Flat shapes — keys match what the web/app normalizers already read.
const shapeOrder = (o: any) => ({
  kind: 'order' as const, id: o.id, orderStatus: o.orderStatus,
  deliveryFee: o.deliveryFee ?? 0, totalAmount: o.totalAmount ?? 0, subtotal: o.subtotal ?? 0,
  paymentMethod: o.paymentMethod, createdAt: o.createdAt, finishedAt: o.updatedAt,
  customerName: o.customer?.name ?? null, customerPhone: o.customer?.phone ?? null,
  recipientName: o.recipientName ?? null, recipientPhone: o.recipientPhone ?? null,
  vendorName: o.vendor?.businessName ?? null, vendorAddress: o.vendor?.address || o.vendorAddress || null,
  deliveryAddress: o.deliveryAddress, orderNote: o.notes ?? null,
  pickupLatitude: o.pickupLatitude, pickupLongitude: o.pickupLongitude,
  deliveryLatitude: o.deliveryLatitude, deliveryLongitude: o.deliveryLongitude,
});
const shapeDelivery = (d: any) => ({
  kind: 'delivery' as const, id: d.id, status: d.status, type: d.type,
  estimatedFee: d.estimatedFee ?? 0, itemsEstimatedTotal: d.itemsEstimatedTotal ?? 0,
  paymentMethod: d.paymentMethod, createdAt: d.createdAt, finishedAt: d.updatedAt,
  customerName: d.customer?.name ?? null, customerPhone: d.customer?.phone ?? null,
  recipientName: d.recipientName ?? null, recipientPhone: d.recipientPhone ?? null,
  pickupAddress: d.pickupAddress, destinationAddress: d.destinationAddress, itemDescription: d.itemDescription,
  pickupLatitude: d.pickupLatitude, pickupLongitude: d.pickupLongitude,
  destinationLatitude: d.destinationLatitude, destinationLongitude: d.destinationLongitude,
  errandItems: d.errandItems ?? [],
});

// Top-`take` from each table, merged + re-sorted → exact merged pagination.
async function fetchMerged(riderId: string, f: HistoryFilters, take: number) {
  const { order, delivery } = buildWheres(riderId, f);
  const dir = f.sort === 'oldest' ? 'asc' : 'desc';
  const [orders, deliveries] = await Promise.all([
    f.kind === 'delivery' ? ([] as any[]) : prisma.order.findMany({ where: order, include: orderInclude, orderBy: { updatedAt: dir }, take }),
    f.kind === 'order' ? ([] as any[]) : prisma.deliveryRequest.findMany({ where: delivery, include: deliveryInclude, orderBy: { updatedAt: dir }, take }),
  ]);
  const sign = dir === 'asc' ? 1 : -1;
  return [...orders.map(shapeOrder), ...deliveries.map(shapeDelivery)].sort(
    (a, b) => sign * (new Date(a.finishedAt).getTime() - new Date(b.finishedAt).getTime()),
  );
}

// ─── paginated list ─────────────────────────────────────

export async function listHistory(userId: string, f: HistoryFilters) {
  const riderId = await riderIdOf(userId);
  const page = Math.max(1, parseInt(String(f.page), 10) || 1);
  const limit = Math.min(50, Math.max(5, parseInt(String(f.limit), 10) || 20));
  const skip = (page - 1) * limit;
  const { order, delivery } = buildWheres(riderId, f);

  const [merged, oCount, dCount, oAgg, dAgg] = await Promise.all([
    fetchMerged(riderId, f, skip + limit),
    f.kind === 'delivery' ? 0 : prisma.order.count({ where: order }),
    f.kind === 'order' ? 0 : prisma.deliveryRequest.count({ where: delivery }),
    f.kind === 'delivery' ? null : prisma.order.aggregate({
      where: { AND: [order, { orderStatus: 'DELIVERED' }] }, _sum: { deliveryFee: true }, _count: { id: true },
    }),
    f.kind === 'order' ? null : prisma.deliveryRequest.aggregate({
      where: { AND: [delivery, { status: 'DELIVERED' }] }, _sum: { estimatedFee: true }, _count: { id: true },
    }),
  ]);

  const total = oCount + dCount;
  return {
    items: merged.slice(skip, skip + limit),
    pagination: { total, page, limit, totalPages: Math.max(1, Math.ceil(total / limit)), hasMore: skip + limit < total },
    // totals for the *filtered* set, not just this page
    totals: {
      count: total,
      delivered: (oAgg?._count.id ?? 0) + (dAgg?._count.id ?? 0),
      earnings: (oAgg?._sum.deliveryFee ?? 0) + (dAgg?._sum.estimatedFee ?? 0),
    },
  };
}

// ─── summary / analytics ────────────────────────────────

const sum = (xs: number[]) => xs.reduce((s, n) => s + n, 0);
const dayKey = (d: Date) => d.toISOString().slice(0, 10);
const monthKey = (d: Date) => d.toISOString().slice(0, 7);

export async function historySummary(userId: string, f: { from?: string; to?: string }) {
  const riderId = await riderIdOf(userId);
  const range = parseRange(f.from, f.to);
  const dw = dateWhere(range);

  const [orders, deliveries] = await Promise.all([
    prisma.order.findMany({
      where: { riderId, ...dw },
      select: { orderStatus: true, deliveryFee: true, paymentMethod: true, updatedAt: true },
    }),
    prisma.deliveryRequest.findMany({
      where: { assignedRiderId: riderId, ...dw },
      select: { status: true, estimatedFee: true, paymentMethod: true, type: true, updatedAt: true },
    }),
  ]);

  type Row = { kind: 'order' | 'delivery' | 'errand'; status: string; fee: number; pay: string; at: Date };
  const rows: Row[] = [
    ...orders.map((o): Row => ({ kind: 'order', status: o.orderStatus as string, fee: o.deliveryFee ?? 0, pay: o.paymentMethod as string, at: o.updatedAt })),
    ...deliveries.map((d): Row => ({ kind: d.type === 'ERRAND' ? 'errand' : 'delivery', status: d.status as string, fee: d.estimatedFee ?? 0, pay: d.paymentMethod as string, at: d.updatedAt })),
  ];

  const done = rows.filter((r) => r.status === 'DELIVERED');
  const cancelled = rows.filter((r) => r.status === 'CANCELLED').length;
  const active = rows.filter((r) => !['DELIVERED', 'CANCELLED', 'PENDING'].includes(r.status)).length;
  const earnings = sum(done.map((r) => r.fee));
  const finished = done.length + cancelled;

  const byKind = (['order', 'delivery', 'errand'] as const).map((k) => {
    const x = done.filter((r) => r.kind === k);
    return { kind: k, jobs: x.length, earnings: sum(x.map((r) => r.fee)) };
  });

  const payment = {
    cash: done.filter((r) => r.pay === 'CASH').length,
    momo: done.filter((r) => r.pay !== 'CASH').length,
  };

  const hours = Array(24).fill(0) as number[];
  const weekdays = Array(7).fill(0) as number[];
  const perDay: Record<string, { earnings: number; jobs: number }> = {};
  for (const r of done) {
    hours[r.at.getUTCHours()]++;
    weekdays[r.at.getUTCDay()]++;
    const k = dayKey(r.at);
    (perDay[k] ??= { earnings: 0, jobs: 0 });
    perDay[k].earnings += r.fee; perDay[k].jobs++;
  }
  const best = Object.entries(perDay).sort((a, b) => b[1].earnings - a[1].earnings)[0];

  // ── trend: daily up to 45 days, otherwise monthly ──
  const now = new Date();
  const end = range.to ?? now;
  const earliest = done.length ? new Date(Math.min(...done.map((r) => r.at.getTime()))) : end;
  const start = range.from ?? earliest;
  const spanDays = Math.max(1, Math.ceil((end.getTime() - start.getTime()) / DAY));
  const granularity: 'day' | 'month' = spanDays <= 45 ? 'day' : 'month';

  const pts = new Map<string, { key: string; earnings: number; jobs: number }>();
  if (granularity === 'day') {
    for (let t = Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate()); t <= end.getTime(); t += DAY) {
      const k = dayKey(new Date(t)); pts.set(k, { key: k, earnings: 0, jobs: 0 });
    }
  } else {
    let cur = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
    for (let i = 0; cur <= end && i < 120; i++) {
      const k = monthKey(cur); pts.set(k, { key: k, earnings: 0, jobs: 0 });
      cur = new Date(Date.UTC(cur.getUTCFullYear(), cur.getUTCMonth() + 1, 1));
    }
  }
  for (const r of done) {
    const p = pts.get(granularity === 'day' ? dayKey(r.at) : monthKey(r.at));
    if (p) { p.earnings += r.fee; p.jobs++; }
  }

  // ── previous period of equal length (only when both ends are set) ──
  let previous: { earnings: number; delivered: number } | null = null;
  if (range.from && range.to) {
    const span = range.to.getTime() - range.from.getTime() + 1;
    const pw = { updatedAt: { gte: new Date(range.from.getTime() - span), lte: new Date(range.from.getTime() - 1) } };
    const [po, pd] = await Promise.all([
      prisma.order.aggregate({ where: { riderId, orderStatus: 'DELIVERED', ...pw }, _sum: { deliveryFee: true }, _count: { id: true } }),
      prisma.deliveryRequest.aggregate({ where: { assignedRiderId: riderId, status: 'DELIVERED', ...pw }, _sum: { estimatedFee: true }, _count: { id: true } }),
    ]);
    previous = {
      earnings: (po._sum.deliveryFee ?? 0) + (pd._sum.estimatedFee ?? 0),
      delivered: po._count.id + pd._count.id,
    };
  }

  // Jobs I gave away via hand-over (safe if the JobHandoff migration isn't applied yet)
  const handedOver: number =
    (await (prisma as any).jobHandoff?.count({
      where: {
        fromRiderId: riderId, status: 'ACCEPTED',
        ...((range.from || range.to) && { resolvedAt: { ...(range.from && { gte: range.from }), ...(range.to && { lte: range.to }) } }),
      },
    }).catch(() => 0)) ?? 0;

  return {
    range: { from: range.from, to: range.to },
    totals: {
      earnings, delivered: done.length, cancelled, active, handedOver,
      completionRate: finished ? Math.round((done.length / finished) * 1000) / 10 : 0,
      avgPerJob: done.length ? Math.round((earnings / done.length) * 100) / 100 : 0,
    },
    previous,
    byKind,
    payment,
    peaks: { hours, weekdays },
    bestDay: best ? { date: best[0], ...best[1] } : null,
    trend: { granularity, points: [...pts.values()] },
  };
}

// ─── CSV export (for cash reconciliation / records) ─────

export async function exportHistoryCsv(userId: string, f: HistoryFilters) {
  const riderId = await riderIdOf(userId);
  const rows = (await fetchMerged(riderId, f, 5000)) as any[];
  const esc = (v: unknown) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['Date', 'Time', 'Type', 'ID', 'Status', 'Customer', 'Phone', 'From', 'To', 'Payment', 'Fee (GHS)', 'Earned (GHS)'];

  const lines = rows.map((r) => {
    const isOrder = r.kind === 'order';
    const status = isOrder ? r.orderStatus : r.status;
    const fee = isOrder ? r.deliveryFee : r.estimatedFee;
    const at = new Date(r.finishedAt);
    return [
      at.toISOString().slice(0, 10), at.toISOString().slice(11, 16),
      isOrder ? 'Marketplace order' : r.type === 'ERRAND' ? 'Errand' : 'Delivery',
      String(r.id).slice(-8).toUpperCase(), status, r.customerName, r.customerPhone,
      isOrder ? r.vendorAddress : r.pickupAddress, isOrder ? r.deliveryAddress : r.destinationAddress,
      r.paymentMethod, Number(fee || 0).toFixed(2), status === 'DELIVERED' ? Number(fee || 0).toFixed(2) : '0.00',
    ].map(esc).join(',');
  });
  return '\uFEFF' + [head.join(','), ...lines].join('\n'); // BOM so Excel reads UTF-8
}

// ─── routes ─────────────────────────────────────────────

const wrap = (fn: (req: AuthRequest, res: Response) => Promise<unknown>) =>
  async (req: AuthRequest, res: Response) => {
    try { await fn(req, res); }
    catch (e: any) { res.status(400).json({ success: false, message: e.message || 'Something went wrong' }); }
  };

export function registerRiderHistoryRoutes(router: Router) {
  const guard = [authenticate, authorize('RIDER')] as const;

  router.get('/me/history', ...guard, wrap(async (req, res) => {
    res.json({ success: true, data: await listHistory(req.user!.id, req.query as any) });
  }));

  router.get('/me/history/summary', ...guard, wrap(async (req, res) => {
    res.json({ success: true, data: await historySummary(req.user!.id, req.query as any) });
  }));

  router.get('/me/history/export', ...guard, wrap(async (req, res) => {
    const csv = await exportHistoryCsv(req.user!.id, req.query as any);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="rider-history-${new Date().toISOString().slice(0, 10)}.csv"`);
    res.send(csv);
  }));
}