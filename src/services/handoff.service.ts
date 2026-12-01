// services/handoff.service.ts
//
// "Leave request" / hand-over: a rider who can't finish a job offers it to
// another rider. The job stays with the original rider until someone ACCEPTS,
// so a customer's order is never left without a rider.
//
// Mount (before any generic /riders/:id routes):
//   app.use('/api/riders/me/handoffs', riderHandoffRouter);

import { Router, Response } from 'express';
import { prisma } from '../config/prisma';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { AuthRequest } from '../interface/auth-request.interface.ts';
import { notifyAdmins, notifyRiders, notifyUser } from '../socket/socket.manager';

type Kind = 'ORDER' | 'DELIVERY';

const TTL_MIN = 15; // an unanswered request expires after 15 minutes

// Same states the rider app allows for "Cancel": rider has the job but hasn't
// started the final stretch.
const HANDOFF_OK: Record<Kind, string[]> = {
  ORDER: ['RIDER_ASSIGNED', 'PICKED_UP'],
  DELIVERY: ['ACCEPTED', 'PICKED_UP'],
};

// ─── helpers ────────────────────────────────────────────

async function me(userId: string) {
  const rider = await prisma.rider.findUnique({
    where: { userId },
    include: { user: { select: { name: true, phone: true } } },
  });
  if (!rider) throw new Error('Rider profile not found');
  return rider;
}

async function loadJob(kind: Kind, id: string) {
  if (kind === 'ORDER') {
    const o = await prisma.order.findUnique({
      where: { id },
      include: { vendor: { select: { businessName: true, address: true } } },
    });
    if (!o) throw new Error('Order not found');
    return {
      ownerRiderId: o.riderId,
      status: o.orderStatus as string,
      customerId: o.customerId,
      summary: {
        title: o.vendor?.businessName || 'Marketplace order',
        pickupAddress: o.vendor?.address || o.vendorAddress || '',
        destinationAddress: o.deliveryAddress,
        fee: o.deliveryFee ?? 0,
        paymentMethod: o.paymentMethod,
        status: o.orderStatus as string,
      },
    };
  }
  const d = await prisma.deliveryRequest.findUnique({ where: { id } });
  if (!d) throw new Error('Delivery not found');
  return {
    ownerRiderId: d.assignedRiderId,
    status: d.status as string,
    customerId: d.customerId,
    summary: {
      title: d.itemDescription || (d.type === 'ERRAND' ? 'Errand' : 'Package delivery'),
      pickupAddress: d.pickupAddress,
      destinationAddress: d.destinationAddress,
      fee: d.estimatedFee ?? 0,
      paymentMethod: d.paymentMethod,
      status: d.status as string,
    },
  };
}

async function expireStale() {
  await prisma.jobHandoff.updateMany({
    where: { status: 'OPEN', expiresAt: { lt: new Date() } },
    data: { status: 'EXPIRED', resolvedAt: new Date() },
  });
}

/** Call from your order/delivery status services when a job is DELIVERED or CANCELLED. */
export async function closeHandoffsForJob(kind: Kind, jobId: string) {
  await prisma.jobHandoff.updateMany({
    where: { kind, jobId, status: 'OPEN' },
    data: { status: 'CANCELLED', resolvedAt: new Date() },
  });
}

// ─── create ─────────────────────────────────────────────

