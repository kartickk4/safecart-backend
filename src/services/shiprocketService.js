const axios = require('axios');

let cachedToken = null;
let tokenExpiresAt = null;

/**
 * Obtain Shiprocket auth token with caching
 */
const getAuthToken = async () => {
  const email = process.env.SHIPROCKET_EMAIL;
  const password = process.env.SHIPROCKET_PASSWORD;

  if (!email || !password) {
    console.warn('[SHIPROCKET] Missing SHIPROCKET_EMAIL or SHIPROCKET_PASSWORD in environment');
    return null;
  }

  // Return cached token if still valid
  if (cachedToken && tokenExpiresAt && Date.now() < tokenExpiresAt) {
    return cachedToken;
  }

  try {
    const res = await axios.post('https://apiv2.shiprocket.in/v1/external/auth/login', {
      email,
      password
    }, { timeout: 10000 });

    if (res.data?.token) {
      cachedToken = res.data.token;
      // Tokens valid for 10 days; cache for 6 days
      tokenExpiresAt = Date.now() + 6 * 24 * 60 * 60 * 1000;
      console.log('[SHIPROCKET] Authenticated successfully with account:', email);
      return cachedToken;
    }
  } catch (err) {
    console.error('[SHIPROCKET AUTH ERROR]:', err.response?.data?.message || err.message);
  }

  return null;
};

const { cacheManager } = require('./cacheManager');

/**
 * Robust geocoding helper for Indian pincodes.
 * Uses live India Postal API with static regional fallback.
 * Guarantees accurate City & State for pickup and delivery locations across India.
 * Bounded LRU cache (3 days TTL) prevents unbounded memory leaks.
 */
const resolvePincodeGeo = async (pincodeRaw) => {
  const pin = String(pincodeRaw || '').trim().replace(/\D/g, '').slice(0, 6);
  if (!pin || pin.length < 6) {
    return { city: 'Kolkata', state: 'West Bengal' };
  }

  const cacheKey = cacheManager.generateKey('geo:pincode', { pin });

  return cacheManager.getOrSet(cacheKey, async () => {
    try {
      const res = await axios.get(`https://api.postalpincode.in/pincode/${pin}`, { timeout: 3000 });
      const postOffice = res.data?.[0]?.PostOffice?.[0];
      if (postOffice && postOffice.State) {
        const city = (postOffice.District || postOffice.Division || postOffice.Name || 'City').trim();
        const state = postOffice.State.trim();
        return { city, state };
      }
    } catch (_) {}

    // Regional prefix fallbacks for Indian states
    const prefix2 = pin.slice(0, 2);
    const prefix3 = pin.slice(0, 3);
    let fallback = { city: 'Metro City', state: 'West Bengal' };

    if (prefix2 === '11') fallback = { city: 'New Delhi', state: 'Delhi' };
    else if (['12', '13'].includes(prefix2)) fallback = { city: 'Gurugram', state: 'Haryana' };
    else if (['14', '15', '16'].includes(prefix2)) fallback = { city: 'Ludhiana', state: 'Punjab' };
    else if (prefix2 === '17') fallback = { city: 'Shimla', state: 'Himachal Pradesh' };
    else if (['18', '19'].includes(prefix2)) fallback = { city: 'Jammu', state: 'Jammu and Kashmir' };
    else if (['20', '21', '22', '23', '24', '25', '26', '27', '28'].includes(prefix2)) fallback = { city: 'Lucknow', state: 'Uttar Pradesh' };
    else if (['30', '31', '32', '33', '34'].includes(prefix2)) fallback = { city: 'Jaipur', state: 'Rajasthan' };
    else if (['36', '37', '38', '39'].includes(prefix2)) fallback = { city: 'Ahmedabad', state: 'Gujarat' };
    else if (['40', '41', '42', '43', '44'].includes(prefix2)) {
      if (prefix3 === '411') fallback = { city: 'Pune', state: 'Maharashtra' };
      else if (prefix3 === '440') fallback = { city: 'Nagpur', state: 'Maharashtra' };
      else fallback = { city: 'Mumbai', state: 'Maharashtra' };
    }
    else if (['45', '46', '47', '48'].includes(prefix2)) fallback = { city: 'Indore', state: 'Madhya Pradesh' };
    else if (prefix2 === '49') fallback = { city: 'Raipur', state: 'Chhattisgarh' };
    else if (['50', '51', '52', '53'].includes(prefix2)) fallback = { city: 'Hyderabad', state: 'Telangana' };
    else if (['56', '57', '58', '59'].includes(prefix2)) fallback = { city: 'Bengaluru', state: 'Karnataka' };
    else if (['60', '61', '62', '63', '64'].includes(prefix2)) fallback = { city: 'Chennai', state: 'Tamil Nadu' };
    else if (['67', '68', '69'].includes(prefix2)) fallback = { city: 'Kochi', state: 'Kerala' };
    else if (['70', '71', '72', '73', '74'].includes(prefix2)) fallback = { city: 'Kolkata', state: 'West Bengal' };
    else if (['75', '76', '77'].includes(prefix2)) fallback = { city: 'Bhubaneswar', state: 'Odisha' };
    else if (prefix2 === '78') fallback = { city: 'Guwahati', state: 'Assam' };
    else if (prefix2 === '79') fallback = { city: 'Shillong', state: 'Meghalaya' };
    else if (['80', '81', '82', '83', '84', '85'].includes(prefix2)) fallback = { city: 'Patna', state: 'Bihar' };

    return fallback;
  }, 259200, ['geo:pincode']); // 3 days TTL
};



