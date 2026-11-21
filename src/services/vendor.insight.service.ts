import { prisma } from '../config/prisma';
import { OrderStatus, PaymentMethod, Prisma } from '@prisma/client';

const r2 = (n: number) => Math.round(n * 100) / 100;
const dayStartUTC = (d = new Date()) => { const x = new Date(d); x.setUTCHours(0, 0, 0, 0); return x; };
const dayKey = (d: Date) => d.toISOString().slice(0, 10);

async function getVendor(userId: string) {
  const v = await prisma.vendor.findUnique({ where: { userId }, select: { id: true, status: true } });
  if (!v) throw new Error('Vendor profile not found');
  return v;
}

/* ───────── ANALYTICS ───────── */
export async function getAnalytics(userId: string, daysInput = 30) {
  const { id: vendorId } = await getVendor(userId);
  const days = Math.min(Math.max(Math.floor(daysInput) || 30, 1), 365);
  const from = dayStartUTC();
  from.setUTCDate(from.getUTCDate() - (days - 1));

  const orders = await prisma.order.findMany({
    where: { vendorId, createdAt: { gte: from } },
    select: {
      createdAt: true, subtotal: true, deliveryFee: true, orderStatus: true, paymentMethod: true, customerId: true,
      items: { select: { quantity: true, unitPrice: true, product: { select: { id: true, name: true, category: true } } } },
    },
  });

  const daily = Array.from({ length: days }, (_, i) => {
    const d = new Date(from); d.setUTCDate(from.getUTCDate() + i);
    return { date: dayKey(d), sales: 0, orders: 0 };
  });
  const dayIdx = new Map(daily.map((d, i) => [d.date, i]));
  const hours = Array(24).fill(0) as number[];
  const statuses: Record<string, number> = {};
  const payments: Record<string, { orders: number; sales: number }> = { CASH: { orders: 0, sales: 0 }, MOMO: { orders: 0, sales: 0 } };
  const products = new Map<string, { productId: string; name: string; qty: number; revenue: number }>();
  const categories = new Map<string, { category: string; qty: number; revenue: number }>();
  const customerOrders = new Map<string, number>();
  let sales = 0, delivered = 0, cancelled = 0;

  for (const o of orders) {
    statuses[o.orderStatus] = (statuses[o.orderStatus] || 0) + 1;
    hours[o.createdAt.getUTCHours()]++;
    const di = dayIdx.get(dayKey(o.createdAt));
    if (di !== undefined) daily[di].orders++;
    if (o.orderStatus === 'CANCELLED') { cancelled++; continue; }
    customerOrders.set(o.customerId, (customerOrders.get(o.customerId) || 0) + 1);
    payments[o.paymentMethod].orders++;
    if (o.orderStatus !== 'DELIVERED') continue;

    delivered++;
    sales += o.subtotal;
    payments[o.paymentMethod].sales += o.subtotal;
    if (di !== undefined) daily[di].sales += o.subtotal;
    for (const it of o.items) {
      const rev = it.unitPrice * it.quantity;
      const p = products.get(it.product.id) || { productId: it.product.id, name: it.product.name, qty: 0, revenue: 0 };
      p.qty += it.quantity; p.revenue += rev; products.set(it.product.id, p);
      const c = categories.get(it.product.category) || { category: it.product.category, qty: 0, revenue: 0 };
      c.qty += it.quantity; c.revenue += rev; categories.set(it.product.category, c);
    }
  }

  const customers = customerOrders.size;
  const repeat = [...customerOrders.values()].filter(n => n > 1).length;
  return {
    days,
    summary: {
      sales: r2(sales), orders: orders.length, delivered, cancelled,
      cancelRate: orders.length ? r2((cancelled / orders.length) * 100) : 0,
      avgOrderValue: delivered ? r2(sales / delivered) : 0,
      customers, repeatCustomers: repeat, repeatRate: customers ? r2((repeat / customers) * 100) : 0,
    },
    daily: daily.map(d => ({ ...d, sales: r2(d.sales) })),
    hours,
    statuses,
    payments: { CASH: { ...payments.CASH, sales: r2(payments.CASH.sales) }, MOMO: { ...payments.MOMO, sales: r2(payments.MOMO.sales) } },
    topProducts: [...products.values()].sort((a, b) => b.qty - a.qty).slice(0, 10).map(p => ({ ...p, revenue: r2(p.revenue) })),
    categories: [...categories.values()].sort((a, b) => b.revenue - a.revenue).map(c => ({ ...c, revenue: r2(c.revenue) })),
  };
}

