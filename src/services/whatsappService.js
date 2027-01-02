/**
 * whatsappService.js
 * Meta WhatsApp Cloud API integration for SecureKaro Logistics & Courier Aggregator.
 * Uses official registered WhatsApp message templates (type: 'template') for
 * automated AWB tracking, courier booking, delivery verification, and NDR alerts.
 * Note: SecureKaro operates strictly as a Courier Aggregator and Delivery Verification
 * platform — NOT an escrow service. Escrow payment links are not used.
 */

const axios = require('axios');

const WA_TOKEN    = process.env.WHATSAPP_TOKEN || '';
const WA_PHONE_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '';
const WA_ENABLED  = !!(WA_TOKEN && WA_PHONE_ID);

// Configurable Meta Registered Template Names for Logistics & Shipping
const TEMPLATES = {
  AWB_DISPATCH: process.env.WA_TEMPLATE_AWB_DISPATCH || 'securekaro_dispatch_tracking',
  BOOKING:      process.env.WA_TEMPLATE_BOOKING      || 'securekaro_booking_confirm',
  DELIVERY_OTP: process.env.WA_TEMPLATE_DELIVERY_OTP || 'securekaro_delivery_otp',
  NDR:          process.env.WA_TEMPLATE_NDR          || 'securekaro_ndr_alert',
  REVERSE_AWB:  process.env.WA_TEMPLATE_REVERSE_AWB  || 'securekaro_reverse_courier',
  PHOTO_REVIEW: process.env.WA_TEMPLATE_PHOTO_REVIEW || 'securekaro_photo_review',
  PAYOUT:       process.env.WA_TEMPLATE_PAYOUT       || 'securekaro_payout_released',
  REFUND:       process.env.WA_TEMPLATE_REFUND       || 'securekaro_refund_alert',
  REPLACEMENT:  process.env.WA_TEMPLATE_REPLACEMENT  || 'securekaro_replacement_booked',
  DELIVERED:    process.env.WA_TEMPLATE_DELIVERED    || 'securekaro_order_delivered'
};

/**
 * Normalizes an Indian phone number to E.164 without '+' (e.g. 917044255626)
 */
const formatE164Phone = (phone) => {
  const digits = (phone || '').toString().replace(/\D/g, '').slice(-10);
  return digits.length === 10 ? `91${digits}` : (phone || '').toString().replace(/\D/g, '');
};

/**
 * Universal sender that invokes Meta WhatsApp Cloud API.
 * Uses registered Templates (type: 'template') as required by Meta for business-initiated notifications.
 * Falls back to direct text if a 24-hr customer service window is open.
 */