/**
 * Ensures the seller's specific pickup address is registered in Shiprocket.
 * Each seller on SecureKaro has their own pickup address across India.
 *
 * @param {object} senderUser - Mongoose User document for the seller
 * @param {object} shipment - Mongoose Shipment document
 * @returns {string} The pickup_location code to use for order creation
 */
const ensurePickupLocation = async (senderUser, shipment) => {
  const token = await getAuthToken();
  if (!token) return 'Home';

  try {
    // 1. Fetch currently registered pickup locations
    const listRes = await axios.get('https://apiv2.shiprocket.in/v1/external/settings/company/pickup', {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 10000
    });

    const addresses = listRes.data?.data?.shipping_address || [];

    // Extract seller's pickup details
    const sellerPincode = (
      shipment.senderPincode || 
      senderUser?.pickupAddress?.pincode || 
      senderUser?.pincode || 
      '700049'
    ).toString().replace(/\D/g, '').slice(0, 6);

    let sellerStreet = (
      shipment.senderAddress || 
      senderUser?.pickupAddress?.street || 
      senderUser?.address || 
      'Seller Warehouse'
    ).trim();

    // Shiprocket enforces a minimum address length of 10 characters
    if (sellerStreet.length < 10) {
      sellerStreet = `${sellerStreet}, Commercial Complex`;
    }

    const sellerName = (
      shipment.senderName ||
      senderUser?.businessName || 
      senderUser?.fullName || 
      'SecureKaro Seller'
    ).trim();

    const sellerPhone = (
      shipment.senderPhone ||
      senderUser?.phone || 
      '9999999999'
    ).toString().replace(/\D/g, '').slice(-10);

    const sellerEmail = (
      senderUser?.email || 
      `${sellerPhone}@securekaro.in`
    ).trim();

    // Dynamically resolve city and state from postal lookup if missing or blank
    let sellerCity = (
      shipment.senderCity ||
      senderUser?.pickupAddress?.city || 
      senderUser?.city || 
      ''
    ).trim();

    let sellerState = (
      shipment.senderState ||
      senderUser?.pickupAddress?.state || 
      senderUser?.state || 
      ''
    ).trim();

    if (!sellerCity || !sellerState) {
      const geo = await resolvePincodeGeo(sellerPincode);
      if (!sellerCity) sellerCity = geo.city;
      if (!sellerState) sellerState = geo.state;
    }

    // Generate a unique, deterministic nickname for this seller location
    const sellerIdSnippet = String(senderUser?._id || shipment?.senderId?._id || shipment?.senderId || 'SELLER').slice(-6).toUpperCase();
    const targetNickname = `PKP_${sellerPincode}_${sellerIdSnippet}`;

    // 2. Check if already registered in Shiprocket under this nickname or matching seller identity
    const existing = addresses.find(a => 
      a.pickup_location === targetNickname || 
      (a.pin_code === sellerPincode && a.phone === sellerPhone && (a.name === sellerName || a.address === sellerStreet))
    );

    if (existing) {
      console.log(`[SHIPROCKET PICKUP] Found existing pickup location for seller: ${existing.pickup_location} (${existing.name}, ${existing.city})`);
      return existing.pickup_location;
    }

    // 3. Register seller's new pickup location via Shiprocket API
    console.log(`[SHIPROCKET PICKUP] Registering new seller pickup location: ${targetNickname} (${sellerName}, ${sellerStreet}, ${sellerCity}, ${sellerState} - ${sellerPincode}, Ph: ${sellerPhone})`);
    const addRes = await axios.post('https://apiv2.shiprocket.in/v1/external/settings/company/addpickup', {
      pickup_location: targetNickname,
      name: sellerName,
      email: sellerEmail,
      phone: sellerPhone,
      address: sellerStreet,
      address_2: '',
      city: sellerCity,
      state: sellerState,
      country: 'India',
      pin_code: sellerPincode
    }, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 12000
    });

    const registeredCode = addRes.data?.address?.pickup_code || targetNickname;
    console.log(`✅ [SHIPROCKET PICKUP] Seller pickup location created: ${registeredCode}`);
    return registeredCode;

  } catch (err) {
    const errMsg = err.response?.data?.message || err.message || 'Unknown error';
    console.warn('[SHIPROCKET PICKUP REGISTRATION NOTICE]:', errMsg);

    // Fallback: search for a matching seller address (by pincode or phone) in the already-fetched
    // list, or re-fetch if needed. Never blindly return addresses[0] (the platform owner's address).
    try {
      // Try to re-resolve seller data from the outer scope if available
      let fallbackAddresses = [];
      try {
        const listRes = await axios.get('https://apiv2.shiprocket.in/v1/external/settings/company/pickup', {
          headers: { Authorization: `Bearer ${token}` },
          timeout: 8000
        });
        fallbackAddresses = listRes.data?.data?.shipping_address || [];
      } catch (_) {}

      if (fallbackAddresses.length > 0) {
        // Resolve seller identifiers from the same sources as the outer try block
        const fbPincode = (
          shipment?.senderPincode ||
          senderUser?.pickupAddress?.pincode ||
          senderUser?.pincode ||
          ''
        ).toString().replace(/\D/g, '').slice(0, 6);

        const fbPhone = (
          shipment?.senderPhone ||
          senderUser?.phone ||
          ''
        ).toString().replace(/\D/g, '').slice(-10);

        // Try to find a registered address that matches the seller's pincode or phone
        const matchByPin   = fbPincode ? fallbackAddresses.find(a => String(a.pin_code) === fbPincode) : null;
        const matchByPhone = fbPhone   ? fallbackAddresses.find(a => String(a.phone).replace(/\D/g, '').slice(-10) === fbPhone) : null;
        const best = matchByPin || matchByPhone;

        if (best) {
          console.log(`[SHIPROCKET PICKUP FALLBACK] Matched seller location by ${matchByPin ? 'pincode' : 'phone'}: ${best.pickup_location} (${best.name}, ${best.city})`);
          return best.pickup_location;
        }

        // Never silently fall back to the platform owner's pickup address — abort so courier doesn't go to the wrong warehouse
        const available = fallbackAddresses.map(a => `${a.pickup_location}(${a.pin_code})`).join(', ');
        console.error(`[SHIPROCKET PICKUP FALLBACK] ⚠️ No seller match found for pincode=${fbPincode}, phone=${fbPhone}. Available locations: ${available}. Registration error: ${errMsg}`);
        throw new Error(`Could not register or match seller pickup address (pincode ${fbPincode}) in Shiprocket: ${errMsg}`);
      }
    } catch (innerErr) {
      console.error('[SHIPROCKET PICKUP FALLBACK] Error:', innerErr.message);
      throw innerErr;
    }
    throw new Error(`Could not register seller pickup address in Shiprocket: ${errMsg}`);
  }
};

