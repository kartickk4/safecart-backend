/**
 * Shadowfax Direct Logistics Service
 * ===================================
 * Direct integration with Shadowfax Enterprise Production API (dale.shadowfax.in).
 * Handles live pincode serviceability, real-time rate calculation,
 * order creation, and seller doorstep pickup dispatch.
 */

const axios = require('axios');

const SHADOWFAX_API_KEY = process.env.SHADOWFAX_API_KEY || '';
const BASE_URL = process.env.SHADOWFAX_BASE_URL || 'https://dale.shadowfax.in';

// Shadowfax 360 Wallet User Official Flat Rate Card per 500g slab (INR)
const SHADOWFAX_FLAT_RATES = {
  'A': 39.00,   // Intracity (e.g. 700049 -> 700111)
  'B': 49.00,   // Within Zone / Regional
  'C_D': 59.00, // Metro & Rest of India
  'E': 69.00    // Special Zone (NE, J&K, Kerala, Islands)
};

// Map first 2 digits of Indian pincodes to States / Postal Circles
const STATE_PIN_PREFIXES = {
  // Northern Region
  'DL': ['11'],
  'HR': ['12', '13'],
  'PB_CH': ['14', '15', '16'],
  'HP': ['17'],
  'JK_LA': ['18', '19'],
  'UP_UT': ['20', '21', '22', '23', '24', '25', '26', '27', '28'],
  'RJ': ['30', '31', '32', '33', '34'],
  // Western Region
  'GJ': ['36', '37', '38', '39'],
  'MH_GA': ['40', '41', '42', '43', '44'],
  // Central Region
  'MP': ['45', '46', '47', '48'],
  'CG': ['49'],
  // Southern Region
  'TS': ['50'],
  'AP': ['51', '52', '53'],
  'KA': ['56', '57', '58', '59'],
  'TN_PY': ['60', '61', '62', '63', '64'],
  'KL': ['67', '68', '69'],
  // Eastern Region (West Bengal includes 70, 71, 72, 73, 74)
  'WB_SK': ['70', '71', '72', '73', '74'],
  'OD': ['75', '76', '77'],
  'AS': ['78'],
  'NE': ['79'],
  'BR': ['80', '81', '82', '84', '85'],
  'JH': ['83']
};

const STATE_NAMES = {
  DL: 'Delhi', HR: 'Haryana', PB_CH: 'Punjab', HP: 'Himachal Pradesh', JK_LA: 'Jammu and Kashmir',
  UP_UT: 'Uttar Pradesh', RJ: 'Rajasthan', GJ: 'Gujarat', MH_GA: 'Maharashtra', MP: 'Madhya Pradesh',
  CG: 'Chhattisgarh', TS: 'Telangana', AP: 'Andhra Pradesh', KA: 'Karnataka', TN_PY: 'Tamil Nadu',
  KL: 'Kerala', WB_SK: 'West Bengal', OD: 'Odisha', AS: 'Assam', NE: 'Meghalaya', BR: 'Bihar', JH: 'Jharkhand'
};

function getStateCodeFromPin(pin) {
  const p2 = String(pin || '').trim().slice(0, 2);
  for (const [state, prefixes] of Object.entries(STATE_PIN_PREFIXES)) {
    if (prefixes.includes(p2)) return state;
  }
  return p2;
}

function getStateNameFromPin(pin) {
  const code = getStateCodeFromPin(pin);
  return STATE_NAMES[code] || 'West Bengal';
}

