import { Router, Response } from 'express';
import { prisma } from '../config/prisma';
import { authenticate, authorize } from '../middleware/auth.middleware';
import { AuthRequest } from '../interface/auth-request.interface.ts';

type BadgeTier = 'bronze' | 'silver' | 'gold' | 'platinum';
type BadgeCategory = 'milestone' | 'streak' | 'quality' | 'habit' | 'rank';

const DAY = 86_400_000;
const HISTORY_DAYS = 365; // how far back streaks / habit badges look

export type Period = 'today' | 'week' | 'month' | 'all';
export type Metric = 'score' | 'deliveries' | 'rating' | 'reliability';

const MIN_FINISHED = 5; // rating / reliability boards need at least this many finished jobs

// Transparent scoring — also sent to the UI so the explainer never drifts from the code.
const SCORING = {
  perDelivery: 10,
  ratingFloor: 4,              // rating above this earns a bonus…
  ratingBonusPerStar: 5,       // …of 5 pts per delivery per star above the floor (5.0★ = +5/job)
  reliabilityThreshold: 95,    // % completed
  reliabilityBonusPerDelivery: 2,
  minFinished: MIN_FINISHED,
};

// ─── levels: a long road, based on lifetime deliveries ──
// `icon` stays an emoji for old clients; `iconKey` + `color` are for the new UI.
const LEVELS = [
  { name: 'Rookie',      icon: '🌱', iconKey: 'sprout',     color: '#84cc16', min: 0 },
  { name: 'Runner',      icon: '🛵', iconKey: 'motorcycle', color: '#22c55e', min: 10 },
  { name: 'Bronze',      icon: '🥉', iconKey: 'medal',      color: '#c27c3e', min: 30 },
  { name: 'Silver',      icon: '🥈', iconKey: 'medal',      color: '#8b95a5', min: 75 },
  { name: 'Gold',        icon: '🥇', iconKey: 'medal',      color: '#e9a400', min: 150 },
  { name: 'Platinum',    icon: '💎', iconKey: 'gem',        color: '#06b6d4', min: 300 },
  { name: 'Diamond',     icon: '💠', iconKey: 'gem',        color: '#0ea5e9', min: 500 },
  { name: 'Master',      icon: '🎖️', iconKey: 'award',      color: '#8b5cf6', min: 800 },
  { name: 'Grandmaster', icon: '🏅', iconKey: 'award',      color: '#a855f7', min: 1250 },
  { name: 'Champion',    icon: '🏆', iconKey: 'trophy',     color: '#ec4899', min: 2000 },
  { name: 'Elite',       icon: '⚔️', iconKey: 'swords',     color: '#ef4444', min: 3000 },
  { name: 'Mythic',      icon: '🌟', iconKey: 'sparkles',   color: '#f97316', min: 5000 },
  { name: 'Legend',      icon: '👑', iconKey: 'crown',      color: '#eab308', min: 8000 },
  { name: 'Immortal',    icon: '🔱', iconKey: 'infinity',   color: '#6366f1', min: 12000 },
];

// ─── helpers ────────────────────────────────────────────

const startOfDayUTC = (d: Date) => new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const r1 = (n: number) => Math.round(n * 10) / 10;

function display(name?: string | null) {
  const p = (name || 'Rider').trim().split(/\s+/);
  return p.length > 1 ? `${p[0]} ${p[p.length - 1][0].toUpperCase()}.` : p[0];
}

function periodRanges(period: Period) {
  const now = new Date();
  const today = startOfDayUTC(now);
  let from: Date | undefined;
  if (period === 'today') from = today;
  else if (period === 'week') from = new Date(today.getTime() - ((today.getUTCDay() + 6) % 7) * DAY); // Monday
  else if (period === 'month') from = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

  // "Previous standings" = the board as it stood before today began, so rank arrows mean
  // "moved since yesterday" and aren't distorted by comparing a partial week to a full one.
  const prevTo = new Date(today.getTime() - 1);
  const prev = period !== 'today' && (!from || prevTo >= from) ? { from, to: prevTo } : null;
  return { from, prev };
}

type Stat = { riderId: string; delivered: number; cancelled: number; earnings: number };

