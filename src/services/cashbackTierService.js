'use strict';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const SELLER_CASHBACK_FLOOR = 3;

const SELLER_CASHBACK_TIERS = Object.freeze([
  Object.freeze({
    id: 'standard',
    label: 'Orders 1–5/day',
    minOrder: 1,
    maxOrder: 5,
    amount: 8
  }),
  Object.freeze({
    id: 'high_volume',
    label: 'Orders 6–15/day',
    minOrder: 6,
    maxOrder: 15,
    amount: 5
  }),
  Object.freeze({
    id: 'floor',
    label: 'Orders 16+/day',
    minOrder: 16,
    maxOrder: null,
    amount: SELLER_CASHBACK_FLOOR
  })
]);

/**
 * Computes the UTC start/end timestamps for the current IST (UTC+05:30) calendar day.
 * @param {Date|number|string} [now]
 * @returns {{ startOfDayUtc: Date, endOfDayUtc: Date, istDate: string, resetsAtUtc: string }}
 */
function getIstDayWindow(now = new Date()) {
  const refDate = now instanceof Date ? now : new Date(now);
  const istShifted = new Date(refDate.getTime() + IST_OFFSET_MS);

  const year = istShifted.getUTCFullYear();
  const month = istShifted.getUTCMonth();
  const day = istShifted.getUTCDate();

  const startOfDayUtc = new Date(Date.UTC(year, month, day, 0, 0, 0, 0) - IST_OFFSET_MS);
  const endOfDayUtc = new Date(startOfDayUtc.getTime() + DAY_MS);

  return {
    startOfDayUtc,
    endOfDayUtc,
    istDate: istShifted.toISOString().slice(0, 10),
    resetsAtUtc: endOfDayUtc.toISOString()
  };
}

/**
 * Pure stepped daily volume cashback calculation.
 * - Orders 1-5/day: ₹8 (full base)
 * - Orders 6-15/day: ₹5 (stepped reduction)
 * - Orders 16+/day: ₹3 (fixed minimum floor; never decays to 0)
 *
 * @param {number} orderNumberToday 1-indexed order number for the sender today (IST)
 * @returns {{ amount: number, tier: string, tierLabel: string, orderNumberToday: number, floorAmount: number }}
 */
function calculateSteppedDailyCashback(orderNumberToday) {
  const parsed = Number(orderNumberToday);
  const normalizedOrder = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;

  if (normalizedOrder <= 5) {
    return {
      amount: 8,
      tier: 'standard',
      tierLabel: 'Orders 1–5/day',
      orderNumberToday: normalizedOrder,
      floorAmount: SELLER_CASHBACK_FLOOR
    };
  }

  if (normalizedOrder <= 15) {
    return {
      amount: 5,
      tier: 'high_volume',
      tierLabel: 'Orders 6–15/day',
      orderNumberToday: normalizedOrder,
      floorAmount: SELLER_CASHBACK_FLOOR
    };
  }

  return {
    amount: SELLER_CASHBACK_FLOOR,
    tier: 'floor',
    tierLabel: 'Orders 16+/day (Floor)',
    orderNumberToday: normalizedOrder,
    floorAmount: SELLER_CASHBACK_FLOOR
  };
}

/**
 * Counts non-cancelled shipments booked by a sender during the current IST day.
 */
async function countSenderShipmentsTodayIst({
  ShipmentModel,
  senderId,
  excludeShipmentId = null,
  now = new Date()
}) {
  if (!ShipmentModel || !senderId) return 0;

  const { startOfDayUtc, endOfDayUtc } = getIstDayWindow(now);
  const query = {
    senderId,
    createdAt: { $gte: startOfDayUtc, $lt: endOfDayUtc },
    status: { $ne: 'Cancelled' }
  };

  if (excludeShipmentId) {
    query._id = { $ne: excludeShipmentId };
  }

  const count = await ShipmentModel.countDocuments(query);
  return Number.isFinite(Number(count)) && Number(count) >= 0 ? Number(count) : 0;
}

/**
 * Authoritatively computes seller cashback for a newly booked shipment
 * based on the sender's IST daily shipment count.
 */
async function getSellerDailyCashbackForOrder({
  ShipmentModel,
  senderId,
  excludeShipmentId = null,
  now = new Date()
}) {
  const windowInfo = getIstDayWindow(now);
  const previousOrdersToday = await countSenderShipmentsTodayIst({
    ShipmentModel,
    senderId,
    excludeShipmentId,
    now
  });
  const orderNumberToday = previousOrdersToday + 1;
  const calc = calculateSteppedDailyCashback(orderNumberToday);

  return {
    ...calc,
    previousOrdersToday,
    dailyResetTimezone: 'IST',
    istDate: windowInfo.istDate,
    resetsAtUtc: windowInfo.resetsAtUtc,
    tiers: SELLER_CASHBACK_TIERS
  };
}

/**
 * Read-only status of the sender's daily cashback tier for their next booking today (IST).
 */
async function getSellerDailyCashbackStatus({
  ShipmentModel,
  senderId,
  now = new Date()
}) {
  const windowInfo = getIstDayWindow(now);
  const todayOrdersCount = await countSenderShipmentsTodayIst({
    ShipmentModel,
    senderId,
    now
  });
  const nextOrderNumber = todayOrdersCount + 1;
  const calc = calculateSteppedDailyCashback(nextOrderNumber);

  return {
    todayOrdersCount,
    nextOrderNumber,
    nextOrderCashback: calc.amount,
    tier: calc.tier,
    tierLabel: calc.tierLabel,
    floorAmount: SELLER_CASHBACK_FLOOR,
    dailyResetTimezone: 'IST',
    istDate: windowInfo.istDate,
    resetsAtUtc: windowInfo.resetsAtUtc,
    tiers: SELLER_CASHBACK_TIERS
  };
}

module.exports = {
  IST_OFFSET_MS,
  SELLER_CASHBACK_FLOOR,
  SELLER_CASHBACK_TIERS,
  getIstDayWindow,
  calculateSteppedDailyCashback,
  countSenderShipmentsTodayIst,
  getSellerDailyCashbackForOrder,
  getSellerDailyCashbackStatus
};