// Pincode zone classification helper for Shadowfax 360
function getShadowfaxZone(fromPin, toPin) {
  const cleanFrom = String(fromPin || '').trim().slice(0, 6);
  const cleanTo = String(toPin || '').trim().slice(0, 6);
  const fromCityPrefix = cleanFrom.slice(0, 3);
  const toCityPrefix = cleanTo.slice(0, 3);

  // Special Zones (North East: 78, 79; J&K/Ladakh: 19; Kerala: 67, 68, 69; Andaman: 744)
  const SPECIAL_PREFIXES = ['78', '79', '19', '67', '68', '69', '744'];
  if (SPECIAL_PREFIXES.some(p => cleanTo.startsWith(p) || cleanFrom.startsWith(p))) {
    return 'E';
  }
  // Zone A: Intracity (Same 3-digit city cluster; Kolkata 700110+ suburban towns like 700124 are Zone B in Shadowfax)
  if (fromCityPrefix === toCityPrefix) {
    if (fromCityPrefix === '700') {
      const fromNum = parseInt(cleanFrom, 10);
      const toNum = parseInt(cleanTo, 10);
      const isCoreFrom = fromNum >= 700001 && fromNum <= 700109;
      const isCoreTo = toNum >= 700001 && toNum <= 700109;
      if (isCoreFrom && isCoreTo) return 'A';
      return 'B';
    }
    return 'A';
  }
  // Zone B: Within Zone / Same State
  const fromState = getStateCodeFromPin(cleanFrom);
  const toState = getStateCodeFromPin(cleanTo);
  if (fromState && toState && fromState === toState) {
    return 'B';
  }
  // Zone C/D: Metro & Rest of India
  return 'C_D';
}

/**
 * Checks live pincode serviceability on Shadowfax Dale network
 * @param {string} pincode - 6-digit postal code
 * @param {string} [service='seller_pickup'] - Service type ('seller_pickup' or 'customer_delivery')
 * @returns {Promise<{ serviceable: boolean, services?: Array, error?: string }>}
 */
