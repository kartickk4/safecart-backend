/**
 * NimbusPost Logistics Integration Service
 * SecureKaro Hybrid Shipping Platform
 */

const axios = require('axios');

// In-memory token cache for NimbusPost API
let nimbusToken = null;
let nimbusTokenExpiresAt = 0;

/**
 * Obtain Nimbus API Token:
 * 1. Checks if explicit NIMBUS_TOKEN or NIMBUS_API_KEY is provided
 * 2. If NIMBUS_EMAIL and NIMBUS_PASSWORD are provided, calls /v1/users/login to fetch a JWT token
 */
async function getNimbusToken() {
  if (nimbusToken && Date.now() < nimbusTokenExpiresAt) {
    return nimbusToken;
  }

  // If a direct token is in env
  if (process.env.NIMBUS_TOKEN) {
    nimbusToken = process.env.NIMBUS_TOKEN;
    nimbusTokenExpiresAt = Date.now() + 24 * 60 * 60 * 1000;
    return nimbusToken;
  }

  const email = process.env.NIMBUS_EMAIL;
  const password = process.env.NIMBUS_PASSWORD;

  if (email && password) {
    try {
      const res = await axios.post('https://api.nimbuspost.com/v1/users/login', {
        email,
        password
      }, { timeout: 8000 });

      if (res.data?.status && res.data?.data) {
        nimbusToken = res.data.data;
        nimbusTokenExpiresAt = Date.now() + 24 * 60 * 60 * 1000;
        return nimbusToken;
      }
    } catch (err) {
      console.warn('[NimbusPost Auth Error]:', err.response?.data?.message || err.message);
    }
  }

  return null;
}

/**
 * Map raw Nimbus carrier names to normalized slugs
 */
function mapNimbusCarrierToSlug(name) {
  const n = (name || '').toLowerCase();
  if (n.includes('delhivery')) return 'delhivery';
  if (n.includes('shadowfax')) return 'shadowfax';
  if (n.includes('xpressbees')) return 'xpressbees';
  if (n.includes('ekart')) return 'ekart';
  if (n.includes('amazon') || n.includes('ats')) return 'amazon';
  if (n.includes('ecom')) return 'ecom_express';
  if (n.includes('dtdc')) return 'dtdc';
  if (n.includes('blue dart') || n.includes('bluedart')) return 'bluedart';
  if (n.includes('rapido')) return 'rapido';
  if (n.includes('smartr')) return 'smartr';
  if (n.includes('trackon')) return 'trackon';
  if (n.includes('professional') || n.includes('tpc')) return 'tpc';
  if (n.includes('post')) return 'indiapost';
  return (name || '').toLowerCase().replace(/[^a-z0-9]/g, '_');
}

