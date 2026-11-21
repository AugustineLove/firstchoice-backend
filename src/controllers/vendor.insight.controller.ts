import { Response } from 'express';
import * as Insights from '../services/vendor.insight.service';
import { AuthRequest } from '../interface/auth-request.interface.ts';

const wrap = (fn: (req: AuthRequest) => Promise<unknown>) => async (req: AuthRequest, res: Response) => {
  try {
    res.status(200).json({ success: true, data: await fn(req) });
  } catch (err: any) {
    res.status(400).json({ success: false, message: err.message });
  }
};

export const getAnalytics = wrap(req => Insights.getAnalytics(req.user!.id, Number(req.query.days) || 30));
export const getOrdersPaged = wrap(req => Insights.getOrdersPaged(req.user!.id, req.query as any));
export const getReviews = wrap(req => Insights.getReviews(req.user!.id, Number(req.query.page) || 1));
export const getCustomers = wrap(req => Insights.getCustomers(req.user!.id));
// export const setAcceptingOrders = wrap(req => {
//   if (typeof req.body.accepting !== 'boolean') throw new Error('accepting must be true or false');
//   return Insights.setAcceptingOrders(req.user!.id, req.body.accepting);
// });

/* ─────────────────────────────────────────────────────────────
   ROUTES — paste into vendor.routes.ts ABOVE every '/:id/...' route.
   '/me/reviews' would otherwise be swallowed by '/:id/reviews' (id = "me").

import * as Insights from '../controllers/vendor-insights.controller';

vendorRouter.get('/me/analytics',        authenticate, authorize('VENDOR'), Insights.getAnalytics);
vendorRouter.get('/me/orders/paged',     authenticate, authorize('VENDOR'), Insights.getOrdersPaged);
vendorRouter.get('/me/reviews',          authenticate, authorize('VENDOR'), Insights.getReviews);
vendorRouter.get('/me/customers',        authenticate, authorize('VENDOR'), Insights.getCustomers);
vendorRouter.patch('/me/accepting-orders', authenticate, authorize('VENDOR'), Insights.setAcceptingOrders);

   ─────────────────────────────────────────────────────────────
   SCHEMA — add to model Vendor, then: npx prisma migrate dev -n vendor_accepting_orders

  acceptingOrders Boolean @default(true)

   vendor.service.ts — make the flag count everywhere isOpen is computed (getVendorProfile + getAllVendors):

  isOpen: v.acceptingOrders && isWithinHours(v.openingHours as any)
  // and add `acceptingOrders: true` to getAllVendors' select

   Also reject new orders in your order-creation service when vendor.acceptingOrders === false.

   ─────────────────────────────────────────────────────────────
   SECURITY FIX — updateVendorProfile currently does `payload = { ...data }`, so a vendor can PATCH
   { status: 'ACTIVE', rating: 5 } and approve themselves. Whitelist instead:

  const ALLOWED = ['businessName','businessType','address','phone','logo','latitude','longitude'] as const;
  const payload: Record<string, unknown> = {};
  for (const k of ALLOWED) if (data[k] !== undefined) payload[k] = data[k];
  if (data.openingHours !== undefined) payload.openingHours = validateOpeningHours(data.openingHours);
  return prisma.vendor.update({ where: { userId }, data: payload });
   ───────────────────────────────────────────────────────────── */