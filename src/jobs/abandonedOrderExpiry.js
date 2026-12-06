const cron = require('node-cron');
const Shipment = require('../models/Shipment');
const { createNotification } = require('../services/notification');

const DEFAULT_EXPIRY_HOURS = Number(process.env.ABANDONED_ORDER_EXPIRY_HOURS) || 48;

/**
 * Finds and atomically cancels unpaid shipments stuck in 'Awaiting Payment'
 * longer than `expiryHours` without buyer payment or courier charge deduction.
 *
 * @param {number} expiryHours
 * @returns {Promise<{ checkedCount: number, cancelledCount: number }>}
 */
const expireAbandonedUnpaidOrders = async (expiryHours = DEFAULT_EXPIRY_HOURS) => {
  const safeHours = Number.isFinite(Number(expiryHours)) && Number(expiryHours) > 0
    ? Number(expiryHours)
    : DEFAULT_EXPIRY_HOURS;
  const cutoffDate = new Date(Date.now() - safeHours * 60 * 60 * 1000);

  const candidates = await Shipment.find({
    status: 'Awaiting Payment',
    receiverPaymentDone: { $ne: true },
    escrowStage: { $lte: 1 },
    courierChargeStatus: { $ne: 'Deducted' },
    createdAt: { $lte: cutoffDate }
  })
    .select('_id shipmentId senderId')
    .limit(200)
    .lean();

  let cancelledCount = 0;
  const now = new Date();

  for (const candidate of candidates) {
    const updated = await Shipment.findOneAndUpdate(
      {
        _id: candidate._id,
        status: 'Awaiting Payment',
        receiverPaymentDone: { $ne: true },
        escrowStage: { $lte: 1 },
        courierChargeStatus: { $ne: 'Deducted' }
      },
      {
        $set: {
          status: 'Cancelled',
          pickupStatus: 'Cancelled'
        },
        $push: {
          events: {
            status: 'Cancelled',
            location: 'System',
            detail: `Order auto-cancelled after ${safeHours}h without buyer payment.`,
            time: now
          }
        }
      },
      { new: true }
    );

    if (updated) {
      cancelledCount++;
      if (candidate.senderId) {
        await createNotification(
          candidate.senderId,
          'cancel',
          `Unpaid Order Expired — ${candidate.shipmentId}`,
          `Order #${candidate.shipmentId} was automatically cancelled after ${safeHours} hours without buyer payment.`,
          'info',
          candidate.shipmentId
        );
      }
    }
  }

  return { checkedCount: candidates.length, cancelledCount };
};

/**
 * Initializes hourly abandoned unpaid order expiry scheduler.
 */
const initAbandonedOrderExpiryCron = () => {
  if (process.env.ENABLE_ABANDONED_ORDER_EXPIRY_CRON === 'false') {
    console.log('[ABANDONED ORDER CRON] Job is disabled by environment config.');
    return;
  }

  console.log(`[ABANDONED ORDER CRON] Initializing hourly unpaid order expiry scheduler (>${DEFAULT_EXPIRY_HOURS}h)...`);

  cron.schedule('15 * * * *', async () => {
    try {
      const result = await expireAbandonedUnpaidOrders(DEFAULT_EXPIRY_HOURS);
      if (result.cancelledCount > 0) {
        console.log(`[ABANDONED ORDER CRON] Auto-cancelled ${result.cancelledCount} stale unpaid shipment(s).`);
      }
    } catch (err) {
      console.error('[ABANDONED ORDER CRON] Execution error:', err.message);
    }
  });
};

module.exports = {
  expireAbandonedUnpaidOrders,
  initAbandonedOrderExpiryCron
};