function cleanNimbusCourierName(rawName) {
  let clean = String(rawName || '')
    .replace(/\s*\(via\s+nimbus(?:post)?\)/gi, '')
    .replace(/_stressed/gi, '')
    .replace(/\bDS\b/g, '')
    .replace(/\b\d+(?:\.\d+)?\s*(?:k\.?g\.?|kg|gms?|g)\b/gi, '')
    .replace(/[-_]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
  if (!clean) return 'Express Courier';
  if (/^ekart$/i.test(clean)) return 'Ekart Logistics';
  return clean;
}

/**
 * Fetch live rates from NimbusPost Serviceability API
 */
async function fetchLiveNimbusRates(fromPincode, toPincode, weightKg = 0.5, dimensions = null, isCod = false, declaredValue = 0, isSecureShipment = true, isReverse = false) {
  try {
    const token = await getNimbusToken();
    if (!token) return null;

    const payload = {
      origin: String(fromPincode).trim(),
      destination: String(toPincode).trim(),
      weight: String(Math.round((weightKg || 0.5) * 1000)), // Nimbus expects grams
      payment_type: isReverse ? 'reverse' : (isCod ? 'cod' : 'prepaid')
    };
    if (isReverse) {
      payload.order_type = 'reverse';
    }

    const dims = dimensions || { length: 10, width: 10, height: 10 };
    payload.length = String(dims.length || 10);
    payload.breadth = String(dims.width || dims.breadth || 10);
    payload.height = String(dims.height || 10);

    if (isCod) {
      const codVal = String(parseFloat(declaredValue) || 2500);
      payload.amount = codVal;
      payload.order_amount = codVal;
    }

    const res = await axios.post('https://api.nimbuspost.com/v1/courier/serviceability', payload, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      timeout: 8000
    });

    if (isReverse) {
      console.log('[NimbusPost Reverse Rates]', JSON.stringify({
        origin: payload.origin,
        destination: payload.destination,
        weight: payload.weight,
        payment_type: payload.payment_type,
        order_type: payload.order_type,
        status: res.data?.status,
        count: Array.isArray(res.data?.data) ? res.data.data.length : 0,
        message: res.data?.message || null
      }));
    }

    const data = res.data?.data;
    if (!Array.isArray(data) || data.length === 0) return null;

    const targetWeightKg = parseFloat(weightKg) || 0.5;
    const targetWeightGrams = Math.round(targetWeightKg * 1000);

    return data.map(c => {
      const baseSlug = mapNimbusCarrierToSlug(c.name || c.courier_name);
      const uniqueSlug = isReverse
        ? `nimbus_rev_${baseSlug}_${c.id || c.courier_id || 'std'}`
        : `nimbus_${baseSlug}_${c.id || c.courier_id || 'std'}`;
      const rawFreightRate = parseFloat(c.freight_charges ?? c.freight_charge ?? 0);
      const codCharge = (!isReverse && isCod) ? parseFloat(c.cod_charges ?? 0) : 0;
      const totalCharge = parseFloat(c.total_charges ?? (rawFreightRate + codCharge));
      // Platform ₹5 seller discount applied on forward shipments only (exact cost on reverse pickups)
      const discountApplied = isReverse ? 0 : 5.00;
      const discountedFreight = isReverse
        ? parseFloat(rawFreightRate.toFixed(2))
        : Math.max(10, parseFloat((rawFreightRate - discountApplied).toFixed(2)));
      const finalPrice = isReverse
        ? parseFloat((totalCharge || rawFreightRate).toFixed(2))
        : parseFloat((discountedFreight + codCharge).toFixed(2));
      const eta = c.edd ? `Delivery by ${c.edd}` : (c.estimated_delivery_days ? `In ${c.estimated_delivery_days} Days` : '3-4 Days');

      const minWeightGrams = parseInt(c.min_weight || c.chargeable_weight || 500);
      const minWeightKg = minWeightGrams / 1000;
      const weightSlabText = minWeightKg >= 1 ? `${minWeightKg} K.G` : `${minWeightKg} K.G`;
      const isSurface = (c.name || '').toLowerCase().includes('surface') || minWeightGrams >= 2000 || c.is_surface === 1 || c.is_surface === true;
      const rawCourierName = c.name || c.courier_name || 'Express Courier';
      const courierDisplayName = cleanNimbusCourierName(rawCourierName);
      const isCloseToWeight = minWeightGrams <= Math.max(1500, targetWeightGrams * 2);

      return {
        slug: uniqueSlug,
        baseSlug,
        aggregator: 'nimbuspost',
        aggregatorName: isReverse ? 'NimbusPost RVP' : 'NimbusPost',
        courierCompanyId: c.id || c.courier_id,
        name: courierDisplayName,
        courierPartner: `${courierDisplayName} (${weightSlabText})`,
        rawName: rawCourierName,
        minWeightGrams,
        minWeightKg,
        weightSlab: weightSlabText,
        chargeableWeightKg: c.chargeable_weight ? (c.chargeable_weight / 1000) : minWeightKg,
        isCloseToWeight,
        price: finalPrice,
        exactRate: finalPrice,
        originalRate: totalCharge,
        originalFreight: rawFreightRate,
        discountOffset: discountApplied,
        freightCharge: discountedFreight,
        codCharge: parseFloat(codCharge.toFixed(2)),
        whatsappCharge: 0,
        secureShipmentCharge: 0,
        isSecureShipment,
        isCod: isReverse ? false : isCod,
        isReverse: Boolean(isReverse),
        hasDoorstepQC: Boolean(isReverse),
        eta,
        rating: parseFloat(c.rating) || 4.7,
        mode: isSurface ? 'Surface' : 'Air',
        apiSource: 'NimbusPost Live Network',
        serviceType: `${courierDisplayName} via NimbusPost Logistics`
      };
    });
  } catch (err) {
    console.warn('[NimbusPost Live Rates Error]:', err.response?.data?.message || err.message);
    return null;
  }
}

