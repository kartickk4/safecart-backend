const axios = require('axios');
const crypto = require('crypto');

const API_VERSION = '2023-08-01';

const getBaseUrl = () => {
  const env = String(process.env.CASHFREE_ENV || '').trim().toLowerCase();
  if (env === 'sandbox' || env === 'test') {
    return 'https://sandbox.cashfree.com/pg';
  }
  if (env === 'production' || env === 'prod') {
    return 'https://api.cashfree.com/pg';
  }
  return process.env.NODE_ENV === 'production'
    ? 'https://api.cashfree.com/pg'
    : 'https://sandbox.cashfree.com/pg';
};

const getCredentials = () => ({
  appId: String(process.env.CASHFREE_APP_ID || process.env.CASHFREE_CLIENT_ID || '').trim(),
  secretKey: String(process.env.CASHFREE_SECRET_KEY || process.env.CASHFREE_CLIENT_SECRET || '').trim(),
  webhookSecret: String(process.env.CASHFREE_WEBHOOK_SECRET || process.env.CASHFREE_SECRET_KEY || process.env.CASHFREE_CLIENT_SECRET || '').trim()
});

const isCashfreeConfigured = () => {
  const { appId, secretKey } = getCredentials();
  return Boolean(appId && secretKey);
};

const getHeaders = () => {
  const { appId, secretKey } = getCredentials();
  return {
    'x-client-id': appId,
    'x-client-secret': secretKey,
    'x-api-version': API_VERSION,
    'Content-Type': 'application/json'
  };
};