const sendWhatsAppMessage = async ({ phone, templateName, parameters = [], fallbackText = '', buttons = [] }) => {
  const e164Phone = formatE164Phone(phone);

  if (!e164Phone || e164Phone.length < 10) {
    console.warn('[WHATSAPP] Skipped: Invalid phone number:', phone);
    return { success: false, mode: 'invalid_phone', phone };
  }

  if (!WA_ENABLED) {
    console.log(`[WHATSAPP SIMULATED] to +${e164Phone} [Template: ${templateName || 'none'}]:\n${fallbackText}`);
    return {
      success: true,
      mode: 'simulated',
      phone: e164Phone,
      templateName,
      parameters,
      fallbackText
    };
  }

  // 1. Build Meta Template Components
  let templatePayload = null;
  if (templateName) {
    const components = [];

    // Body parameters
    if (parameters && parameters.length > 0) {
      components.push({
        type: 'body',
        parameters: parameters.map(val => ({
          type: 'text',
          text: String(val !== undefined && val !== null ? val : '')
        }))
      });
    }

    // Button parameters (e.g. dynamic URL or copy-code)
    if (buttons && buttons.length > 0) {
      buttons.forEach((btn, index) => {
        components.push({
          type: 'button',
          sub_type: btn.sub_type || 'url',
          index: String(index),
          parameters: [{ type: 'text', text: String(btn.text || '') }]
        });
      });
    }

    templatePayload = {
      messaging_product: 'whatsapp',
      to: e164Phone,
      type: 'template',
      template: {
        name: templateName,
        language: { code: 'en_US' },
        ...(components.length > 0 ? { components } : {})
      }
    };
  }

  // 2. Dispatch via Template First
  if (templatePayload) {
    try {
      console.log(`[WHATSAPP LIVE] Sending template '${templateName}' to +${e164Phone}`);
      const response = await axios.post(
        `https://graph.facebook.com/v21.0/${WA_PHONE_ID}/messages`,
        templatePayload,
        {
          headers: {
            Authorization: `Bearer ${WA_TOKEN}`,
            'Content-Type': 'application/json'
          },
          timeout: 10000
        }
      );

      const messageId = response.data?.messages?.[0]?.id;
      console.log(`[WHATSAPP SUCCESS] Template '${templateName}' dispatched: ${messageId}`);
      return { success: true, mode: 'live_template', templateName, phone: e164Phone, messageId };
    } catch (templateErr) {
      const metaError = templateErr.response?.data?.error;
      console.warn(`[WHATSAPP TEMPLATE NOTE] Template '${templateName}' was not accepted by Meta:`, metaError?.message || templateErr.message);

      // If template fails, try fallback text if recipient has an active 24h session
      if (fallbackText) {
        try {
          console.log(`[WHATSAPP FALLBACK] Attempting session text message to +${e164Phone}`);
          const textRes = await axios.post(
            `https://graph.facebook.com/v21.0/${WA_PHONE_ID}/messages`,
            {
              messaging_product: 'whatsapp',
              to: e164Phone,
              type: 'text',
              text: { body: fallbackText }
            },
            {
              headers: {
                Authorization: `Bearer ${WA_TOKEN}`,
                'Content-Type': 'application/json'
              },
              timeout: 10000
            }
          );
          return { success: true, mode: 'live_text_fallback', phone: e164Phone, messageId: textRes.data?.messages?.[0]?.id };
        } catch (textErr) {
          console.warn('[WHATSAPP TEXT FALLBACK ERROR]', textErr.response?.data?.error?.message || textErr.message);
        }
      }

      return {
        success: false,
        mode: 'failed',
        error: metaError?.message || templateErr.message,
        code: metaError?.code
      };
    }
  }

  // 3. Raw Text Dispatch
  try {
    const textRes = await axios.post(
      `https://graph.facebook.com/v21.0/${WA_PHONE_ID}/messages`,
      {
        messaging_product: 'whatsapp',
        to: e164Phone,
        type: 'text',
        text: { body: fallbackText }
      },
      {
        headers: {
          Authorization: `Bearer ${WA_TOKEN}`,
          'Content-Type': 'application/json'
        },
        timeout: 10000
      }
    );
    return { success: true, mode: 'live_text', phone: e164Phone, messageId: textRes.data?.messages?.[0]?.id };
  } catch (err) {
    console.warn('[WHATSAPP API ERROR]', err.response?.data?.error?.message || err.message);
    return { success: false, mode: 'failed', error: err.response?.data?.error?.message || err.message };
  }
};

/**
 * 1. Sends an automated AWB tracking & parcel dispatch notification via WhatsApp Template.
 * Template positional parameters:
 * {{1}} Receiver Name
 * {{2}} Shipment ID
 * {{3}} Carrier Name
 * {{4}} AWB Code
 * {{5}} Live Tracking URL
 */
const sendDispatchTrackingWhatsApp = async ({ phone, receiverName, shipmentId, carrierName, awbCode, trackUrl, description }) => {
  const name = receiverName || 'Customer';
  const carrier = carrierName || 'Courier Partner';
  const awb = awbCode || 'Assigned';
  const url = trackUrl || `https://securekaro.in/track?id=${shipmentId}`;

  const fallbackText =
    `🚚 *SecureKaro — Parcel Dispatched!*\n\n` +
    `Hello ${name}! 👋\n\n` +
    `Your order *${shipmentId}*${description ? ` (${description})` : ''} has been dispatched with courier partner *${carrier}*.\n\n` +
    `📦 *Carrier:* ${carrier}\n` +
    `🔢 *AWB / Tracking Code:* ${awb}\n\n` +
    `📍 *Live Real-Time Tracking:*\n${url}\n\n` +
    `_Track your parcel anytime on SecureKaro Logistics._`;

  return sendWhatsAppMessage({
    phone,
    templateName: TEMPLATES.AWB_DISPATCH,
    parameters: [name, shipmentId, carrier, awb, url],
    fallbackText
  });
};

/**
 * Sends an interactive reply-button message (up to 3 buttons, title <= 20 chars) via Meta Cloud API.
 * Note: Meta permits type: 'interactive' within a 24-hour customer service window.
 */