/**
 * Realistic fallback NimbusPost rates based on Nimbus live negotiated tier card
 * Used when Nimbus credentials are still pending OTP/profile verification
 */
function getRealisticNimbusQuotes(fromPincode, toPincode, weightKg = 0.5, isCod = false, _declaredValue = 0, isSecureShipment = true, isReverse = false) {
  const weightSlabs = Math.max(1, Math.ceil(weightKg / 0.5));

  if (isReverse) {
    // No hardcoded reverse pickup rates — live reverse quotes come only from fetchLiveNimbusRates
    return [];
  }

  // Nimbus base rates per 500g slab (often 5-10% cheaper on Shadowfax & Ekart than Shiprocket)
  // Accurately aligned with live NimbusPost Zone B commercial rate card
  const nimbusBaseRates = {
    xpressbees: { baseFreight: 44.60, codFee: 54.50, mode: 'Air', name: 'Xpressbees Air' },
    ekart: { baseFreight: 44.60, codFee: 56.00, mode: 'Surface', name: 'Ekart Logistics' },
    shadowfax: { baseFreight: 51.54, codFee: 50.25, mode: 'Surface', name: 'Shadowfax Surface' },
    delhivery: { baseFreight: 49.56, codFee: 54.50, mode: 'Surface', name: 'Delhivery Surface' },
    dtdc: { baseFreight: 69.00, codFee: 54.50, mode: 'Surface', name: 'DTDC Priority' },
    bluedart: { baseFreight: 90.00, codFee: 55.00, mode: 'Air', name: 'BlueDart Air' }
  };

  return Object.entries(nimbusBaseRates).map(([slug, data]) => {
    const rawFreight = parseFloat((data.baseFreight * weightSlabs).toFixed(2));
    const discountedFreight = Math.max(10, parseFloat((rawFreight - 5.00).toFixed(2)));
    const codCharge = isCod ? data.codFee : 0;
    const finalPrice = parseFloat((discountedFreight + codCharge).toFixed(2));
    const names = { [slug]: data.name };

    return {
      slug: `nimbus_${slug}`,
      baseSlug: slug,
      aggregator: 'nimbuspost',
      aggregatorName: 'NimbusPost',
      name: names[slug] || `${slug} (via Nimbus)`,
      courierPartner: names[slug],
      price: finalPrice,
      exactRate: finalPrice,
      originalRate: parseFloat((rawFreight + codCharge).toFixed(2)),
      originalFreight: rawFreight,
      discountOffset: 5.00,
      freightCharge: discountedFreight,
      codCharge,
      whatsappCharge: 0,
      secureShipmentCharge: 0,
      isSecureShipment,
      isCod,
      eta: '2-4 Days',
      rating: 4.6,
      mode: slug === 'bluedart' ? 'Air' : 'Surface',
      apiSource: 'NimbusPost Rate Engine',
      serviceType: `${slug === 'bluedart' ? 'Air' : 'Surface'} Delivery via NimbusPost`
    };
  });
}

/**
 * Create shipment order in NimbusPost API (or simulation if credentials pending)
 */
