'use strict';

const express = require('express');
const crypto = require('crypto');
const axios = require('axios');
const { protect } = require('../middleware/auth');
const StoreConnection = require('../models/StoreConnection');
const ExternalOrder = require('../models/ExternalOrder');

const router = express.Router();

const SHOPIFY_API_VERSION = (process.env.SHOPIFY_API_VERSION || '2027-01').trim();
const SHOPIFY_SCOPES = (process.env.SHOPIFY_SCOPES || 'read_orders,read_fulfillments,write_fulfillments,read_locations').trim();
const _frontendOrigins = (process.env.FRONTEND_URL || '')
  .split(',')
  .map(u => u.trim().replace(/\/+$/, ''))
  .filter(Boolean);
const FRONTEND_BASE = (
  process.env.FRONTEND_APP_URL ||
  _frontendOrigins.find(u => /^https:\/\/([a-z0-9-]+\.)?securekaro\.in$/i.test(u)) ||
  'https://securekaro.in'
).trim().replace(/\/+$/, '');
const BACKEND_BASE = (process.env.BACKEND_PUBLIC_URL || 'https://safecart-backend-1.onrender.com').trim().replace(/\/+$/, '');

// ── AES-256-GCM Encryption Helpers ────────────────────────────────────────────
function getEncryptionKey() {
  const secret = process.env.STORE_TOKEN_SECRET || process.env.JWT_SECRET || '';
  if (!secret) {
    throw new Error('STORE_TOKEN_SECRET or JWT_SECRET must be configured for store token encryption');
  }
  return crypto.createHash('sha256').update(String(secret)).digest();
}

function encryptSecret(plaintext) {
  if (!plaintext) return '';
  const key = getEncryptionKey();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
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

// ── Validation Helpers ────────────────────────────────────────────────────────
function normalizeShopifyDomain(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(cleaned)) {
    return '';
  }
  return cleaned;
}

function normalizeWooStoreUrl(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  let parsed;
  try {
    parsed = new URL(trimmed.startsWith('http') ? trimmed : `https://${trimmed}`);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'https:') return '';
  const host = parsed.hostname.toLowerCase();
  // SSRF guard: block localhost, raw private IPv4/IPv6 ranges
  if (
    host === 'localhost' ||
    host === '::1' ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)
  ) {
    return '';
  }
  return `${parsed.protocol}//${parsed.host}`;
}

function signOAuthState(payloadObj) {
  const secret = process.env.SHOPIFY_CLIENT_SECRET || process.env.JWT_SECRET || '';
  const body = Buffer.from(JSON.stringify(payloadObj)).toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verifyOAuthState(stateStr) {
  const secret = process.env.SHOPIFY_CLIENT_SECRET || process.env.JWT_SECRET || '';
  if (!secret || !stateStr || !String(stateStr).includes('.')) return null;
  const [body, sig] = String(stateStr).split('.');
  const expected = crypto.createHmac('sha256', secret).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed.exp || Date.now() > parsed.exp) return null;
    return parsed;
  } catch {
    return null;
  }
}

