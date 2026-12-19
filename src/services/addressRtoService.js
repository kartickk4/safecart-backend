/**
 * addressRtoService.js
 * Intelligent Indian Address Verification & Predictive RTO Risk Engine.
 * Analyzes address completeness, landmark presence, PIN-code tier, and COD risk factors
 * to save merchants thousands of rupees in avoidable RTO freight fees.
 */

const { getPincodeInfo } = require('./carrierRateService');

/**
 * Verify Indian recipient address quality & calculate RTO probability
 * @param {Object} params
 * @param {string} params.address - Full address line
 * @param {string} params.pincode - 6-digit PIN code
 * @param {string} params.paymentMode - 'cod' or 'prepaid'
 * @param {number} params.amount - Order cash value
 * @param {string} [params.phone] - 10-digit mobile number
 * @returns {Object} Comprehensive address & RTO audit report
 */
function verifyAddressAndPredictRto({ address = '', pincode = '', paymentMode = 'cod', amount = 0, phone: _phone = '' }) {
  const cleanAddr = String(address || '').trim();
  const cleanPin = String(pincode || '').replace(/\D/g, '').slice(0, 6);
  const isCod = paymentMode?.toLowerCase() === 'cod';
  const orderAmount = Number(amount) || 0;

  // 1. PIN code verification
  const isValidPincode = cleanPin.length === 6 && /^[1-9][0-9]{5}$/.test(cleanPin);
  const pinInfo = isValidPincode ? getPincodeInfo(cleanPin) : { zone: 'unknown', label: 'Unverified Pincode' };

  // 2. Structural address feature detection
  const hasPremise = /\b(flat|house|h\.no|plot|door|room|floor|bldg|building|block|sector|lane|street|road|gali|nagar|colony|apt|apartment|enclave|society|kunj|vihar|phase|cross)\b/i.test(cleanAddr) || /\d+[/-]\w+/i.test(cleanAddr);
  
  const hasLandmark = /\b(near|opp|opposite|behind|beside|front|next to|circle|chowk|mandir|temple|mosque|masjid|church|hospital|school|college|mall|market|bazaar|station|metro|bridge|petrol|pump|post office|park|stand|gate|corner)\b/i.test(cleanAddr);
  
  const isSufficientLength = cleanAddr.length >= 22;
  const wordCount = cleanAddr.split(/\s+/).filter(Boolean).length;
  const hasEnoughWords = wordCount >= 4;

  // 3. Address Completeness Score (0 - 100)
  let addressScore = 0;
  if (isValidPincode) addressScore += 25;
  if (hasPremise) addressScore += 25;
  if (hasLandmark) addressScore += 25;
  if (isSufficientLength && hasEnoughWords) addressScore += 25;

  // 4. Missing Components List
  const missingElements = [];
  if (!isValidPincode) missingElements.push('Valid 6-digit PIN code');
  if (!hasPremise) missingElements.push('House/Flat/Plot number or street');
  if (!hasLandmark) missingElements.push('Nearby landmark (e.g. Near Temple, Opp Market)');
  if (!isSufficientLength) missingElements.push('Complete area / locality details');

  // 5. Predictive RTO Risk Calculation
  // Base RTO: Prepaid baseline ~4-6%, COD baseline ~16-18%
  let rtoRiskPct = isCod ? 18 : 5;

  if (!hasLandmark) {
    rtoRiskPct += isCod ? 16 : 4; // Delivery riders frequently log fake NDR without landmark
  }
  if (!hasPremise) {
    rtoRiskPct += isCod ? 14 : 3;
  }
  if (!isValidPincode) {
    rtoRiskPct += 35;
  }
  if (isCod && orderAmount > 2000) {
    // High-ticket COD has higher buyer hesitation / refusal rate
    rtoRiskPct += Math.min(15, Math.round((orderAmount - 2000) / 500) * 3);
  }
  if (pinInfo.zone === 'tier3') {
    rtoRiskPct += isCod ? 8 : 2;
  }

  // Cap between 4% and 88%
  rtoRiskPct = Math.max(4, Math.min(88, rtoRiskPct));

  // Risk Classification
  let riskLevel = 'LOW';
  let badgeColor = 'emerald';
  let riskLabel = '🟢 Low RTO Risk (High Delivery Success)';
  let recommendation = 'Address looks solid! Ready for instant 1-click dispatch.';

  if (rtoRiskPct >= 35) {
    riskLevel = 'HIGH';
    badgeColor = 'rose';
    riskLabel = '🔴 High RTO Risk (Action Recommended)';
    if (isCod) {
      recommendation = hasLandmark 
        ? 'High-ticket COD order: Recommend collecting a ₹50-₹100 UPI commitment token before shipping.'
        : 'Missing landmark on COD parcel! Courier riders frequently mark fake rejections here. Nudge customer for landmark or ₹50 advance.';
    } else {
      recommendation = 'Address appears incomplete. Ask customer to verify their street & landmark before carrier pickup.';
    }
  } else if (rtoRiskPct >= 20) {
    riskLevel = 'MEDIUM';
    badgeColor = 'amber';
    riskLabel = '🟡 Moderate RTO Risk';
    recommendation = !hasLandmark
      ? 'Adding a nearby landmark will reduce rider delivery failures by ~40%.'
      : 'Standard parcel. Standard delivery attempt protocols apply.';
  }

  return {
    isValidPincode,
    pincode: cleanPin,
    zone: pinInfo.zone,
    zoneLabel: pinInfo.label,
    addressScore,
    hasLandmark,
    hasPremise,
    missingElements,
    rtoRiskPct,
    riskLevel,
    riskLabel,
    badgeColor,
    recommendation,
    isCod,
    deliveryProbability: 100 - rtoRiskPct
  };
}