async function createOrderInNimbusPost(shipment, senderUser = null, courierCompanyId = null) {
  try {
    const token = await getNimbusToken();
    if (!token) {
      console.log('[NimbusPost] Simulation order generated for shipment:', shipment._id || shipment.trackingNumber);
      return {
        success: true,
        isSimulation: true,
        orderId: `NP_${Date.now()}`,
        awb: `NMBP${Math.floor(1000000000 + Math.random() * 9000000000)}`,
        courierName: shipment.carrier || 'Nimbus Partner'
      };
    }

    // Extract seller's pickup details (Doorstep pickup directly from the seller)
    const sellerPincode = String(
      shipment.senderPincode ||
      senderUser?.pickupAddress?.pincode ||
      senderUser?.pincode ||
      '110001'
    ).replace(/\D/g, '').slice(0, 6);

    let sellerAddress = (
      shipment.senderAddress ||
      shipment.pickupAddress ||
      senderUser?.pickupAddress?.street ||
      senderUser?.address ||
      'Seller Doorstep Warehouse'
    ).trim();

    if (sellerAddress.length < 10) {
      sellerAddress = `${sellerAddress}, Doorstep Pickup`;
    }

    const sellerName = (
      shipment.senderName ||
      senderUser?.businessName ||
      senderUser?.fullName ||
      'Seller'
    ).trim();

    const sellerPhone = String(
      shipment.senderPhone ||
      senderUser?.phone ||
      '9999999999'
    ).replace(/\D/g, '').slice(-10);

    const sellerCity = (
      shipment.senderCity ||
      senderUser?.pickupAddress?.city ||
      senderUser?.city ||
      'City'
    ).trim();

    const sellerState = (
      shipment.senderState ||
      senderUser?.pickupAddress?.state ||
      senderUser?.state ||
      'State'
    ).trim();

    const orderAmount = Number(shipment.itemPrice || shipment.amount || 1000);
    const orderQty = Number(shipment.itemQuantity || 1);
    const itemName = (shipment.description || 'Parcel Item').slice(0, 100);
    const isReverseOrder = Boolean(
      shipment.isReverse ||
      shipment.shipmentType === 'reverse' ||
      String(shipment.carrierSlug || '').toLowerCase().includes('_rev_')
    );

    const receiverDetails = {
      name: shipment.receiverName || 'Recipient',
      phone: String(shipment.receiverPhone || '9999999999').replace(/\D/g, '').slice(-10),
      address: shipment.deliveryAddress || shipment.receiverAddress || 'Delivery Address',
      pincode: String(shipment.receiverPincode || shipment.pincode || '400001').replace(/\D/g, '').slice(0, 6),
      city: shipment.receiverCity || shipment.city || 'Kolkata',
      state: shipment.receiverState || shipment.state || 'West Bengal'
    };

    const sellerDetails = {
      name: sellerName,
      phone: sellerPhone,
      address: sellerAddress,
      pincode: sellerPincode,
      city: sellerCity,
      state: sellerState
    };

    // IMPORTANT: On NimbusPost v1 API with order_type='reverse', NimbusPost internally treats:
    //   - `consignee` as the customer PICKUP address (shown in "Pickup Details")
    //   - `pickup`    as the seller RETURN/DELIVERY warehouse (shown in "Delivery Address")
    // So DO NOT manually swap `consignee` and `pickup` for NimbusPost reverse orders.
    const payload = {
      order_number: String(shipment.trackingNumber || shipment.shipmentId || shipment._id),
      payment_type: isReverseOrder
        ? 'reverse'
        : ((shipment.paymentMethod === 'cod' || shipment.paymentMode === 'cod') ? 'cod' : 'prepaid'),
      package_type: 'box',
      order_amount: orderAmount,
      order_total: orderAmount,
      amount: orderAmount,
      total_amount: orderAmount,
      weight: Math.round((shipment.parcelWeight || shipment.weightKg || 0.5) * 1000),
      length: Number(shipment.parcelLength || shipment.length || 10),
      breadth: Number(shipment.parcelWidth || shipment.width || 10),
      height: Number(shipment.parcelHeight || shipment.height || 10),
      order_items: [
        {
          name: itemName,
          qty: orderQty,
          price: orderAmount,
          sku: `SKU_${String(shipment.shipmentId || Date.now()).slice(-8)}`
        }
      ],
      consignee: receiverDetails,
      pickup: {
        warehouse_name: 'Primary',
        ...sellerDetails
      }
    };

    if (isReverseOrder) {
      payload.order_type = 'reverse';
    }

    let selectedCourierId = courierCompanyId || shipment.courierCompanyId || null;
    if (!selectedCourierId && shipment.carrierSlug && shipment.carrierSlug.startsWith('nimbus_')) {
      const parts = shipment.carrierSlug.split('_');
      const candidateId = parts[parts.length - 1];
      const knownSlugs = new Set(['std', 'delhivery', 'xpressbees', 'shadowfax', 'ekart', 'dtdc', 'bluedart', 'ecom', 'smartr', 'rev']);
      if (candidateId && !knownSlugs.has(candidateId.toLowerCase()) && /^[a-z0-9-]+$/i.test(candidateId)) {
        selectedCourierId = /^\d+$/.test(candidateId) ? candidateId : candidateId;
      }
    }
    if (selectedCourierId) {
      payload.courier_id = String(selectedCourierId);
      payload.auto_ship = 1;
    }

    const res = await axios.post('https://api.nimbuspost.com/v1/shipments', payload, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      timeout: 12000
    });

    console.log('[NimbusPost Create Response]', JSON.stringify({
      orderNumber: payload.order_number,
      isReverseOrder,
      sentCourierId: payload.courier_id || null,
      sentWeight: payload.weight,
      status: res.data?.status,
      message: res.data?.message || null,
      data: res.data?.data ? {
        order_id: res.data.data.order_id,
        shipment_id: res.data.data.shipment_id,
        awb_number: res.data.data.awb_number,
        courier_name: res.data.data.courier_name,
        status: res.data.data.status,
        hasLabel: Boolean(res.data.data.label || res.data.data.label_url)
      } : null
    }));

    if (res.data?.status && res.data?.data) {
      let awbNum = res.data.data.awb_number || '';
      let courierName = res.data.data.courier_name || '';
      let labelUrl = res.data.data.label || res.data.data.label_url || '';
      const shipmentId = res.data.data.shipment_id;

      // If NimbusPost left the order in NEW status without an AWB, try shipping it via /shipments/ship
      if (!awbNum && shipmentId && selectedCourierId) {
        try {
          const shipRes = await axios.post('https://api.nimbuspost.com/v1/shipments/ship', {
            shipment_id: shipmentId,
            courier_id: String(selectedCourierId)
          }, {
            headers: {
              'Authorization': `Bearer ${token}`,
              'Content-Type': 'application/json'
            },
            timeout: 12000
          });
          console.log('[NimbusPost Auto-Ship Response]', JSON.stringify({
            shipmentId,
            status: shipRes.data?.status,
            message: shipRes.data?.message || null,
            data: shipRes.data?.data || null
          }));
          if (shipRes.data?.status && shipRes.data?.data) {
            awbNum = shipRes.data.data.awb_number || awbNum;
            courierName = shipRes.data.data.courier_name || courierName;
            labelUrl = shipRes.data.data.label || shipRes.data.data.label_url || labelUrl;
          }
        } catch (shipErr) {
          console.warn('[NimbusPost Auto-Ship Warning]:', shipErr.response?.data || shipErr.message);
        }
      }

      if (labelUrl && labelUrl.includes('/invoices/')) {
        labelUrl = '';
      }
      if (!labelUrl && awbNum) {
        try {
          const fetchedLabel = await generateNimbusPostLabel(awbNum);
          if (fetchedLabel && !fetchedLabel.includes('/invoices/')) {
            labelUrl = fetchedLabel;
          }
        } catch (_) {}
      }
      return {
        success: true,
        orderId: res.data.data.order_id,
        shipmentId,
        awb: awbNum,
        courierName,
        labelUrl
      };
    }
  } catch (err) {
    const errMsg = err.response?.data?.message || err.message;
    console.warn('[NimbusPost Order Creation Error]:', errMsg);
    if (process.env.NODE_ENV === 'production' || process.env.ENABLE_NIMBUS_SIMULATION !== 'true') {
      return {
        success: false,
        error: errMsg || 'NimbusPost order creation failed'
      };
    }
  }

  if (process.env.NODE_ENV === 'production' || process.env.ENABLE_NIMBUS_SIMULATION !== 'true') {
    return {
      success: false,
      error: 'NimbusPost order creation failed without an order response.'
    };
  }

  // Explicit opt-in simulation fallback (non-production only)
  return {
    success: true,
    isSimulation: true,
    orderId: `NP_${Date.now()}`,
    awb: `NMBP${Math.floor(1000000000 + Math.random() * 9000000000)}`,
    courierName: shipment.carrier || 'Nimbus Partner'
  };
}