const checkShadowfaxServiceability = async (pincode, service = 'seller_pickup') => {
  const cleanPin = String(pincode || '').replace(/\D/g, '').slice(0, 6);
  if (cleanPin.length !== 6) {
    return { serviceable: false, error: 'Invalid pincode format' };
  }

  try {
    const res = await axios.get(`${BASE_URL}/api/v1/clients/serviceability/?service=${service}&pincodes=${cleanPin}`, {
      headers: {
        'Authorization': `Token ${SHADOWFAX_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 10000
    });

    const items = Array.isArray(res.data) ? res.data : [];
    const match = items.find(i => String(i.code) === cleanPin);

    if (match && Array.isArray(match.services) && match.services.length > 0) {
      return {
        serviceable: true,
        pincode: cleanPin,
        services: match.services
      };
    }

    return { serviceable: false, error: 'Pincode not currently serviceable by Shadowfax' };
  } catch (err) {
    console.warn(`[Shadowfax Serviceability Notice for ${cleanPin}]:`, err.response?.data?.message || err.message);
    return { serviceable: true, fallback: true, pincode: cleanPin };
  }
};

/**
 * Fetch live rate quote directly from Shadowfax Direct API
 * Applies SecureKaro ₹5 seller rate offset.
 *
 * @param {Object} params
 * @param {string} params.fromPincode - Origin pickup pincode
 * @param {string} params.toPincode - Destination delivery pincode
 * @param {number} [params.weightKg=0.5] - Weight in kg
 * @param {Object|null} [params.dimensions=null] - { length, width, height } in cm
 * @param {boolean} [params.isCod=false] - Whether Cash on Delivery
 * @param {number} [params.declaredValue=0] - Declared item value
 * @param {boolean} [params.isSecureShipment=true] - Whether SecureKaro insurance active
 * @returns {Promise<Object|null>} Normalized carrier quote or null
 */
const fetchDirectShadowfaxRate = async ({
  fromPincode,
  toPincode,
  weightKg = 0.5,
  dimensions = null,
  isCod = false,
  declaredValue: _declaredValue = 0,
  isSecureShipment = true
}) => {
  if (!SHADOWFAX_API_KEY) {
    console.warn('[Shadowfax Direct] Missing SHADOWFAX_API_KEY in environment');
    return null;
  }

  const cleanFrom = String(fromPincode || '').replace(/\D/g, '').slice(0, 6);
  const cleanTo = String(toPincode || '').replace(/\D/g, '').slice(0, 6);

  if (cleanFrom.length !== 6 || cleanTo.length !== 6) return null;

  // Calculate volumetric weight: (L * W * H) / 5000 in kg
  let effectiveKg = Math.max(0.1, parseFloat(weightKg) || 0.5);
  if (dimensions && dimensions.length && dimensions.width && dimensions.height) {
    const l = parseFloat(dimensions.length) || 0;
    const w = parseFloat(dimensions.width) || 0;
    const h = parseFloat(dimensions.height) || 0;
    if (l > 0 && w > 0 && h > 0) {
      const volumetricKg = (l * w * h) / 5000;
      effectiveKg = Math.max(effectiveKg, volumetricKg);
    }
  }

  // Shadowfax 360 Wallet User Pricing covers 0-2 kg flat per base slab
  const weightSlabs = Math.max(1, Math.ceil(effectiveKg / 2));
  const zone = getShadowfaxZone(cleanFrom, cleanTo);
  const baseRate = SHADOWFAX_FLAT_RATES[zone] || 59.00;
  const rawFreight = parseFloat((baseRate * weightSlabs).toFixed(2));
  
  // Shadowfax 360 Wallet User Pricing: ZERO COD handling charges!
  const codCharge = 0;

  // 18% GST on freight (exact amount charged to Shadowfax wallet)
  const gstAmount = parseFloat((rawFreight * 0.18).toFixed(2));
  const totalBase = parseFloat((rawFreight + gstAmount).toFixed(2));

  // Apply SecureKaro ₹5 discount on the actual GST-inclusive Shadowfax charge
  const discountedFreight = Math.max(10, parseFloat((totalBase - 5.00).toFixed(2)));
  // All-inclusive final rate equals discounted total + COD fee (Zero COD on Shadowfax Direct)
  const finalPrice = parseFloat((discountedFreight + codCharge).toFixed(2));
  const weightSlabText = `${effectiveKg} K.G`;

  const zoneLabel = zone === 'A' ? 'Zone A (Intracity)' :
                    zone === 'B' ? 'Zone B (Within Zone)' :
                    zone === 'E' ? 'Zone E (Special Zone)' : 'Zone C/D (Metro & ROI)';

  return {
    slug: 'shadowfax_direct',
    baseSlug: 'shadowfax',
    courierCompanyId: 'shadowfax_direct_enterprise',
    aggregator: 'shadowfax_direct',
    aggregatorName: 'Shadowfax Direct',
    courierPartner: `Shadowfax Direct (${weightSlabText})`,
    name: 'Shadowfax Direct',
    rawName: 'Shadowfax Direct 360 Express',
    minWeightKg: effectiveKg,
    minWeightGrams: Math.round(effectiveKg * 1000),
    weightSlab: weightSlabText,
    price: finalPrice,
    exactRate: finalPrice,
    originalRate: totalBase,
    originalFreight: rawFreight,
    discountOffset: 5.00,
    freightCharge: discountedFreight,
    codCharge: 0,
    gstAmount,
    whatsappCharge: 0,
    secureShipmentCharge: 0,
    isSecureShipment,
    isCod,
    eta: zone === 'A' ? '1-2 Days (Express Intracity)' : '2-3 Days',
    rating: 4.7,
    mode: 'Surface Express',
    apiSource: 'Shadowfax 360 Wallet Pricing',
    zone: zoneLabel,
    serviceType: isCod ? 'Shadowfax Direct COD (Free COD)' : 'Shadowfax Direct Express',
    isDirectShadowfax: true
  };
};

/**
 * Manifests parcel directly on Shadowfax Dale network.
 * Accurately routes doorstep pickup to the seller's address.
 *
 * @param {Object} shipment - Mongoose Shipment document
 * @param {Object} senderUser - Mongoose User document for the seller
 * @returns {Promise<Object>} Booking confirmation with AWB and status
 */
const createShadowfaxDirectOrder = async (shipment, senderUser) => {
  if (!SHADOWFAX_API_KEY) {
    throw new Error('SHADOWFAX_API_KEY is not configured');
  }

  // 1. Seller Doorstep Pickup Details
  const pickupPincode = String(shipment.senderPincode || senderUser?.pickupAddress?.pincode || senderUser?.pincode || '700049').replace(/\D/g, '').slice(0, 6);
  const pickupAddress = (shipment.senderAddress || senderUser?.pickupAddress?.street || senderUser?.address || 'Seller Doorstep').trim();
  const pickupName = (shipment.senderName || senderUser?.businessName || senderUser?.fullName || 'SecureKaro Seller').trim();
  const pickupPhone = String(shipment.senderPhone || senderUser?.phone || '9999999999').replace(/\D/g, '').slice(-10);
  const pickupCity = (shipment.senderCity || senderUser?.pickupAddress?.city || senderUser?.city || 'Kolkata').trim();

  // 2. Buyer Delivery Details
  const deliveryPincode = String(shipment.receiverPincode || '110001').replace(/\D/g, '').slice(0, 6);
  const deliveryAddress = (shipment.receiverAddress || 'Buyer Address').trim();
  const deliveryName = (shipment.receiverName || 'Buyer').trim();
  const deliveryPhone = String(shipment.receiverPhone || '9876543210').replace(/\D/g, '').slice(-10);
  const deliveryCity = (shipment.receiverCity || shipment.city || 'Kolkata').trim();

  const isReverseOrder = Boolean(
    shipment.isReverse ||
    shipment.shipmentType === 'reverse' ||
    String(shipment.carrierSlug || '').toLowerCase().includes('_rev_')
  );
  const isCod = !isReverseOrder && Boolean(shipment.paymentMode === 'cod' || shipment.paymentMethod === 'cod' || shipment.isCod || shipment.isPrepaid === false);
  const totalAmount = parseFloat(shipment.amount || shipment.codAmount || shipment.escrowAmount || shipment.totalAmount || 1000);
  const cleanOrderId = shipment.shipmentId || `SFX_${Date.now()}`;

  const pickupState = (senderUser?.pickupAddress?.state || senderUser?.state || getStateNameFromPin(pickupPincode)).trim();
  const deliveryState = (shipment.receiverState || getStateNameFromPin(deliveryPincode)).trim();
  const weightGrams = Math.max(100, Math.round((parseFloat(shipment.parcelWeight) || 0.5) * 1000));
  const l = parseFloat(shipment.parcelLength) || 15;
  const w = parseFloat(shipment.parcelWidth) || 10;
  const h = parseFloat(shipment.parcelHeight) || 5;
  const volGrams = Math.max(weightGrams, Math.round(((l * w * h) / 5000) * 1000));

  // Product name: use item name or description from shipment if available, else fallback
  const productName = (shipment.itemName || shipment.productName || shipment.description || shipment.orderDetails?.itemName || 'Shipment Item').trim();
  const sellerCompanyName = (senderUser?.businessName || senderUser?.fullName || pickupName).trim();

  const sellerLocation = {
    name: pickupName,
    contact: pickupPhone,
    address_line_1: pickupAddress,
    city: pickupCity,
    state: pickupState,
    pincode: parseInt(pickupPincode, 10)
  };
  const receiverLocation = {
    name: deliveryName,
    contact: deliveryPhone,
    address_line_1: deliveryAddress,
    city: deliveryCity,
    state: deliveryState,
    pincode: parseInt(deliveryPincode, 10)
  };

  // On reverse pickups (RVP), Shadowfax collects from the RECIPIENT (address_attributes / customer_details)
  // and returns the parcel to the SELLER warehouse.
  const payload = isReverseOrder
    ? {
        client_order_id: cleanOrderId,
        total_amount: totalAmount,
        product_details: [
          {
            sku_name: productName,
            quantity: 1,
            price: totalAmount
          }
        ],
        address_attributes: {
          name: deliveryName,
          phone_number: deliveryPhone,
          address_line_1: deliveryAddress,
          city: deliveryCity,
          state: deliveryState,
          pincode: deliveryPincode
        },
        return_details: {
          name: pickupName,
          contact: pickupPhone,
          address_line_1: pickupAddress,
          city: pickupCity,
          state: pickupState,
          pincode: parseInt(pickupPincode, 10)
        },
        order_details: {
          client_order_id: cleanOrderId,
          customer_order_id: cleanOrderId,
          actual_weight: weightGrams,
          volumetric_weight: volGrams,
          product_value: totalAmount,
          payment_mode: 'Prepaid',
          cod_amount: '0',
          total_amount: totalAmount,
          order_service: 'Reverse'
        },
        customer_details: receiverLocation,
        pickup_details: sellerLocation,
        rts_details: sellerLocation
      }
    : {
        order_details: {
          client_order_id: cleanOrderId,
          customer_order_id: cleanOrderId,
          actual_weight: weightGrams,
          volumetric_weight: volGrams,
          product_value: totalAmount,
          payment_mode: isCod ? 'COD' : 'Prepaid',
          cod_amount: isCod ? String(totalAmount) : '0',
          total_amount: totalAmount,
          order_service: 'Regular'
        },
        // Shadowfax v3 API requires product_details array with sku_name field
        product_details: [
          {
            sku_name: productName,
            quantity: 1,
            price: totalAmount,
            seller_name: sellerCompanyName,
            seller_address: pickupAddress,
            seller_state: pickupState
          }
        ],
        customer_details: receiverLocation,
        pickup_details: sellerLocation,
        rts_details: sellerLocation
      };

  const shadowfaxEndpoint = isReverseOrder
    ? `${BASE_URL}/api/v3/clients/requests/`
    : `${BASE_URL}/api/v3/clients/orders/`;

  try {
    const res = await axios.post(shadowfaxEndpoint, payload, {
      headers: {
        'Authorization': `Token ${SHADOWFAX_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    });

    const isFailure = String(res.data?.message || '').toLowerCase() === 'failure' || res.data?.errors;
    const awb = res.data?.data?.awb_number || res.data?.awb_number || res.data?.data?.tracking_number || '';
    if (isFailure || !awb) {
      const apiMsg = res.data?.errors ? JSON.stringify(res.data.errors) : (res.data?.message || JSON.stringify(res.data || {}));
      console.warn(`[Shadowfax Direct Order v3] Rejected for ${cleanOrderId}:`, apiMsg);
      return {
        success: false,
        error: `Shadowfax v3 API rejected order: ${apiMsg}`,
        data: res.data
      };
    }

    console.log(`✅ [Shadowfax Direct Order v3]: Successfully placed order for ${cleanOrderId}, AWB: ${awb}`);

    return {
      success: true,
      awbCode: awb,
      carrierSlug: 'shadowfax',
      courierName: 'Shadowfax Technologies (Direct)',
      bookingRef: cleanOrderId,
      status: 'BOOKED',
      labelUrl: '',
      data: res.data
    };

  } catch (err) {
    const errDetail = err.response?.data?.message || err.response?.data?.error || (err.response?.data ? JSON.stringify(err.response.data) : err.message);
    console.warn('[Shadowfax Order Creation Error]:', errDetail);
    return {
      success: false,
      error: `Shadowfax API Error: ${errDetail}`
    };
  }
};

/**
 * Cancels a manifested order on Shadowfax Dale network.
 * @param {string} awb - Shadowfax AWB number (e.g. SF...)
 * @returns {Promise<{ success: boolean, message: string }>}
 */
const cancelShadowfaxDirectOrder = async (awb) => {
  if (!SHADOWFAX_API_KEY) {
    return { success: false, message: 'SHADOWFAX_API_KEY is not configured' };
  }
  const cleanAwb = String(awb || '').trim();
  if (!cleanAwb) {
    return { success: false, message: 'No Shadowfax AWB provided' };
  }
  try {
    const res = await axios.post(`${BASE_URL}/api/v3/clients/orders/cancel/`, {
      request_id: cleanAwb
    }, {
      headers: {
        'Authorization': `Token ${SHADOWFAX_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 15000
    });
    const ok = res.data?.responseCode === 200 || String(res.data?.responseMsg || '').toLowerCase().includes('cancelled');
    console.log(`[Shadowfax Direct Cancel] AWB ${cleanAwb}:`, res.data);
    return {
      success: ok,
      message: res.data?.responseMsg || (ok ? 'Cancelled on Shadowfax' : 'Shadowfax cancel failed')
    };
  } catch (err) {
    const msg = err.response?.data?.responseMsg || err.response?.data?.message || err.message;
    console.warn(`[Shadowfax Direct Cancel Error] AWB ${cleanAwb}:`, msg);
    return { success: false, message: msg };
  }
};

/**
 * Generates the official Shadowfax SF360 shipping label PDF URL via Dale API.
 * @param {string} awb - Shadowfax AWB number (e.g. SF...)
 * @returns {Promise<string|null>} Public GCS PDF URL or null
 */
const generateShadowfaxLabel = async (awb) => {
  if (!SHADOWFAX_API_KEY || !awb) return null;
  const cleanAwb = String(awb).trim();
  try {
    const res = await axios.post(`${BASE_URL}/api/client/generate_label/`, {
      awb_number: cleanAwb,
      file_type: 'pdf'
    }, {
      headers: {
        'Authorization': `Token ${SHADOWFAX_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 12000
    });
    const url = res.data?.data?.label_url || null;
    if (url) {
      console.log(`[Shadowfax Label] Generated official PDF for ${cleanAwb}`);
    }
    return url;
  } catch (err) {
    console.warn(`[Shadowfax Label Error] AWB ${cleanAwb}:`, err.response?.data?.message || err.message);
    return null;
  }
};

/**
 * Submit an NDR action (re-attempt / address update / RTO) directly to Shadowfax Dale API
 * @param {object} params
 * @param {string} params.awbCode
 * @param {'re-attempt'|'change_address'|'rto'} [params.action]
 * @param {string} [params.address]
 * @param {string} [params.phone]
 * @param {string} [params.comments]
 * @returns {Promise<{success: boolean, message: string, simulated?: boolean}>}
 */
const submitShadowfaxNdrAction = async ({ awbCode, action = 're-attempt', address, phone, comments }) => {
  if (!awbCode) return { success: false, message: 'No AWB provided' };
  const cleanAwb = String(awbCode).trim();

  if (!SHADOWFAX_API_KEY) {
    console.log(`[Shadowfax Direct NDR] Simulated ${action} for AWB ${cleanAwb}`);
    return { success: true, simulated: true, message: `Shadowfax NDR ${action} queued (offline mode)` };
  }

  const normalizedAction = action === 'rto' ? 'RTO' : 'REATTEMPT';
  const payload = {
    awb_number: cleanAwb,
    action: normalizedAction,
    remarks: comments || (normalizedAction === 'RTO' ? 'Buyer refused / Seller approved RTO' : 'Buyer requested delivery reattempt')
  };
  if (address && String(address).trim().length > 5) {
    payload.address = String(address).trim();
  }
  if (phone) {
    payload.contact_number = String(phone).replace(/\D/g, '').slice(-10);
  }

  try {
    const res = await axios.post(`${BASE_URL}/api/v3/clients/requests/ndr/`, payload, {
      headers: {
        'Authorization': `Token ${SHADOWFAX_API_KEY}`,
        'Content-Type': 'application/json'
      },
      timeout: 12000
    });
    console.log(`[Shadowfax Direct NDR] Action '${normalizedAction}' response for AWB ${cleanAwb}:`, res.data);
    return {
      success: res.status === 200 || res.status === 201,
      message: res.data?.message || res.data?.responseMsg || `Shadowfax NDR '${normalizedAction}' submitted`
    };
  } catch (err) {
    const msg = err.response?.data?.responseMsg || err.response?.data?.message || err.message;
    console.warn(`[Shadowfax Direct NDR Error] AWB ${cleanAwb}:`, msg);
    return { success: false, message: msg };
  }
};

module.exports = {
  checkShadowfaxServiceability,
  fetchDirectShadowfaxRate,
  createShadowfaxDirectOrder,
  cancelShadowfaxDirectOrder,
  submitShadowfaxNdrAction,
  generateShadowfaxLabel
};