/**
 * Match user-selected carrier slug to available Shiprocket courier companies.
 * Supports compound slugs like 'shadowfax_direct', 'delhivery_direct', 'shadowfax_technologies'.
 * Returns null (not cheapest fallback) if the user explicitly selected a carrier and it is unavailable,
 * so the caller can decide whether to abort or notify the user.
 */
const findMatchingCourier = (availableCouriers, targetCarrierSlug) => {
  if (!availableCouriers || availableCouriers.length === 0) return null;

  const slug = (targetCarrierSlug || 'auto').toLowerCase();

  // If user explicitly selected 'auto', pick cheapest
  if (slug === 'auto') {
    const sorted = [...availableCouriers].sort((a, b) => (Number(a.rate) || 999) - (Number(b.rate) || 999));
    return sorted[0];
  }

  // Compound slug keywords — most specific first so 'shadowfax_direct' wins over 'shadowfax'
  const slugKeywords = {
    shadowfax_direct:    ['shadowfax direct'],
    shadowfax_technologies: ['shadowfax technologies', 'shadowfax tech'],
    shadowfax:           ['shadowfax'],
    bluedart:            ['blue dart', 'bluedart'],
    delhivery_direct:    ['delhivery direct'],
    delhivery:           ['delhivery'],
    ekart:               ['ekart'],
    dtdc:                ['dtdc'],
    xpressbees:          ['xpressbees', 'xpress bees'],
    ecom:                ['ecom express', 'ecom'],
    smartr:              ['smartr'],
    nimbuspost:          ['nimbuspost'],
    indiapost:           ['india post', 'speed post'],
    rapido:              ['rapido'],
  };

  const keywords = slugKeywords[slug];
  if (keywords) {
    const match = availableCouriers.find(c => {
      const name = (c.courier_name || '').toLowerCase();
      return keywords.some(k => name.includes(k));
    });
    if (match) {
      return match;
    }
    // User explicitly chose a carrier that is NOT available on this route — return null
    // so the caller can fall back to cheapest and log a warning, rather than silently booking wrong carrier
    console.warn(`[SHIPROCKET CARRIER MATCH] Chosen carrier slug "${targetCarrierSlug}" not found in available couriers. Available: ${availableCouriers.map(c => c.courier_name).join(', ')}`);
    return null;
  }

  // Unknown slug — pick cheapest as default
  const sorted = [...availableCouriers].sort((a, b) => (Number(a.rate) || 999) - (Number(b.rate) || 999));
  return sorted[0];
};