async function periodStats(r: { from?: Date; to?: Date }) {
  const dw = r.from || r.to ? { updatedAt: { ...(r.from && { gte: r.from }), ...(r.to && { lte: r.to }) } } : {};
  const [oD, oC, dD, dC] = await Promise.all([
    prisma.order.groupBy({ by: ['riderId'], where: { riderId: { not: null }, orderStatus: 'DELIVERED', ...dw }, _count: { id: true }, _sum: { deliveryFee: true } }),
    prisma.order.groupBy({ by: ['riderId'], where: { riderId: { not: null }, orderStatus: 'CANCELLED', ...dw }, _count: { id: true } }),
    prisma.deliveryRequest.groupBy({ by: ['assignedRiderId'], where: { assignedRiderId: { not: null }, status: 'DELIVERED', ...dw }, _count: { id: true }, _sum: { estimatedFee: true } }),
    prisma.deliveryRequest.groupBy({ by: ['assignedRiderId'], where: { assignedRiderId: { not: null }, status: 'CANCELLED', ...dw }, _count: { id: true } }),
  ]);

  const m = new Map<string, Stat>();
  const get = (id: string) => {
    let s = m.get(id);
    if (!s) { s = { riderId: id, delivered: 0, cancelled: 0, earnings: 0 }; m.set(id, s); }
    return s;
  };
  for (const o of oD) if (o.riderId) { const s = get(o.riderId); s.delivered += o._count.id; s.earnings += o._sum.deliveryFee ?? 0; }
  for (const o of oC) if (o.riderId) get(o.riderId).cancelled += o._count.id;
  for (const d of dD) if (d.assignedRiderId) { const s = get(d.assignedRiderId); s.delivered += d._count.id; s.earnings += d._sum.estimatedFee ?? 0; }
  for (const d of dC) if (d.assignedRiderId) get(d.assignedRiderId).cancelled += d._count.id;
  return m;
}

function points(s: Stat, rating: number) {
  const finished = s.delivered + s.cancelled;
  const completion = finished ? (s.delivered / finished) * 100 : 0;
  const base = s.delivered * SCORING.perDelivery;
  const ratingBonus = Math.round(s.delivered * Math.max(0, rating - SCORING.ratingFloor) * SCORING.ratingBonusPerStar);
  const reliabilityBonus =
    finished >= SCORING.minFinished && completion >= SCORING.reliabilityThreshold ? s.delivered * SCORING.reliabilityBonusPerDelivery : 0;
  return base + ratingBonus + reliabilityBonus;
}

function metricOf(s: Stat, rating: number, metric: Metric) {
  const finished = s.delivered + s.cancelled;
  switch (metric) {
    case 'deliveries': return { value: s.delivered, ok: s.delivered > 0 };
    case 'rating': return { value: r1(rating), ok: s.delivered >= MIN_FINISHED && rating > 0 };
    case 'reliability': return { value: r1(finished ? (s.delivered / finished) * 100 : 0), ok: finished >= MIN_FINISHED };
    default: return { value: points(s, rating), ok: s.delivered > 0 };
  }
}

type RiderInfo = { id: string; rating: number; availability: string; name: string; photo: string | null };
type Row = {
  riderId: string; rank: number; change: number | null; value: number; points: number;
  delivered: number; cancelled: number; earnings: number; rating: number; completionRate: number;
  name: string; photo: string | null; online: boolean;
};

function rankRows(stats: Map<string, Stat>, riders: Map<string, RiderInfo>, metric: Metric) {
  const rows: Row[] = [];
  for (const s of stats.values()) {
    const r = riders.get(s.riderId);
    if (!r) continue;
    const m = metricOf(s, r.rating, metric);
    if (!m.ok) continue;
    const finished = s.delivered + s.cancelled;
    rows.push({
      riderId: s.riderId, rank: 0, change: null, value: m.value, points: points(s, r.rating),
      delivered: s.delivered, cancelled: s.cancelled, earnings: s.earnings, rating: r1(r.rating),
      completionRate: r1(finished ? (s.delivered / finished) * 100 : 0),
      name: r.name, photo: r.photo, online: r.availability === 'ONLINE',
    });
  }
  rows.sort((a, b) =>
    b.value - a.value || b.points - a.points || b.delivered - a.delivered || b.rating - a.rating || a.riderId.localeCompare(b.riderId));
  rows.forEach((r, i) => { r.rank = i + 1; });
  return rows;
}

