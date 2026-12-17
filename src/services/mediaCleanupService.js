const Shipment = require('../models/Shipment');
const r2Service = require('./r2Service');

/**
 * Extract Cloudflare R2 object key from public URL or relative path
 * Examples:
 * - "https://media.securekaro.in/parcels/173000-photo.jpg" -> "parcels/173000-photo.jpg"
 * - "/api/v1/upload/file/parcels/173000-photo.jpg" -> "parcels/173000-photo.jpg"
 * - "parcels/173000-photo.jpg" -> "parcels/173000-photo.jpg"
 */
const extractR2KeyFromUrl = (url) => {
  if (!url || typeof url !== 'string') return null;
  const trimmed = url.trim();
  // Don't process Base64 strings or placeholders
  if (trimmed.startsWith('data:') || trimmed.startsWith('DELETED_')) return null;

  const match = trimmed.match(/(parcels|defects|labels|proofs)\/[a-zA-Z0-9_./-]+/);
  return match ? match[0] : null;
};

/**
 * Automatically delete user uploaded photos for shipments where:
 * 1. Delivery is completed (or released/cancelled)
 * 2. Return window is 100% closed (no active returns or open dispute claims)
 * 3. Retention buffer (default: 7 days) has passed since delivery
 * 
 * @param {number} retentionDays - Number of days to retain photos after completion (default: 7)
 * @returns {Promise<Object>}
 */
const cleanupCompletedShipmentPhotos = async (retentionDays = 7) => {
  const cutoffDate = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
  console.log(`[R2 MEDIA CLEANUP] Starting auto-cleanup of completed parcel photos older than ${retentionDays} days (cutoff: ${cutoffDate.toISOString()})...`);

  const query = {
    parcelPhotoCleanedUp: { $ne: true },
    hasActiveClaim: { $ne: true }, // SAFETY GUARD: Never delete photos if there is an active dispute claim!
    $or: [
      {
        // Completed/Delivered orders whose 24-48h return window is closed
        status: { $in: ['Delivered', 'Released', 'Returned & Refunded'] },
        returnWindowClosed: true,
        $or: [
          { deliveredAt: { $lte: cutoffDate } },
          { deliveryConfirmedAt: { $lte: cutoffDate } },
          { updatedAt: { $lte: cutoffDate } }
        ]
      },
      {
        // Cancelled or permanently undelivered orders
        status: { $in: ['Cancelled', 'Undelivered'] },
        updatedAt: { $lte: cutoffDate }
      }
    ]
  };

  const eligibleShipments = await Shipment.find(query).limit(500);

  let deletedPhotosCount = 0;
  let shipmentsCleanedCount = 0;
  let failedDeletionsCount = 0;

  for (const s of eligibleShipments) {
    const photoFields = ['parcelPhotoUrl', 'packingScalePhotoUrl', 'defectPhotoUrl'];
    let shipmentHadFailure = false;
    let shipmentModified = false;

    for (const field of photoFields) {
      const rawVal = typeof s[field] === 'string' ? s[field].trim() : '';
      if (!rawVal || rawVal.startsWith('DELETED_')) continue;

      if (rawVal.startsWith('data:')) {
        s[field] = 'DELETED_STORAGE_RETENTION';
        deletedPhotosCount++;
        shipmentModified = true;
        console.log(`[MONGO MEDIA CLEANUP] Cleared expired Base64 "${field}" from MongoDB for shipment #${s.shipmentId}`);
        continue;
      }

      const key = extractR2KeyFromUrl(rawVal);
      if (!key) continue;
      try {
        await r2Service.deleteFromR2(key);
        deletedPhotosCount++;
        s[field] = 'DELETED_STORAGE_RETENTION';
        shipmentModified = true;
        console.log(`[R2 MEDIA CLEANUP] Deleted key "${key}" from Cloudflare R2 for shipment #${s.shipmentId}`);
      } catch (delErr) {
        failedDeletionsCount++;
        shipmentHadFailure = true;
        console.warn(`[R2 MEDIA CLEANUP] Notice on deleting key "${key}":`, delErr.message);
      }
    }

    // Only mark shipment fully cleaned up if every R2 deletion succeeded;
    // otherwise leave parcelPhotoCleanedUp=false so failed keys are retried on the next run.
    if (!shipmentHadFailure) {
      s.parcelPhotoCleanedUp = true;
      s.parcelPhotoCleanedUpAt = new Date();
      shipmentModified = true;
    }

    if (shipmentModified) {
      await s.save();
    }
    if (!shipmentHadFailure) {
      shipmentsCleanedCount++;
    }
  }

  // Assuming average photo size of ~350 KB
  const estimatedStorageSavedMb = parseFloat(((deletedPhotosCount * 350) / 1024).toFixed(2));

  const summary = {
    timestamp: new Date().toISOString(),
    retentionDays,
    eligibleShipmentsFound: eligibleShipments.length,
    shipmentsCleanedCount,
    deletedPhotosCount,
    failedDeletionsCount,
    estimatedStorageSavedMb,
    message: `Cleaned up ${deletedPhotosCount} photo(s) across ${shipmentsCleanedCount} completed shipment(s), saving ~${estimatedStorageSavedMb} MB of Cloudflare R2 storage.`
  };

  console.log(`[R2 MEDIA CLEANUP COMPLETE] ${summary.message}`);
  return summary;
};

module.exports = {
  extractR2KeyFromUrl,
  cleanupCompletedShipmentPhotos
};

