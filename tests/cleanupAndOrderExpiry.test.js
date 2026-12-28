const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');

const Shipment = require('../src/models/Shipment');
const Notification = require('../src/models/Notification');
const r2Service = require('../src/services/r2Service');
const { cleanupCompletedShipmentPhotos } = require('../src/services/mediaCleanupService');
const { expireAbandonedUnpaidOrders } = require('../src/jobs/abandonedOrderExpiry');

describe('Media Cleanup Service & Abandoned Order Expiry', () => {
  it('marks all 3 photo fields DELETED_STORAGE_RETENTION and parcelPhotoCleanedUp=true when all R2 deletes succeed', async () => {
    const origFind = Shipment.find;
    const origDelete = r2Service.deleteFromR2;
    const deletedKeys = [];
    let saved = false;

    const mockShipment = {
      shipmentId: 'SHP-CLEAN-1',
      parcelPhotoUrl: 'https://media.securekaro.in/parcels/p1.jpg',
      packingScalePhotoUrl: 'https://media.securekaro.in/parcels/s1.jpg',
      defectPhotoUrl: 'https://media.securekaro.in/defects/d1.jpg',
      parcelPhotoCleanedUp: false,
      parcelPhotoCleanedUpAt: null,
      async save() {
        saved = true;
        return this;
      }
    };

    Shipment.find = () => ({ limit: async () => [mockShipment] });
    r2Service.deleteFromR2 = async (key) => {
      deletedKeys.push(key);
      return true;
    };

    try {
      const summary = await cleanupCompletedShipmentPhotos(7);
      assert.equal(summary.deletedPhotosCount, 3);
      assert.equal(summary.failedDeletionsCount, 0);
      assert.equal(summary.shipmentsCleanedCount, 1);
      assert.equal(saved, true);
      assert.equal(mockShipment.parcelPhotoCleanedUp, true);
      assert.ok(mockShipment.parcelPhotoCleanedUpAt instanceof Date);
      assert.equal(mockShipment.parcelPhotoUrl, 'DELETED_STORAGE_RETENTION');
      assert.equal(mockShipment.packingScalePhotoUrl, 'DELETED_STORAGE_RETENTION');
      assert.equal(mockShipment.defectPhotoUrl, 'DELETED_STORAGE_RETENTION');
      assert.deepEqual(deletedKeys, ['parcels/p1.jpg', 'parcels/s1.jpg', 'defects/d1.jpg']);
    } finally {
      Shipment.find = origFind;
      r2Service.deleteFromR2 = origDelete;
    }
  });

  it('keeps parcelPhotoCleanedUp=false and preserves failed URLs for retry on partial R2 failure', async () => {
    const origFind = Shipment.find;
    const origDelete = r2Service.deleteFromR2;
    let saved = false;

    const mockShipment = {
      shipmentId: 'SHP-CLEAN-2',
      parcelPhotoUrl: 'https://media.securekaro.in/parcels/p2.jpg',
      packingScalePhotoUrl: null,
      defectPhotoUrl: 'https://media.securekaro.in/defects/d2.jpg',
      parcelPhotoCleanedUp: false,
      parcelPhotoCleanedUpAt: null,
      async save() {
        saved = true;
        return this;
      }
    };

    Shipment.find = () => ({ limit: async () => [mockShipment] });
    r2Service.deleteFromR2 = async (key) => {
      if (key.startsWith('defects/')) {
        throw new Error('Transient R2 timeout');
      }
      return true;
    };

    try {
      const summary = await cleanupCompletedShipmentPhotos(7);
      assert.equal(summary.deletedPhotosCount, 1);
      assert.equal(summary.failedDeletionsCount, 1);
      assert.equal(summary.shipmentsCleanedCount, 0);
      assert.equal(saved, true);
      assert.equal(mockShipment.parcelPhotoCleanedUp, false);
      assert.equal(mockShipment.parcelPhotoCleanedUpAt, null);
      assert.equal(mockShipment.parcelPhotoUrl, 'DELETED_STORAGE_RETENTION');
      assert.equal(mockShipment.defectPhotoUrl, 'https://media.securekaro.in/defects/d2.jpg');
    } finally {
      Shipment.find = origFind;
      r2Service.deleteFromR2 = origDelete;
    }
  });

  it('atomically cancels stale unpaid orders and skips concurrently paid ones', async () => {
    const origFind = Shipment.find;
    const origFindOneAndUpdate = Shipment.findOneAndUpdate;
    const origNotifSave = Notification.prototype.save;

    const senderA = new mongoose.Types.ObjectId();
    const idA = new mongoose.Types.ObjectId();
    const idB = new mongoose.Types.ObjectId();
    let notifCount = 0;

    Shipment.find = () => ({
      select: () => ({
        limit: () => ({
          lean: async () => [
            { _id: idA, shipmentId: 'SHP-UNPAID-1', senderId: senderA },
            { _id: idB, shipmentId: 'SHP-PAID-RACE', senderId: senderA }
          ]
        })
      })
    });

    Shipment.findOneAndUpdate = async (filter, update) => {
      assert.equal(filter.status, 'Awaiting Payment');
      assert.deepEqual(filter.receiverPaymentDone, { $ne: true });
      assert.equal(update.$set.status, 'Cancelled');
      assert.equal(update.$set.pickupStatus, 'Cancelled');
      if (filter._id === idA) {
        return { _id: idA, shipmentId: 'SHP-UNPAID-1', status: 'Cancelled' };
      }
      return null; // Simulates concurrent payment winning the race
    };

    Notification.prototype.save = async function () {
      notifCount++;
      return this;
    };

    try {
      const result = await expireAbandonedUnpaidOrders(48);
      assert.equal(result.checkedCount, 2);
      assert.equal(result.cancelledCount, 1);
      assert.equal(notifCount, 1);
    } finally {
      Shipment.find = origFind;
      Shipment.findOneAndUpdate = origFindOneAndUpdate;
      Notification.prototype.save = origNotifSave;
    }
  });
});