/**
 * Generate official shipping label PDF URL from NimbusPost
 * @param {string|Array<string>} awbNumbers
 * @returns {Promise<string|null>} PDF URL
 */
async function generateNimbusPostLabel(awbNumbers) {
  try {
    const token = await getNimbusToken();
    if (!token) return null;

    const awbList = Array.isArray(awbNumbers) ? awbNumbers : [awbNumbers];
    const res = await axios.post('https://api.nimbuspost.com/v1/shipments/label', {
      awb: awbList
    }, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      timeout: 12000
    });

    console.log('[NimbusPost Label Response]', JSON.stringify({
      awbList,
      status: res.data?.status,
      message: res.data?.message || null,
      dataType: typeof res.data?.data,
      dataSample: typeof res.data?.data === 'string'
        ? res.data.data.slice(0, 120)
        : (res.data?.data || null)
    }));

    if (res.data?.status && res.data?.data) {
      const labelData = res.data.data;
      let candidate = null;
      if (typeof labelData === 'string') candidate = labelData;
      else if (labelData?.label_url) candidate = labelData.label_url;
      else if (Array.isArray(labelData) && labelData[0]?.label) candidate = labelData[0].label;
      if (candidate && !candidate.includes('/invoices/')) return candidate;
    }
  } catch (err) {
    console.warn('[NimbusPost Label Generation Notice]:', err.response?.data?.message || err.message);
  }
  return null;
}

