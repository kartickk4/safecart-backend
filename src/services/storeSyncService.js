'use strict';

const crypto = require('crypto');
const axios = require('axios');
const StoreConnection = require('../models/StoreConnection');
const ExternalOrder = require('../models/ExternalOrder');

const SHOPIFY_API_VERSION = (process.env.SHOPIFY_API_VERSION || '2027-01').trim();

function getEncryptionKey() {
  const secret = process.env.STORE_TOKEN_SECRET || process.env.JWT_SECRET || '';
  if (!secret) {
    throw new Error('STORE_TOKEN_SECRET or JWT_SECRET must be configured for store token encryption');
  }
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function decryptSecret(payload) {
  if (!payload) return '';
  const parts = String(payload).split(':');
  if (parts.length !== 3) return '';
  const [ivHex, tagHex, dataHex] = parts;
  const key = getEncryptionKey();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivHex, 'hex'));
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const decrypted = Buffer.concat([decipher.update(Buffer.from(dataHex, 'hex')), decipher.final()]);
  return decrypted.toString('utf8');
}

/**
 * Best-effort two-way push of AWB + tracking URL back to the seller's
 * Shopify or WooCommerce store when a linked Shipment is dispatched.
 * Never throws — logs warnings so carrier dispatch is never blocked.
 */
async function pushFulfillmentToStore(shipment, { status = 'dispatched' } = {}) {
  try {
    if (!shipment || !shipment.senderId) return { pushed: false, reason: 'no_shipment' };

    let platform = shipment.externalPlatform || '';
    let externalOrderId = shipment.externalOrderId || '';

    // Fallback lookup in ExternalOrder if Shipment predates direct link fields
    if (!platform || !externalOrderId) {
      const linked = await ExternalOrder.findOne({
        sellerId: shipment.senderId,
        importedShipmentId: shipment.shipmentId
      })
        .select('platform externalOrderId')
        .lean();
      if (linked) {
        platform = linked.platform;
        externalOrderId = linked.externalOrderId;
      }
    }

    if (!platform || !externalOrderId) {
      return { pushed: false, reason: 'not_store_order' };
    }

    const awb = String(shipment.awbCode || '').trim();
    if (!awb || awb === 'PENDING_DISPATCH') {
      return { pushed: false, reason: 'no_awb_yet' };
    }

    const store = await StoreConnection.findOne({
      sellerId: shipment.senderId,
      platform,
      status: 'active'
    }).select('+accessTokenEncrypted +consumerKeyEncrypted +consumerSecretEncrypted');

    if (!store) {
      return { pushed: false, reason: 'store_disconnected' };
    }

    const carrierName = shipment.carrierName || shipment.carrierSlug || 'SecureKaro Courier';
    const trackUrl = `https://securekaro.in/track?id=${encodeURIComponent(shipment.shipmentId)}`;

    if (platform === 'shopify') {
      const token = decryptSecret(store.accessTokenEncrypted);
      if (!token) return { pushed: false, reason: 'missing_token' };
      const version = store.apiVersion || SHOPIFY_API_VERSION;
      const headers = { 'X-Shopify-Access-Token': token };

      // 1. Fetch fulfillment orders for this Shopify order
      const foRes = await axios.get(
        `https://${store.storeDomain}/admin/api/${version}/orders/${externalOrderId}/fulfillment_orders.json`,
        { headers, timeout: 12000 }
      );
      const fulfillmentOrders = Array.isArray(foRes.data?.fulfillment_orders) ? foRes.data.fulfillment_orders : [];
      const openFo = fulfillmentOrders.find(fo => fo.status === 'open' || fo.status === 'in_progress');
      if (!openFo) {
        return { pushed: false, reason: 'no_open_fulfillment_order' };
      }

      // 2. Create fulfillment with tracking info
      await axios.post(
        `https://${store.storeDomain}/admin/api/${version}/fulfillments.json`,
        {
          fulfillment: {
            message: `Shipped via ${carrierName} (SecureKaro)`,
            notify_customer: true,
            tracking_info: {
              number: awb,
              company: carrierName,
              url: trackUrl
            },
            line_items_by_fulfillment_order: [{ fulfillment_order_id: openFo.id }]
          }
        },
        { headers, timeout: 12000 }
      );

      await ExternalOrder.updateOne(
        { sellerId: shipment.senderId, platform: 'shopify', externalOrderId },
        { $set: { fulfillmentStatus: 'fulfilled' } }
      );
      console.log(`[STORE SYNC] Pushed Shopify fulfillment for order ${externalOrderId} (AWB: ${awb})`);
      return { pushed: true, platform: 'shopify', externalOrderId, awb };
    }

    if (platform === 'woocommerce') {
      const ck = decryptSecret(store.consumerKeyEncrypted);
      const cs = decryptSecret(store.consumerSecretEncrypted);
      if (!ck || !cs) return { pushed: false, reason: 'missing_keys' };
      const auth = { username: ck, password: cs };

      const noteText = status === 'delivered'
        ? `Order delivered via ${carrierName} (AWB: ${awb}). Track: ${trackUrl}`
        : `Order shipped via ${carrierName}. AWB / Tracking Code: ${awb}. Live tracking: ${trackUrl}`;

      await axios.post(
        `${store.storeDomain}/wp-json/wc/v3/orders/${externalOrderId}/notes`,
        { note: noteText, customer_note: true },
        { auth, timeout: 12000 }
      );

      if (status === 'delivered') {
        await axios.put(
          `${store.storeDomain}/wp-json/wc/v3/orders/${externalOrderId}`,
          { status: 'completed' },
          { auth, timeout: 12000 }
        );
        await ExternalOrder.updateOne(
          { sellerId: shipment.senderId, platform: 'woocommerce', externalOrderId },
          { $set: { fulfillmentStatus: 'completed' } }
        );
      }

      console.log(`[STORE SYNC] Pushed WooCommerce ${status} note for order ${externalOrderId} (AWB: ${awb})`);
      return { pushed: true, platform: 'woocommerce', externalOrderId, awb };
    }

    return { pushed: false, reason: 'unsupported_platform' };
  } catch (err) {
    console.warn(`[STORE SYNC WARNING] ${shipment?.shipmentId}:`, err.response?.data?.errors || err.message);
    return { pushed: false, error: err.message };
  }
}

module.exports = {
  pushFulfillmentToStore
};
