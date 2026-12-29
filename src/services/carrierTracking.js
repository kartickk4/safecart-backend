const axios = require('axios');

/**
 * Universal Multi-Carrier Logistics Tracking Service
 * Supports:
 *  - Delhivery Direct Express B2C API
 *  - Shiprocket Multi-Carrier Tracking API
 *  - TrackCourier.io Universal Tracking API (DTDC, Blue Dart, India Post, Shadowfax, Xpressbees, etc.)
 *  - Automated Fallback / Simulation for seamless testing
 */

const DELHIVERY_API_KEY = process.env.DELHIVERY_API_KEY || '';
const DELHIVERY_ENV = process.env.DELHIVERY_ENV || 'PROD';
const DELHIVERY_BASE_URL = DELHIVERY_ENV === 'PROD' 
  ? 'https://track.delhivery.com' 
  : 'https://staging-express.delhivery.com';

/**
 * Fetch tracking details from Delhivery official API
 */
const fetchDelhiveryTracking = async (awbCode) => {
  try {
    const url = `${DELHIVERY_BASE_URL}/api/v1/packages/json/`;
    const response = await axios.get(url, {
      params: {
        waybill: awbCode,
        token: DELHIVERY_API_KEY
      },
      headers: {
        'Accept': 'application/json',
        'Authorization': `Token ${DELHIVERY_API_KEY}`
      },
      timeout: 9000
    });

    const data = response.data;
    const shipmentData = data?.ShipmentData?.[0]?.Shipment;
    if (!shipmentData) {
      return null;
    }

    const scans = shipmentData.Scans || [];
    const activities = scans.map(scan => {
      const detail = scan.ScanDetail || {};
      let checkpointDate = new Date();
      if (detail.ScanDateTime) {
        try {
          checkpointDate = new Date(detail.ScanDateTime);
          if (isNaN(checkpointDate.getTime())) checkpointDate = new Date();
        } catch {
          checkpointDate = new Date();
        }
      }

      return {
        activity: detail.Instructions || detail.Comment || detail.Scan || 'Package in transit',
        location: detail.ScannedLocation || 'Logistics Hub',
        date: checkpointDate.toISOString(),
        status: detail.Scan || scan.StatusType || 'In Transit'
      };
    });

    const currentStatus = shipmentData.Status?.Status || 'In Transit';
    return {
      awb: awbCode,
      courier: 'delhivery',
      courierName: 'Delhivery Express',
      status: currentStatus,
      shipmentState: currentStatus.toLowerCase(),
      origin: shipmentData.Origin || '',
      destination: shipmentData.Destination || '',
      activities: activities.length > 0 ? activities : [
        {
          activity: `Current Status: ${currentStatus}`,
          location: shipmentData.Destination || 'Regional Facility',
          date: new Date().toISOString(),
          status: currentStatus
        }
      ]
    };
  } catch (error) {
    console.warn(`[DELHIVERY TRACKING] Error for AWB ${awbCode}:`, error.response?.data || error.message);
    return null;
  }
};

/**
 * Fetch tracking details from Shiprocket API
 */
let srAuthToken = null;
let srTokenExpiry = 0;

const getShiprocketToken = async () => {
  if (srAuthToken && Date.now() < srTokenExpiry) {
    return srAuthToken;
  }

  const email = process.env.SHIPROCKET_EMAIL;
  const password = process.env.SHIPROCKET_PASSWORD;
  const staticToken = process.env.SHIPROCKET_TOKEN;

  if (staticToken) {
    srAuthToken = staticToken;
    srTokenExpiry = Date.now() + 24 * 3600 * 1000;
    return srAuthToken;
  }

  if (!email || !password) return null;

  try {
    const res = await axios.post('https://apiv2.shiprocket.in/v1/external/auth/login', {
      email,
      password
    }, { timeout: 8000 });

    if (res.data?.token) {
      srAuthToken = res.data.token;
      srTokenExpiry = Date.now() + 5 * 24 * 3600 * 1000;
      return srAuthToken;
    }
  } catch (e) {
    console.warn('[SHIPROCKET AUTH] Login error:', e.message);
  }
  return null;
};

const fetchShiprocketTracking = async (awbCode) => {
  try {
    if (!awbCode || !/^[A-Za-z0-9_-]{4,40}$/.test(String(awbCode).trim())) {
      return null;
    }
    const cleanAwb = String(awbCode).trim();
    const token = await getShiprocketToken();
    if (!token) return null;

    const res = await axios.get(
      `https://apiv2.shiprocket.in/v1/external/courier/track/awb/${encodeURIComponent(cleanAwb)}`,
      {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 9000
      }
    );

    const srData = res.data?.tracking_data;
    if (!srData) return null;

    const rawActivities = srData.shipment_track_activities || [];
    const activities = rawActivities.map(act => ({
      activity: act.activity || act.status || 'Status update',
      location: act.location || 'Sorting Facility',
      date: act.date ? new Date(act.date).toISOString() : new Date().toISOString(),
      status: act.status || srData.current_status || 'In Transit'
    }));

    return {
      awb: awbCode,
      courier: 'shiprocket',
      courierName: srData.courier_name || 'Shiprocket Partner',
      status: srData.current_status || 'In Transit',
      shipmentState: (srData.current_status || 'in_transit').toLowerCase(),
      activities
    };
  } catch (error) {
    console.warn(`[SHIPROCKET TRACKING] Error for AWB ${awbCode}:`, error.response?.data || error.message);
    return null;
  }
};