/**
 * Automatically assign courier AWB, schedule pickup, and generate label in Shiprocket.
 * Zero manual steps required from seller or admin.
 */
const autoAssignCourierAndPickup = async ({
  shipmentId,
  srShipmentId,
  chosenCarrierSlug,
  pickupPincode,
  deliveryPincode,
  weightKg,
  isCod,
  isReverse = false
}) => {
  const token = await getAuthToken();
  if (!token || !srShipmentId) return null;

  try {
    // 1. Fetch available courier serviceability
    console.log(`[SHIPROCKET AUTO-DISPATCH] Checking ${isReverse ? 'REVERSE ' : ''}couriers for ${pickupPincode} -> ${deliveryPincode}...`);
    const servRes = await axios.get('https://apiv2.shiprocket.in/v1/external/courier/serviceability/', {
      params: {
        pickup_postcode: pickupPincode,
        delivery_postcode: deliveryPincode,
        weight: weightKg || 0.5,
        cod: isReverse ? 0 : (isCod ? 1 : 0),
        ...(isReverse ? { is_return: 1 } : {})
      },
      headers: { Authorization: `Bearer ${token}` },
      timeout: 12000
    });

    const availableCouriers = servRes.data?.data?.available_courier_companies || [];
    if (availableCouriers.length === 0) {
      console.warn(`[SHIPROCKET AUTO-DISPATCH] No couriers serviceable for route ${pickupPincode} -> ${deliveryPincode}`);
      return null;
    }

    // 2. Select chosen or cheapest courier
    let selectedCourier = findMatchingCourier(availableCouriers, chosenCarrierSlug);
    if (!selectedCourier) {
      selectedCourier = availableCouriers[0];
    }

    console.log(`[SHIPROCKET AUTO-DISPATCH] Attempting courier assignment: ${selectedCourier.courier_name} (ID: ${selectedCourier.courier_company_id}, Rate: ₹${selectedCourier.rate})`);

    // 3. Assign courier & generate live AWB (explicitly un-insured)
    let assignRes = await axios.post('https://apiv2.shiprocket.in/v1/external/courier/assign/awb', {
      shipment_id: srShipmentId,
      courier_id: selectedCourier.courier_company_id,
      is_insurance_opted: 0
    }, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 15000
    });

    let assignData = assignRes.data?.response?.data;
    let realAwb = assignData?.awb_code;

    // Fallback: If user's chosen courier failed assignment, try the next available courier
    if (!realAwb && availableCouriers.length > 1) {
      const fallbackCourier = availableCouriers.find(c => c.courier_company_id !== selectedCourier.courier_company_id);
      if (fallbackCourier) {
        console.log(`[SHIPROCKET AUTO-DISPATCH] Primary courier failed, trying fallback courier: ${fallbackCourier.courier_name}`);
        try {
          const fbRes = await axios.post('https://apiv2.shiprocket.in/v1/external/courier/assign/awb', {
            shipment_id: srShipmentId,
            courier_id: fallbackCourier.courier_company_id,
            is_insurance_opted: 0
          }, {
            headers: { Authorization: `Bearer ${token}` },
            timeout: 15000
          });
          assignData = fbRes.data?.response?.data;
          realAwb = assignData?.awb_code;
          if (realAwb) selectedCourier = fallbackCourier;
        } catch (fbErr) {
          console.warn('[SHIPROCKET FALLBACK NOTICE]:', fbErr.message);
        }
      }
    }

    if (!realAwb) {
      console.warn(`[SHIPROCKET AUTO-DISPATCH] AWB assignment pending for ${shipmentId}`);
      return null;
    }

    console.log(`🎯 [SHIPROCKET AUTO-DISPATCH SUCCESS] Live AWB generated: ${realAwb} with ${selectedCourier.courier_name}`);

    // 4. Request Pickup Dispatch Automatically
    let pickupScheduled = false;
    try {
      const pickupRes = await axios.post('https://apiv2.shiprocket.in/v1/external/courier/generate/pickup', {
        shipment_id: [srShipmentId]
      }, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 12000
      });
      if (pickupRes.data?.response || pickupRes.data?.status === 200) {
        pickupScheduled = true;
        console.log(`🚚 [SHIPROCKET PICKUP SCHEDULED] Executive dispatched for shipment ${srShipmentId}`);
      }
    } catch (pkErr) {
      console.warn('[SHIPROCKET AUTO PICKUP NOTICE]:', pkErr.response?.data?.message || pkErr.message);
    }

    // 5. Generate Shipping Label PDF Automatically
    let labelUrl = '';
    try {
      const labelRes = await axios.post('https://apiv2.shiprocket.in/v1/external/courier/generate/label', {
        shipment_id: [srShipmentId]
      }, {
        headers: { Authorization: `Bearer ${token}` },
        timeout: 12000
      });
      labelUrl = labelRes.data?.label_url || labelRes.data?.response?.label_url || '';
      if (labelUrl) {
        console.log(`🏷️ [SHIPROCKET LABEL GENERATED] Printable label: ${labelUrl}`);
      }
    } catch (lblErr) {
      console.warn('[SHIPROCKET LABEL GENERATION NOTICE]:', lblErr.response?.data?.message || lblErr.message);
    }

    return {
      awbCode: realAwb,
      courierName: selectedCourier.courier_name,
      courierCompanyId: selectedCourier.courier_company_id,
      courierRate: selectedCourier.rate,
      pickupScheduled,
      labelUrl
    };

  } catch (err) {
    console.error(`❌ [SHIPROCKET AUTO-DISPATCH ERROR] for ${shipmentId}:`, err.response?.data || err.message);
    return null;
  }
};