/**
 * Predict RTO risk using address completeness + real historical buyer order outcomes on SecureKaro.
 * Only aggregate counts are returned — never exposes another seller's order details or PII.
 */
async function predictRtoWithHistory({ address = '', pincode = '', paymentMode = 'cod', amount = 0, phone = '' }) {
  const base = verifyAddressAndPredictRto({ address, pincode, paymentMode, amount, phone });
  const cleanPhone = String(phone || '').replace(/\D/g, '').slice(-10);

  let buyerHistory = {
    hasHistory: false,
    deliveredCount: 0,
    rtoCount: 0,
    totalOrders: 0
  };

  let rtoRiskPct = base.rtoRiskPct;
  const reasons = [...(base.missingElements || [])];

  if (cleanPhone.length === 10) {
    try {
      const Shipment = require('../models/Shipment');
      const phoneRegex = new RegExp(`${cleanPhone}$`);
      const stats = await Shipment.aggregate([
        { $match: { receiverPhone: phoneRegex } },
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            deliveredCount: {
              $sum: {
                $cond: [{ $in: ['$status', ['Delivered', 'Released']] }, 1, 0]
              }
            },
            rtoCount: {
              $sum: {
                $cond: [
                  {
                    $or: [
                      { $eq: ['$status', 'Undelivered'] },
                      { $eq: ['$ndrStatus', 'RTO_Initiated'] }
                    ]
                  },
                  1,
                  0
                ]
              }
            }
          }
        }
      ]);

      if (stats.length > 0 && stats[0].totalOrders > 0) {
        buyerHistory = {
          hasHistory: true,
          deliveredCount: stats[0].deliveredCount || 0,
          rtoCount: stats[0].rtoCount || 0,
          totalOrders: stats[0].totalOrders || 0
        };

        if (buyerHistory.rtoCount >= 2) {
          rtoRiskPct += 30;
          reasons.unshift(`Buyer has ${buyerHistory.rtoCount} past RTO/undelivered orders on SecureKaro`);
        } else if (buyerHistory.rtoCount === 1) {
          rtoRiskPct += 14;
          reasons.unshift('Buyer has 1 past RTO/undelivered order on SecureKaro');
        } else if (buyerHistory.deliveredCount >= 2) {
          rtoRiskPct -= 10;
          reasons.push(`Trusted buyer (${buyerHistory.deliveredCount} successful deliveries)`);
        }
      }
    } catch (histErr) {
      console.warn('[RTO Predictor History Note]:', histErr.message);
    }
  }

  rtoRiskPct = Math.max(4, Math.min(92, Math.round(rtoRiskPct)));

  let riskLevel = 'LOW';
  let badgeColor = 'emerald';
  let riskLabel = 'Low RTO Risk';
  let recommendation = base.recommendation;

  if (rtoRiskPct >= 35) {
    riskLevel = 'HIGH';
    badgeColor = 'rose';
    riskLabel = 'High RTO Risk';
    if (buyerHistory.rtoCount >= 2) {
      recommendation = 'Repeat RTO buyer detected. Strongly recommend Prepaid payment or ₹100 advance before shipping.';
    } else if (base.isCod) {
      recommendation = base.hasLandmark
        ? 'High-risk COD order. Consider confirming with buyer on WhatsApp or collecting a small prepaid advance.'
        : 'Missing landmark on COD order. Ask buyer for landmark or switch to Prepaid before dispatch.';
    } else {
      recommendation = 'Incomplete address detected. Verify street & landmark with buyer before pickup.';
    }
  } else if (rtoRiskPct >= 20) {
    riskLevel = 'MEDIUM';
    badgeColor = 'amber';
    riskLabel = 'Moderate RTO Risk';
    recommendation = !base.hasLandmark
      ? 'Adding a nearby landmark can noticeably reduce failed delivery attempts.'
      : 'Moderate risk — send tracking confirmation and keep buyer phone verified.';
  } else {
    recommendation = buyerHistory.deliveredCount >= 2
      ? 'Reliable buyer history and solid address. Good to dispatch.'
      : 'Address looks solid! Ready for instant dispatch.';
  }

  return {
    ...base,
    rtoRiskPct,
    riskLevel,
    riskLabel,
    badgeColor,
    recommendation,
    reasons,
    buyerHistory,
    deliveryProbability: 100 - rtoRiskPct
  };
}

module.exports = {
  verifyAddressAndPredictRto,
  predictRtoWithHistory
};