// Suppress repeated polling & red-log spam for invalid/expired Shadowfax AWBs (24h TTL)
const INVALID_AWB_TTL_MS = 24 * 60 * 60 * 1000;
const invalidShadowfaxAwbs = new Map();

const isKnownInvalidShadowfaxAwb = (awbCode) => {
  const expiresAt = invalidShadowfaxAwbs.get(awbCode);
  if (!expiresAt) return false;
  if (Date.now() > expiresAt) {
    invalidShadowfaxAwbs.delete(awbCode);
    return false;
  }
  return true;
};

/**
 * Fetch live tracking details from Shadowfax Dale API
 */
const fetchShadowfaxTracking = async (awbCode) => {
  const token = process.env.SHADOWFAX_API_KEY || '';
  const baseUrl = process.env.SHADOWFAX_BASE_URL || 'https://dale.shadowfax.in';
  if (!token || !awbCode) return null;

  const cleanAwb = String(awbCode).trim();
  if (isKnownInvalidShadowfaxAwb(cleanAwb)) return null;

  try {
    const res = await axios.get(`${baseUrl}/api/v3/clients/orders/${encodeURIComponent(cleanAwb)}/track/`, {
      headers: {
        'Authorization': `Token ${token}`,
        'Content-Type': 'application/json'
      },
      timeout: 8000
    });

    const od = res.data?.order_details;
    if (!od) return null;

    const rawStatus = String(od.status || od.status_display || '').toLowerCase();
    let mappedStatus = 'Pending Pickup';
    if (rawStatus.includes('delivered')) {
      mappedStatus = 'Delivered';
    } else if (rawStatus.includes('out_for_delivery') || rawStatus.includes('out for delivery') || rawStatus === 'ofd') {
      mappedStatus = 'Out for Delivery';
    } else if (rawStatus.includes('cancel')) {
      mappedStatus = 'Cancelled';
    } else if (rawStatus.includes('rto') || rawStatus.includes('rts') || rawStatus.includes('return')) {
      mappedStatus = 'RTO';
    } else if (rawStatus.includes('picked') || rawStatus.includes('transit') || rawStatus.includes('dispatch') || rawStatus.includes('hub')) {
      mappedStatus = 'In Transit';
    }

    const activities = (res.data?.tracking_details || []).map(t => ({
      activity: t.remarks || t.status || 'Status updated',
      location: t.location || 'Shadowfax Hub',
      date: t.created || new Date().toISOString(),
      status: t.status || od.status_display || mappedStatus
    }));

    return {
      awb: cleanAwb,
      courier: 'shadowfax_direct',
      courierName: 'Shadowfax Direct',
      status: mappedStatus,
      shipmentState: rawStatus || 'new',
      activities
    };
  } catch (err) {
    const msg = String(err.response?.data?.message || '');
    if (/invalid awb/i.test(msg)) {
      if (invalidShadowfaxAwbs.size >= 1000) {
        invalidShadowfaxAwbs.clear();
      }
      invalidShadowfaxAwbs.set(cleanAwb, Date.now() + INVALID_AWB_TTL_MS);
      console.log(`[SHADOWFAX TRACKING] Skipping invalid/expired AWB ${cleanAwb} for 24h.`);
      return null;
    }
    const detail = err.response?.data ? JSON.stringify(err.response.data) : err.message;
    console.warn(`[SHADOWFAX TRACKING] Error for AWB ${cleanAwb}:`, detail);
    return null;
  }
};

/**
 * Fetch tracking details from TrackCourier.io API (Universal 1,200+ couriers)
 */
