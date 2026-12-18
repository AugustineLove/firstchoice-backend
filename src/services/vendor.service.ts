import { prisma } from '../config/prisma';
import * as NotificationService from './notification.service';
import { isWithinHours } from '../utils/hours.util';


const RAIL_SIZE = 8;
const MAX_CATEGORY_RAILS = 6;

const toNum = (v?: string | null) => {
  const n = Number(v);
  return v != null && v !== '' && Number.isFinite(n) ? n : null;
};

function distanceKm(lat1: number, lng1: number, lat2: number, lng2: number) {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) * Math.cos((lat2 * Math.PI) / 180) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

const titleCase = (s: string) =>
  s.trim().toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

const railTitle = (key: string) =>
  titleCase(key.replace(/-/g, ' ')).replace(/\bAnd\b/g, '&');

export async function getHomeFeed(opts: { lat?: number; lng?: number }) {
  const [vendors, vendorCategories] = await Promise.all([
    prisma.vendor.findMany({
      where: { status: 'ACTIVE' },
      select: {
        id: true, businessName: true, businessType: true, address: true,
        logo: true, openingHours: true, rating: true, status: true,
        latitude: true, longitude: true,
      },
    }),

    prisma.product.groupBy({
      by: ['vendorId', 'category', 'subCategory'],
      where: { available: true, vendor: { status: 'ACTIVE' } },
    }),
  ]);

  const hasUserPos = opts.lat != null && opts.lng != null;

  const byId = new Map(
    vendors.map((v) => {
      const vLat = toNum(v.latitude);
      const vLng = toNum(v.longitude);
      const dist =
        hasUserPos && vLat != null && vLng != null
          ? distanceKm(opts.lat!, opts.lng!, vLat, vLng)
          : null;
      const { latitude, longitude, ...rest } = v;
      return [
        v.id,
        { ...rest, isOpen: isWithinHours(v.openingHours as any), distanceKm: dist },
      ];
    })
  );

  const rails: { key: string; title: string; total: number; vendors: any[] }[] = [];
  const byRating = (a: any, b: any) => b.rating - a.rating;

  // Nearby
  if (hasUserPos) {
    const near = [...byId.values()]
      .filter((v) => v.distanceKm != null)
      .sort((a, b) => a.distanceKm! - b.distanceKm!);
    if (near.length) {
      rails.push({ key: 'nearby', title: 'Near you', total: near.length, vendors: near.slice(0, RAIL_SIZE) });
    }
  }

  // Popular
  const popular = [...byId.values()].sort(byRating);
  if (popular.length) {
    rails.push({ key: 'popular', title: 'Popular', total: popular.length, vendors: popular.slice(0, RAIL_SIZE) });
  }

  const groups = new Map<string, { title: string; vendorIds: Set<string> }>();
  for (const row of vendorCategories) {
  const key = (row.subCategory ?? row.category).trim().toLowerCase();
  if (!key || key === 'other') continue;
  if (!groups.has(key)) groups.set(key, { title: railTitle(key), vendorIds: new Set() });
  groups.get(key)!.vendorIds.add(row.vendorId);
}

  const categoryRails = [...groups.entries()]
    .sort((a, b) => b[1].vendorIds.size - a[1].vendorIds.size) // biggest categories first
    .slice(0, MAX_CATEGORY_RAILS)
    .map(([key, g]) => {
      const list = [...g.vendorIds]
        .map((id) => byId.get(id))
        .filter(Boolean)
        .sort(hasUserPos ? (a: any, b: any) => (a.distanceKm ?? 1e9) - (b.distanceKm ?? 1e9) : byRating);
      return { key, title: g.title, total: list.length, vendors: list.slice(0, RAIL_SIZE) };
    });

  return [...rails, ...categoryRails];
}

export async function getAllVendors(filters: {
  businessType?: string;
  category?: string;
  search?: string;
  page?: number;
  limit?: number;
}) {
  const where = {
    status: 'ACTIVE' as const,
    ...(filters.businessType && { businessType: filters.businessType }),
    ...(filters.search && {
      OR: [
        { businessName: { contains: filters.search, mode: 'insensitive' as const } },
        // typing "jollof" also finds vendors that sell it
        { products: { some: { available: true, name: { contains: filters.search, mode: 'insensitive' as const } } } },
      ],
    }),
    ...(filters.category && {
      products: {
        some: {
          available: true,
          OR: [
            { subCategory: { equals: filters.category.trim(), mode: 'insensitive' as const } },
            { category: { equals: filters.category.trim(), mode: 'insensitive' as const } },
          ],
        },
      },
    }),
  };

  const paginated = filters.page != null;
  const limit = Math.min(filters.limit ?? 20, 50);
  const page = Math.max(filters.page ?? 1, 1);

  const [vendors, total] = await Promise.all([
    prisma.vendor.findMany({
      where,
      select: {
        id: true, businessName: true, businessType: true, address: true,
        logo: true, openingHours: true, rating: true, status: true,
      },
      orderBy: [{ rating: 'desc' }, { id: 'asc' }], // id tiebreaker keeps pages stable
      ...(paginated && { skip: (page - 1) * limit, take: limit }),
    }),
    paginated ? prisma.vendor.count({ where }) : Promise.resolve(0),
  ]);

  return {
    vendors: vendors.map((v) => ({ ...v, isOpen: isWithinHours(v.openingHours as any) })),
    meta: paginated ? { page, limit, total, hasMore: page * limit < total } : undefined,
  };
}