const getPrimaryFrontendUrl = () => {
  const candidates = String(process.env.FRONTEND_URL || '')
    .split(',')
    .map((u) => u.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  const prodUrl = candidates.find((u) => u.startsWith('https://') && !u.includes('localhost') && !u.includes('127.0.0.1'));
  if (prodUrl && prodUrl.includes('securekaro.in')) return prodUrl;
  return 'https://securekaro.in';
};

const normalizePhone = (phone) => {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '9876543210';
};

/**
 * Create a Cashfree PG Order (returns payment_session_id for JS SDK checkout)
 */
const createOrder = async ({
  orderId,
  amount,
  customerId,
  customerName,
  customerEmail,
  customerPhone,
  returnUrl,
  notifyUrl,
  paymentMethods,
  orderNote = 'SecureKaro Wallet Recharge'
}) => {
  if (!isCashfreeConfigured()) {
    throw new Error('Cashfree PG credentials are not configured (set CASHFREE_APP_ID and CASHFREE_SECRET_KEY).');
  }

  const cleanAmount = parseFloat(Number(amount).toFixed(2));
  if (!Number.isFinite(cleanAmount) || cleanAmount < 1) {
    throw new Error('Invalid payment amount.');
  }

  const frontendBase = getPrimaryFrontendUrl();
  const backendBase = (process.env.BACKEND_URL || process.env.API_URL || 'https://api.securekaro.in').replace(/\/+$/, '');

  const orderMeta = {
    return_url: returnUrl || `${frontendBase}/?cf_order_id={order_id}`,
    notify_url: notifyUrl || `${backendBase}/api/v1/wallet/webhook`
  };
  if (paymentMethods && typeof paymentMethods === 'string') {
    orderMeta.payment_methods = paymentMethods;
  }

  const payload = {
    order_id: String(orderId),
    order_amount: cleanAmount,
    order_currency: 'INR',
    customer_details: {
      customer_id: String(customerId || `cust_${normalizePhone(customerPhone)}`),
      customer_name: String(customerName || 'SecureKaro User').slice(0, 100),
      customer_email: String(customerEmail || 'support@securekaro.in'),
      customer_phone: normalizePhone(customerPhone)
    },
    order_meta: orderMeta,
    order_note: String(orderNote).slice(0, 200)
  };

  const res = await axios.post(`${getBaseUrl()}/orders`, payload, {
    headers: getHeaders(),
    timeout: 15000
  });

  const data = res.data || {};
  return {
    success: true,
    orderId: data.order_id || orderId,
    cfOrderId: data.cf_order_id || '',
    paymentSessionId: data.payment_session_id || '',
    orderStatus: data.order_status || 'ACTIVE',
    environment: getBaseUrl().includes('sandbox') ? 'sandbox' : 'production'
  };
};

/**
 * Create a Cashfree Payment Link (for buyer/receiver escrow links)
 */
const createPaymentLink = async ({
  linkId,
  amount,
  customerName,
  customerEmail,
  customerPhone,
  purpose = 'SecureKaro Parcel Payment',
  returnUrl,
  notifyUrl
}) => {
  if (!isCashfreeConfigured()) {
    throw new Error('Cashfree PG credentials are not configured (set CASHFREE_APP_ID and CASHFREE_SECRET_KEY).');
  }

  const cleanAmount = parseFloat(Number(amount).toFixed(2));
  const frontendBase = getPrimaryFrontendUrl();
  const backendBase = (process.env.BACKEND_URL || process.env.API_URL || 'https://api.securekaro.in').replace(/\/+$/, '');

  const payload = {
    link_id: String(linkId),
    link_amount: cleanAmount,
    link_currency: 'INR',
    link_purpose: String(purpose).slice(0, 200),
    customer_details: {
      customer_name: String(customerName || 'Customer').slice(0, 100),
      customer_email: String(customerEmail || 'support@securekaro.in'),
      customer_phone: normalizePhone(customerPhone)
    },
    link_notify: {
      send_sms: false,
      send_email: false
    },
    link_meta: {
      return_url: returnUrl || `${frontendBase}/pay/${linkId}`,
      notify_url: notifyUrl || `${backendBase}/api/v1/shipments/webhook/payment`
    }
  };

  const res = await axios.post(`${getBaseUrl()}/links`, payload, {
    headers: getHeaders(),
    timeout: 15000
  });

  const data = res.data || {};
  return {
    success: true,
    linkId: data.link_id || linkId,
    cfLinkId: data.cf_link_id || '',
    paymentUrl: data.link_url || '',
    status: data.link_status || 'ACTIVE'
  };
};

/**
 * Fetch live order status directly from Cashfree PG
 */
const getOrderStatus = async (orderId) => {
  if (!isCashfreeConfigured()) {
    throw new Error('Cashfree PG credentials are not configured.');
  }
  const cleanId = encodeURIComponent(String(orderId || '').trim());
  const [orderRes, paymentsRes] = await Promise.all([
    axios.get(`${getBaseUrl()}/orders/${cleanId}`, { headers: getHeaders(), timeout: 12000 }),
    axios.get(`${getBaseUrl()}/orders/${cleanId}/payments`, { headers: getHeaders(), timeout: 12000 }).catch(() => ({ data: [] }))
  ]);

  const order = orderRes.data || {};
  const payments = Array.isArray(paymentsRes.data) ? paymentsRes.data : [];
  const successPayment = payments.find((p) => String(p.payment_status || '').toUpperCase() === 'SUCCESS');
  const orderStatus = String(order.order_status || '').toUpperCase();
  const isPaid = orderStatus === 'PAID' || Boolean(successPayment);

  return {
    paid: isPaid,
    status: isPaid ? 'PAID' : orderStatus || 'PENDING',
    amount: parseFloat(Number(successPayment?.payment_amount || order.order_amount || 0).toFixed(2)),
    paymentId: successPayment?.cf_payment_id ? String(successPayment.cf_payment_id) : '',
    paymentMethod: successPayment?.payment_group || '',
    raw: order
  };
};

/**
 * Fetch live Payment Link status from Cashfree PG
 */
const getPaymentStatus = async (targetId) => {
  if (!targetId) {
    return { paid: false, status: 'MISSING_ID', amount: 0, paymentId: '' };
  }
  try {
    // First try Order API
    return await getOrderStatus(targetId);
  } catch (_) {
    // Fallback to Payment Link API
    const cleanId = encodeURIComponent(String(targetId).trim());
    const res = await axios.get(`${getBaseUrl()}/links/${cleanId}`, {
      headers: getHeaders(),
      timeout: 12000
    });
    const link = res.data || {};
    const status = String(link.link_status || '').toUpperCase();
    const isPaid = status === 'PAID';
    return {
      paid: isPaid,
      status: isPaid ? 'PAID' : status || 'PENDING',
      amount: parseFloat(Number(link.link_amount_paid || link.link_amount || 0).toFixed(2)),
      paymentId: link.cf_link_id ? String(link.cf_link_id) : '',
      raw: link
    };
  }
};

/**
 * Server-side payment verification for wallet recharges (never trust client claims)
 */
const verifyPaymentWithGateway = async ({ orderId, expectedAmount }) => {
  if (!orderId) {
    return { verified: false, error: 'Missing Cashfree order ID.' };
  }
  if (!isCashfreeConfigured()) {
    return { verified: false, error: 'Cashfree PG is not configured on the server.' };
  }
  try {
    const status = await getOrderStatus(orderId);
    if (!status.paid) {
      return {
        verified: false,
        error: `Payment not confirmed by Cashfree yet (status: ${status.status}).`
      };
    }
    const expected = parseFloat(Number(expectedAmount || 0).toFixed(2));
    if (expected > 0 && Math.abs(status.amount - expected) > 0.05) {
      return {
        verified: false,
        error: `Paid amount (₹${status.amount}) does not match expected recharge total (₹${expected}).`
      };
    }
    return {
      verified: true,
      gatewayPaymentId: status.paymentId || `CF_${orderId}`,
      gatewayOrderId: orderId,
      amount: status.amount,
      paymentMethod: status.paymentMethod || 'upi'
    };
  } catch (err) {
    return {
      verified: false,
      error: err.response?.data?.message || err.message || 'Cashfree verification failed.'
    };
  }
};

/**
 * Verify Cashfree Webhook HMAC-SHA256 signature
 * Cashfree computes: Base64(HMAC_SHA256(secretKey, timestamp + rawBody))
 */
const verifyCashfreeWebhookSignature = (rawBody, timestamp, signature) => {
  const { webhookSecret } = getCredentials();
  if (!webhookSecret || !timestamp || !signature) return false;

  // Enforce timestamp freshness window (10 min skew) to block stale replays
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || tsNum <= 0) return false;
  const tsMs = tsNum > 1e12 ? tsNum : tsNum * 1000;
  if (Math.abs(Date.now() - tsMs) > 10 * 60 * 1000) return false;

  const payload = `${timestamp}${typeof rawBody === 'string' ? rawBody : JSON.stringify(rawBody)}`;
  const expected = crypto
    .createHmac('sha256', webhookSecret)
    .update(payload)
    .digest('base64');

  const expectedBuf = Buffer.from(expected, 'utf8');
  const suppliedBuf = Buffer.from(String(signature).trim(), 'utf8');
  if (expectedBuf.length !== suppliedBuf.length) return false;
  return crypto.timingSafeEqual(expectedBuf, suppliedBuf);
};

module.exports = {
  isCashfreeConfigured,
  createOrder,
  createPaymentLink,
  getOrderStatus,
  getPaymentStatus,
  verifyPaymentWithGateway,
  verifyCashfreeWebhookSignature,
  getBaseUrl
};