const fetchTrackCourierTracking = async (carrierSlug, awbCode) => {
  const apiKey = process.env.CARRIER_TRACKING_API_KEY;
  if (!apiKey) return null;

  try {
    const response = await axios.get('https://api.trackcourier.io/v1/track', {
      params: {
        courier: carrierSlug,
        tracking_number: awbCode
      },
      headers: {
        'X-API-Key': apiKey
      },
      timeout: 9000
    });

    const data = response.data;
    if (data && data.success && data.data) {
      const trackingData = data.data;
      const checkpoints = trackingData.Checkpoints || [];
      
      const mappedActivities = checkpoints.map(cp => {
        let checkpointDate = new Date();
        if (cp.Date) {
          try {
            checkpointDate = new Date(cp.Date + (cp.Time ? ' ' + cp.Time : ''));
            if (isNaN(checkpointDate.getTime())) {
              checkpointDate = new Date();
            }
          } catch {
            checkpointDate = new Date();
          }
        }
        return {
          activity: cp.Activity || 'Status updated',
          location: cp.Location || 'Hub',
          date: checkpointDate.toISOString(),
          status: cp.CheckpointState || cp.MostRecentStatus || 'In Transit'
        };
      });

      return {
        awb: awbCode,
        courier: carrierSlug,
        status: trackingData.MostRecentStatus || "In Transit",
        shipmentState: (trackingData.ShipmentState || "in_transit").toLowerCase(),
        activities: mappedActivities
      };
    }
  } catch (error) {
    console.warn('[TrackCourier API Error]:', error.response ? error.response.data : error.message);
  }
  return null;
};

/**
 * Universal Multi-Carrier Router
 * Intelligently routes tracking requests to the optimal provider (live APIs only; no mock fallback)
 */
const getTrackingDetails = async (carrierSlug, awbCode) => {
  if (!awbCode || awbCode === 'N/A') return null;

  const slug = (carrierSlug || '').toLowerCase().trim();
  const cleanAwb = String(awbCode).trim();

  // Never query live carrier APIs for legacy synthetic/mock AWBs
  if (/^(MOCK|TC-|SIM)/i.test(cleanAwb)) {
    return null;
  }

  // 1. Try Delhivery Direct if carrier is Delhivery or AWB matches Delhivery (typically 12-14 numeric digits)
  if (slug === 'delhivery' || slug === 'delhivery_direct' || /^\d{12,14}$/.test(cleanAwb)) {
    const delhiveryResult = await fetchDelhiveryTracking(cleanAwb);
    if (delhiveryResult) return delhiveryResult;
  }

  // 1b. Try Shadowfax Direct if carrier is Shadowfax (not Shiprocket SRSP...) or AWB matches Shadowfax (SF/SFX...)
  if ((slug.includes('shadowfax') && !/^SRSP/i.test(cleanAwb)) || /^SF[X]?\d+/i.test(cleanAwb)) {
    const shadowfaxResult = await fetchShadowfaxTracking(cleanAwb);
    if (shadowfaxResult) return shadowfaxResult;
  }

  // 2. Try Shiprocket API
  if (slug === 'shiprocket' || /^SRSP/i.test(cleanAwb) || process.env.SHIPROCKET_EMAIL || process.env.SHIPROCKET_TOKEN) {
    const shiprocketResult = await fetchShiprocketTracking(cleanAwb);
    if (shiprocketResult) return shiprocketResult;
  }

  // 3. Try Universal TrackCourier API (for DTDC, Blue Dart, India Post, etc.)
  if (process.env.CARRIER_TRACKING_API_KEY) {
    const trackCourierResult = await fetchTrackCourierTracking(slug, cleanAwb);
    if (trackCourierResult) return trackCourierResult;
  }

  return null;
};

/**
 * Books a shipment (Simulated carrier dispatch)
 */
const bookShipment = async (shipment, senderUser, overrideCarrierSlug) => {
  const chosenCarrier = (overrideCarrierSlug || shipment.carrierSlug || process.env.DEFAULT_CARRIER || 'delhivery').toLowerCase();

  // Never overwrite a real courier AWB with a simulated TC-* fallback
  const hasRealAwb = Boolean(shipment.awbCode && !String(shipment.awbCode).startsWith('TC-'));
  if (hasRealAwb || (!overrideCarrierSlug && shipment.carrierSlug && shipment.awbCode)) {
    return {
      carrierSlug: (shipment.carrierSlug || chosenCarrier).toLowerCase(),
      awbCode: shipment.awbCode,
      shippingLabelUrl: shipment.shippingLabelUrl || 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf'
    };
  }

  const carrierSlug = chosenCarrier;
  const randomSuffix = Math.floor(1000000000 + Math.random() * 9000000000);
  const awbCode = `TC-${carrierSlug}-${randomSuffix}`;
  const shippingLabelUrl = 'https://www.w3.org/WAI/ER/tests/xhtml/testfiles/resources/pdf/dummy.pdf';

  console.log(`[CARRIER TRACKING] Carrier Booked for shipment ${shipment.shipmentId}: ${carrierSlug.toUpperCase()}, AWB: ${awbCode}`);

  return {
    carrierSlug,
    awbCode,
    shippingLabelUrl
  };
};

module.exports = {
  bookShipment,
  getTrackingDetails,
  fetchDelhiveryTracking,
  fetchShiprocketTracking,
  fetchTrackCourierTracking
};