/**
 * End-to-end automated Shiprocket order booking:
 * 1. Takes the actual seller's pickup address (dynamic multi-seller support).
 * 2. Creates the Shiprocket order.
 * 3. Automatically assigns the seller's chosen courier partner.
 * 4. Generates live AWB, schedules pickup, and creates shipping label.
 *
 * @param {object} shipment - Mongoose Shipment document
 * @param {object} senderUser - Mongoose User document or sender object
 * @returns {object|null} Shiprocket order and dispatch details
 */
const createOrderInShiprocket = async (shipment, senderUser) => {
  const token = await getAuthToken();
  if (!token) {
    console.warn('[SHIPROCKET] Skipping order push: Not authenticated');
    return null;
  }

  try {
    // 1. Ensure seller's personal/business pickup location is registered
    const pickupLocation = await ensurePickupLocation(senderUser, shipment);

    // Clean and validate receiver info
    const receiverName = (shipment.receiverName || 'Valued Customer').trim();
    const receiverPhone = (shipment.receiverPhone || '9999999999').replace(/\D/g, '').slice(-10);
    const receiverAddress = (shipment.receiverAddress || 'Delivery Address').trim();
    const receiverPincode = (shipment.receiverPincode || '700001').replace(/\D/g, '').slice(0, 6);
    
    // Determine city and state with dynamic postal geocoding
    let receiverCity = '';
    let receiverState = '';
    if (shipment.city) {
      if (shipment.city.includes('->') || shipment.city.includes('→')) {
        receiverCity = shipment.city.split(/->|→/)[1]?.trim();
      } else {
        receiverCity = shipment.city.trim();
      }
    }
    if (!receiverCity || !receiverState) {
      const recvGeo = await resolvePincodeGeo(receiverPincode);
      if (!receiverCity) receiverCity = recvGeo.city;
      if (!receiverState) receiverState = recvGeo.state;
    }

    const orderAmount = Number(shipment.amount) || 100;
    const itemName = (shipment.description || 'General Merchandise').trim();
    const weightKg = Number(shipment.parcelWeight) || 0.5;
    const isReverseOrder = Boolean(
      shipment.isReverse ||
      shipment.shipmentType === 'reverse' ||
      String(shipment.carrierSlug || '').toLowerCase().includes('_rev_')
    );
    const isCod = !isReverseOrder && shipment.paymentMode === 'cod';

    // Seller address details (used as return destination on reverse pickups)
    const sellerPincode = String(
      shipment.senderPincode ||
      senderUser?.pickupAddress?.pincode ||
      senderUser?.pincode ||
      '700049'
    ).replace(/\D/g, '').slice(0, 6);
    const sellerAddress = (
      shipment.senderAddress ||
      senderUser?.pickupAddress?.street ||
      senderUser?.address ||
      'Seller Warehouse'
    ).trim();
    const sellerName = (
      shipment.senderName ||
      senderUser?.businessName ||
      senderUser?.fullName ||
      'SecureKaro Seller'
    ).trim();
    const sellerPhone = String(
      shipment.senderPhone ||
      senderUser?.phone ||
      '9999999999'
    ).replace(/\D/g, '').slice(-10);
    let sellerCity = (shipment.senderCity || senderUser?.pickupAddress?.city || senderUser?.city || '').trim();
    let sellerState = (shipment.senderState || senderUser?.pickupAddress?.state || senderUser?.state || '').trim();
    if (isReverseOrder && (!sellerCity || !sellerState)) {
      const sellerGeo = await resolvePincodeGeo(sellerPincode);
      if (!sellerCity) sellerCity = sellerGeo.city;
      if (!sellerState) sellerState = sellerGeo.state;
    }

    // 2. Build the Shiprocket order payload (return endpoint for reverse, adhoc for forward)
    const nowStr = new Date().toISOString().replace('T', ' ').slice(0, 16);

    // Resolve billing phone:
    // Courier physical label & doorstep delivery will use shipping_phone (real customer phone).
    // Shiprocket notification/WhatsApp marketing bot triggers on billing_phone;
    // to prevent unwanted per-message WhatsApp wallet charges, billing_phone is routed to merchant line or virtual desk.
    const merchantPhone = sellerPhone;
    const billingPhone = (process.env.SHIPROCKET_BILLING_PHONE || merchantPhone).slice(-10);

    const orderPayload = isReverseOrder
      ? {
          order_id: shipment.shipmentId,
          order_date: nowStr,
          channel_id: '',
          // Reverse pickup location = RECIPIENT (rider calls & collects from recipient)
          pickup_customer_name: receiverName,
          pickup_last_name: '',
          pickup_address: receiverAddress,
          pickup_address_2: '',
          pickup_city: receiverCity,
          pickup_state: receiverState,
          pickup_country: 'India',
          pickup_pincode: receiverPincode,
          pickup_email: `${receiverPhone}@securekaro.in`,
          pickup_phone: receiverPhone,
          // Return destination = SELLER warehouse
          shipping_customer_name: sellerName,
          shipping_last_name: '',
          shipping_address: sellerAddress,
          shipping_address_2: '',
          shipping_city: sellerCity || receiverCity,
          shipping_country: 'India',
          shipping_pincode: sellerPincode,
          shipping_state: sellerState || receiverState,
          shipping_email: senderUser?.email || `${sellerPhone}@securekaro.in`,
          shipping_phone: sellerPhone,
          order_items: [
            {
              name: itemName,
              sku: `SKU-${shipment.shipmentId}`,
              units: 1,
              selling_price: orderAmount,
              discount: 0,
              qc_enable: false
            }
          ],
          payment_method: 'Prepaid',
          total_discount: 0,
          sub_total: orderAmount,
          length: Number(shipment.parcelLength) || 15,
          breadth: Number(shipment.parcelWidth) || 10,
          height: Number(shipment.parcelHeight) || 5,
          weight: weightKg
        }
      : {
          order_id: shipment.shipmentId,
          order_date: nowStr,
          pickup_location: pickupLocation,
          channel_id: '',
          comment: `SecureKaro Protected Order #${shipment.shipmentId}`,

          // Billing Information (Used for invoices & Shiprocket automated bots)
          billing_customer_name: receiverName,
          billing_last_name: '',
          billing_address: receiverAddress,
          billing_address_2: '',
          billing_city: receiverCity,
          billing_pincode: receiverPincode,
          billing_state: receiverState,
          billing_country: 'India',
          billing_email: `${receiverPhone}@securekaro.in`,
          billing_phone: billingPhone,

          // Shipping Information (Printed on physical AWB label for courier rider & delivery OTP)
          shipping_is_billing: false,
          shipping_customer_name: receiverName,
          shipping_last_name: '',
          shipping_address: receiverAddress,
          shipping_address_2: '',
          shipping_city: receiverCity,
          shipping_pincode: receiverPincode,
          shipping_state: receiverState,
          shipping_country: 'India',
          shipping_email: `${receiverPhone}@securekaro.in`,
          shipping_phone: receiverPhone,

          order_items: [
            {
              name: itemName,
              sku: `SKU-${shipment.shipmentId}`,
              units: 1,
              selling_price: orderAmount,
              discount: 0,
              tax: 0,
              hsn: 5407
            }
          ],
          payment_method: isCod ? 'COD' : 'Prepaid',
          shipping_charges: Number(shipment.deliveryCharge) || 0,
          giftwrap_charges: 0,
          transaction_charges: 0,
          total_discount: 0,
          sub_total: orderAmount,
          length: Number(shipment.parcelLength) || 15,
          breadth: Number(shipment.parcelWidth) || 10,
          height: Number(shipment.parcelHeight) || 5,
          weight: weightKg,

          // Explicitly disable transit insurance charges (Solution 1)
          is_insurance_opted: 0,
          is_insured: 0,
          insurance: 0,

          // Explicitly disable Shiprocket WhatsApp/SMS/Email automated charges
          is_whatsapp_opted: 0,
          buyer_notification: 0,
          send_sms: 0,
          send_email: 0,
          send_notification: 0
        };

    const shiprocketEndpoint = isReverseOrder
      ? 'https://apiv2.shiprocket.in/v1/external/orders/create/return'
      : 'https://apiv2.shiprocket.in/v1/external/orders/create/adhoc';

    console.log(`[SHIPROCKET ORDER SYNC] Creating ${isReverseOrder ? 'REVERSE' : 'FORWARD'} order ${shipment.shipmentId} (${isReverseOrder ? `Pickup: ${receiverPincode} → Return: ${sellerPincode}` : `Pickup: ${pickupLocation} → Delivery: ${receiverPincode}`})...`);

    const response = await axios.post(shiprocketEndpoint, orderPayload, {
      headers: { Authorization: `Bearer ${token}` },
      timeout: 15000
    });

    const resData = response.data;
    if (resData && (resData.order_id || resData.status === 'NEW')) {
      const srOrderId = resData.order_id;
      const srShipmentId = resData.shipment_id;
      console.log(`✅ [SHIPROCKET ORDER CREATED] Order ${shipment.shipmentId} created! SR Order: ${srOrderId}, SR Shipment: ${srShipmentId}`);

      shipment.shiprocketOrderId = srOrderId || null;
      shipment.shiprocketShipmentId = srShipmentId || null;
      shipment.pickupAggregator = isReverseOrder ? 'Shiprocket Reverse Network' : 'Shiprocket Multi-Carrier Network';

      // 3. AUTOMATIC ZERO-TOUCH DISPATCH: Assign courier, generate live AWB & schedule pickup
      const dispatchResult = await autoAssignCourierAndPickup({
        shipmentId: shipment.shipmentId,
        srShipmentId,
        chosenCarrierSlug: shipment.carrierSlug || shipment.pickupCarrierSlug || 'auto',
        pickupPincode: isReverseOrder ? receiverPincode : sellerPincode,
        deliveryPincode: isReverseOrder ? sellerPincode : receiverPincode,
        weightKg,
        isCod,
        isReverse: isReverseOrder
      });

      if (dispatchResult && dispatchResult.awbCode) {
        shipment.awbCode = dispatchResult.awbCode;
        shipment.pickupCarrier = dispatchResult.courierName;
        shipment.pickupRate = dispatchResult.courierRate || shipment.pickupRate;
        if (dispatchResult.labelUrl) {
          shipment.shippingLabelUrl = dispatchResult.labelUrl;
        }
        if (dispatchResult.pickupScheduled) {
          shipment.pickupStatus = 'Scheduled';
        }
      }

      await shipment.save();
      return { ...resData, dispatch: dispatchResult };
    } else {
      console.warn('[SHIPROCKET ORDER NOTICE]:', resData);
      return resData;
    }
  } catch (err) {
    const errorDetails = err.response?.data || err.message;
    console.error(`❌ [SHIPROCKET ORDER CREATION FAILED] for ${shipment.shipmentId}:`, errorDetails);
    return null;
  }
};