// ─── board (cached 45s per period+metric) ───────────────

const cache = new Map<string, { at: number; rows: Row[]; stats: Map<string, Stat> }>();
const TTL = 45_000;

async function buildBoard(period: Period, metric: Metric) {
  const key = `${period}|${metric}`;
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < TTL) return hit;

  const { from, prev } = periodRanges(period);
  const [stats, prevStats] = await Promise.all([periodStats({ from }), prev ? periodStats(prev) : Promise.resolve(null)]);

  const infos = await prisma.rider.findMany({
    where: { id: { in: [...stats.keys()] } },
    select: { id: true, rating: true, availability: true, user: { select: { name: true, profileImage: true, status: true } } },
  });
  const riders = new Map<string, RiderInfo>();
  for (const r of infos) {
    if (r.user?.status === 'SUSPENDED') continue;
    riders.set(r.id, { id: r.id, rating: r.rating ?? 0, availability: r.availability as string, name: r.user?.name || 'Rider', photo: r.user?.profileImage || null });
  }

  const rows = rankRows(stats, riders, metric);
  if (prevStats) {
    const prevRank = new Map(rankRows(prevStats, riders, metric).map((r) => [r.riderId, r.rank]));
    for (const r of rows) {
      const p = prevRank.get(r.riderId);
      r.change = p ? p - r.rank : null; // + = climbed, 0 = same, null = new on the board
    }
  }

  const entry = { at: Date.now(), rows, stats };
  cache.set(key, entry);
  return entry;
}

const pub = (r: Row, meId?: string) => ({
  rank: r.rank, change: r.change, name: display(r.name), photo: r.photo, online: r.online,
  delivered: r.delivered, rating: r.rating, completionRate: r.completionRate,
  points: r.points, value: r.value, isMe: r.riderId === meId,
});

// ─── badges ─────────────────────────────────────────────

// Old app builds read `icon` (emoji). New builds read `iconKey`.
const LEGACY_EMOJI: Record<string, string> = {
  rocket: '🚀', motorcycle: '🛵', footprints: '👣', route: '🛣️', medal: '🏅', compass: '🧭',
  trophy: '🏆', crown: '👑', gem: '💎', mountain: '🏔️', sparkles: '✨', star: '⭐',
  'thumbs-up': '👍', 'shield-check': '🛡️', shield: '🛡️', flame: '🔥', bolt: '⚡',
  infinity: '♾️', 'calendar-check': '📅', calendar: '🗓️', swords: '⚔️', sunrise: '🌅',
  moon: '🌙', 'moon-star': '🌌', utensils: '🍽️', sunset: '🌇', 'party-popper': '🎉',
  target: '🎯', clock: '⏰', flag: '🏁', podium: '🥇', mystery: '❓',
};

type Metrics = {
  delivered: number; finished: number; completion: number; rating: number;
  longest: number; early: number; night: number; lunch: number; rush: number; weekend: number;
  bestDay: number; activeDays: number; weekRank: number | null;
};

type BadgeDef = {
  id: string; name: string; key: string; desc: string; category: BadgeCategory; tier: BadgeTier;
  target: number; secret?: boolean; value: (m: Metrics) => number;
};