/**
 * Cancel shipment or unshipped NEW order in NimbusPost API.
 * - If an AWB exists, calls POST /v1/shipments/cancel with { awb }.
 * - If no AWB exists (order still sitting in NEW status) or shipment cancel fails,
 *   attempts POST /v1/orders/cancel using the NimbusPost order_id / shipment_id.
 * @param {string} awbCode
 * @param {object} [opts]
 * @param {string|number} [opts.orderId]
 * @param {string|number} [opts.shipmentId]
 * @returns {Promise<{success: boolean, message: string}>}
 */
async function cancelNimbusPostOrder(awbCode, opts = {}) {
  const cleanAwb = awbCode ? String(awbCode).trim() : '';
  const orderId = opts?.orderId ? String(opts.orderId).trim() : '';
  const shipmentId = opts?.shipmentId ? String(opts.shipmentId).trim() : '';

  if (!cleanAwb && !orderId && !shipmentId) {
    return { success: false, message: 'No AWB, orderId, or shipmentId provided' };
  }

  try {
    const token = await getNimbusToken();
    if (!token) {
      console.log('[NimbusPost] Simulating order cancellation:', { cleanAwb, orderId, shipmentId });
      return { success: true, message: 'Simulated cancellation' };
    }

    const headers = {
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    };

    let awbCancelled = false;
    let awbCancelMsg = '';

    // 1. Shipped order (has AWB) → /v1/shipments/cancel
    // Note: On NimbusPost, cancelling the AWB moves the order from "Pickups" back to "New".
    // Do NOT return early here when we also have an orderId/shipmentId — proceed to Step 2
    // so the unshipped order itself is also cancelled out of the "New" tab.
    if (cleanAwb) {
      try {
        const res = await axios.post('https://api.nimbuspost.com/v1/shipments/cancel', {
          awb: cleanAwb
        }, { headers, timeout: 10000 });
        console.log(`[NimbusPost Cancel] Shipment cancel response for AWB ${cleanAwb}:`, res.data);
        if (res.data?.status) {
          awbCancelled = true;
          awbCancelMsg = res.data?.message || 'NimbusPost AWB/pickup cancelled';
        } else {
          awbCancelMsg = res.data?.message || 'NimbusPost AWB cancel returned false';
        }
      } catch (shipErr) {
        awbCancelMsg = shipErr.response?.data?.message || shipErr.message;
        console.warn('[NimbusPost Shipment Cancel Error]:', shipErr.response?.data || awbCancelMsg);
      }
    }

    // 2. Always attempt to cancel the order itself out of NimbusPost's "New" tab
    if (orderId || shipmentId) {
      const payload = orderId ? { order_id: orderId } : { shipment_id: shipmentId };
      try {
        const orderRes = await axios.post('https://api.nimbuspost.com/v1/orders/cancel', payload, {
          headers,
          timeout: 10000
        });
        console.log('[NimbusPost Cancel] Order cancel response:', payload, orderRes.data);
        if (orderRes.data?.status) {
          return {
            success: true,
            message: awbCancelled
              ? `${awbCancelMsg}; order removed from New`
              : (orderRes.data?.message || 'NimbusPost order cancelled')
          };
        }
        return {
          success: awbCancelled,
          message: awbCancelled
            ? `${awbCancelMsg} (moved to New; order cancel API did not confirm: ${orderRes.data?.message || 'unknown'})`
            : (orderRes.data?.message || 'NimbusPost did not confirm order cancellation — please cancel manually in NimbusPost dashboard')
        };
      } catch (orderErr) {
        const msg = orderErr.response?.data?.message || orderErr.message;
        console.warn('[NimbusPost Order Cancel Error]:', orderErr.response?.status, orderErr.response?.data || msg);
        return {
          success: awbCancelled,
          message: awbCancelled
            ? `${awbCancelMsg} (moved to New; order cancel endpoint returned ${orderErr.response?.status || msg} — cancel manually from New tab if needed)`
            : `NimbusPost order cancel failed (${msg}) — please cancel manually in NimbusPost dashboard`
        };
      }
    }

    if (awbCancelled) {
      return {
        success: true,
        message: `${awbCancelMsg} (no orderId stored to cancel from New tab)`
      };
    }

    return {
      success: false,
      message: awbCancelMsg || 'NimbusPost shipment cancel failed and no orderId was stored — please cancel manually in NimbusPost dashboard'
    };
  } catch (err) {
    console.warn('[NimbusPost Cancel Error]:', err.response?.data?.message || err.message);
    return { success: false, message: err.response?.data?.message || err.message };
  }
}

