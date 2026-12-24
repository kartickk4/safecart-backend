const cron = require('node-cron');
const Shipment = require('../models/Shipment');
const { releaseEscrow, checkAndAutoConfirmDelivered } = require('../services/escrow');

const AUTO_CONFIRM_DELAY_MS = 5 * 60 * 60 * 1000;

/**
 * Initializes proactive delivery auto-confirm (5h) & return window auto-close (24h) scheduler.
 * Runs every 15 minutes to:
 * 1. Auto-confirm parcels Delivered >= 5 hours ago if buyer hasn't confirmed.
 * 2. Auto-close expired 24h return windows and release escrow to the supplier.
 */
const initReturnWindowCron = () => {
  // Allow disabling via environment variable if desired
  if (process.env.ENABLE_RETURN_WINDOW_CRON === 'false') {
    console.log('[RETURN WINDOW CRON] Job is disabled by environment config.');
    return;
  }

  console.log('[RETURN WINDOW CRON] Initializing 5h auto-confirm & 24h return window auto-close scheduler (every 15 mins)...');

  // Run every 15 minutes
  cron.schedule('*/15 * * * *', async () => {
    try {
      const now = new Date();

      // 1. Auto-confirm Delivered parcels > 5 hours old without buyer confirmation
      const fiveHoursAgo = new Date(now.getTime() - AUTO_CONFIRM_DELAY_MS);
      const pendingConfirmShipments = await Shipment.find({
        status: 'Delivered',
        deliveryConfirmed: { $ne: true },
        returnRequested: { $ne: true },
        returnStatus: { $nin: ['Requested', 'Approved', 'In Return Transit', 'Returned & Refunded', 'Completed'] },
        $or: [
          { deliveredAt: { $lte: fiveHoursAgo } },
          { deliveredAt: null, updatedAt: { $lte: fiveHoursAgo } }
        ]
      });

      if (pendingConfirmShipments.length > 0) {
        console.log(`[AUTO-CONFIRM 5H CRON] Found ${pendingConfirmShipments.length} delivered parcel(s) >5h old awaiting confirmation.`);
        for (const shipment of pendingConfirmShipments) {
          await checkAndAutoConfirmDelivered(shipment);
        }
      }

      // 2. Auto-close expired 24h return windows
      
      const expiredShipments = await Shipment.find({
        deliveryConfirmed: true,
        returnWindowClosed: false,
        returnWindowExpiresAt: { $lte: now },
        returnStatus: { $nin: ['Requested', 'Approved', 'In Return Transit'] },
        status: { 
          $nin: [
            'Released', 
            'Locked', 
            'Cancelled', 
            'Undelivered', 
            'Return Requested', 
            'Return In Transit', 
            'Returned & Refunded'
          ] 
        }
      });

      if (expiredShipments.length > 0) {
        console.log(`[RETURN WINDOW CRON] Found ${expiredShipments.length} shipments with expired 24h return window.`);
        
        for (const shipment of expiredShipments) {
          try {
            console.log(`[RETURN WINDOW CRON] Auto-releasing escrow for expired window: ${shipment.shipmentId}`);
            const releaseResult = await releaseEscrow(shipment.shipmentId);
            if (releaseResult && (releaseResult.skipped || releaseResult.success === false)) {
              console.warn(`[RETURN WINDOW CRON] Skipping window close for ${shipment.shipmentId}: release not completed`);
              continue;
            }
            
            shipment.returnWindowClosed = true;
            shipment.returnClosedAt = new Date();
            await shipment.save();
            console.log(`[RETURN WINDOW CRON] Successfully released and closed window for ${shipment.shipmentId}`);
          } catch (itemErr) {
            console.error(`[RETURN WINDOW CRON] Error auto-releasing shipment ${shipment.shipmentId}:`, itemErr.message);
          }
        }
      }
    } catch (err) {
      console.error('[RETURN WINDOW CRON] Execution error:', err.message);
    }
  });
};

module.exports = { initReturnWindowCron };