function verifyShopifyCallbackHmac(query) {
  const secret = process.env.SHOPIFY_CLIENT_SECRET || '';
  const hmac = String(query.hmac || '');
  if (!secret || !hmac) return false;
  const message = Object.keys(query)
    .filter(k => k !== 'hmac' && k !== 'signature')
    .sort()
    .map(k => `${k}=${Array.isArray(query[k]) ? query[k].join(',') : query[k]}`)
    .join('&');
  const digest = crypto.createHmac('sha256', secret).update(message).digest('hex');
  try {
    const a = Buffer.from(hmac, 'hex');
    const b = Buffer.from(digest, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

function requireSeller(req, res) {
  if (req.user?.role !== 'Supplier' && !req.user?.isAdmin) {
    res.status(403).json({ error: 'Store channel integrations are available for Seller accounts only.' });
    return false;
  }
  return true;
}

// ── Order Sync Helpers ────────────────────────────────────────────────────────
function normalizeShopifyOrder(order) {
  const ship = order.shipping_address || order.billing_address || {};
  const cust = order.customer || {};
  const name = (ship.name || `${ship.first_name || ''} ${ship.last_name || ''}`.trim() || `${cust.first_name || ''} ${cust.last_name || ''}`.trim() || 'Customer').trim();
  const phone = String(ship.phone || order.phone || cust.phone || '').replace(/\D/g, '').slice(-10);
  const addressParts = [ship.address1, ship.address2].filter(Boolean).join(', ').trim();
  const items = Array.isArray(order.line_items) ? order.line_items : [];
  const itemsSummary = items
    .map(i => `${i.title || i.name || 'Item'} ×${i.quantity || 1}`)
    .join(', ')
    .slice(0, 220);
  const grams = Number(order.total_weight) || items.reduce((s, i) => s + (Number(i.grams) || 0) * (Number(i.quantity) || 1), 0);
  const weightKg = grams > 0 ? Math.max(0.1, parseFloat((grams / 1000).toFixed(2))) : 0.5;
  const gatewayNames = (Array.isArray(order.payment_gateway_names) ? order.payment_gateway_names : []).join(' ').toLowerCase();
  const finStatus = String(order.financial_status || '').toLowerCase();
  const isCod = gatewayNames.includes('cod') || gatewayNames.includes('cash on delivery') || finStatus === 'pending';

  return {
    externalOrderId: String(order.id),
    orderNumber: String(order.name || order.order_number || order.id),
    orderDate: order.created_at ? new Date(order.created_at) : new Date(),
    customerName: name,
    customerPhone: phone,
    customerEmail: String(order.email || cust.email || '').trim(),
    shippingAddress: addressParts,
    city: String(ship.city || '').trim(),
    state: String(ship.province || '').trim(),
    pincode: String(ship.zip || '').replace(/\D/g, '').slice(0, 6),
    itemsSummary: itemsSummary || 'Store Order',
    weightKg,
    totalAmount: Number(order.total_price) || 0,
    currency: String(order.currency || 'INR'),
    paymentMode: isCod ? 'cod' : 'prepaid',
    financialStatus: finStatus,
    fulfillmentStatus: String(order.fulfillment_status || 'unfulfilled').toLowerCase()
  };
}

function normalizeWooOrder(order) {
  const ship = order.shipping || order.billing || {};
  const bill = order.billing || {};
  const name = (`${ship.first_name || bill.first_name || ''} ${ship.last_name || bill.last_name || ''}`).trim() || 'Customer';
  const phone = String(bill.phone || ship.phone || '').replace(/\D/g, '').slice(-10);
  const addressParts = [ship.address_1 || bill.address_1, ship.address_2 || bill.address_2].filter(Boolean).join(', ').trim();
  const items = Array.isArray(order.line_items) ? order.line_items : [];
  const itemsSummary = items
    .map(i => `${i.name || 'Item'} ×${i.quantity || 1}`)
    .join(', ')
    .slice(0, 220);
  const payMethod = String(order.payment_method || '').toLowerCase();
  const isCod = payMethod === 'cod' || String(order.payment_method_title || '').toLowerCase().includes('cash on delivery');

  return {
    externalOrderId: String(order.id),
    orderNumber: `#${order.number || order.id}`,
    orderDate: order.date_created_gmt ? new Date(`${order.date_created_gmt}Z`) : (order.date_created ? new Date(order.date_created) : new Date()),
    customerName: name,
    customerPhone: phone,
    customerEmail: String(bill.email || '').trim(),
    shippingAddress: addressParts,
    city: String(ship.city || bill.city || '').trim(),
    state: String(ship.state || bill.state || '').trim(),
    pincode: String(ship.postcode || bill.postcode || '').replace(/\D/g, '').slice(0, 6),
    itemsSummary: itemsSummary || 'WooCommerce Order',
    weightKg: 0.5,
    totalAmount: Number(order.total) || 0,
    currency: String(order.currency || 'INR'),
    paymentMode: isCod ? 'cod' : 'prepaid',
    financialStatus: String(order.status || '').toLowerCase(),
    fulfillmentStatus: String(order.status || 'processing').toLowerCase()
  };
}

async function syncOrdersForStore(storeDoc) {
  let normalizedOrders = [];

  if (storeDoc.platform === 'shopify') {
    const token = decryptSecret(storeDoc.accessTokenEncrypted);
    if (!token) throw new Error('Shopify access token missing. Please reconnect the store.');
    const version = storeDoc.apiVersion || SHOPIFY_API_VERSION;
    const url = `https://${storeDoc.storeDomain}/admin/api/${version}/orders.json?status=open&fulfillment_status=unfulfilled&limit=50&order=created_at+desc`;
    const res = await axios.get(url, {
      headers: { 'X-Shopify-Access-Token': token },
      timeout: 15000
    });
    const orders = Array.isArray(res.data?.orders) ? res.data.orders : [];
    normalizedOrders = orders.map(normalizeShopifyOrder);
  } else if (storeDoc.platform === 'woocommerce') {
    const ck = decryptSecret(storeDoc.consumerKeyEncrypted);
    const cs = decryptSecret(storeDoc.consumerSecretEncrypted);
    if (!ck || !cs) throw new Error('WooCommerce API keys missing. Please reconnect the store.');
    const url = `${storeDoc.storeDomain}/wp-json/wc/v3/orders?status=processing,on-hold,pending&per_page=50&orderby=date&order=desc`;
    const res = await axios.get(url, {
      auth: { username: ck, password: cs },
      timeout: 15000
    });
    const orders = Array.isArray(res.data) ? res.data : [];
    normalizedOrders = orders.map(normalizeWooOrder);
  }

  let upsertedCount = 0;
  for (const ord of normalizedOrders) {
    await ExternalOrder.findOneAndUpdate(
      {
        sellerId: storeDoc.sellerId,
        platform: storeDoc.platform,
        externalOrderId: ord.externalOrderId
      },
      {
        $set: {
          ...ord,
          storeId: storeDoc._id,
          sellerId: storeDoc.sellerId,
          platform: storeDoc.platform
        }
      },
      { upsert: true, new: true }
    );
    upsertedCount++;
  }

  const totalCount = await ExternalOrder.countDocuments({ sellerId: storeDoc.sellerId, storeId: storeDoc._id });
  storeDoc.lastSyncedAt = new Date();
  storeDoc.lastSyncedCount = upsertedCount;
  storeDoc.totalOrdersImported = totalCount;
  storeDoc.lastSyncError = '';
  await storeDoc.save();

  return { fetched: normalizedOrders.length, synced: upsertedCount, totalImported: totalCount };
}

// ── Routes ────────────────────────────────────────────────────────────────────

/**
 * GET /api/v1/integrations/stores
 */
router.get('/stores', protect, async (req, res) => {
  if (!requireSeller(req, res)) return;
  try {
    const stores = await StoreConnection.find({ sellerId: req.user._id, status: 'active' })
      .sort({ createdAt: -1 })
      .lean();
    res.json({
      success: true,
      shopifyOAuthConfigured: Boolean(process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET),
      stores
    });
  } catch (err) {
    console.error('[Integrations List Stores Error]:', err.message);
    res.status(500).json({ error: 'Failed to load connected stores.' });
  }
});

/**
 * GET /api/v1/integrations/orders
 */
router.get('/orders', protect, async (req, res) => {
  if (!requireSeller(req, res)) return;
  try {
    const filter = { sellerId: req.user._id };
    if (req.query.platform === 'shopify' || req.query.platform === 'woocommerce') {
      filter.platform = req.query.platform;
    }
    const orders = await ExternalOrder.find(filter)
      .sort({ orderDate: -1 })
      .limit(100)
      .lean();
    res.json({ success: true, orders });
  } catch (err) {
    console.error('[Integrations List Orders Error]:', err.message);
    res.status(500).json({ error: 'Failed to load store orders.' });
  }
});

/**
 * GET /api/v1/integrations/shopify/auth?shop=mybrand.myshopify.com
 * Returns official Shopify OAuth install URL for 1-click connection.
 */
router.get('/shopify/auth', protect, (req, res) => {
  if (!requireSeller(req, res)) return;
  const clientId = process.env.SHOPIFY_CLIENT_ID;
  const clientSecret = process.env.SHOPIFY_CLIENT_SECRET;
  if (!clientId || !clientSecret) {
    return res.status(503).json({
      error: 'Shopify OAuth is not configured on the server yet. Add SHOPIFY_CLIENT_ID and SHOPIFY_CLIENT_SECRET in Render.'
    });
  }

  const shop = normalizeShopifyDomain(req.query.shop);
  if (!shop) {
    return res.status(400).json({ error: 'Enter a valid Shopify store domain ending in .myshopify.com' });
  }

  const redirectUri = `${BACKEND_BASE}/api/v1/integrations/shopify/callback`;
  const state = signOAuthState({
    sellerId: String(req.user._id),
    shop,
    nonce: crypto.randomBytes(8).toString('hex'),
    exp: Date.now() + 10 * 60 * 1000
  });

  const authUrl =
    `https://${shop}/admin/oauth/authorize` +
    `?client_id=${encodeURIComponent(clientId)}` +
    `&scope=${encodeURIComponent(SHOPIFY_SCOPES)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&state=${encodeURIComponent(state)}`;

  res.json({ success: true, authUrl, shop });
});

/**
 * GET /api/v1/integrations/shopify/callback
 * Public callback Shopify redirects to after merchant approves install.
 */
router.get('/shopify/callback', async (req, res) => {
  const redirectError = (msg) =>
    res.redirect(`${FRONTEND_BASE}/channels?error=${encodeURIComponent(msg)}`);

  try {
    const { shop: rawShop, code, state } = req.query;
    const shop = normalizeShopifyDomain(rawShop);
    if (!shop || !code || !state) {
      return redirectError('Missing Shopify OAuth parameters.');
    }

    if (!verifyShopifyCallbackHmac(req.query)) {
      return redirectError('Invalid Shopify security signature.');
    }

    const stateData = verifyOAuthState(state);
    if (!stateData || stateData.shop !== shop || !stateData.sellerId) {
      return redirectError('OAuth session expired or invalid. Please try connecting again.');
    }

    const tokenRes = await axios.post(
      `https://${shop}/admin/oauth/access_token`,
      {
        client_id: process.env.SHOPIFY_CLIENT_ID,
        client_secret: process.env.SHOPIFY_CLIENT_SECRET,
        code
      },
      { timeout: 15000 }
    );

    const accessToken = tokenRes.data?.access_token;
    if (!accessToken) {
      return redirectError('Shopify did not return an access token.');
    }

    let storeName = shop;
    try {
      const shopInfo = await axios.get(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/shop.json`, {
        headers: { 'X-Shopify-Access-Token': accessToken },
        timeout: 10000
      });
      storeName = shopInfo.data?.shop?.name || shop;
    } catch (_) {}

    const storeDoc = await StoreConnection.findOneAndUpdate(
      { sellerId: stateData.sellerId, platform: 'shopify', storeDomain: shop },
      {
        $set: {
          storeName,
          accessTokenEncrypted: encryptSecret(accessToken),
          scopes: String(tokenRes.data?.scope || SHOPIFY_SCOPES),
          apiVersion: SHOPIFY_API_VERSION,
          status: 'active',
          lastSyncError: ''
        }
      },
      { upsert: true, new: true }
    ).select('+accessTokenEncrypted');

    // Best-effort initial order fetch
    let synced = 0;
    try {
      const syncRes = await syncOrdersForStore(storeDoc);
      synced = syncRes.synced;
    } catch (syncErr) {
      storeDoc.lastSyncError = syncErr.message;
      await storeDoc.save();
    }

    return res.redirect(`${FRONTEND_BASE}/channels?connected=shopify&synced=${synced}`);
  } catch (err) {
    console.error('[Shopify OAuth Callback Error]:', err.response?.data || err.message);
    return redirectError(err.response?.data?.error_description || 'Failed to complete Shopify connection.');
  }
});

/**
 * POST /api/v1/integrations/shopify/connect-token
 * Connect Shopify store using a Custom App Admin API access token (shpat_...).
 */
router.post('/shopify/connect-token', protect, async (req, res) => {
  if (!requireSeller(req, res)) return;
  try {
    const shop = normalizeShopifyDomain(req.body.shopDomain);
    const accessToken = String(req.body.accessToken || '').trim();
    if (!shop) {
      return res.status(400).json({ error: 'Enter a valid Shopify domain (e.g. mybrand.myshopify.com).' });
    }
    if (!accessToken || accessToken.length < 15) {
      return res.status(400).json({ error: 'Enter a valid Shopify Admin API access token.' });
    }

    let storeName = shop;
    try {
      const shopInfo = await axios.get(`https://${shop}/admin/api/${SHOPIFY_API_VERSION}/shop.json`, {
        headers: { 'X-Shopify-Access-Token': accessToken },
        timeout: 12000
      });
      storeName = shopInfo.data?.shop?.name || shop;
    } catch (verifyErr) {
      const msg = verifyErr.response?.data?.errors || verifyErr.message;
      return res.status(400).json({ error: `Could not verify Shopify store: ${typeof msg === 'string' ? msg : 'Invalid domain or token'}` });
    }

    const storeDoc = await StoreConnection.findOneAndUpdate(
      { sellerId: req.user._id, platform: 'shopify', storeDomain: shop },
      {
        $set: {
          storeName,
          accessTokenEncrypted: encryptSecret(accessToken),
          scopes: 'custom_token',
          apiVersion: SHOPIFY_API_VERSION,
          status: 'active',
          lastSyncError: ''
        }
      },
      { upsert: true, new: true }
    ).select('+accessTokenEncrypted');

    const syncRes = await syncOrdersForStore(storeDoc);
    res.json({
      success: true,
      store: {
        _id: storeDoc._id,
        platform: storeDoc.platform,
        storeDomain: storeDoc.storeDomain,
        storeName: storeDoc.storeName,
        lastSyncedAt: storeDoc.lastSyncedAt,
        totalOrdersImported: storeDoc.totalOrdersImported
      },
      sync: syncRes
    });
  } catch (err) {
    console.error('[Shopify Token Connect Error]:', err.message);
    res.status(500).json({ error: err.message || 'Failed to connect Shopify store.' });
  }
});

/**
 * POST /api/v1/integrations/woocommerce/connect
 * Connect WooCommerce store using Store URL, Consumer Key (ck_...), Consumer Secret (cs_...).
 */
router.post('/woocommerce/connect', protect, async (req, res) => {
  if (!requireSeller(req, res)) return;
  try {
    const storeUrl = normalizeWooStoreUrl(req.body.storeUrl);
    const consumerKey = String(req.body.consumerKey || '').trim();
    const consumerSecret = String(req.body.consumerSecret || '').trim();

    if (!storeUrl) {
      return res.status(400).json({ error: 'Enter a valid public HTTPS WooCommerce store URL.' });
    }
    if (!consumerKey || !consumerSecret) {
      return res.status(400).json({ error: 'Consumer Key and Consumer Secret are required.' });
    }

    try {
      await axios.get(`${storeUrl}/wp-json/wc/v3/orders?per_page=1`, {
        auth: { username: consumerKey, password: consumerSecret },
        timeout: 12000
      });
    } catch (verifyErr) {
      return res.status(400).json({
        error: `Could not connect to WooCommerce store (${verifyErr.response?.status || verifyErr.message}). Check Store URL and REST API Read/Write keys.`
      });
    }

    const hostname = new URL(storeUrl).hostname;
    const storeDoc = await StoreConnection.findOneAndUpdate(
      { sellerId: req.user._id, platform: 'woocommerce', storeDomain: storeUrl },
      {
        $set: {
          storeName: String(req.body.storeName || hostname).trim().slice(0, 80),
          consumerKeyEncrypted: encryptSecret(consumerKey),
          consumerSecretEncrypted: encryptSecret(consumerSecret),
          status: 'active',
          lastSyncError: ''
        }
      },
      { upsert: true, new: true }
    ).select('+consumerKeyEncrypted +consumerSecretEncrypted');

    const syncRes = await syncOrdersForStore(storeDoc);
    res.json({
      success: true,
      store: {
        _id: storeDoc._id,
        platform: storeDoc.platform,
        storeDomain: storeDoc.storeDomain,
        storeName: storeDoc.storeName,
        lastSyncedAt: storeDoc.lastSyncedAt,
        totalOrdersImported: storeDoc.totalOrdersImported
      },
      sync: syncRes
    });
  } catch (err) {
    console.error('[WooCommerce Connect Error]:', err.message);
    res.status(500).json({ error: err.message || 'Failed to connect WooCommerce store.' });
  }
});

/**
 * POST /api/v1/integrations/stores/:storeId/sync
 */
router.post('/stores/:storeId/sync', protect, async (req, res) => {
  if (!requireSeller(req, res)) return;
  try {
    const storeDoc = await StoreConnection.findOne({
      _id: req.params.storeId,
      sellerId: req.user._id,
      status: 'active'
    }).select('+accessTokenEncrypted +consumerKeyEncrypted +consumerSecretEncrypted');

    if (!storeDoc) {
      return res.status(404).json({ error: 'Connected store not found.' });
    }

    const syncRes = await syncOrdersForStore(storeDoc);
    res.json({ success: true, sync: syncRes, lastSyncedAt: storeDoc.lastSyncedAt });
  } catch (err) {
    console.error('[Store Sync Error]:', err.response?.data || err.message);
    try {
      await StoreConnection.updateOne(
        { _id: req.params.storeId, sellerId: req.user._id },
        { $set: { lastSyncError: err.message } }
      );
    } catch (_) {}
    res.status(502).json({ error: `Order sync failed: ${err.response?.data?.errors || err.message}` });
  }
});

/**
 * DELETE /api/v1/integrations/stores/:storeId
 */
router.delete('/stores/:storeId', protect, async (req, res) => {
  if (!requireSeller(req, res)) return;
  try {
    const result = await StoreConnection.findOneAndUpdate(
      { _id: req.params.storeId, sellerId: req.user._id },
      {
        $set: {
          status: 'disconnected',
          accessTokenEncrypted: '',
          consumerKeyEncrypted: '',
          consumerSecretEncrypted: ''
        }
      },
      { new: true }
    );
    if (!result) return res.status(404).json({ error: 'Connected store not found.' });
    res.json({ success: true, message: 'Store disconnected cleanly.' });
  } catch (err) {
    console.error('[Store Disconnect Error]:', err.message);
    res.status(500).json({ error: 'Failed to disconnect store.' });
  }
});

/**
 * POST /api/v1/integrations/shopify/webhook
 * Real-time Shopify orders/create webhook receiver (HMAC verified).
 */
router.post('/shopify/webhook', async (req, res) => {
  const secret = process.env.SHOPIFY_CLIENT_SECRET || '';
  const hmacHeader = String(req.headers['x-shopify-hmac-sha256'] || '');
  const shopDomain = normalizeShopifyDomain(req.headers['x-shopify-shop-domain']);

  if (!secret || !hmacHeader || !shopDomain) {
    return res.status(401).json({ error: 'Invalid webhook headers.' });
  }

  try {
    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
    const digest = crypto.createHmac('sha256', secret).update(rawBody).digest('base64');
    const a = Buffer.from(hmacHeader);
    const b = Buffer.from(digest);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: 'Invalid Shopify webhook signature.' });
    }
  } catch {
    return res.status(401).json({ error: 'Webhook verification failed.' });
  }

  // Acknowledge immediately
  res.sendStatus(200);

  try {
    const storeDoc = await StoreConnection.findOne({
      platform: 'shopify',
      storeDomain: shopDomain,
      status: 'active'
    });
    if (!storeDoc || !req.body?.id) return;

    const ord = normalizeShopifyOrder(req.body);
    await ExternalOrder.findOneAndUpdate(
      {
        sellerId: storeDoc.sellerId,
        platform: 'shopify',
        externalOrderId: ord.externalOrderId
      },
      {
        $set: {
          ...ord,
          storeId: storeDoc._id,
          sellerId: storeDoc.sellerId,
          platform: 'shopify'
        }
      },
      { upsert: true, new: true }
    );

    const totalCount = await ExternalOrder.countDocuments({ sellerId: storeDoc.sellerId, storeId: storeDoc._id });
    storeDoc.lastSyncedAt = new Date();
    storeDoc.totalOrdersImported = totalCount;
    await storeDoc.save();
  } catch (err) {
    console.warn('[Shopify Webhook Save Warning]:', err.message);
  }
});

module.exports = router;