/* ───────── PAGED ORDERS (server-side filters) ───────── */
export async function getOrdersPaged(userId: string, q: {
  status?: string; search?: string; payment?: string; from?: string; to?: string; page?: number; limit?: number;
}) {
  const { id: vendorId } = await getVendor(userId);
  const page = Math.max(1, Number(q.page) || 1);
  const limit = Math.min(50, Math.max(1, Number(q.limit) || 20));
  // Only values that exist in the enum are used, so PREPARING etc. won't crash before the migration.
  const statuses = (q.status || '').split(',').map(s => s.trim()).filter(s => s in OrderStatus) as OrderStatus[];
  const s = q.search?.trim();
  const to = q.to ? new Date(q.to) : null;
  if (to) to.setUTCHours(23, 59, 59, 999);

  const where: Prisma.OrderWhereInput = {
    vendorId,
    ...(statuses.length && { orderStatus: { in: statuses } }),
    ...(q.payment && q.payment in PaymentMethod && { paymentMethod: q.payment as PaymentMethod }),
    ...((q.from || to) && { createdAt: { ...(q.from && { gte: new Date(q.from) }), ...(to && { lte: to }) } }),
    ...(s && {
      OR: [
        { id: { endsWith: s.toLowerCase() } },
        { customer: { name: { contains: s, mode: 'insensitive' } } },
        { customer: { phone: { contains: s } } },
      ],
    }),
  };

  const [total, data] = await Promise.all([
    prisma.order.count({ where }),
    prisma.order.findMany({
      where, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit,
      include: {
        customer: { select: { name: true, phone: true } },
        rider: { select: { user: { select: { name: true, phone: true } } } },
        transaction: true,
        items: { include: { product: { select: { id: true, name: true, price: true, images: true } } } },
      },
    }),
  ]);
  return { data, total, page, pages: Math.max(1, Math.ceil(total / limit)) };
}

/* ───────── REVIEWS (store ratings + product reviews) ───────── */
export async function getReviews(userId: string, pageInput = 1, limit = 20) {
  const { id: vendorId } = await getVendor(userId);
  const page = Math.max(1, Number(pageInput) || 1);
  const [agg, dist, ratings, pAgg, productReviews] = await Promise.all([
    prisma.vendorRating.aggregate({ where: { vendorId }, _avg: { rating: true }, _count: { _all: true } }),
    prisma.vendorRating.groupBy({ by: ['rating'], where: { vendorId }, _count: { _all: true } }),
    prisma.vendorRating.findMany({
      where: { vendorId }, orderBy: { createdAt: 'desc' }, skip: (page - 1) * limit, take: limit,
      include: { customer: { select: { name: true } } },
    }),
    prisma.productReview.aggregate({ where: { product: { vendorId } }, _avg: { rating: true }, _count: { _all: true } }),
    prisma.productReview.findMany({
      where: { product: { vendorId } }, orderBy: { createdAt: 'desc' }, take: 50,
      include: { customer: { select: { name: true } }, product: { select: { id: true, name: true, images: true } } },
    }),
  ]);
  const distribution: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  dist.forEach(d => { distribution[d.rating] = d._count._all; });
  return {
    summary: { average: r2(agg._avg.rating || 0), count: agg._count._all, distribution },
    productSummary: { average: r2(pAgg._avg.rating || 0), count: pAgg._count._all },
    vendorRatings: ratings,
    productReviews,
  };
}

/* ───────── CUSTOMERS ───────── */
export async function getCustomers(userId: string) {
  const { id: vendorId } = await getVendor(userId);
  const groups = await prisma.order.groupBy({
    by: ['customerId'],
    where: { vendorId, orderStatus: { not: 'CANCELLED' } },
    _count: { _all: true }, _sum: { subtotal: true }, _max: { createdAt: true },
    orderBy: { _sum: { subtotal: 'desc' } },
    take: 100,
  });
  const users = await prisma.user.findMany({
    where: { id: { in: groups.map(g => g.customerId) } },
    select: { id: true, name: true, phone: true },
  });
  const byId = new Map(users.map(u => [u.id, u]));
  return groups.map(g => ({
    customerId: g.customerId,
    name: byId.get(g.customerId)?.name ?? 'Customer',
    phone: byId.get(g.customerId)?.phone ?? '',
    orders: g._count._all,
    totalSpent: r2(g._sum.subtotal || 0),
    lastOrderAt: g._max.createdAt,
  }));
}

/* ───────── PAUSE / RESUME ORDERS ───────── */
// Needs `acceptingOrders Boolean @default(true)` on Vendor (see notes). Separate from `status`,
// so a vendor can pause themselves without being able to undo an admin suspension.
// export async function setAcceptingOrders(userId: string, accepting: boolean) {
//   await getVendor(userId);
//   return prisma.vendor.update({ where: { userId }, data: { acceptingOrders: accepting }, select: { id: true, acceptingOrders: true } });
// }