export async function createHandoff(
  userId: string,
  input: { kind: Kind; jobId: string; reason?: string; toRiderId?: string },
) {
  const { kind, jobId, toRiderId } = input;
  if (!['ORDER', 'DELIVERY'].includes(kind)) throw new Error('kind must be ORDER or DELIVERY');
  if (!jobId) throw new Error('jobId is required');

  const rider = await me(userId);
  const job = await loadJob(kind, jobId);

  if (job.ownerRiderId !== rider.id) throw new Error('This job is not assigned to you');
  if (!HANDOFF_OK[kind].includes(job.status))
    throw new Error(`A job that is ${job.status} cannot be handed over`);

  await expireStale();
  const existing = await prisma.jobHandoff.findFirst({ where: { kind, jobId, status: 'OPEN' } });
  if (existing) throw new Error('This job already has an open hand-over request');

  let target: { id: string; userId: string } | null = null;
  if (toRiderId) {
    if (toRiderId === rider.id) throw new Error('You cannot hand a job to yourself');
    const t = await prisma.rider.findUnique({ where: { id: toRiderId } });
    if (!t) throw new Error('Selected rider not found');
    if (t.availability !== 'ONLINE') throw new Error('That rider is offline right now');
    target = { id: t.id, userId: t.userId };
  }

  const handoff = await prisma.jobHandoff.create({
    data: {
      kind,
      jobId,
      fromRiderId: rider.id,
      toRiderId: target?.id ?? null,
      reason: input.reason?.trim().slice(0, 300) || null,
      expiresAt: new Date(Date.now() + TTL_MIN * 60_000),
    },
  });

  const payload = {
    handoffId: handoff.id,
    kind,
    jobId,
    fromName: rider.user?.name,
    reason: handoff.reason,
    expiresAt: handoff.expiresAt,
    job: job.summary,
  };

  if (target) notifyUser(target.userId, 'handoff:new', payload);
  else notifyRiders('handoff:new', payload);
  notifyAdmins('admin:handoff_created', { ...payload, direct: !!target });

  return handoff;
}

// ─── list ───────────────────────────────────────────────

export async function listHandoffs(userId: string) {
  const rider = await me(userId);
  await expireStale();

  const include = { fromRider: { include: { user: { select: { name: true } } } } };
  const [incoming, mine] = await Promise.all([
    prisma.jobHandoff.findMany({
      where: {
        status: 'OPEN',
        fromRiderId: { not: rider.id },
        OR: [{ toRiderId: null }, { toRiderId: rider.id }],
      },
      include,
      orderBy: { createdAt: 'desc' },
    }),
    prisma.jobHandoff.findMany({
      where: { status: 'OPEN', fromRiderId: rider.id },
      include,
      orderBy: { createdAt: 'desc' },
    }),
  ]);

  const shape = async (h: (typeof incoming)[number]) => {
    try {
      const job = await loadJob(h.kind as Kind, h.jobId);
      if (job.ownerRiderId !== h.fromRiderId) return null; // stale: job moved on
      return {
        id: h.id,
        kind: h.kind,
        jobId: h.jobId,
        reason: h.reason,
        direct: !!h.toRiderId,
        createdAt: h.createdAt,
        expiresAt: h.expiresAt,
        fromRider: { name: h.fromRider.user?.name, rating: h.fromRider.rating },
        job: job.summary,
      };
    } catch {
      return null;
    }
  };

  const clean = async (rows: typeof incoming) => (await Promise.all(rows.map(shape))).filter(Boolean);
  return { incoming: await clean(incoming), mine: await clean(mine) };
}

/** Online riders the current rider can send a hand-over to. */
export async function listCandidateRiders(userId: string) {
  const rider = await me(userId);
  const rows = await prisma.rider.findMany({
    where: { availability: 'ONLINE', id: { not: rider.id } },
    select: { id: true, rating: true, user: { select: { name: true } } },
    orderBy: { rating: 'desc' },
    take: 30,
  });
  return rows.map((r) => ({ id: r.id, name: r.user?.name || 'Rider', rating: r.rating }));
}

// ─── accept ─────────────────────────────────────────────

