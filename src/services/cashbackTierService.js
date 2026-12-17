'use strict';

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const SELLER_CASHBACK_FLOOR = 2;

const SELLER_CASHBACK_TIERS = Object.freeze([
  Object.freeze({
    id: 'prepaid_500g',
    label: '500g Prepaid (₹2–₹3)',
    minOrder: 1,
    maxOrder: 10,
    amount: 3
  }),
  Object.freeze({
    id: 'heavy_or_cod',
    label: '1kg+ or COD Orders (₹5–₹10)',
    minOrder: 1,
    maxOrder: 10,
    amount: 7
  }),
  Object.freeze({
    id: 'milestone_bonus',
    label: 'Every 5th Shipment Milestone',
    minOrder: 5,
    maxOrder: null,
    amount: 10
  }),
  Object.freeze({
    id: 'floor',
    label: 'High-Volume Floor',
    minOrder: 11,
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
 * Tiered "Up to ₹10" Closed-Wallet Seller Cashback calculation:
 * - Milestone Bonus: Every 5th shipment (5th, 10th, 15th...) gets full ₹10
 * - 1kg+ or COD Orders: ₹5–₹10 (₹10 for 2kg+ or 1kg+ COD; ₹7 for <1kg COD / 1kg prepaid; ₹5 floor)
 * - 0.5kg < weight < 1kg Prepaid: ₹5 (₹3 after 10/day)
 * - 500g Prepaid (weight <= 0.5kg): ₹3 (orders 1–10/day) or ₹2 (11+/day)
 */
function calculateSteppedDailyCashback(orderNumberToday, options = {}) {
  const parsed = Number(orderNumberToday);
  const normalizedOrder = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 1;

  const weightNum = Number(options.weight) > 0 ? Number(options.weight) : 0.5;
  const isCodOrder = Boolean(options.isCod || String(options.paymentMode || '').toLowerCase() === 'cod');
  const milestoneNum = Number(options.milestoneOrderNumber);

  // 1. Milestone Bonus: full ₹10 on every 5th shipment
  if (Number.isFinite(milestoneNum) && milestoneNum >= 5 && milestoneNum % 5 === 0) {
    return {
      amount: 10,
      tier: 'milestone_bonus',
      tierLabel: `Milestone #${milestoneNum} Bonus (₹10)`,
      orderNumberToday: normalizedOrder,
      milestoneOrderNumber: milestoneNum,
      isMilestone: true,
      floorAmount: SELLER_CASHBACK_FLOOR
    };
  }

  // 2. 1kg+ or COD Orders: ₹5 to ₹10
  if (weightNum >= 1 || isCodOrder) {
    let amount = 7;
    if (weightNum >= 2 || (isCodOrder && weightNum >= 1)) {
      amount = normalizedOrder <= 10 ? 10 : normalizedOrder <= 25 ? 8 : 5;
    } else {
      amount = normalizedOrder <= 10 ? 7 : normalizedOrder <= 25 ? 6 : 5;
    }
    return {
      amount,
      tier: 'heavy_or_cod',
      tierLabel: isCodOrder ? 'COD Order (₹5–₹10)' : '1kg+ Parcel (₹5–₹10)',
      orderNumberToday: normalizedOrder,
      milestoneOrderNumber: Number.isFinite(milestoneNum) ? milestoneNum : normalizedOrder,
      isMilestone: false,
      floorAmount: 5
    };
  }

  // 3. Mid-weight Prepaid (0.5kg < weight < 1kg)
  if (weightNum > 0.5) {
    const amount = normalizedOrder <= 10 ? 5 : 3;
    return {
      amount,
      tier: 'prepaid_mid',
      tierLabel: 'Prepaid 0.5–1kg (₹3–₹5)',
      orderNumberToday: normalizedOrder,
      milestoneOrderNumber: Number.isFinite(milestoneNum) ? milestoneNum : normalizedOrder,
      isMilestone: false,
      floorAmount: 3
    };
  }

  // 4. 500g Prepaid: ₹2–₹3
  const amount = normalizedOrder <= 10 ? 3 : 2;
  return {
    amount,
    tier: 'prepaid_500g',
    tierLabel: '500g Prepaid (₹2–₹3)',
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