export async function registerVendor(
  userId: string,
  data: {
    businessName: string;
    businessType: string;
    address: string;
    phone: string;
    logo?: string;
    openingHours?: unknown;
  }
) {
  const existingVendor = await prisma.vendor.findUnique({ where: { userId } });
  if (existingVendor) throw new Error('You already have a vendor profile');

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user) throw new Error('User not found');

  const openingHours = data.openingHours ? validateOpeningHours(data.openingHours) : undefined;


  const vendor = await prisma.$transaction(async (tx) => {
    const newVendor = await tx.vendor.create({
      data: {
        userId,
        businessName: data.businessName.trim(),
        businessType: data.businessType.trim(),
        address: data.address.trim(),
        phone: data.phone.trim(),
        logo: data.logo || null,
        openingHours: openingHours ?? undefined,
      },
    });

    await tx.user.update({
      where: { id: userId },
      data: { role: 'VENDOR' },
    });
    await NotificationService.notifyVendorPendingApproval(data.businessName);
    return newVendor;
  });

  return vendor;
}

export async function getVendorProfile(vendorId: string) {
  const vendor = await prisma.vendor.findUnique({
    where: { id: vendorId },
    include: {
      user: {
        select: { name: true, phone: true, email: true },
      },
      products: {
        where: { available: true },
        orderBy: { createdAt: 'desc' },
      },
    },
  });

  if (!vendor) throw new Error('Vendor not found');
  return { ...vendor, isOpen: isWithinHours(vendor.openingHours as any) };
}

export async function getMyVendorProfile(userId: string) {
  const vendor = await prisma.vendor.findUnique({
    where: { userId },
    include: {
      products: { orderBy: { createdAt: 'desc' } },
    },
  });

  if (!vendor) throw new Error('No vendor profile found for this account');
  return vendor;
}
export async function updateVendorProfile(
  userId: string,
  data: {
    id?: string;
    businessName?: string;
    businessType?: string;
    address?: string;
    phone?: string;
    logo?: string;
    openingHours?: unknown;
    latitude?: string;
    longitude?: string;
  }
) {
  const vendor = await prisma.vendor.findUnique({ where: { userId } });
  if (!vendor) throw new Error('Vendor profile not found');
  console.log('Updating vendor profile for userId:', userId, 'with data:', data);
  // Basic sanity check: if provided, latitude/longitude must parse to real
  // numbers within valid GPS ranges before we persist them.
  if (data.latitude !== undefined) {
    const lat = Number(data.latitude);
    if (!Number.isFinite(lat) || lat < -90 || lat > 90) {
      throw new Error('Invalid latitude value');
    }
  }
  if (data.longitude !== undefined) {
    const lng = Number(data.longitude);
    if (!Number.isFinite(lng) || lng < -180 || lng > 180) {
      throw new Error('Invalid longitude value');
    }
  }

   const payload: any = { ...data };
  if (data.openingHours !== undefined) {
    payload.openingHours = validateOpeningHours(data.openingHours);
  }
    console.log('Updating vendor profile with payload:', payload);
  return prisma.vendor.update({ where: { userId }, data: payload });
}

export async function getVendorOrders(userId: string) {
  const vendor = await prisma.vendor.findUnique({ where: { userId } });
  if (!vendor) throw new Error('Vendor profile not found');

  return prisma.order.findMany({
    where: { vendorId: vendor.id },
    orderBy: { createdAt: 'desc' },
    include: {
      customer: { select: { name: true, phone: true } },
      rider: {
        select: { user: { select: { name: true, phone: true } } },
      },
      items: {
        include: { product: { select: { name: true, price: true } } },
      },
    },
  });
}

export async function getVendorStats(userId: string) {
  const vendor = await prisma.vendor.findUnique({ where: { userId } });
  if (!vendor) throw new Error('Vendor profile not found');

  const [totalOrders, completedOrders, pendingOrders, totalProducts] =
    await Promise.all([
      prisma.order.count({ where: { vendorId: vendor.id } }),
      prisma.order.count({
        where: { vendorId: vendor.id, orderStatus: 'DELIVERED' },
      }),
      prisma.order.count({
        where: {
          vendorId: vendor.id,
          orderStatus: { in: ['PENDING', 'ACCEPTED'] },
        },
      }),
      prisma.product.count({ where: { vendorId: vendor.id } }),
    ]);

  const revenue = await prisma.order.aggregate({
    where: { vendorId: vendor.id, orderStatus: 'DELIVERED' },
    _sum: { totalAmount: true },
  });

  return {
    totalOrders,
    completedOrders,
    pendingOrders,
    totalProducts,
    totalRevenue: revenue._sum.totalAmount || 0,
  };
}

type DayHours = { start: string; end: string }[];
type WeeklyHours = Record<string, DayHours>;

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

export function validateOpeningHours(hours: unknown): WeeklyHours {
  if (typeof hours !== 'object' || hours === null) {
    throw new Error('openingHours must be an object keyed by day (0-6)');
  }
  const result: WeeklyHours = {};
  for (const [day, ranges] of Object.entries(hours as Record<string, unknown>)) {
    const dayNum = Number(day);
    if (!Number.isInteger(dayNum) || dayNum < 0 || dayNum > 6) {
      throw new Error(`Invalid day key "${day}" — must be 0-6`);
    }
    if (!Array.isArray(ranges)) {
      throw new Error(`openingHours["${day}"] must be an array`);
    }
    result[day] = ranges.map((r: any) => {
      if (!r || typeof r.start !== 'string' || typeof r.end !== 'string') {
        throw new Error(`Invalid time range for day ${day}`);
      }
      if (!TIME_RE.test(r.start) || !TIME_RE.test(r.end)) {
        throw new Error(`Times must be HH:mm — got "${r.start}"–"${r.end}"`);
      }
      if (r.start >= r.end) {
        throw new Error(`Range start must be before end (day ${day})`);
      }
      return { start: r.start, end: r.end };
    });
  }
  return result;
}