export async function acceptHandoff(userId: string, handoffId: string) {
  const rider = await me(userId);
  if (rider.availability !== 'ONLINE') throw new Error('Go online to take over a job');
  await expireStale();

  // Claim + move the job in ONE transaction. Both writes are conditional
  // (updateMany), so two riders tapping Accept at once can't both win.
  const h = await prisma.$transaction(async (tx) => {
    const h = await tx.jobHandoff.findUnique({
      where: { id: handoffId },
      include: { fromRider: { select: { userId: true } } },
    });
    if (!h || h.status !== 'OPEN') throw new Error('This hand-over is no longer available');
    if (h.fromRiderId === rider.id) throw new Error('You cannot accept your own hand-over');
    if (h.toRiderId && h.toRiderId !== rider.id) throw new Error('This hand-over was sent to another rider');

    const claimed = await tx.jobHandoff.updateMany({
      where: { id: h.id, status: 'OPEN' },
      data: { status: 'ACCEPTED', toRiderId: rider.id, resolvedAt: new Date() },
    });
    if (claimed.count === 0) throw new Error('Another rider just took this job');

    const moved =
      h.kind === 'ORDER'
        ? await tx.order.updateMany({
            where: { id: h.jobId, riderId: h.fromRiderId, orderStatus: { in: HANDOFF_OK.ORDER as any } },
            data: { riderId: rider.id },
          })
        : await tx.deliveryRequest.updateMany({
            where: { id: h.jobId, assignedRiderId: h.fromRiderId, status: { in: HANDOFF_OK.DELIVERY as any } },
            data: { assignedRiderId: rider.id },
          });
    if (moved.count === 0) throw new Error('This job has changed and can no longer be handed over');
    return h;
  });

  // ── notifications (after commit) ──
  const job = await loadJob(h.kind as Kind, h.jobId);
  const idKey = h.kind === 'ORDER' ? { orderId: h.jobId } : { deliveryId: h.jobId };

  notifyUser(job.customerId, 'delivery:rider_assigned', {
    ...idKey,
    riderName: rider.user?.name,
    riderPhone: rider.user?.phone,
    reassigned: true,
    timestamp: new Date(),
  });
  notifyUser(h.fromRider.userId, 'handoff:accepted', {
    handoffId: h.id,
    ...idKey,
    byName: rider.user?.name,
    timestamp: new Date(),
  });
  notifyUser(rider.userId, 'delivery:rider_assigned', { ...idKey, timestamp: new Date() });
  notifyRiders('handoff:closed', { handoffId: h.id });
  notifyAdmins('admin:handoff_accepted', { handoffId: h.id, ...idKey, toRiderId: rider.id, fromRiderId: h.fromRiderId });

  return { handoffId: h.id, kind: h.kind, jobId: h.jobId };
}

// ─── cancel (by the rider who asked) ────────────────────

export async function cancelHandoff(userId: string, handoffId: string) {
  const rider = await me(userId);
  const res = await prisma.jobHandoff.updateMany({
    where: { id: handoffId, fromRiderId: rider.id, status: 'OPEN' },
    data: { status: 'CANCELLED', resolvedAt: new Date() },
  });
  if (res.count === 0) throw new Error('Request not found or already resolved');
  notifyRiders('handoff:closed', { handoffId });
  return { cancelled: true };
}

// ─── routes ─────────────────────────────────────────────

export const riderHandoffRouter = Router();
riderHandoffRouter.use(authenticate, authorize('RIDER'));

const wrap =
  (fn: (req: AuthRequest) => Promise<unknown>) =>
  async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await fn(req) });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message || 'Something went wrong' });
    }
  };

riderHandoffRouter.get('/', wrap((req) => listHandoffs(req.user!.id)));
riderHandoffRouter.get('/riders', wrap((req) => listCandidateRiders(req.user!.id))); // keep above /:id
riderHandoffRouter.post('/', wrap((req) => createHandoff(req.user!.id, req.body)));
riderHandoffRouter.post('/:id/accept', wrap((req) => acceptHandoff(req.user!.id, req.params.id as string)));
riderHandoffRouter.delete('/:id', wrap((req) => cancelHandoff(req.user!.id, req.params.id as string)));