const BADGES: BadgeDef[] = [
  // ── milestones (lifetime deliveries)
  { id: 'first',          name: 'First Delivery',    key: 'rocket',     category: 'milestone', tier: 'bronze',   target: 1,     desc: 'Complete your first delivery',   value: (m) => m.delivered },
  { id: 'ten',            name: 'Getting Started',   key: 'motorcycle', category: 'milestone', tier: 'bronze',   target: 10,    desc: 'Complete 10 deliveries',         value: (m) => m.delivered },
  { id: 'twentyfive',     name: 'Hitting Stride',    key: 'footprints', category: 'milestone', tier: 'bronze',   target: 25,    desc: 'Complete 25 deliveries',         value: (m) => m.delivered },
  { id: 'fifty',          name: 'Road Warrior',      key: 'route',      category: 'milestone', tier: 'silver',   target: 50,    desc: 'Complete 50 deliveries',         value: (m) => m.delivered },
  { id: 'hundred',        name: 'Centurion',         key: 'medal',      category: 'milestone', tier: 'gold',     target: 100,   desc: 'Complete 100 deliveries',        value: (m) => m.delivered },
  { id: 'twofifty',       name: 'Navigator',         key: 'compass',    category: 'milestone', tier: 'gold',     target: 250,   desc: 'Complete 250 deliveries',        value: (m) => m.delivered },
  { id: 'fivehundred',    name: 'Road Legend',       key: 'trophy',     category: 'milestone', tier: 'platinum', target: 500,   desc: 'Complete 500 deliveries',        value: (m) => m.delivered },
  { id: 'thousand',       name: 'The Thousand Club', key: 'crown',      category: 'milestone', tier: 'platinum', target: 1000,  desc: 'Complete 1,000 deliveries',      value: (m) => m.delivered },
  { id: 'twentyfivehund', name: 'Diamond Wheels',    key: 'gem',        category: 'milestone', tier: 'platinum', target: 2500,  desc: 'Complete 2,500 deliveries',      value: (m) => m.delivered },
  { id: 'fivethousand',   name: 'Summit',            key: 'mountain',   category: 'milestone', tier: 'platinum', target: 5000,  desc: 'Complete 5,000 deliveries',      value: (m) => m.delivered },
  { id: 'tenthousand',    name: 'Immortal',          key: 'sparkles',   category: 'milestone', tier: 'platinum', target: 10000, desc: 'Complete 10,000 deliveries',     value: (m) => m.delivered },

  // ── streaks (consecutive days)
  { id: 'streak3',   name: 'On a Roll',     key: 'flame',          category: 'streak', tier: 'bronze',   target: 3,   desc: 'Deliver 3 days in a row',   value: (m) => m.longest },
  { id: 'streak7',   name: 'Week Warrior',  key: 'bolt',           category: 'streak', tier: 'silver',   target: 7,   desc: 'Deliver 7 days in a row',   value: (m) => m.longest },
  { id: 'streak14',  name: 'Unstoppable',   key: 'infinity',       category: 'streak', tier: 'gold',     target: 14,  desc: 'Deliver 14 days in a row',  value: (m) => m.longest },
  { id: 'streak30',  name: 'Iron Month',    key: 'calendar-check', category: 'streak', tier: 'gold',     target: 30,  desc: 'Deliver 30 days in a row',  value: (m) => m.longest },
  { id: 'streak60',  name: 'Relentless',    key: 'swords',         category: 'streak', tier: 'platinum', target: 60,  desc: 'Deliver 60 days in a row',  value: (m) => m.longest },
  { id: 'streak100', name: 'Unbreakable',   key: 'trophy',         category: 'streak', tier: 'platinum', target: 100, desc: 'Deliver 100 days in a row', value: (m) => m.longest },

  // ── quality (rating + reliability)
  { id: 'rated',    name: 'Well Rated',     key: 'thumbs-up',    category: 'quality', tier: 'bronze',   target: 10,  desc: 'Keep a 4.5+ rating over 10+ deliveries',    value: (m) => (m.rating >= 4.5 ? m.delivered : 0) },
  { id: 'star',     name: 'Five-Star Rider', key: 'star',        category: 'quality', tier: 'gold',     target: 20,  desc: 'Keep a 4.8+ rating over 20+ deliveries',    value: (m) => (m.rating >= 4.8 ? m.delivered : 0) },
  { id: 'goldstd',  name: 'Gold Standard',  key: 'sparkles',     category: 'quality', tier: 'platinum', target: 100, desc: 'Keep a 4.9+ rating over 100+ deliveries',   value: (m) => (m.rating >= 4.9 ? m.delivered : 0) },
  { id: 'reliable', name: 'Mr. Reliable',   key: 'shield-check', category: 'quality', tier: 'gold',     target: 20,  desc: '95%+ completion over 20+ finished jobs',    value: (m) => (m.completion >= 95 ? m.finished : 0) },
  { id: 'solid',    name: 'Rock Solid',     key: 'shield',       category: 'quality', tier: 'platinum', target: 100, desc: '98%+ completion over 100+ finished jobs',   value: (m) => (m.completion >= 98 ? m.finished : 0) },
  { id: 'flawless', name: 'Flawless',       key: 'gem',          category: 'quality', tier: 'platinum', target: 30,  desc: '100% completion over 30+ finished jobs',    value: (m) => (m.completion >= 100 ? m.finished : 0) },

  // ── habits (when and how you ride)
  { id: 'early',      name: 'Early Bird',        key: 'sunrise',      category: 'habit', tier: 'silver',   target: 15,  desc: '15 deliveries between 8am and 10am',   value: (m) => m.early },
  { id: 'dawn',       name: 'Dawn Patrol',       key: 'sunrise',      category: 'habit', tier: 'gold',     target: 50,  desc: '50 deliveries between 5am and 9am',   value: (m) => m.early },
  { id: 'night',      name: 'Night Owl',         key: 'moon',         category: 'habit', tier: 'silver',   target: 15,  desc: '15 deliveries between 8pm and 9pm',   value: (m) => m.night },
  { id: 'midnight',   name: 'Midnight Rider',    key: 'moon-star',    category: 'habit', tier: 'gold',     target: 50,  desc: '50 deliveries between 9pm and 4am',   value: (m) => m.night },
  { id: 'lunch',      name: 'Lunch Rush',        key: 'utensils',     category: 'habit', tier: 'silver',   target: 30,  desc: '30 deliveries between 11am and 2pm',  value: (m) => m.lunch },
  { id: 'rush',       name: 'Rush Hour Hero',    key: 'sunset',       category: 'habit', tier: 'silver',   target: 25,  desc: '25 deliveries between 5pm and 8pm',   value: (m) => m.rush },
  { id: 'weekend',    name: 'Weekend Warrior',   key: 'party-popper', category: 'habit', tier: 'silver',   target: 10,  desc: '10 deliveries on weekends',           value: (m) => m.weekend },
  { id: 'weekendking', name: 'Weekend Royalty',  key: 'crown',        category: 'habit', tier: 'gold',     target: 40,  desc: '40 deliveries on weekends',           value: (m) => m.weekend },
  { id: 'busy',       name: 'Busy Day',          key: 'target',       category: 'habit', tier: 'bronze',   target: 5,   desc: 'Make 5 deliveries in a single day',   value: (m) => m.bestDay },
  { id: 'double',     name: 'Double Digits',     key: 'target',       category: 'habit', tier: 'silver',   target: 10,  desc: 'Make 10 deliveries in a single day',  value: (m) => m.bestDay },
  { id: 'turbo',      name: 'Turbo Day',         key: 'bolt',         category: 'habit', tier: 'gold',     target: 15,  desc: 'Make 15 deliveries in a single day',  value: (m) => m.bestDay },
  { id: 'regular',    name: 'Regular',           key: 'calendar',     category: 'habit', tier: 'bronze',   target: 10,  desc: 'Ride on 10 different days',           value: (m) => m.activeDays },
  { id: 'dedicated',  name: 'Dedicated',         key: 'calendar',     category: 'habit', tier: 'silver',   target: 30,  desc: 'Ride on 30 different days',           value: (m) => m.activeDays },
  { id: 'pillar',     name: 'Pillar of the Fleet', key: 'calendar-check', category: 'habit', tier: 'gold', target: 100, desc: 'Ride on 100 different days',          value: (m) => m.activeDays },
  { id: 'yearround',  name: 'Year-Rounder',      key: 'calendar-check', category: 'habit', tier: 'platinum', target: 200, desc: 'Ride on 200 different days',        value: (m) => m.activeDays },

  // ── rank (live: based on this week's score board)
  { id: 'podium', name: 'On the Podium',  key: 'podium', category: 'rank', tier: 'gold',     target: 1, desc: 'Finish this week in the top 3',    value: (m) => (m.weekRank !== null && m.weekRank <= 3 ? 1 : 0) },
  { id: 'number1', name: 'Number One',    key: 'crown',  category: 'rank', tier: 'platinum', target: 1, desc: 'Hold the #1 spot this week',       value: (m) => (m.weekRank === 1 ? 1 : 0) },

  // ── secret (hidden until earned)
  { id: 'roundclock', name: 'Round the Clock', key: 'clock', category: 'habit', tier: 'gold',     target: 5,  secret: true, desc: 'Deliver at least 5 times in the early morning, at lunch and at night', value: (m) => Math.min(m.early, m.lunch, m.night) },
  { id: 'marathon',   name: 'Marathon Day',    key: 'flag',  category: 'habit', tier: 'platinum', target: 25, secret: true, desc: 'Make 25 deliveries in a single day',                                  value: (m) => m.bestDay },
];