const sendInteractiveButtonsWhatsApp = async ({ phone, headerText = '', bodyText = '', footerText = '', buttons = [] }) => {
  const e164Phone = formatE164Phone(phone);

  if (!e164Phone || e164Phone.length < 10) {
    console.warn('[WHATSAPP INTERACTIVE] Skipped: Invalid phone number:', phone);
    return { success: false, mode: 'invalid_phone', phone };
  }

  const safeButtons = (Array.isArray(buttons) ? buttons : [])
    .slice(0, 3)
    .map((btn, idx) => ({
      type: 'reply',
      reply: {
        id: String(btn.id || `BTN_${idx + 1}`).slice(0, 256),
        title: String(btn.title || `Option ${idx + 1}`).slice(0, 20)
      }
    }));

  if (safeButtons.length === 0) {
    return { success: false, mode: 'no_buttons', phone: e164Phone };
  }

  if (!WA_ENABLED) {
    console.log(
      `[WHATSAPP INTERACTIVE SIMULATED] to +${e164Phone}:\n${bodyText}\nButtons: ${safeButtons.map(b => `[${b.reply.title} (${b.reply.id})]`).join(' | ')}`
    );
    return {
      success: true,
      mode: 'simulated_interactive',
      phone: e164Phone,
      bodyText,
      buttons: safeButtons
    };
  }

  const interactivePayload = {
    type: 'button',
    body: { text: String(bodyText).slice(0, 1024) },
    action: { buttons: safeButtons }
  };
  if (headerText) {
    interactivePayload.header = { type: 'text', text: String(headerText).slice(0, 60) };
  }
  if (footerText) {
    interactivePayload.footer = { text: String(footerText).slice(0, 60) };
  }

  try {
    console.log(`[WHATSAPP LIVE INTERACTIVE] Sending ${safeButtons.length}-button message to +${e164Phone}`);
    const response = await axios.post(
      `https://graph.facebook.com/v21.0/${WA_PHONE_ID}/messages`,
      {
        messaging_product: 'whatsapp',
        to: e164Phone,
        type: 'interactive',
        interactive: interactivePayload
      },
      {
        headers: {
          Authorization: `Bearer ${WA_TOKEN}`,
          'Content-Type': 'application/json'
        },
        timeout: 10000
      }
    );
    const messageId = response.data?.messages?.[0]?.id;
    console.log(`[WHATSAPP INTERACTIVE SUCCESS] dispatched: ${messageId}`);
    return { success: true, mode: 'live_interactive', phone: e164Phone, messageId };
  } catch (err) {
    const metaError = err.response?.data?.error;
    console.warn('[WHATSAPP INTERACTIVE FALLBACK] Not accepted by Meta (likely outside 24h window):', metaError?.message || err.message);
    return {
      success: false,
      mode: 'interactive_failed',
      error: metaError?.message || err.message,
      code: metaError?.code
    };
  }
};

/**
 * 2. Sends a shipment booked confirmation with parcel details, full delivery address,
 * and 3 interactive reply buttons:
 * - Confirm Address (ADDR_CONFIRM_<shipmentId>)
 * - Fix the Address (ADDR_FIX_<shipmentId>)
 * - Not Me / Cancel (ADDR_CANCEL_<shipmentId>)
 *
 * Falls back cleanly to the registered WhatsApp template + numbered reply instructions
 * if Meta rejects the interactive message outside a 24-hour customer service window.
 */
