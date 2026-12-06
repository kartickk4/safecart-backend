'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  SELLER_CASHBACK_FLOOR,
  SELLER_CASHBACK_TIERS,
  getIstDayWindow,
  calculateSteppedDailyCashback,
  getSellerDailyCashbackForOrder,
  getSellerDailyCashbackStatus
} = require('../src/services/cashbackTierService');

function createMockShipmentModel(records = []) {
  return {
    async countDocuments(query) {
      return records.filter((doc) => {
        if (query.senderId && String(doc.senderId) !== String(query.senderId)) {
          return false;
        }
        if (query._id && query._id.$ne && String(doc._id) === String(query._id.$ne)) {
          return false;
        }
        if (query.status && query.status.$ne && doc.status === query.status.$ne) {
          return false;
        }
        if (query.createdAt) {
          const ts = new Date(doc.createdAt).getTime();
          if (query.createdAt.$gte && ts < new Date(query.createdAt.$gte).getTime()) {
            return false;
          }
          if (query.createdAt.$lt && ts >= new Date(query.createdAt.$lt).getTime()) {
            return false;
          }
        }
        return true;
      }).length;
    }
  };
}

describe('Stepped Daily Volume Seller Cashback Policy', () => {
  it('exposes clean tier definitions with fixed ₹3 floor', () => {
    assert.equal(SELLER_CASHBACK_FLOOR, 3);
    assert.equal(SELLER_CASHBACK_TIERS.length, 3);
    assert.deepEqual(
      SELLER_CASHBACK_TIERS.map((t) => ({ min: t.minOrder, max: t.maxOrder, amount: t.amount })),
      [
        { min: 1, max: 5, amount: 8 },
        { min: 6, max: 15, amount: 5 },
        { min: 16, max: null, amount: 3 }
      ]
    );
  });

  it('awards full ₹8 base cashback for Orders 1-5/day', () => {
    for (let orderNum = 1; orderNum <= 5; orderNum++) {
      const res = calculateSteppedDailyCashback(orderNum);
      assert.equal(res.amount, 8);
      assert.equal(res.tier, 'standard');
      assert.equal(res.orderNumberToday, orderNum);
      assert.equal(res.floorAmount, 3);
    }
  });

  it('awards stepped ₹5 cashback for Orders 6-15/day', () => {
    for (let orderNum = 6; orderNum <= 15; orderNum++) {
      const res = calculateSteppedDailyCashback(orderNum);
      assert.equal(res.amount, 5);
      assert.equal(res.tier, 'high_volume');
      assert.equal(res.orderNumberToday, orderNum);
      assert.equal(res.floorAmount, 3);
    }
  });

  it('awards fixed ₹3 floor for Orders 16+/day and never drops lower at order 50, 100, or 1000', () => {
    for (const orderNum of [16, 17, 25, 50, 100, 1000]) {
      const res = calculateSteppedDailyCashback(orderNum);
      assert.equal(res.amount, 3);
      assert.equal(res.tier, 'floor');
      assert.equal(res.orderNumberToday, orderNum);
      assert.equal(res.floorAmount, 3);
    }
  });

  it('computes IST (UTC+05:30) day boundaries accurately across UTC midnight', () => {
    // 2026-12-06 23:59:59.999 IST == 2026-12-06 18:29:59.999 UTC
    const beforeIstMidnight = new Date('2026-12-06T18:29:59.999Z');
    const winBefore = getIstDayWindow(beforeIstMidnight);
    assert.equal(winBefore.istDate, '2026-12-06');
    assert.equal(winBefore.startOfDayUtc.toISOString(), '2026-12-05T18:30:00.000Z');
    assert.equal(winBefore.endOfDayUtc.toISOString(), '2026-12-06T18:30:00.000Z');

    // 2026-12-07 00:00:00.000 IST == 2026-12-06 18:30:00.000 UTC
    const atIstMidnight = new Date('2026-12-06T18:30:00.000Z');
    const winAfter = getIstDayWindow(atIstMidnight);
    assert.equal(winAfter.istDate, '2026-12-07');
    assert.equal(winAfter.startOfDayUtc.toISOString(), '2026-12-06T18:30:00.000Z');
    assert.equal(winAfter.endOfDayUtc.toISOString(), '2026-12-07T18:30:00.000Z');
  });

  it('counts sender shipments in IST, excludes cancelled & current shipment, and resets daily at 00:00 IST', async () => {
    const senderA = 'seller_A';
    const senderB = 'seller_B';

    // 15 active shipments for senderA on 2026-12-06 IST + 2 cancelled + 1 for senderB
    const records = [];
    for (let i = 1; i <= 15; i++) {
      records.push({
        _id: `ship_${i}`,
        senderId: senderA,
        status: 'Pending Pickup',
        createdAt: new Date('2026-12-06T10:00:00.000Z') // 15:30 IST on Dec 6
      });
    }
    records.push({
      _id: 'ship_cancelled_1',
      senderId: senderA,
      status: 'Cancelled',
      createdAt: new Date('2026-12-06T11:00:00.000Z')
    });
    records.push({
      _id: 'ship_other_sender',
      senderId: senderB,
      status: 'Pending Pickup',
      createdAt: new Date('2026-12-06T11:00:00.000Z')
    });
    // Current newly-saved 16th shipment (should be excluded from prior count)
    records.push({
      _id: 'ship_current_16',
      senderId: senderA,
      status: 'Pending Pickup',
      createdAt: new Date('2026-12-06T18:00:00.000Z') // 23:30 IST on Dec 6
    });

    const ShipmentModel = createMockShipmentModel(records);

    // At 23:30 IST on Dec 6: 15 prior active orders -> 16th order hits floor ₹3
    const dec6Result = await getSellerDailyCashbackForOrder({
      ShipmentModel,
      senderId: senderA,
      excludeShipmentId: 'ship_current_16',
      now: new Date('2026-12-06T18:00:00.000Z')
    });
    assert.equal(dec6Result.previousOrdersToday, 15);
    assert.equal(dec6Result.orderNumberToday, 16);
    assert.equal(dec6Result.amount, 3);
    assert.equal(dec6Result.tier, 'floor');
    assert.equal(dec6Result.dailyResetTimezone, 'IST');

    // Wallet status at 23:35 IST on Dec 6 (with all 16 saved): next order is #17 -> ₹3
    const dec6Status = await getSellerDailyCashbackStatus({
      ShipmentModel,
      senderId: senderA,
      now: new Date('2026-12-06T18:05:00.000Z')
    });
    assert.equal(dec6Status.todayOrdersCount, 16);
    assert.equal(dec6Status.nextOrderNumber, 17);
    assert.equal(dec6Status.nextOrderCashback, 3);
    assert.equal(dec6Status.tier, 'floor');

    // Daily reset at 00:01 IST on Dec 7 (2026-12-06T18:31:00.000Z):
    // Previous day's 16 shipments no longer count -> Order #1 of Dec 7 gets full ₹8!
    const dec7Result = await getSellerDailyCashbackForOrder({
      ShipmentModel,
      senderId: senderA,
      now: new Date('2026-12-06T18:31:00.000Z')
    });
    assert.equal(dec7Result.previousOrdersToday, 0);
    assert.equal(dec7Result.orderNumberToday, 1);
    assert.equal(dec7Result.amount, 8);
    assert.equal(dec7Result.tier, 'standard');
    assert.equal(dec7Result.istDate, '2026-12-07');
  });
});