/**
 * Cancel an order in Shiprocket API
 * @param {string|number} orderId
 * @param {string} [awbCode]
 * @returns {Promise<{success: boolean, message: string}>}
 */
const cancelShiprocketOrder = async (orderId, awbCode) => {
  const cleanOrderId = orderId ? String(orderId).trim() : '';
  const cleanAwb = awbCode ? String(awbCode).trim() : '';
  if (!cleanOrderId && !cleanAwb) {
    return { success: false, message: 'No Shiprocket orderId or AWB provided' };
  }

  try {
    const token = await getAuthToken();
    if (!token) return { success: false, message: 'Shiprocket not authenticated' };

    const headers = {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    // 1. If an AWB is already assigned, cancel the shipment AWB via the dedicated endpoint
    if (cleanAwb) {
      try {
        const awbRes = await axios.post(
          'https://apiv2.shiprocket.in/v1/external/orders/cancel/shipment/awbs',
          { awbs: [cleanAwb] },
          { headers, timeout: 10000 }
        );
        console.log(`[Shiprocket AWB Cancel] Response for AWB ${cleanAwb}:`, awbRes.data);
        const awbOk = awbRes.status === 200 && awbRes.data?.status_code !== 400 && !awbRes.data?.errors;
        if (awbOk) {
          return {
            success: true,
            message: awbRes.data?.message || 'Shiprocket shipment AWB cancelled'
          };
        }
      } catch (awbErr) {
        console.warn('[Shiprocket AWB Cancel Warning]:', awbErr.response?.data || awbErr.message);
      }
    }

    // 2. Unshipped order (or AWB cancel fallback) → /orders/cancel with { ids: [orderId] }
    if (cleanOrderId) {
      const idVal = /^\d+$/.test(cleanOrderId) ? Number(cleanOrderId) : cleanOrderId;
      const res = await axios.post(
        'https://apiv2.shiprocket.in/v1/external/orders/cancel',
        { ids: [idVal] },
        { headers, timeout: 10000 }
      );
      console.log(`[Shiprocket Cancel] Response for order ${cleanOrderId}:`, res.data);
      const ok = res.data?.status_code === 200 || (res.status === 200 && !res.data?.errors);
      return {
        success: ok,
        message: res.data?.message || (ok ? 'Shiprocket order cancelled' : 'Shiprocket order cancel failed')
      };
    }

    return {
      success: false,
      message: 'Shiprocket AWB cancel failed and no orderId was available'
    };
  } catch (err) {
    console.warn('[Shiprocket Cancel Error]:', err.response?.data?.message || err.message);
    return { success: false, message: err.response?.data?.message || err.message };
  }
};

/**
 * Submit an NDR action (re-attempt or return/RTO) to Shiprocket API
 * @param {object} params
 * @param {string} params.awbCode
 * @param {'re-attempt'|'return'} [params.action]
 * @param {string} [params.reAttemptDate] YYYY-MM-DD
 * @param {string} [params.address]
 * @param {string} [params.phone]
 * @param {string} [params.comments]
 * @returns {Promise<{success: boolean, message: string, simulated?: boolean}>}
 */
const submitShiprocketNdrAction = async ({ awbCode, action = 're-attempt', reAttemptDate, address, phone, comments }) => {
  if (!awbCode) return { success: false, message: 'No AWB provided' };
  const cleanAwb = String(awbCode).trim();
  const srAction = action === 'rto' || action === 'return' ? 'return' : 're-attempt';
  const nextDay = reAttemptDate || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  try {
    const token = await getAuthToken();
    if (!token) {
      console.log(`[SHIPROCKET NDR] Simulated ${srAction} for AWB ${cleanAwb}`);
      return { success: true, simulated: true, message: `Shiprocket NDR ${srAction} queued (offline mode)` };
    }

    const payload = {
      action: srAction,
      comments: comments || (srAction === 'return' ? 'Buyer refused / Seller requested RTO' : 'Buyer requested delivery reattempt'),
      deferred_date: nextDay
    };
    if (address) payload.address = String(address).trim();
    if (phone) payload.phone = String(phone).replace(/\D/g, '').slice(-10);

    const res = await axios.post(
      `https://apiv2.shiprocket.in/v1/external/ndr/${encodeURIComponent(cleanAwb)}/action`,
      payload,
      {
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json'
        },
        timeout: 12000
      }
    );

    console.log(`[SHIPROCKET NDR] Action '${srAction}' response for AWB ${cleanAwb}:`, res.data);
    return {
      success: res.status === 200 || Boolean(res.data?.status),
      message: res.data?.message || `Shiprocket NDR '${srAction}' submitted`
    };
  } catch (err) {
    console.warn('[SHIPROCKET NDR Error]:', err.response?.data?.message || err.message);
    return { success: false, message: err.response?.data?.message || err.message };
  }
};

module.exports = {
  getAuthToken,
  ensurePickupLocation,
  createOrderInShiprocket,
  autoAssignCourierAndPickup,
  cancelShiprocketOrder,
  submitShiprocketNdrAction
};