const sendBookingConfirmationWhatsApp = async ({
  phone,
  receiverName,
  shipmentId,
  carrierName,
  awbCode,
  eta,
  address,
  city,
  pincode,
  amount,
  description,
  paymentMode
}) => {
  const name = receiverName || 'Customer';
  const carrier = carrierName || 'Courier Partner';
  const awb = awbCode || 'Pending Pickup';
  const deliveryEta = eta || '3-5 Business Days';

  const addressParts = [address, city, pincode ? `PIN: ${pincode}` : '']
    .map(v => String(v || '').trim())
    .filter(Boolean);
  const fullAddress = addressParts.length > 0 ? addressParts.join(', ') : 'Address on file';

  const parcelLine = description ? `• *Item:* ${String(description).trim().slice(0, 80)}\n` : '';
  const modeLabel = String(paymentMode || '').toLowerCase() === 'cod' ? 'COD' : 'Prepaid';
  const amountNum = Number(amount);
  const amountLine = Number.isFinite(amountNum) && amountNum > 0
    ? `• *Value:* ₹${amountNum.toLocaleString('en-IN')} (${modeLabel})\n`
    : '';

  const bodyText =
    `Hello ${name}! 👋\n\n` +
    `A parcel has been booked for you on *SecureKaro*:\n\n` +
    `• *Order ID:* ${shipmentId}\n` +
    parcelLine +
    amountLine +
    `• *Courier:* ${carrier}\n` +
    `• *AWB:* ${awb}\n` +
    `• *ETA:* ${deliveryEta}\n\n` +
    `📍 *Delivery Address:*\n${fullAddress}\n\n` +
    `Please confirm if this order and address are correct:`;

  const actionButtons = [
    { id: `ADDR_CONFIRM_${shipmentId}`, title: 'Confirm Address' },
    { id: `ADDR_FIX_${shipmentId}`, title: 'Fix the Address' },
    { id: `ADDR_CANCEL_${shipmentId}`, title: 'Not Me / Cancel' }
  ];

  // Try 3-button interactive message first (works inside 24h window & in simulation mode)
  const interactiveRes = await sendInteractiveButtonsWhatsApp({
    phone,
    headerText: 'Confirm Your Parcel Address',
    bodyText,
    footerText: 'SecureKaro Logistics',
    buttons: actionButtons
  });

  if (interactiveRes.success) {
    return interactiveRes;
  }

  // Fallback for business-initiated messages outside the 24h customer service window
  const fallbackText =
    `✅ *SecureKaro — Confirm Your Parcel Address*\n\n` +
    `${bodyText}\n\n` +
    `Reply with:\n` +
    `1️⃣ *CONFIRM ADDRESS ${shipmentId}* — Address is correct\n` +
    `2️⃣ *FIX ADDRESS ${shipmentId}* — Update delivery address\n` +
    `3️⃣ *NOT ME ${shipmentId}* — I didn't order this, cancel\n\n` +
    `_Live tracking powered by SecureKaro Logistics._`;

  return sendWhatsAppMessage({
    phone,
    templateName: TEMPLATES.BOOKING,
    parameters: [name, shipmentId, carrier, awb, deliveryEta],
    fallbackText
  });
};

/**
 * 3. Sends a delivery confirmation sign-off OTP via WhatsApp Template.
 * Template positional parameters:
 * {{1}} Receiver Name
 * {{2}} Shipment ID
 * {{3}} 6-digit OTP Code
 */
const sendDeliveryOtpWhatsApp = async ({ phone, receiverName, shipmentId, otp, isReplacement }) => {
  const name = receiverName || 'Customer';
  const parcelType = isReplacement ? 'Replacement Parcel' : 'Parcel';

  const fallbackText =
    `🔐 *SecureKaro — Delivery Verification OTP*\n\n` +
    `Hello ${name}! 👋\n\n` +
    `Your OTP for confirming delivery of *${parcelType} #${shipmentId}* is:\n\n` +
    `*${otp}*\n\n` +
    `⏱️ Valid for *10 minutes*.\n` +
    `⚠️ Please share this OTP with the delivery executive only upon receiving your package.\n\n` +
    `_SecureKaro Delivery Verification Engine_`;

  return sendWhatsAppMessage({
    phone,
    templateName: TEMPLATES.DELIVERY_OTP,
    parameters: [name, `${parcelType} #${shipmentId}`, String(otp)],
    fallbackText
  });
};

/**
 * 4. Autonomous NDR (Non-Delivery Report) Resolution Alert via WhatsApp Template.
 * Template positional parameters:
 * {{1}} Receiver Name
 * {{2}} Shipment ID
 * {{3}} Carrier Name
 * {{4}} Courier NDR Reason
 * {{5}} 1-Click Resolution URL
 */