function buildBadge(d: BadgeDef, m: Metrics) {
  const current = Math.min(d.value(m), d.target);
  const earned = current >= d.target;
  const hidden = !!d.secret && !earned; // secret badges stay a mystery until unlocked
  return {
    id: d.id,
    name: hidden ? 'Secret badge' : d.name,
    icon: hidden ? LEGACY_EMOJI.mystery : LEGACY_EMOJI[d.key] ?? '🏅', // old clients
    iconKey: hidden ? 'mystery' : d.key,                               // new clients
    tier: d.tier,
    category: d.category,
    secret: !!d.secret,
    desc: hidden ? 'Keep riding to discover how to unlock this one' : d.desc,
    current: hidden ? 0 : current,
    target: hidden ? 1 : d.target,
    earned,
    progress: hidden ? 0 : Math.min(1, current / d.target),
  };
}

// ─── my streak, level, badges ───────────────────────────

async function myExtras(riderId: string, rating: number, weekRank: number | null) {
  const since = new Date(Date.now() - HISTORY_DAYS * DAY);
  const [oAll, dAll, oCan, dCan, oRecent, dRecent] = await Promise.all([
    prisma.order.count({ where: { riderId, orderStatus: 'DELIVERED' } }),
    prisma.deliveryRequest.count({ where: { assignedRiderId: riderId, status: 'DELIVERED' } }),
    prisma.order.count({ where: { riderId, orderStatus: 'CANCELLED' } }),
    prisma.deliveryRequest.count({ where: { assignedRiderId: riderId, status: 'CANCELLED' } }),
    prisma.order.findMany({ where: { riderId, orderStatus: 'DELIVERED', updatedAt: { gte: since } }, select: { updatedAt: true } }),
    prisma.deliveryRequest.findMany({ where: { assignedRiderId: riderId, status: 'DELIVERED', updatedAt: { gte: since } }, select: { updatedAt: true } }),
  ]);

  const delivered = oAll + dAll;
  const finished = delivered + oCan + dCan;
  const completion = finished ? (delivered / finished) * 100 : 0;

  // days with at least one delivery (UTC; Ghana = GMT)
  const stamps = [...oRecent, ...dRecent].map((x) => x.updatedAt);
  const perDay = new Map<string, number>();
  for (const d of stamps) {
    const k = d.toISOString().slice(0, 10);
    perDay.set(k, (perDay.get(k) ?? 0) + 1);
  }
  const days = new Set(perDay.keys());
  const todayMs = startOfDayUTC(new Date()).getTime();
  const doneToday = days.has(dayKey(todayMs));

  let current = 0;
  for (let t = doneToday ? todayMs : todayMs - DAY; days.has(dayKey(t)); t -= DAY) current++;
  let longest = 0, run = 0, prevMs: number | null = null;
  for (const d of [...days].sort()) {
    const ms = Date.parse(d);
    run = prevMs !== null && ms - prevMs === DAY ? run + 1 : 1;
    longest = Math.max(longest, run); prevMs = ms;
  }

  const inHours = (from: number, to: number) => stamps.filter((d) => { const h = d.getUTCHours(); return h >= from && h < to; }).length;
  const metrics: Metrics = {
    delivered, finished, completion, rating, longest,
    early: inHours(8, 10),
    night: inHours(20, 21),
    lunch: inHours(11, 14),
    rush: inHours(17, 20),
    weekend: stamps.filter((d) => { const w = d.getUTCDay(); return w === 0 || w === 6; }).length,
    bestDay: Math.max(0, ...perDay.values()),
    activeDays: days.size,
    weekRank,
  };

  // level
  let li = 0;
  LEVELS.forEach((l, i) => { if (delivered >= l.min) li = i; });
  const cur = LEVELS[li];
  const next = LEVELS[li + 1] || null;
  const level = {
    number: li + 1, total: LEVELS.length,
    name: cur.name, icon: cur.icon, iconKey: cur.iconKey, color: cur.color, delivered,
    next: next ? { name: next.name, icon: next.icon, iconKey: next.iconKey, color: next.color, at: next.min, remaining: next.min - delivered } : null,
    progress: next ? Math.min(1, (delivered - cur.min) / (next.min - cur.min)) : 1,
  };

  const badges = BADGES.map((d) => buildBadge(d, metrics));
  // the three closest unearned (non-secret) badges: "almost there" nudges for the UI
  const nextUp = badges
    .filter((b) => !b.earned && !b.secret && b.progress > 0)
    .sort((a, b) => b.progress - a.progress)
    .slice(0, 3);

  return {
    streak: { current, longest, atRisk: current > 0 && !doneToday },
    level, badges, nextUp,
    badgeSummary: { earned: badges.filter((b) => b.earned).length, total: badges.length },
    allTime: { delivered, completionRate: r1(completion) },
  };
}