/**
 * Submit an NDR action (re-attempt / change address / rto) to NimbusPost API
 * @param {object} params
 * @param {string} params.awbCode
 * @param {'re-attempt'|'change_address'|'rto'} [params.action]
 * @param {string} [params.reAttemptDate] YYYY-MM-DD
 * @param {string} [params.phone]
 * @param {string} [params.address]
 * @returns {Promise<{success: boolean, message: string, simulated?: boolean}>}
 */
async function submitNimbusNdrAction({ awbCode, action = 're-attempt', reAttemptDate, phone, address }) {
  if (!awbCode) return { success: false, message: 'No AWB provided' };
  const cleanAwb = String(awbCode).trim();
  const normalizedAction = action === 'rto' ? 'rto' : (address ? 'change_address' : 're-attempt');
  const nextDay = reAttemptDate || new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

  try {
    const token = await getNimbusToken();
    if (!token) {
      console.log(`[NimbusPost NDR] Simulated ${normalizedAction} for AWB ${cleanAwb}`);
      return { success: true, simulated: true, message: `NimbusPost NDR ${normalizedAction} queued (offline mode)` };
    }

    const actionData = {};
    if (normalizedAction === 're-attempt') {
      actionData.re_attempt_date = nextDay;
    } else if (normalizedAction === 'change_address') {
      if (address) actionData.address = String(address).trim();
      if (phone) actionData.phone = String(phone).replace(/\D/g, '').slice(-10);
      actionData.re_attempt_date = nextDay;
    }

    const payload = [
      {
        awb: cleanAwb,
        action: normalizedAction,
        action_data: actionData
      }
    ];

    const res = await axios.post('https://api.nimbuspost.com/v1/ndr/action', payload, {
      headers: {
        'Authorization': `Bearer ${token}`,
        'Content-Type': 'application/json'
      },
      timeout: 12000
    });

    console.log(`[NimbusPost NDR] Action '${normalizedAction}' response for AWB ${cleanAwb}:`, res.data);
    return {
      success: Boolean(res.data?.status),
      message: res.data?.message || `NimbusPost NDR '${normalizedAction}' submitted`
    };
  } catch (err) {
    console.warn('[NimbusPost NDR Error]:', err.response?.data?.message || err.message);
    return { success: false, message: err.response?.data?.message || err.message };
  }
}

module.exports = {
  getNimbusToken,
  fetchLiveNimbusRates,
  getRealisticNimbusQuotes,
  createOrderInNimbusPost,
  generateNimbusPostLabel,
  cancelNimbusPostOrder,
  submitNimbusNdrAction
};