const sendNdrResolutionWhatsApp = async ({ phone, receiverName, shipmentId, carrierName, awbCode, ndrReason, resolutionUrl }) => {
  const name = receiverName || 'Customer';
  const carrier = carrierName || 'Courier Partner';
  const reason = ndrReason || 'Customer was unavailable / Door locked';
  const url = resolutionUrl || `https://securekaro.in/ndr?id=${shipmentId}`;

  const fallbackText =
    `⚠️ *Delivery Attempt Notice — SecureKaro Delivery Shield*\n\n` +
    `Hello ${name}! 👋\n\n` +
    `The courier executive from *${carrier}* attempted to deliver your order *${shipmentId}* (AWB: ${awbCode || 'Pending'}) today, but the delivery could not be completed.\n\n` +
    `📌 *Courier Reason:* "${reason}"\n\n` +
    `To prevent this parcel from being returned to the seller (RTO), please choose your preferred delivery preference in 1-click:\n\n` +
    `👉 *Tap to Reschedule or Update Address:*\n${url}\n\n` +
    `_Powered by SecureKaro Autonomous NDR Engine._`;

  return sendWhatsAppMessage({
    phone,
    templateName: TEMPLATES.NDR,
    parameters: [name, shipmentId, carrier, reason, url],
    fallbackText
  });
};

/**
 * 5. Sends reverse courier assignment notification via WhatsApp Template.
 * Template positional parameters:
 * {{1}} Shipment ID
 * {{2}} Carrier Name
 * {{3}} Return Tracking ID / AWB
 * {{4}} Pickup Slot / Window
 */
const sendReverseCourierAssignedWhatsApp = async ({ phone, shipmentId, carrierName, trackingId, pickupWindow }) => {
  const carrier = carrierName || 'Courier Partner';
  const awb = trackingId || 'Assigned';
  const slot = pickupWindow || 'Tomorrow (10:00 AM - 2:00 PM)';

  const fallbackText =
    `🔄 *SecureKaro: Return Pickup Scheduled!*\n\n` +
    `Your reverse courier has been booked for Shipment *#${shipmentId}* with *${carrier}*.\n\n` +
    `📦 *Carrier:* ${carrier}\n` +
    `🔢 *Tracking ID:* ${awb}\n` +
    `⏱️ *Scheduled Pickup Window:* ${slot}\n\n` +
    `Please keep the item packed and ready for the courier pickup executive.\n` +
    `_SecureKaro Reverse Logistics Service_`;

  return sendWhatsAppMessage({
    phone,
    templateName: TEMPLATES.REVERSE_AWB,
    parameters: [shipmentId, carrier, awb, slot],
    fallbackText
  });
};

/**
 * 6. Sends photo review notification via WhatsApp Template.
 */
const sendPhotoReviewChoiceWhatsApp = async ({ phone, shipmentId, receiverName, carrierSlug, awbCode }) => {
  const name = receiverName || 'Customer';
  const courier = carrierSlug ? carrierSlug.toUpperCase() : 'DELHIVERY';
  const awb = awbCode || 'Pending';

  const fallbackText =
    `Hi ${name}! 👋\n\n` +
    `📦 *SecureKaro: Shipment #${shipmentId}* has been booked.\n` +
    `🚚 *Carrier:* ${courier} | AWB: ${awb}\n\n` +
    `📸 *Package Inspection:* Parcel photo verification is recorded for this shipment before dispatch.\n` +
    `_Powered by SecureKaro Logistics._`;

  return sendWhatsAppMessage({
    phone,
    templateName: TEMPLATES.PHOTO_REVIEW,
    parameters: [name, shipmentId, courier, awb],
    fallbackText
  });
};

/**
 * 7. Sends seller payout released notification via WhatsApp Template.
 */
const sendPayoutReleasedWhatsApp = async ({ phone, senderName, shipmentId, amount, netPayout, method }) => {
  const name = senderName || 'Merchant';
  const orderAmount = `₹${Number(amount || 0).toLocaleString('en-IN')}`;
  const released = `₹${Number(netPayout || amount || 0).toLocaleString('en-IN')}`;
  const destination = method || 'Merchant Wallet Balance';

  const fallbackText =
    `💰 *SecureKaro — Payout Settled!*\n\n` +
    `Hello ${name}! 🎉\n\n` +
    `Order *#${shipmentId}* delivery has been confirmed and verified.\n\n` +
    `💵 *Order Value:* ${orderAmount}\n` +
    `✅ *Settled Amount:* ${released}\n` +
    `🏦 *Credited To:* ${destination}\n\n` +
    `_Thank you for shipping with SecureKaro Logistics!_`;

  return sendWhatsAppMessage({
    phone,
    templateName: TEMPLATES.PAYOUT,
    parameters: [name, shipmentId, orderAmount, released, destination],
    fallbackText
  });
};

/**
 * 8. Sends a refund or partial refund notification via WhatsApp Template.
 * Template positional parameters:
 * {{1}} Receiver Name
 * {{2}} Refund Amount (e.g. ₹500)
 * {{3}} Shipment ID
 * {{4}} Refund Type ('Partial Refund' or 'Full Refund')
 */