// ─── public API ─────────────────────────────────────────

export async function getLeaderboard(userId: string, q: { period?: string; metric?: string; limit?: string }) {
  const period = (['today', 'week', 'month', 'all'].includes(q.period || '') ? q.period : 'week') as Period;
  const metric = (['score', 'deliveries', 'rating', 'reliability'].includes(q.metric || '') ? q.metric : 'score') as Metric;
  const limit = Math.min(100, Math.max(5, parseInt(String(q.limit), 10) || 25));

  const meRider = await prisma.rider.findUnique({ where: { userId }, select: { id: true, rating: true } }); // null for admins
  const { rows, stats } = await buildBoard(period, metric);
  const meRow = meRider ? rows.find((r) => r.riderId === meRider.id) : undefined;
  const avgDelivered = rows.length ? r1(rows.reduce((s, r) => s + r.delivered, 0) / rows.length) : 0;

  let me: any = null;
  if (meRider) {
    const rating = meRider.rating ?? 0;
    const stat = stats.get(meRider.id);

    // rank badges always look at the weekly score board (cached, so this is cheap)
    const week = await buildBoard('week', 'score');
    const weekRank = week.rows.find((r) => r.riderId === meRider.id)?.rank ?? null;

    const extras = await myExtras(meRider.id, rating, weekRank);
    const ahead = meRow && meRow.rank > 1 ? rows[meRow.rank - 2] : null;
    const gapBy = ahead && meRow ? r1(ahead.value - meRow.value) : null;

    me = {
      ranked: !!meRow, rank: meRow?.rank ?? null, of: rows.length,
      topPercent: meRow ? Math.max(1, Math.ceil((meRow.rank / rows.length) * 100)) : null,
      change: meRow?.change ?? null,
      row: meRow ? pub(meRow, meRider.id) : null,
      period: {
        delivered: stat?.delivered ?? 0, cancelled: stat?.cancelled ?? 0,
        earnings: stat?.earnings ?? 0, points: stat ? points(stat, rating) : 0, // own earnings only
      },
      gapToNext: ahead && gapBy !== null
        ? { name: display(ahead.name), by: gapBy, jobs: metric === 'score' ? Math.max(1, Math.ceil(gapBy / SCORING.perDelivery)) : null }
        : null,
      gapToFirst: meRow && meRow.rank > 1 ? r1(rows[0].value - meRow.value) : null,
      hint: !meRow
        ? metric === 'rating' ? `Complete ${MIN_FINISHED} deliveries to be ranked by rating (${stat?.delivered ?? 0}/${MIN_FINISHED})`
          : metric === 'reliability' ? `Finish ${MIN_FINISHED} jobs to be ranked by reliability (${(stat?.delivered ?? 0) + (stat?.cancelled ?? 0)}/${MIN_FINISHED})`
          : 'Complete a delivery in this period to join the board'
        : null,
      ...extras,
    };
  }

  return {
    meta: { period, metric, limit, ranked: rows.length, avgDelivered, scoring: SCORING, generatedAt: new Date() },
    top: rows.slice(0, limit).map((r) => pub(r, meRider?.id)),
    me,
  };
}

export function registerRiderLeaderboardRoutes(router: Router) {
  router.get('/me/leaderboard', authenticate, authorize('RIDER', 'ADMIN'), async (req: AuthRequest, res: Response) => {
    try {
      res.json({ success: true, data: await getLeaderboard(req.user!.id, req.query as any) });
    } catch (e: any) {
      res.status(400).json({ success: false, message: e.message || 'Could not load leaderboard' });
    }
  });
}