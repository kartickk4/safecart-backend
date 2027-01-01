'use strict';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const SELLER_CASHBACK_FLOOR = 2;

const SELLER_CASHBACK_TIERS = Object.freeze([
  Object.freeze({
    id: 'tier_1_2',
    label: 'Orders 1–2 / day',
    minOrder: 1,
    maxOrder: 2,
    amount: 8
  }),
  Object.freeze({
    id: 'tier_3_5',
    label: 'Orders 3–5 / day',
    minOrder: 3,
    maxOrder: 5,
    amount: 6
  }),
  Object.freeze({
    id: 'tier_6_10',
    label: 'Orders 6–10 / day',
    minOrder: 6,
    maxOrder: 10,
    amount: 4
  }),
  Object.freeze({
    id: 'floor',
    label: 'Orders 11+ / day',
    minOrder: 11,
    maxOrder: null,
    amount: SELLER_CASHBACK_FLOOR
  }),
  Object.freeze({
    id: 'rare_milestone_25',
    label: 'Rare Bonus (Every 25th Shipment)',
    minOrder: 25,
    maxOrder: null,
    amount: 10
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
 * Stepped decreasing Closed-Wallet Seller Cashback calculation:
 * - Rare ₹10 bonus: only on every 25th lifetime shipment (25th, 50th, 75th...)
 * - Daily orders 1–2: ₹8
 * - Daily orders 3–5: ₹6
 * - Daily orders 6–10: ₹4
 * - Daily orders 11+: ₹2 floor
 */
function calculateSteppedDailyCashback(orderNumberToday, options = {}) {
  const parsed = Number(orderNumberToday);
  const normalizedOrder = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;
  const milestoneNum = Number(options.milestoneOrderNumber);

  // Rare ₹10 bonus only on every 25th lifetime shipment
  if (Number.isFinite(milestoneNum) && milestoneNum >= 25 && milestoneNum % 25 === 0) {
    return {
      amount: 10,
      tier: 'rare_milestone_25',
      tierLabel: `Rare Milestone #${milestoneNum} Bonus (₹10)`,
      orderNumberToday: normalizedOrder,
      milestoneOrderNumber: milestoneNum,
      isMilestone: true,
      floorAmount: SELLER_CASHBACK_FLOOR
    };
  }

  let amount = SELLER_CASHBACK_FLOOR;
  let tier = 'floor';
  let tierLabel = 'Orders 11+ / day (₹2)';

  if (normalizedOrder <= 2) {
    amount = 8;
    tier = 'tier_1_2';
    tierLabel = 'Orders 1–2 / day (₹8)';
  } else if (normalizedOrder <= 5) {
    amount = 6;
    tier = 'tier_3_5';
    tierLabel = 'Orders 3–5 / day (₹6)';
  } else if (normalizedOrder <= 10) {
    amount = 4;
    tier = 'tier_6_10';
    tierLabel = 'Orders 6–10 / day (₹4)';
  }

  return {
    amount,
    tier,
    tierLabel,
    orderNumberToday: normalizedOrder,
    milestoneOrderNumber: Number.isFinite(milestoneNum) ? milestoneNum : normalizedOrder,
    isMilestone: false,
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
  weight = 0.5,
  paymentMode = 'prepaid',
  isCod = false,
  now = new Date()
}) {
  const windowInfo = getIstDayWindow(now);
  const previousOrdersToday = await countSenderShipmentsTodayIst({
    ShipmentModel,
    senderId,
    excludeShipmentId,
    now
  });
  let previousTotalOrders = 0;
  if (ShipmentModel && senderId) {
    const totalQuery = { senderId, status: { $ne: 'Cancelled' } };
    if (excludeShipmentId) totalQuery._id = { $ne: excludeShipmentId };
    previousTotalOrders = await ShipmentModel.countDocuments(totalQuery);
  }
  const orderNumberToday = previousOrdersToday + 1;
  const milestoneOrderNumber = previousTotalOrders + 1;
  const calc = calculateSteppedDailyCashback(orderNumberToday, {
    weight,
    paymentMode,
    isCod,
    milestoneOrderNumber
  });

  return {
    ...calc,
    previousOrdersToday,
    previousTotalOrders,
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