const sendRefundWhatsApp = async ({ phone, receiverName, shipmentId, amount, isPartial = false, reason = '' }) => {
  const name = receiverName || 'Customer';
  const refundType = isPartial ? 'Partial Refund' : 'Full Refund';
  const formattedAmount = `₹${Number(amount || 0).toLocaleString('en-IN')}`;

  const fallbackText =
    `💳 *SecureKaro — ${refundType} Credited!*\n\n` +
    `Hello ${name}! 🎉\n\n` +
    `Your *${refundType}* of *${formattedAmount}* for Order *#${shipmentId}* has been successfully processed and credited to your account.\n\n` +
    (reason ? `📌 *Details:* ${reason}\n\n` : '') +
    `_Thank you for choosing SecureKaro Delivery Shield._`;

  return sendWhatsAppMessage({
    phone,
    templateName: TEMPLATES.REFUND,
    parameters: [name, formattedAmount, shipmentId, refundType],
    fallbackText
  });
};

/**
 * 9. Sends replacement order booked / dispatched notification via WhatsApp Template.
 * Template positional parameters:
 * {{1}} Receiver Name
 * {{2}} Shipment ID
 * {{3}} Carrier Name
 * {{4}} Replacement Tracking ID / AWB Code
 */
const sendReplacementBookedWhatsApp = async ({ phone, receiverName, shipmentId, carrierName, awbCode, trackUrl }) => {
  const name = receiverName || 'Customer';
  const carrier = carrierName || 'Courier Partner';
  const awb = awbCode || 'Assigned';
  const trackingLink = trackUrl || `https://securekaro.in/tracking?id=${shipmentId}`;

  const fallbackText =
    `🔄 *SecureKaro — Replacement Order Dispatched!*\n\n` +
    `Hello ${name}! 👋\n\n` +
    `Your fresh replacement parcel for Order *#${shipmentId}* has been dispatched.\n\n` +
    `🚚 *Courier Partner:* ${carrier}\n` +
    `📦 *Tracking AWB:* ${awb}\n\n` +
    `👉 *Track Your Replacement:* ${trackingLink}\n\n` +
    `_Powered by SecureKaro Fast-Track Replacement Guarantee._`;

  return sendWhatsAppMessage({
    phone,
    templateName: TEMPLATES.REPLACEMENT,
    parameters: [name, shipmentId, carrier, awb],
    fallbackText
  });
};

/**
 * 10. Sends parcel delivered notification via WhatsApp Template.
 * Template positional parameters:
 * {{1}} Receiver Name
 * {{2}} Shipment ID
 * {{3}} Return Window Info (e.g. '24-hour return window active' or 'Final Sale')
 */
const sendDeliveredWhatsApp = async ({ phone, receiverName, shipmentId, returnAllowed = true, returnWindowHours = 24 }) => {
  const name = receiverName || 'Customer';
  const returnInfo = returnAllowed 
    ? `Your ${returnWindowHours}-hour return & protection window is now active.`
    : `Delivery verified. No return policy on this parcel.`;

  const fallbackText =
    `📦 *SecureKaro — Parcel Delivered Successfully!*\n\n` +
    `Hello ${name}! 👋\n\n` +
    `Your shipment *#${shipmentId}* has been confirmed as delivered.\n\n` +
    `🛡️ *Status:* ${returnInfo}\n\n` +
    `If you have any issues with your parcel, visit your SecureKaro dashboard or contact support.\n\n` +
    `_Thank you for choosing SecureKaro Logistics._`;

  return sendWhatsAppMessage({
    phone,
    templateName: TEMPLATES.DELIVERED,
    parameters: [name, shipmentId, returnInfo],
    fallbackText
  });
};

module.exports = {
  sendWhatsAppMessage,
  sendInteractiveButtonsWhatsApp,
  sendBookingConfirmationWhatsApp,
  sendDispatchTrackingWhatsApp,
  sendReverseCourierAssignedWhatsApp,
  sendPhotoReviewChoiceWhatsApp,
  sendDeliveryOtpWhatsApp,
  sendPayoutReleasedWhatsApp,
  sendNdrResolutionWhatsApp,
  sendRefundWhatsApp,
  sendReplacementBookedWhatsApp,
  sendDeliveredWhatsApp
};
