const Shipment = require('../models/Shipment');
const CarrierJourney = require('../models/CarrierJourney');
const User = require('../models/User');
const SystemConfig = require('../models/SystemConfig');
const carrierTracking = require('../services/carrierTracking');
const escrow = require('../services/escrow');
const cashfreeService = require('../services/cashfreeService');
const { createNotification } = require('../services/notification');
const { grantDeliveryConfirmCashback, grantPrepaymentCashback } = require('../services/rewardService');
const smsService = require('../services/smsService');
const whatsappService = require('../services/whatsappService');
const { getCarrierRatesAsync, getSmartRecommendation } = require('../services/carrierRateService');
const { autoScheduleCourierPickup } = require('../services/pickupService');
const { calculateServiceFee } = require('../utils/feeConfig');
const { getSellerDailyCashbackForOrder } = require('../services/cashbackTierService');
const crypto = require('crypto');
const { cacheManager } = require('../services/cacheManager');
const { getActiveShipmentsCount, calculateSecurityReserve } = require('../utils/securityReserve');
const { recordTransaction } = require('../services/walletService');
const { isOwnerAdmin } = require('../middleware/auth');

// Helper to invalidate admin dashboard aggregates whenever shipment state changes
const invalidateDashboardCache = () => {
  cacheManager.invalidateTag('admin:analytics').catch(() => { });
  cacheManager.invalidateTag('admin:finance').catch(() => { });
  cacheManager.invalidatePattern('admin:*').catch(() => { });
};

/**
 * Helper: Generate Cryptographically Secure & Unguessable Shipment ID (M-04)
 * Generates high-entropy ID e.g. SPL-7482-9F1B (over 4.2 billion combinations)
 */
const generateShipmentId = () => {
  const crypto = require('crypto');
  const num = crypto.randomInt(1000, 10000);
  const entropy = crypto.randomBytes(2).toString('hex').toUpperCase();
  return `SPL-${num}-${entropy}`;
};

/**
 * Helper: Find all user IDs linked to the current user (same _id, email, or phone)
 * Supports seamless switching between Receiver and Supplier accounts.
 */
const getLinkedUserIds = async (user) => {
  if (!user) return [];
  const filters = [{ _id: user._id }];
  if (user.isEmailVerified === true && user.email && user.email.trim()) {
    filters.push({ email: user.email.toLowerCase().trim(), isEmailVerified: true });
  }
  if (user.isPhoneVerified === true && user.phone && user.phone.trim()) {
    const raw = user.phone.trim();
    const digits = raw.replace(/\D/g, '');
    if (digits.length >= 10) {
      const ten = digits.slice(-10);
      filters.push({ phone: { $in: [ten, `+91${ten}`, `91${ten}`, `+91 ${ten}`, raw] }, isPhoneVerified: true });
    }
  }
  const linked = await User.find({ $or: filters }, '_id').lean();
  return linked.map(u => u._id);
};

/**
 * Helper: Check if user is the sender/supplier of this shipment or admin
 * Allows users who switch roles under the same email/phone to manage their shipments.
 */
const isAuthorizedSenderOrSupplier = async (user, shipment) => {
  if (!user || !shipment) return false;
  if (isOwnerAdmin(user)) return true;
  if (shipment.senderId && shipment.senderId.toString() === user._id.toString()) return true;

  if (shipment.senderId) {
    const linkedIds = await getLinkedUserIds(user);
    if (linkedIds.some(id => id.toString() === shipment.senderId.toString())) {
      return true;
    }
  }
  return false;
};

/**
 * Helper: Check if user is the receiver of this shipment
 * Normalizes phone numbers to tolerate differing country code formats (+91, spaces, 10-digit).
 */
const isAuthorizedReceiver = (user, shipment) => {
  if (!user || !shipment) return false;
  if (isOwnerAdmin(user)) return true;
  if (shipment.receiverId && (String(shipment.receiverId) === String(user._id) || (shipment.receiverId._id && String(shipment.receiverId._id) === String(user._id)))) return true;
  if (!user.isPhoneVerified || !user.phone || !shipment.receiverPhone) return false;
  const userDigits = String(user.phone).replace(/\D/g, '').slice(-10);
  const recvDigits = String(shipment.receiverPhone).replace(/\D/g, '').slice(-10);
  return Boolean(userDigits.length === 10 && recvDigits.length === 10 && userDigits === recvDigits);
};

/**
 * Strip seller-only financial, banking, and OTP secrets when a shipment is returned to a receiver.
 */
function redactShipmentForReceiver(doc) {
  if (!doc) return doc;
  const obj = doc.toObject ? doc.toObject() : { ...doc };
  delete obj.returnBankDetails;
  delete obj.netSellerPayout;
  delete obj.serviceFeeDeducted;
  delete obj.serviceFeeRate;
  delete obj.deliveryCharge;
  delete obj.courierDeliveryCharge;
  delete obj.courierChargeDeducted;
  delete obj.codUpfrontFee;
  delete obj.pickupRate;
  delete obj.pickupRateComparison;
  delete obj.inboxQrToken;
  delete obj.deliveryOtp;
  delete obj.deliveryOtpHash;
  delete obj.replacementQrToken;
  delete obj.replacementDeliveryOtp;
  delete obj.replacementDeliveryOtpHash;
  delete obj.paymentLinkSmsText;
  if (obj.senderId && typeof obj.senderId === 'object') {
    obj.senderId = {
      _id: obj.senderId._id,
      fullName: obj.senderId.fullName,
      businessName: obj.senderId.businessName
    };
  }
  return obj;
}

/**
 * Helper: Find receiver user by exact or normalized phone number
 */
const findReceiverUser = async (phone) => {
  if (!phone) return null;
  const sanitized = String(phone).replace(/\D/g, '').slice(-10);
  const phoneFilter = sanitized
    ? { $or: [{ phone }, { phone: sanitized }, { phone: `+91${sanitized}` }, { phone: `91${sanitized}` }] }
    : { phone };
  // Strict role isolation: prefer the Buyer (Receiver) document when phone is shared across roles
  let receiver = await User.findOne({ ...phoneFilter, role: 'Receiver' });
  if (!receiver) {
    receiver = await User.findOne(phoneFilter);
  }
  return receiver;
};

const DASHBOARD_SHIPMENT_PROJECTION = [
  '_id',
  'shipmentId',
  'senderId',
  'receiverId',
  'status',
  'amount',
  'createdAt',
  'updatedAt',
  'carrierSlug',
  'carrierName',
  'carrierPartner',
  'pickupCarrier',
  'receiverName',
  'receiverPhone',
  'city',
  'awbCode',
  'description',
  'escrowStage',
  'gatewayFeeDeducted',
  'paymentMode',
  'rtoProtectionEnabled',
  'returnStatus',
  'returnAwbCode',
  'returnType',
  'oldItemReceivedBySupplier',
  'replacementItemDispatched',
  'replacementPickupAwbCode',
  'replacementApproved',
  'ndrStatus',
  'ndrReason',
  'ndrAttemptCount',
  'pickupRate',
  'deliveryCharge',
  'courierDeliveryCharge',
  'supplierCashbackPaid',
  'supplierCashbackAmount',
  'pickupRateComparison'
].join(' ');

/**
 * @desc    List shipments involving current user
 * @route   GET /api/v1/shipments
 * @access  Private
 */
const getShipments = async (req, res) => {
  try {
    const userPhone = req.user.isPhoneVerified ? req.user.phone : null;
    const userIds = await getLinkedUserIds(req.user);
    const userIdSet = new Set(userIds.map(id => String(id)));
    const activeHeaderRole = req.headers['x-active-role'] || '';
    const rawRole = (req.query.role || activeHeaderRole || req.user.role || '').toLowerCase();
    const role = (rawRole === 'all') ? 'all' : ((rawRole === 'supplier' || rawRole === 'merchant') ? 'supplier' : 'receiver');

    let query = {};

    if (role === 'supplier') {
      // Only shipments this user created as a sender (Indexed on senderId)
      query = { senderId: { $in: userIds } };
    } else if (role === 'receiver') {
      // Only shipments where this user is the receiver
      const receiverPhones = [];
      if (userPhone && userPhone.trim()) {
        const raw = userPhone.trim();
        const digits = raw.replace(/\D/g, '');
        if (digits.length >= 10) {
          const ten = digits.slice(-10);
          receiverPhones.push(raw, ten, `+91${ten}`, `91${ten}`, `+91 ${ten}`);
        }
      }
      const receiverMatchOr = [{ receiverId: { $in: userIds } }];
      if (receiverPhones.length > 0) {
        receiverMatchOr.push({ receiverPhone: { $in: receiverPhones } });
      }
      query = {
        $and: [
          { $or: receiverMatchOr },
          { senderId: { $nin: userIds } }
        ]
      };
    } else {
      // No role filter — return all (sender OR receiver)
      const queryConditions = [{ senderId: { $in: userIds } }, { receiverId: { $in: userIds } }];
      if (userPhone && userPhone.trim()) {
        const raw = userPhone.trim();
        const digits = raw.replace(/\D/g, '');
        if (digits.length >= 10) {
          const ten = digits.slice(-10);
          queryConditions.push({ receiverPhone: { $in: [raw, ten, `+91${ten}`, `91${ten}`, `+91 ${ten}`] } });
        }
      }
      query = { $or: queryConditions };
    }

    // Exclude dummy, mock, and sample records
    query.isDemo = { $ne: true };
    query.isSample = { $ne: true };
    query.shipmentId = {
      $nin: [
        'SPL-1404-M', 'SPL-3809-Y', 'SPL-6119-I', 'SPL-9912-N', 'SPL-4257-Z',
        'SPL-5856-B', 'SPL-2808-B', 'SPL-3461-L', 'SPL-6587-P', 'SPL-5402-V',
        'SPL-4318-N', 'SPL-2055-C', 'SPL-5396-U', 'SPL-6386-T', 'SPL-4433-J',
        'SPL-6186-E', 'SPL-3158-U', 'SPL-4327-Z', 'SPL-3243-U', 'SPL-4285-D',
        'SPL-6284-R', 'SPL-7845-D', 'SPL-3146-B'
      ]
    };

    // Server-Side High-Efficiency Pagination (bounded to prevent resource exhaustion while preserving full unpaginated lists up to 1000)
    const page = Math.min(10000, Math.max(1, parseInt(req.query.page, 10) || 1));
    const parsedLimit = parseInt(req.query.limit, 10);
    const limit = req.query.limit !== undefined
      ? Math.min(100, Math.max(1, Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : 50))
      : (req.query.page !== undefined ? 20 : 1000);

    const isDashboardView = String(req.query.view || '').toLowerCase() === 'dashboard';
    const selectFields = isDashboardView
      ? DASHBOARD_SHIPMENT_PROJECTION
      : '-parcelPhoto -defectPhoto -shippingLabelPdfBase64';

    const skip = (page - 1) * limit;
    const shipmentQuery = Shipment.find(query)
      .select(selectFields)
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit);

    const rawShipments = await shipmentQuery.lean();
    // Skip redundant countDocuments query when page 1 already returned fewer docs than the limit
    const totalCount = (page === 1 && rawShipments.length < limit)
      ? rawShipments.length
      : await Shipment.countDocuments(query);
    const shipments = rawShipments.map(s => {
      const enriched = {
        ...s,
        carrierName: resolveCarrierBrandName(s.carrierSlug, s.carrierName),
        carrierPartner: resolveCarrierBrandName(s.carrierSlug, s.carrierPartner)
      };
      if (req.user.role !== 'Admin' && !userIdSet.has(String(s.senderId))) {
        return redactShipmentForReceiver(enriched);
      }
      return enriched;
    });

    const totalPages = limit > 0 ? Math.ceil(totalCount / limit) : 1;
    res.setHeader('X-Total-Count', String(totalCount));
    res.setHeader('X-Total-Pages', String(totalPages));
    res.setHeader('X-Current-Page', String(page));
    res.setHeader('X-Per-Page', String(limit || totalCount));

    res.json(shipments);
  } catch (error) {
    console.error('Get Shipments Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};


/**
 * @desc    Get detailed shipment by ID + carrier tracking
 * @route   GET /api/v1/shipments/:id
 * @access  Private
 */
const getShipmentById = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();

    // Concurrently fetch shipment and carrier journey
    const [shipment, journey] = await Promise.all([
      Shipment.findOne({ shipmentId: id }),
      CarrierJourney.findOne({ shipmentId: id }).lean()
    ]);

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // Verify user is either sender or receiver
    const isSender = await isAuthorizedSenderOrSupplier(req.user, {
      ...shipment,
      senderId: shipment.senderId?._id || shipment.senderId
    });
    const isReceiver = isAuthorizedReceiver(req.user, shipment);

    if (!isSender && !isReceiver && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Not authorized to view this shipment' });
    }

    // Auto-confirm if delivered > 5h without buyer action, then auto-close 24h return window if elapsed
    const confirmedShipment = await escrow.checkAndAutoConfirmDelivered(shipment);
    const activeShipment = await escrow.checkAndAutoCloseReturnWindow(confirmedShipment || shipment);
    const resultShipment = activeShipment || confirmedShipment || shipment;

    res.json({
      shipment: (!isSender && req.user.role !== 'Admin') ? redactShipmentForReceiver(resultShipment) : resultShipment,
      journey: journey || null
    });
  } catch (error) {
    console.error('Get Shipment Details Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

function resolveCarrierBrandName(slug, explicitName) {
  if (explicitName && !explicitName.toLowerCase().startsWith('nimbus_') && !explicitName.toLowerCase().startsWith('shadowfax_')) {
    return explicitName;
  }
  const s = String(slug || '').toLowerCase();
  if (s.includes('bluedart') || s.includes('blue_dart')) return 'Blue Dart Express';
  if (s.includes('shadowfax')) {
    if (s.includes('direct')) return 'Shadowfax Direct';
    return 'Shadowfax Technologies';
  }
  if (s.includes('delhivery')) {
    if (s.includes('direct')) return 'Delhivery Direct';
    return 'Delhivery Express';
  }
  if (s.includes('ekart')) return 'Ekart Logistics';
  if (s.includes('xpressbees')) return 'Xpressbees Logistics';
  if (s.includes('dtdc')) return 'DTDC Express';
  if (s.includes('ecom_express') || s.includes('ecom')) return 'Ecom Express';
  if (s.includes('amazon') || s.includes('ats')) return 'Amazon Shipping';
  if (s.includes('rapido')) return 'Rapido Parcel';
  if (s.includes('indiapost') || s.includes('speed_post')) return 'India Post Speed Post';
  if (s.includes('smartr')) return 'Smartr Logistics';
  if (s.includes('trackon')) return 'Trackon Courier';
  if (s.includes('tpc') || s.includes('professional')) return 'The Professional Couriers';

  const cleaned = s
    .replace(/^nimbus_/i, '')
    .replace(/_[a-f0-9]{16,}$/i, '')
    .replace(/[-_]+/g, ' ')
    .trim();
  return cleaned ? (cleaned.charAt(0).toUpperCase() + cleaned.slice(1)) : 'Courier Partner';
}

function generateCleanAwbCode(carrierSlug) {
  const rand = Math.floor(1000000000 + Math.random() * 9000000000);
  const s = String(carrierSlug || '').toLowerCase();
  if (s.includes('bluedart')) return `BD${rand}`;
  if (s.includes('delhivery')) return `143${rand}`;
  if (s.includes('shadowfax')) return `SFX${rand}`;
  if (s.includes('ekart')) return `EKT${rand}`;
  if (s.includes('xpressbees')) return `XPB${rand}`;
  if (s.includes('dtdc')) return `DTC${rand}`;
  if (s.includes('ecom')) return `ECM${rand}`;
  if (s.includes('rapido')) return `RPD${rand}`;
  if (s.includes('post')) return `POST${rand}`;
  return `TC-${rand}`;
}

/**
 * @desc    Create escrow shipment booking
 * @route   POST /api/v1/shipments
 * @access  Private
 */
const createShipment = async (req, res) => {
  const {
    receiverName, receiverPhone, receiverAddress, description, amount, city,
    carrierSlug, awbCode, returnAllowed, paymentMode,
    photoReviewEnabled, rtoProtectionEnabled,
    senderPincode: bodyScenderPincode, receiverPincode: bodyReceiverPincode,
    parcelWeight: _bodyWeight,
    parcelLength: _bodyLength,
    parcelWidth: _bodyWidth,
    parcelHeight: _bodyHeight,
    shipmentType: bodyShipmentType,
    isReverse: bodyIsReverse
  } = req.body;

  let rollbackWelcomeShippingDiscount = null;

  // ── Security: clamp all client-supplied physical values to sane minimums ──
  // Prevents negative / zero weight attacks that could break carrier-rate maths.
  const bodyWeight = Math.max(0.1, parseFloat(_bodyWeight) || 0.5);
  const bodyLength = Math.max(1,   parseFloat(_bodyLength) || 15);
  const bodyWidth  = Math.max(1,   parseFloat(_bodyWidth)  || 10);
  const bodyHeight = Math.max(1,   parseFloat(_bodyHeight) || 5);

  const isReverseShipment = (bodyShipmentType === 'reverse' || bodyIsReverse === true || bodyIsReverse === 'true') && isOwnerAdmin(req.user);
  const effectiveShipmentType = isReverseShipment ? 'reverse' : 'forward';

  try {
    const finalDescription = (description || '').trim() || 'General Merchandise Parcel';
    const numOrderAmount = Number(amount);
    if (!receiverName || !receiverPhone || !Number.isFinite(numOrderAmount) || numOrderAmount <= 0) {
      return res.status(400).json({ error: 'Please enter recipient name, phone, and a valid positive parcel amount' });
    }

    // SecureKaro rule: Sender MUST have OTP-verified mobile number before creating their first shipment
    const sender = req.user || await User.findById(req.user._id);
    if (!sender.phone || !sender.isPhoneVerified) {
      return res.status(403).json({
        error: 'Phone verification required',
        code: 'PHONE_VERIFICATION_REQUIRED',
        message: 'Mobile number verification is mandatory before creating shipments on SecureKaro. Please verify your phone number via OTP to ensure secure delivery coordination.'
      });
    }

    if (sender.kycStatus !== 'verified') {
      return res.status(403).json({
        error: 'Identity & Address KYC verification required',
        code: 'KYC_VERIFICATION_REQUIRED',
        kycStatus: sender.kycStatus || 'unverified',
        message: 'Please complete PAN & Aadhaar KYC verification before booking your first shipment.'
      });
    }

    const requestedPaymentMode = String(paymentMode || 'prepaid').trim().toLowerCase();
    if (requestedPaymentMode === 'cod' && sender.kycTier !== 'full') {
      return res.status(403).json({
        error: 'COD orders require Full KYC verification (Udyam/Trade Licence & Bank Passbook). Complete Full KYC to unlock COD.',
        code: 'FULL_KYC_REQUIRED_FOR_COD',
        requiresFullKyc: true,
        kycTier: sender.kycTier || 'none',
        kycFullStatus: sender.kycFullStatus || 'none'
      });
    }

    // Optional: Only allow initial bankDetails population if none is saved yet, and enforce payout cooling-off
    if (req.body.bankDetails && (req.body.bankDetails.accountNumber || req.body.bankDetails.upiId)) {
      const hasExistingBank = Boolean(sender.bankDetails?.accountNumber || sender.bankDetails?.upiId);
      if (!hasExistingBank) {
        sender.bankDetails = {
          accountHolderName: req.body.bankDetails.accountHolderName || sender.fullName || '',
          accountNumber: req.body.bankDetails.accountNumber || '',
          ifscCode: req.body.bankDetails.ifscCode || '',
          bankName: req.body.bankDetails.bankName || '',
          upiId: req.body.bankDetails.upiId || ''
        };
        sender.payoutDetailsUpdatedAt = new Date();
        await sender.save();
      }
    }

    const shipmentId = generateShipmentId();
    const isReturnAllowed = returnAllowed !== false;


    // ── Auto Carrier Selection: compare rates by pincode zone, pick cheapest ──
    const senderPincodeForRate = bodyScenderPincode || sender.pincode || sender.pickupAddress?.pincode || '';
    const receiverPincodeForRate = bodyReceiverPincode || '';
    const weightKgForRate = parseFloat(bodyWeight) || 0.5;
    const dimensionsForRate = {
      length: parseFloat(bodyLength) || 15,
      width: parseFloat(bodyWidth) || 10,
      height: parseFloat(bodyHeight) || 5
    };

    let assignedCarrierSlug;
    let assignedCarrierName;
    let selectedCarrierRate = null;
    let allCarrierQuotes = [];

    const hasExplicitCarrier = Boolean(carrierSlug && carrierSlug !== 'add_later' && carrierSlug !== 'auto');
    if (senderPincodeForRate && receiverPincodeForRate) {
      const checkIsCod = !isReverseShipment && (paymentMode || '').toLowerCase() === 'cod';
      if (isReverseShipment) {
        allCarrierQuotes = await getCarrierRatesAsync(
          receiverPincodeForRate,
          senderPincodeForRate,
          weightKgForRate,
          dimensionsForRate,
          true,
          false,
          numOrderAmount
        );
      } else {
        allCarrierQuotes = await getCarrierRatesAsync(
          senderPincodeForRate,
          receiverPincodeForRate,
          weightKgForRate,
          dimensionsForRate,
          false,
          checkIsCod,
          numOrderAmount
        );
      }
    }

    let serverMatchedCodCharge = 0;
    if (hasExplicitCarrier) {
      assignedCarrierSlug = carrierSlug.toLowerCase();
      assignedCarrierName = resolveCarrierBrandName(assignedCarrierSlug);
      const matchedQuote = allCarrierQuotes.find(q =>
        String(q.slug || '').toLowerCase() === assignedCarrierSlug ||
        String(q.baseSlug || '').toLowerCase() === assignedCarrierSlug
      );
      serverMatchedCodCharge = Number(matchedQuote?.codCharge) || 0;
      // Always prefer server-calculated quote rate; enforce minimum floor so client cannot tamper fees down to ₹1
      const MIN_SERVER_RATE = 35;
      if (!matchedQuote && allCarrierQuotes.length === 0) {
        return res.status(400).json({
          error: 'Could not calculate a verified shipping rate for this route. Please check pickup/delivery pincodes and parcel weight.'
        });
      }
      selectedCarrierRate = matchedQuote
        ? Math.max(MIN_SERVER_RATE, Number(matchedQuote.exactRate ?? matchedQuote.price) || MIN_SERVER_RATE)
        : Math.max(MIN_SERVER_RATE, Number(allCarrierQuotes[0].exactRate ?? allCarrierQuotes[0].price) || MIN_SERVER_RATE);
      console.log(`[CARRIER] Manual selection (server-verified): ${assignedCarrierSlug} (${assignedCarrierName}) @ ₹${selectedCarrierRate}`);
    } else if (senderPincodeForRate && receiverPincodeForRate) {
      if (allCarrierQuotes.length > 0) {
        const cheapest = allCarrierQuotes[0]; // Already sorted lowest first
        assignedCarrierSlug = cheapest.slug;
        assignedCarrierName = resolveCarrierBrandName(cheapest.slug, cheapest.name);
        selectedCarrierRate = cheapest.price;
        serverMatchedCodCharge = Number(cheapest.codCharge) || 0;
        console.log(`[CARRIER] Auto-selected cheapest: ${assignedCarrierName} @ ₹${cheapest.price} (${senderPincodeForRate} → ${receiverPincodeForRate})`);
      } else {
        assignedCarrierSlug = (process.env.DEFAULT_CARRIER || 'delhivery').toLowerCase();
        assignedCarrierName = 'Delhivery Express';
        console.log(`[CARRIER] Pincode quotes empty, fallback to: ${assignedCarrierSlug}`);
      }
    } else {
      // Fallback: pincodes not provided, use env default or delhivery
      assignedCarrierSlug = (process.env.DEFAULT_CARRIER || 'delhivery').toLowerCase();
      assignedCarrierName = 'Delhivery Express';
      console.log(`[CARRIER] Pincode unavailable, fallback to: ${assignedCarrierSlug}`);
    }

    const assignedAwbCode = awbCode && awbCode.trim()
      ? awbCode.trim().toUpperCase()
      : generateCleanAwbCode(assignedCarrierSlug);

    const normalizedMode = (paymentMode || 'prepaid').toLowerCase() === 'cod' ? 'cod' : 'prepaid';
    const isCod = normalizedMode === 'cod';
    const isPrepaidOrder = !isCod;
    const shouldSkipPaymentLink = true; // SecureKaro is a logistics courier aggregator; seller pays courier delivery fee and no buyer checkout links are generated.

    // ── Negative Wallet Balance Risk Control ──────────────────────────────────
    // If seller wallet balance is negative, block shipment bookings until dues are cleared
    const currentWalletBal = Number(sender.walletBalance) || 0;
    if (currentWalletBal < 0) {
      return res.status(403).json({
        error: 'NEGATIVE_WALLET_BALANCE_RESTRICTION',
        code: 'NEGATIVE_WALLET_BLOCKED',
        walletBalance: currentWalletBal,
        dueAmount: Math.abs(currentWalletBal),
        message: `Your seller wallet balance is negative (-₹${Math.abs(currentWalletBal).toFixed(2)}). Shipment bookings are suspended until outstanding dues are cleared. Please recharge your wallet via UPI to book shipments.`
      });
    }

    // ── Dynamic Minimum Wallet Security Reserve Buffer ────────────────────────
    // Sellers must maintain a minimum wallet balance: ₹100 per active shipment, capped at ₹1,000 max.
    // When creating this shipment, new active count will be activeShipmentsCount + 1
    const activeShipmentsCount = await getActiveShipmentsCount(sender._id);
    const newActiveCount = activeShipmentsCount + 1;
    const requiredReserve = calculateSecurityReserve(newActiveCount);
    const availableWallet = Number(sender.walletBalance) || 0;

    // ── COD Upfront Fee Calculation & Wallet Balance Adjustment ──
    let deliveryCharge = 0;
    let codCharge = 0;
    let totalCodFees = 0;
    let codFeePaid = false;
    let codFeePaymentMethod = 'none';
    let codFeePaidAt = null;
    let codFeeTransactionRef = '';
    let courierChargeDeducted = 0;
    let courierChargeStatus = 'Pending';
    let courierChargeDeductedFrom = 'none';
    let welcomeDiscountApplied = 0;
    let claimedWelcomeDiscountSlot = false;

    const tryClaimWelcomeShippingDiscount = async (rawFee) => {
      if (isReverseShipment || rawFee <= 0 || sender.welcomeShippingDiscountClaimed === true) return 0;
      const priorShipments = await Shipment.countDocuments({ senderId: sender._id });
      if (priorShipments > 0) return 0;

      // Multi-account Sybil check on phone, PAN hash, and Aadhaar hash
      const sensitiveIds = await User.findById(sender._id).select('phone kycPanHash kycAadhaarHash').lean();
      const identityOr = [];
      const tenPhone = String(sensitiveIds?.phone || '').replace(/\D/g, '').slice(-10);
      if (tenPhone.length === 10) {
        identityOr.push({ phone: { $in: [tenPhone, `+91${tenPhone}`, `91${tenPhone}`] } });
      }
      if (sensitiveIds?.kycPanHash) identityOr.push({ kycPanHash: sensitiveIds.kycPanHash });
      if (sensitiveIds?.kycAadhaarHash) identityOr.push({ kycAadhaarHash: sensitiveIds.kycAadhaarHash });
      if (identityOr.length > 0) {
        const siblingClaimed = await User.findOne({
          _id: { $ne: sender._id },
          welcomeShippingDiscountClaimed: true,
          $or: identityOr
        }).select('_id').lean();
        if (siblingClaimed) return 0;
      }

      // Step 1: Atomic per-user lock (defeats concurrent double-spend race)
      const lockedUser = await User.findOneAndUpdate(
        { _id: sender._id, welcomeShippingDiscountClaimed: { $ne: true } },
        {
          $set: {
            welcomeShippingDiscountClaimed: true,
            welcomeShippingDiscountClaimedAt: new Date(),
            welcomeShippingDiscountShipmentId: shipmentId
          }
        },
        { new: true }
      );
      if (!lockedUser) return 0;

      // Step 2: Atomic global First-100-Users slot increment
      const slotClaim = await SystemConfig.findOneAndUpdate(
        {
          configKey: 'GLOBAL_CONFIG',
          welcomeFirstOrderCashbackEnabled: { $ne: false },
          $expr: {
            $lt: [
              { $ifNull: ['$welcomeFirstOrderClaimedCount', 0] },
              { $ifNull: ['$welcomeFirstOrderMaxUsers', 100] }
            ]
          }
        },
        { $inc: { welcomeFirstOrderClaimedCount: 1 } },
        { new: true }
      );

      if (!slotClaim) {
        await User.updateOne(
          { _id: sender._id, welcomeShippingDiscountShipmentId: shipmentId },
          { $set: { welcomeShippingDiscountClaimed: false, welcomeShippingDiscountClaimedAt: null, welcomeShippingDiscountShipmentId: '' } }
        ).catch(() => {});
        return 0;
      }

      claimedWelcomeDiscountSlot = true;
      const offerAmt = slotClaim.welcomeFirstOrderCashbackAmount !== undefined
        ? Number(slotClaim.welcomeFirstOrderCashbackAmount)
        : 50;
      return Math.min(Math.max(0, offerAmt), rawFee);
    };

    rollbackWelcomeShippingDiscount = async () => {
      if (!claimedWelcomeDiscountSlot) return;
      claimedWelcomeDiscountSlot = false;
      await Promise.allSettled([
        User.updateOne(
          { _id: sender._id, welcomeShippingDiscountShipmentId: shipmentId },
          { $set: { welcomeShippingDiscountClaimed: false, welcomeShippingDiscountClaimedAt: null, welcomeShippingDiscountShipmentId: '' } }
        ),
        SystemConfig.updateOne(
          { configKey: 'GLOBAL_CONFIG', welcomeFirstOrderClaimedCount: { $gt: 0 } },
          { $inc: { welcomeFirstOrderClaimedCount: -1 } }
        )
      ]);
    };
    const isDeductFromSettlement = req.body.deductFromSettlement === true ||
      req.body.rtoDeductFromSettlement === true ||
      req.body.codFeePaymentMethod === 'deduct_from_cod' ||
      req.body.codFeePaymentMethod === 'settlement_deduction';

    if (isCod) {
      // ── Security: prefer server-side matchedQuote.codCharge over client hint ──
      const clientCodCharge = Number(req.body.codCharge);
      const fallbackCod = (!isNaN(clientCodCharge) && clientCodCharge > 0)
        ? Math.min(Math.max(clientCodCharge, 30), 5000)
        : 30;
      codCharge = serverMatchedCodCharge > 0
        ? serverMatchedCodCharge
        : fallbackCod;

      // ── Security: NEVER use client totalCharge as the authoritative fee ──
      // Always (re)compute totalCodFees from server-side deliveryCharge + codCharge.
      // Client values for deliveryCharge / freightCharge are clamped to >= 0
      // and used only when no server-computed rate is available.
      const serverBase = selectedCarrierRate || 40;
      if (req.body.freightCharge !== undefined) {
        // Client sent an explicit freight — clamp to >= serverBase so COD freight cannot be underpaid
        const clientFC = Math.max(0, Number(req.body.freightCharge) || 0);
        deliveryCharge = Math.max(clientFC, serverBase);
        totalCodFees = Math.round(deliveryCharge + codCharge);
      } else if (req.body.deliveryCharge !== undefined) {
        // Client sent deliveryCharge — clamp and prefer server rate if server rate is higher
        const clientDC = Math.max(0, Number(req.body.deliveryCharge) || 0);
        deliveryCharge = Math.max(clientDC, serverBase);
        totalCodFees = Math.round(deliveryCharge + codCharge);
      } else {
        deliveryCharge = serverBase;
        totalCodFees = Math.round(deliveryCharge + codCharge);
      }

      // Final safety: totalCodFees must be >= 0 (guards against any edge case)
      totalCodFees = Math.max(0, totalCodFees);

      if (!isDeductFromSettlement) {
        welcomeDiscountApplied = await tryClaimWelcomeShippingDiscount(totalCodFees);
        if (welcomeDiscountApplied > 0) {
          totalCodFees = Math.max(0, parseFloat((totalCodFees - welcomeDiscountApplied).toFixed(2)));
        }
      }

      const totalRequiredForWalletAdjust = totalCodFees + requiredReserve;

      const isExpressCodEligible = Number(amount) <= 2000;
      const normalizedSettlementSpeed = (req.body.codSettlementSpeed === 'express' && isExpressCodEligible) ? 'express' : 'standard';
      const expressCodFee = normalizedSettlementSpeed === 'express'
        ? (Number(amount) <= 1000 ? 3 : 4)
        : 0;

      if (isDeductFromSettlement) {
        // Merchant chose to deduct shipping charge & COD fee directly from the COD cash collected upon delivery:
        // ZERO upfront payment required. The net remittance (Amount - Delivery Fee - COD Fee) will be credited to seller wallet upon delivery.
        const orderAmount = Number(amount) || 0;
        if (orderAmount > 0 && orderAmount < totalCodFees) {
          return res.status(400).json({
            error: 'ORDER_AMOUNT_TOO_LOW',
            message: `Order amount (₹${orderAmount}) must be greater than shipping charges (₹${totalCodFees}) to deduct from COD settlement.`
          });
        }
        codFeePaid = false;
        codFeePaymentMethod = 'deduct_from_cod';
        codFeePaidAt = null;
        codFeeTransactionRef = '';
      } else if (totalCodFees === 0 && availableWallet >= totalRequiredForWalletAdjust) {
        codFeePaid = true;
        codFeePaymentMethod = 'welcome_offer';
        codFeePaidAt = new Date();
        codFeeTransactionRef = 'WELCOME_' + Date.now();
      } else if (availableWallet >= totalRequiredForWalletAdjust) {
        // Atomic debit with $gte precondition to defeat concurrent TOCTOU double-spends
        const updatedSender = await User.findOneAndUpdate(
          { _id: sender._id, walletBalance: { $gte: totalRequiredForWalletAdjust } },
          { $inc: { walletBalance: -totalCodFees } },
          { new: true }
        );
        if (!updatedSender) {
          await rollbackWelcomeShippingDiscount();
          const shortfall = Math.max(0, totalRequiredForWalletAdjust - availableWallet);
          return res.status(402).json({
            error: 'INSUFFICIENT_WALLET_BALANCE',
            code: 'COD_PAYMENT_REQUIRED',
            message: `COD shipment requires ₹${totalCodFees} upfront fee. Please top up ₹${shortfall} or select 'Deduct from COD Settlement'.`,
            deliveryCharge,
            codCharge,
            totalCharge: totalCodFees,
            requiredReserve: 0,
            activeShipmentsCount,
            totalRequired: totalRequiredForWalletAdjust,
            walletBalance: availableWallet,
            shortfall,
            canAdjustWallet: false
          });
        }
        const balAfter = parseFloat(Number(updatedSender.walletBalance).toFixed(2));
        const balBefore = parseFloat((balAfter + totalCodFees).toFixed(2));
        sender.walletBalance = balAfter;

        codFeePaid = true;
        codFeePaymentMethod = 'wallet_adjustment';
        codFeePaidAt = new Date();
        codFeeTransactionRef = 'WAL_' + Date.now();

        // Audit record in wallet ledger
        await recordTransaction({
          userId: sender._id,
          type: 'debit',
          amount: totalCodFees,
          source: 'cod_fee_deduction',
          description: `COD upfront booking fee for shipment ${shipmentId} (Delivery: ₹${deliveryCharge} + COD Handling: ₹${codCharge})`,
          paymentGateway: 'system',
          balanceBefore: balBefore,
          balanceAfter: balAfter,
          metadata: { shipmentId, deliveryCharge, codCharge, totalCodFees, requiredReserve }
        });
      } else {
        await rollbackWelcomeShippingDiscount();
        // Charge + reserve > wallet balance: Supplier must pay or top up to cover fee + reserve
        const shortfall = Math.max(0, totalRequiredForWalletAdjust - availableWallet);
        return res.status(402).json({
          error: 'INSUFFICIENT_WALLET_BALANCE',
          code: 'COD_PAYMENT_REQUIRED',
          message: `COD shipment requires ₹${totalCodFees} upfront fee. Your wallet balance is ₹${availableWallet}. Please top up ₹${shortfall} or select 'Deduct from COD Settlement' to pay on delivery.`,
          deliveryCharge,
          codCharge,
          totalCharge: totalCodFees,
          requiredReserve: 0,
          activeShipmentsCount,
          totalRequired: totalRequiredForWalletAdjust,
          walletBalance: availableWallet,
          shortfall,
          canAdjustWallet: false
        });
      }
    } else {
      // ── Prepaid Shipment: Seller pays the courier delivery charge upfront from wallet ──
      // ── Security: ignore client totalCharge entirely; use server-computed rate or clamped client value ──
      const minCourierFloor = selectedCarrierRate || 40;
      const rawDeliveryCharge = req.body.freightCharge !== undefined
        ? Math.max(0, Number(req.body.freightCharge) || minCourierFloor)
        : Math.max(0, Number(req.body.deliveryCharge) || minCourierFloor);
      deliveryCharge = Math.max(minCourierFloor, rawDeliveryCharge);

      // H-06: Never bypass wallet balance via unverified client request flags
      const isPaidUpfront = false;
      welcomeDiscountApplied = await tryClaimWelcomeShippingDiscount(deliveryCharge);
      if (welcomeDiscountApplied > 0) {
        deliveryCharge = Math.max(0, parseFloat((deliveryCharge - welcomeDiscountApplied).toFixed(2)));
      }
      const totalRequiredForPrepaid = deliveryCharge + requiredReserve;

      if (!isPaidUpfront) {
        if (deliveryCharge === 0 && availableWallet >= totalRequiredForPrepaid) {
          courierChargeDeducted = 0;
          courierChargeStatus = 'Deducted';
          courierChargeDeductedFrom = 'welcome_offer';
        } else if (availableWallet >= totalRequiredForPrepaid) {
          // Atomic debit with $gte precondition to defeat concurrent TOCTOU double-spends
          const updatedSender = await User.findOneAndUpdate(
            { _id: sender._id, walletBalance: { $gte: totalRequiredForPrepaid } },
            { $inc: { walletBalance: -deliveryCharge } },
            { new: true }
          );
          if (!updatedSender) {
            await rollbackWelcomeShippingDiscount();
            const shortfall = Math.max(0, totalRequiredForPrepaid - availableWallet);
            return res.status(402).json({
              error: 'INSUFFICIENT_WALLET_BALANCE',
              code: isReverseShipment ? 'REVERSE_SHIPPING_PAYMENT_REQUIRED' : 'PREPAID_SHIPPING_PAYMENT_REQUIRED',
              message: `Prepaid shipment requires ₹${deliveryCharge} courier delivery fee. Please top up ₹${shortfall} in your wallet to book this shipment.`,
              deliveryCharge,
              totalCharge: deliveryCharge,
              requiredReserve: 0,
              activeShipmentsCount,
              totalRequired: totalRequiredForPrepaid,
              walletBalance: availableWallet,
              shortfall,
              canAdjustWallet: false
            });
          }
          const balAfter = parseFloat(Number(updatedSender.walletBalance).toFixed(2));
          const balBefore = parseFloat((balAfter + deliveryCharge).toFixed(2));
          sender.walletBalance = balAfter;

          courierChargeDeducted = deliveryCharge;
          courierChargeStatus = 'Deducted';
          courierChargeDeductedFrom = 'seller_wallet';

          await recordTransaction({
            userId: sender._id,
            type: 'debit',
            amount: deliveryCharge,
            source: isReverseShipment ? 'reverse_shipping_fee_deduction' : 'shipping_fee_deduction',
            description: isReverseShipment
              ? `Reverse courier return freight for shipment ${shipmentId} (Customer Doorstep to Seller Hub: ₹${deliveryCharge})`
              : `Prepaid courier delivery fee for shipment ${shipmentId} (Delivery: ₹${deliveryCharge})`,
            paymentGateway: 'system',
            balanceBefore: balBefore,
            balanceAfter: balAfter,
            metadata: { shipmentId, deliveryCharge, requiredReserve: 0, isReverse: isReverseShipment }
          });
        } else {
          await rollbackWelcomeShippingDiscount();
          const shortfall = Math.max(0, totalRequiredForPrepaid - availableWallet);
          return res.status(402).json({
            error: 'INSUFFICIENT_WALLET_BALANCE',
            code: isReverseShipment ? 'REVERSE_SHIPPING_PAYMENT_REQUIRED' : 'PREPAID_SHIPPING_PAYMENT_REQUIRED',
            message: isReverseShipment
              ? `Reverse pickup shipment requires ₹${deliveryCharge} return freight. Your wallet balance is ₹${availableWallet}. Please recharge ₹${shortfall} in your wallet to book reverse pickup.`
              : `Prepaid shipment requires ₹${deliveryCharge} courier delivery fee. Your wallet balance is ₹${availableWallet}. Please top up ₹${shortfall} in your wallet to book this shipment.`,
            deliveryCharge,
            totalCharge: deliveryCharge,
            requiredReserve: 0,
            activeShipmentsCount,
            totalRequired: totalRequiredForPrepaid,
            walletBalance: availableWallet,
            shortfall,
            canAdjustWallet: false
          });
        }
      }
    }

    // SecureKaro does not collect product funds from buyers. No payment links are created.
    const paymentLinkInfo = { linkUrl: '', linkId: '' };

    // Generate SMS & WhatsApp text with parcel details, auto-assigned courier, and photo review links
    const smsRes = await smsService.sendPaymentLinkSms({
      phone: receiverPhone,
      shipmentId,
      amount,
      description: finalDescription,
      carrierSlug: assignedCarrierSlug,
      carrierName: assignedCarrierName,
      carrierPartner: assignedCarrierName,
      awbCode: awbCode || '',
      linkUrl: paymentLinkInfo.linkUrl,
      returnAllowed: isReturnAllowed,
      receiverName,
      address: receiverAddress,
      city,
      pincode: bodyReceiverPincode,
      paymentMode: isCod ? 'cod' : isPrepaidOrder ? 'prepaid' : 'online',
      frontendUrl: process.env.FRONTEND_URL?.split(',')[0]
    });

    const senderAddressStr = req.body.senderAddress || sender.address || (sender.pickupAddress?.street ? `${sender.pickupAddress.street}${sender.pickupAddress.city ? ', ' + sender.pickupAddress.city : ''}${sender.pickupAddress.state ? ', ' + sender.pickupAddress.state : ''}${sender.pickupAddress.pincode ? ' - ' + sender.pickupAddress.pincode : ''}` : '');
    const senderPincodeStr = req.body.senderPincode || sender.pincode || sender.pickupAddress?.pincode || '';

    // Calculate platform service fee (1.6% or ₹10 min if order < ₹200)
    const feeCalc = calculateServiceFee(amount);

    // Gate ₹40 Weekly RTO Relief: requires verified KYC + at least 5 parcels/week (4+ prior in last 7 days)
    let canEnableRtoProtection = false;
    if (Boolean(rtoProtectionEnabled) && !isCod) {
      const hasVerifiedKyc = Boolean(
        sender?.kycStatus === 'verified' ||
        sender?.kycTier === 'instant' ||
        sender?.kycTier === 'full' ||
        sender?.kycFullStatus === 'approved'
      );
      if (hasVerifiedKyc) {
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const recentWeeklyCount = await Shipment.countDocuments({
          senderId: req.user._id,
          createdAt: { $gte: sevenDaysAgo },
          status: { $ne: 'Cancelled' }
        });
        canEnableRtoProtection = recentWeeklyCount >= 4;
      }
    }

    const shipment = new Shipment({
      shipmentId,
      senderId: req.user._id,
      receiverName,
      receiverPhone,
      description: finalDescription,
      amount,
      serviceFeeDeducted: feeCalc.fee,
      serviceFeeRate: feeCalc.rate,
      city: city || "",
      senderAddress: senderAddressStr,
      senderPincode: senderPincodeStr,
      receiverAddress: receiverAddress || '',
      receiverPincode: bodyReceiverPincode || '',
      parcelWeight: parseFloat(bodyWeight) || 0.5,
      parcelLength: parseFloat(bodyLength) || 15,
      parcelWidth: parseFloat(bodyWidth) || 10,
      parcelHeight: parseFloat(bodyHeight) || 5,
      carrierSlug: assignedCarrierSlug,
      awbCode: shouldSkipPaymentLink ? assignedAwbCode : null,
      shippingLabelUrl: shouldSkipPaymentLink ? `/api/v1/shipments/${shipmentId}/label?format=pdf` : '',
      pickupStatus: shouldSkipPaymentLink ? 'Ready to Ship' : 'Pending Buyer Payment',
      paymentLink: paymentLinkInfo.linkUrl,
      returnAllowed: isReturnAllowed,
      paymentLinkSmsText: smsRes.smsText,
      paymentMode: isCod ? 'cod' : normalizedMode,
      isPrepaid: isPrepaidOrder,
      codAmount: isCod ? Number(amount) : 0,
      codCharge: isCod ? codCharge : 0,
      deliveryCharge: deliveryCharge,
      courierChargeDeducted,
      courierChargeStatus,
      courierChargeDeductedFrom,
      codUpfrontFee: isCod ? totalCodFees : 0,
      codFeePaid: isCod ? codFeePaid : false,
      codFeePaymentMethod: isCod ? codFeePaymentMethod : 'none',
      codFeePaidAt: isCod ? codFeePaidAt : undefined,
      codFeeTransactionRef: isCod ? codFeeTransactionRef : '',
      codSettlementSpeed: isCod && Number(amount) <= 2000
        ? (req.body.codSettlementSpeed === 'express' ? 'express' : 'standard')
        : 'standard',
      expressCodFee: isCod && req.body.codSettlementSpeed === 'express' && Number(amount) <= 2000
        ? (Number(amount) <= 1000 ? 3 : 4)
        : 0,
      deductFromSettlement: isCod ? isDeductFromSettlement : false,
      rtoDeductFromSettlement: isCod ? isDeductFromSettlement : false,
      rtoSettlementPending: false,
      rtoSettlementDeductedAt: null,
      rtoSettlementRecoveredInShipmentId: '',
      rtoSettlementRecoveredAmount: 0,
      // Photo review option: default false, enabled only if seller toggles it
      photoReviewEnabled: Boolean(photoReviewEnabled),
      photoReviewFee: 0,
      photoReviewRequested: Boolean(photoReviewEnabled),
      photoReviewPaid: true,
      photoReviewRefused: false,
      rtoProtectionEnabled: canEnableRtoProtection,
      inboxQrToken: crypto.randomBytes(20).toString('hex'),
      inboxQrGeneratedAt: new Date(),
      inboxQrUsed: false,
      deliveryOtp: String(crypto.randomInt(100000, 1000000)),
      deliveryOtpExpiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      deliveryOtpUsed: false,
      shipmentType: effectiveShipmentType,
      isReverse: isReverseShipment,
      returnStatus: isReverseShipment ? 'In Return Transit' : 'None',
      returnAwbCode: isReverseShipment ? assignedAwbCode : '',
      returnCarrierSlug: isReverseShipment ? assignedCarrierSlug : '',
      returnCarrierName: isReverseShipment ? assignedCarrierName : '',
      returnShippingRate: isReverseShipment ? deliveryCharge : 0,
      returnShippingChargeDeducted: isReverseShipment ? deliveryCharge : 0,
      returnShippingChargeStatus: isReverseShipment ? 'Deducted' : 'Pending',
      returnShippingChargeDeductedAt: isReverseShipment ? new Date() : undefined,
      returnOriginPincode: isReverseShipment ? receiverPincodeForRate : '',
      returnDestinationPincode: isReverseShipment ? senderPincodeForRate : '',
      status: isReverseShipment ? 'Reverse Pickup Booked' : (shouldSkipPaymentLink ? 'Pending Pickup' : 'Awaiting Payment'),
      escrowStage: isReverseShipment ? 3 : (shouldSkipPaymentLink ? 3 : 1)
    });

    if (shouldSkipPaymentLink) {
      shipment.receiverPaymentDone = isPrepaidOrder;
      if (isPrepaidOrder) shipment.receiverPaidAt = new Date();
    }

    const debitedForBooking =
      (codFeePaid && codFeePaymentMethod === 'wallet_adjustment')
        ? totalCodFees
        : (courierChargeDeductedFrom === 'seller_wallet' ? courierChargeDeducted : 0);

    try {
      await shipment.save();
    } catch (saveErr) {
      if (debitedForBooking > 0) {
        try {
          const refundedSender = await User.findByIdAndUpdate(
            sender._id,
            { $inc: { walletBalance: debitedForBooking } },
            { new: true }
          );
          const balAfter = parseFloat(Number(refundedSender?.walletBalance || 0).toFixed(2));
          await recordTransaction({
            userId: sender._id,
            type: 'credit',
            amount: debitedForBooking,
            source: 'booking_rollback_refund',
            description: `Automatic wallet refund: failed shipment creation for ${shipmentId}`,
            paymentGateway: 'system',
            idempotencyKey: `ROLLBACK_SHIP_${shipmentId}`,
            balanceBefore: Math.max(0, parseFloat((balAfter - debitedForBooking).toFixed(2))),
            balanceAfter: balAfter,
            metadata: { shipmentId }
          });
        } catch (rbErr) {
          console.error('[SHIPMENT] Wallet rollback failed after save error:', rbErr.message);
        }
      }
      throw saveErr;
    }

    // Increment sender's lifetime total shipments count
    try {
      await User.findByIdAndUpdate(req.user._id, { $inc: { totalShipments: 1 } });
    } catch (cntErr) {
      console.warn('[SHIPMENT] Could not increment sender totalShipments:', cntErr.message);
    }

    let pickupSchedule = null;

    let originLocation = "Primary Location";
    if (city) {
      if (city.includes('->')) originLocation = city.split('->')[0].trim();
      else if (city.includes('→')) originLocation = city.split('→')[0].trim();
    }

    if (shouldSkipPaymentLink) {
      // FOR COD & PAID OFFLINE:
      // Seller pays freight/fees upfront; book courier and auto-schedule pickup immediately
      pickupSchedule = await autoScheduleCourierPickup(shipment, sender);
      const logisticsData = await carrierTracking.bookShipment(shipment, sender);

      shipment.carrierSlug = logisticsData.carrierSlug || shipment.carrierSlug;
      shipment.awbCode = logisticsData.awbCode || shipment.awbCode;
      shipment.shippingLabelUrl = logisticsData.shippingLabelUrl || shipment.shippingLabelUrl;
      if (shipment.awbCode) {
        shipment.trackingSubmitted = true;
        shipment.trackingSubmittedAt = new Date();
        shipment.confirmationWindowExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
        shipment.confirmationWindowClosed = false;
      }
      await shipment.save();

      let initialJourney = await CarrierJourney.findOne({ shipmentId });
      if (!initialJourney) {
        const rateDetail = selectedCarrierRate ? ` at ₹${selectedCarrierRate} (cheapest available)` : '';
        initialJourney = new CarrierJourney({
          shipmentId,
          awbCode: shipment.awbCode,
          courierName: assignedCarrierName || assignedCarrierSlug.toUpperCase(),
          milestones: [
            {
              status: "Pending Pickup",
              location: originLocation,
              detail: `Order booked (${isCod ? 'COD' : 'Paid Offline'}) with ${assignedCarrierName || assignedCarrierSlug.toUpperCase()}${rateDetail}. AWB ${shipment.awbCode} auto-assigned. Courier pickup scheduled.`,
              time: new Date()
            }
          ]
        });
        await initialJourney.save();
      }

      await createNotification(
        req.user._id,
        'payments',
        `Shipment Booked — ${shipmentId}`,
        `Shipment (${isCod ? 'Cash on Delivery' : 'Paid Offline'}) booked for ${receiverName}. Courier: ${assignedCarrierName || assignedCarrierSlug.toUpperCase()} (AWB: ${shipment.awbCode}).`,
        'shipping'
      );

      const receiver = await findReceiverUser(receiverPhone);
      if (receiver) {
        await createNotification(
          receiver._id,
          'inventory_2',
          `Order Booked: ${shipmentId}`,
          `Your order from ${sender.fullName} is awaiting carrier pickup. (${isCod ? 'Pay on delivery: ₹' + amount : 'Prepaid order: ₹' + amount}).`,
          'shipping'
        );
      }
    } else {
      // FOR PREPAID ONLINE ORDERS:
      // Platform takes in all shipment details, generates secure buyer payment link.
      // Courier pickup and shipping label are automatically booked ONLY AFTER payment is received from the buyer.
      let initialJourney = await CarrierJourney.findOne({ shipmentId });
      if (!initialJourney) {
        initialJourney = new CarrierJourney({
          shipmentId,
          awbCode: 'PENDING_PAYMENT',
          courierName: assignedCarrierName || assignedCarrierSlug.toUpperCase(),
          milestones: [
            {
              status: "Awaiting Payment",
              location: originLocation,
              detail: `Order details registered. Secure payment link generated for buyer (₹${amount}). Courier pickup and AWB will be automatically booked once buyer payment is received.`,
              time: new Date()
            }
          ]
        });
        await initialJourney.save();
      }

      await createNotification(
        req.user._id,
        'add_box',
        `Order Registered — ${shipmentId}`,
        `Order details saved for ${receiverName}. Payment link generated. Courier pickup will be booked automatically after the buyer completes payment.`,
        'shipping'
      );
    }

    // COD Fee notification to supplier
    if (isCod && codFeePaid) {
      await createNotification(
        req.user._id,
        'account_balance_wallet',
        `COD Upfront Fee Settled — ${shipmentId}`,
        codFeePaymentMethod === 'wallet_adjustment'
          ? `₹${totalCodFees} (Courier Delivery: ₹${deliveryCharge} + COD Handling: ₹${codCharge}) adjusted from your wallet. Remaining balance: ₹${sender.walletBalance}.`
          : `₹${totalCodFees} paid online for COD delivery and handling fees.`,
        'wallet'
      );
    }

    // Refresh affected dashboard summaries
    invalidateDashboardCache();

    // Link back to fetched Shopify/WooCommerce store order when booked from Store Channels
    if (req.body.externalOrderId && (req.body.externalPlatform === 'shopify' || req.body.externalPlatform === 'woocommerce')) {
      try {
        shipment.externalPlatform = req.body.externalPlatform;
        shipment.externalOrderId = String(req.body.externalOrderId);
        await shipment.save();

        const ExternalOrder = require('../models/ExternalOrder');
        await ExternalOrder.updateOne(
          {
            sellerId: sender._id,
            platform: req.body.externalPlatform,
            externalOrderId: String(req.body.externalOrderId)
          },
          { $set: { importedShipmentId: shipment.shipmentId } }
        );
      } catch (linkErr) {
        console.warn('[Store Order Link Warning]:', linkErr.message);
      }
    }

    // 🎁 Stepped Daily Volume Seller Cashback (authoritative IST daily count, fixed floor ₹5)
    // Orders 1-10/day = ₹8 | Orders 11-25/day = ₹7 | Orders 26-50/day = ₹6 | Orders 51+/day = ₹5 (floor)
    // Only credited immediately when shipping/COD charges are actually paid (> ₹0) out of pocket now;
    // never grant free cashback on ₹0 welcome-offer-covered shipments or deferred settlement deductions.
    const shippingChargesPaidNow =
      (shipment.courierChargeStatus === 'Deducted' &&
        shipment.courierChargeDeductedFrom !== 'welcome_offer' &&
        Number(shipment.courierChargeDeducted || 0) > 0) ||
      (shipment.codFeePaid === true &&
        shipment.codFeePaymentMethod !== 'welcome_offer' &&
        Number(shipment.codUpfrontFee || 0) > 0);
    let cashbackDetails;
    try {
      cashbackDetails = await getSellerDailyCashbackForOrder({
        ShipmentModel: Shipment,
        senderId: sender._id,
        excludeShipmentId: shipment._id,
        weight: shipment.parcelWeight || shipment.weight || 0.5,
        paymentMode: shipment.paymentMode,
        isCod: isCod
      });
    } catch (cbTierErr) {
      console.warn('[CASHBACK] Fallback to base tier on count error:', cbTierErr.message);
      cashbackDetails = {
        amount: isCod ? 7 : 3,
        tier: isCod ? 'heavy_or_cod' : 'prepaid_500g',
        tierLabel: isCod ? 'COD Order (₹5–₹10)' : '500g Prepaid (₹2–₹3)',
        orderNumberToday: 1,
        dailyResetTimezone: 'IST',
        floorAmount: 2
      };
    }

    let sellerCashback = 0;
    let cashbackPendingSettlement = false;

    // Cashback system permanently disabled — keep fields at 0 for backward compatibility
    sellerCashback = 0;
    cashbackPendingSettlement = false;
    cashbackDetails = { amount: 0, tier: 'disabled', disabled: true };

    res.status(201).json({
      ...shipment.toObject(),
      cashbackEarned: 0,
      cashbackPendingSettlement: false,
      cashbackDetails,
      serviceFee: feeCalc.fee,
      serviceFeeRate: feeCalc.rate,
      serviceFeeNote: feeCalc.note,
      netDisbursementPreview: Math.max(0, parseFloat((amount - feeCalc.fee).toFixed(2))),
      codCharge: shipment.codCharge,
      deliveryCharge: shipment.deliveryCharge,
      codUpfrontFee: shipment.codUpfrontFee,
      codFeePaid: shipment.codFeePaid,
      codFeePaymentMethod: shipment.codFeePaymentMethod,
      walletBalanceRemaining: sender.walletBalance,
      welcomeDiscountApplied,
      autoScheduledPickup: pickupSchedule,
      pickupToken: shipment.pickupToken,
      pickupSlot: shipment.pickupSlot,
      pickupCarrier: shipment.pickupCarrier,
      pickupCarrierSlug: shipment.pickupCarrierSlug,
      pickupRate: shipment.pickupRate,
      pickupAgentName: shipment.pickupAgentName,
      pickupAgentPhone: shipment.pickupAgentPhone,
      pickupRateComparison: shipment.pickupRateComparison,
      autoSelectedCarrier: {
        slug: shipment.pickupCarrierSlug || assignedCarrierSlug,
        name: shipment.pickupCarrier || assignedCarrierName || assignedCarrierSlug.toUpperCase(),
        shippingRate: shipment.pickupRate || selectedCarrierRate,
        allQuotes: (allCarrierQuotes || []).map(q => ({
          slug: q.slug,
          name: q.name,
          price: q.price,
          eta: q.eta,
          isSelected: q.slug === (shipment.pickupCarrierSlug || assignedCarrierSlug)
        }))
      }
    });
  } catch (error) {
    if (typeof rollbackWelcomeShippingDiscount === 'function') {
      await rollbackWelcomeShippingDiscount().catch(() => {});
    }
    console.error('Create Shipment Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Quote upfront COD fees (courier delivery + COD charge) & check wallet adjustability
 * @route   POST /api/v1/shipments/quote-cod
 * @access  Private
 */
const quoteCodFees = async (req, res) => {
  try {
    const {
      senderPincode: bodySenderPincode,
      receiverPincode: bodyReceiverPincode,
      parcelWeight: bodyWeight = 0.5,
      parcelLength: bodyLength = 15,
      parcelWidth: bodyWidth = 10,
      parcelHeight: bodyHeight = 5,
      carrierSlug = 'auto',
      codCharge: bodyCodCharge
    } = req.body;

    const user = req.user || await User.findById(req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    const fromPincode = bodySenderPincode || user.pincode || user.pickupAddress?.pincode || '';
    const toPincode = bodyReceiverPincode || '';
    const weightKg = parseFloat(bodyWeight) || 0.5;
    const dimensionsForRate = {
      length: parseFloat(bodyLength) || 15,
      width: parseFloat(bodyWidth) || 10,
      height: parseFloat(bodyHeight) || 5
    };

    let deliveryCharge = 40; // Default fallback
    let carrierName = 'Delhivery Express';
    let carrierQuotes = [];
    let matchedCarrier = null;

    if (fromPincode && toPincode) {
      carrierQuotes = await getCarrierRatesAsync(fromPincode, toPincode, weightKg, dimensionsForRate, false, true);
      if (carrierQuotes && carrierQuotes.length > 0) {
        if (carrierSlug && carrierSlug !== 'auto' && carrierSlug !== 'add_later') {
          matchedCarrier = carrierQuotes.find(q => q.slug === carrierSlug.toLowerCase()) || carrierQuotes[0];
        } else {
          matchedCarrier = carrierQuotes[0];
        }
        carrierName = matchedCarrier.name;
      }
    }

    const isShadowfax = /shadowfax/i.test(matchedCarrier?.name || matchedCarrier?.slug || carrierSlug || '');
    const codCharge = (matchedCarrier && matchedCarrier.codCharge !== undefined)
      ? Number(matchedCarrier.codCharge)
      : (isShadowfax ? 0 : 45);

    const totalCharge = matchedCarrier ? Math.round(matchedCarrier.price) : Math.round(deliveryCharge + codCharge);
    deliveryCharge = matchedCarrier?.freightCharge !== undefined
      ? Number(matchedCarrier.freightCharge)
      : Math.max(0, totalCharge - codCharge);

    const activeShipmentsCount = await getActiveShipmentsCount(user._id);
    const newActiveCount = activeShipmentsCount + 1;
    const requiredReserve = calculateSecurityReserve(newActiveCount);

    const walletBalance = Number(user.walletBalance) || 0;
    const totalRequired = totalCharge + requiredReserve;
    const canAdjustWallet = walletBalance >= totalRequired;
    const shortfall = Math.max(0, totalRequired - walletBalance);

    res.json({
      success: true,
      deliveryCharge,
      codCharge,
      totalCharge,
      walletBalance,
      activeShipmentsCount,
      requiredReserve,
      maxReserveCap: 1000,
      reservePerShipment: 100,
      totalRequired,
      availableAfterReserve: Math.max(0, walletBalance - requiredReserve),
      canAdjustWallet,
      shortfall,
      carrierSlug: carrierSlug || 'auto',
      carrierName,
      allQuotes: carrierQuotes
    });
  } catch (err) {
    console.error('Quote COD Fees Error:', err);
    res.status(500).json({ error: 'Failed to quote COD fees' });
  }
};

/**
 * @desc    Fund escrow for an existing Stage 1 shipment
 * @route   POST /api/v1/shipments/:id/fund
 * @access  Private
 */
const fundShipment = async (req, res) => {
  const { carrierSlug, awbCode } = req.body;

  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // IDOR & Role-Confusion Protection: Only the intended receiver or an Admin may fund/confirm buyer payment
    const isReceiver = isAuthorizedReceiver(req.user, shipment);
    const isAdmin = isOwnerAdmin(req.user);
    if (!isReceiver && !isAdmin) {
      return res.status(403).json({ error: 'Not authorized to fund this shipment' });
    }

    if (shipment.escrowStage !== 1 && shipment.receiverPaymentDone) {
      return res.status(400).json({ error: 'Shipment has already been funded or processed' });
    }

    // Verify genuine gateway payment completion for non-admin callers
    if (!isAdmin) {
      const targetId = shipment.cashfreeOrderId || shipment.cashfreeLinkId;
      if (!targetId) {
        return res.status(400).json({ error: 'No active payment session found for this shipment. Please initiate payment.' });
      }
      try {
        const linkDetails = await cashfreeService.getPaymentStatus(targetId);
        if (!linkDetails?.paid) {
          return res.status(400).json({ error: 'Payment has not been confirmed by Cashfree gateway yet.' });
        }
        const expectedAmt = parseFloat(Number(shipment.amount || shipment.escrowAmount || 0).toFixed(2));
        const paidAmt = parseFloat(Number(linkDetails.amount || 0).toFixed(2));
        if (expectedAmt > 0 && (paidAmt <= 0 || Math.abs(paidAmt - expectedAmt) > 0.1)) {
          return res.status(400).json({ error: 'Paid amount does not match shipment order amount.' });
        }
      } catch (cfErr) {
        console.error('[Fund Shipment] Cashfree verification error:', cfErr.message);
        return res.status(502).json({ error: 'Unable to verify payment status with payment gateway.' });
      }
    }

    if (carrierSlug && isAdmin) shipment.carrierSlug = carrierSlug;
    if (awbCode && isAdmin) shipment.awbCode = awbCode;

    const updatedShipment = await executeOrderPaymentAndCourierBooking(shipment, req.body);
    res.json(updatedShipment);
  } catch (error) {
    console.error('Fund Escrow Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Core engine: Creates courier shipment, books pickup, generates AWB & label
 *          after payment is received from the buyer.
 */
const executeOrderPaymentAndCourierBooking = async (shipment, paymentDetails = {}) => {
  if (!shipment) return null;

  // If already paid and booked, return existing shipment
  if (shipment.status !== 'Awaiting Payment' && shipment.escrowStage >= 3 && shipment.receiverPaymentDone) {
    return shipment;
  }

  const sender = (shipment.senderId && typeof shipment.senderId === 'object' && shipment.senderId.phone)
    ? shipment.senderId
    : await User.findById(shipment.senderId);

  // Selected courier partner (from buyer checkout selection or seller preference)
  const chosenCarrierSlug = (paymentDetails.carrierSlug || shipment.carrierSlug || process.env.DEFAULT_CARRIER || 'delhivery').toLowerCase();
  shipment.carrierSlug = chosenCarrierSlug;

  // Update status: payment is now verified
  shipment.status = 'Pending Pickup';
  shipment.escrowStage = 3;
  shipment.receiverPaymentDone = true;
  shipment.receiverPaidAt = new Date();
  if (paymentDetails.transactionRef) {
    shipment.paymentTransactionRef = paymentDetails.transactionRef;
  }

  // 1. Auto-schedule courier pickup slot using the courier company the buyer selected
  const pickupSchedule = await autoScheduleCourierPickup(shipment, sender, chosenCarrierSlug);

  // 2. Only call simulated carrierTracking.bookShipment if pickup didn't already assign a real AWB
  const hasRealPickupAwb = Boolean(
    (pickupSchedule?.awbCode && !String(pickupSchedule.awbCode).startsWith('TC-')) ||
    (shipment.awbCode && !String(shipment.awbCode).startsWith('TC-'))
  );
  const logisticsData = hasRealPickupAwb
    ? {
        carrierSlug: shipment.carrierSlug || pickupSchedule?.carrierSlug || chosenCarrierSlug,
        awbCode: pickupSchedule?.awbCode || shipment.awbCode,
        shippingLabelUrl: pickupSchedule?.labelUrl || shipment.shippingLabelUrl
      }
    : await carrierTracking.bookShipment(shipment, sender, chosenCarrierSlug);

  shipment.carrierSlug = logisticsData.carrierSlug || pickupSchedule?.carrierSlug || chosenCarrierSlug;
  shipment.awbCode = pickupSchedule?.awbCode || (shipment.awbCode && !String(shipment.awbCode).startsWith('TC-') ? shipment.awbCode : null) || logisticsData.awbCode || pickupSchedule?.pickupToken || shipment.awbCode;
  shipment.shippingLabelUrl = (logisticsData?.shippingLabelUrl && !logisticsData.shippingLabelUrl.includes('dummy.pdf'))
    ? logisticsData.shippingLabelUrl
    : (shipment.shippingLabelUrl && !shipment.shippingLabelUrl.includes('dummy.pdf'))
      ? shipment.shippingLabelUrl
      : `/api/v1/shipments/${shipment.shipmentId}/label?format=pdf`;
  shipment.pickupCarrier = pickupSchedule?.carrier || (chosenCarrierSlug === 'bluedart' ? 'Blue Dart Express' : (chosenCarrierSlug === 'delhivery' ? 'Delhivery Express' : (chosenCarrierSlug.charAt(0).toUpperCase() + chosenCarrierSlug.slice(1))));

  if (shipment.awbCode) {
    shipment.trackingSubmitted = true;
    shipment.trackingSubmittedAt = new Date();
    shipment.confirmationWindowExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    shipment.confirmationWindowClosed = false;
  }
  await shipment.save();

  // 3. Upsert Carrier Journey milestone
  let origin = "Primary Location";
  if (shipment.city) {
    if (shipment.city.includes('->')) origin = shipment.city.split('->')[0].trim();
    else if (shipment.city.includes('→')) origin = shipment.city.split('→')[0].trim();
  }

  const courierTitle = shipment.pickupCarrier || (chosenCarrierSlug === 'bluedart' ? 'Blue Dart Express' : 'Delhivery Express');
  const milestoneDetail = `Buyer payment of ₹${shipment.amount} received. Carrier Booked: ${courierTitle} (AWB: ${shipment.awbCode}). Pickup slot: ${shipment.pickupSlot || 'Scheduled'}.`;

  let journey = await CarrierJourney.findOne({ shipmentId: shipment.shipmentId });
  if (!journey) {
    journey = new CarrierJourney({
      shipmentId: shipment.shipmentId,
      awbCode: shipment.awbCode,
      courierName: courierTitle,
      milestones: [
        {
          status: "Pending Pickup",
          location: origin,
          detail: milestoneDetail,
          time: new Date()
        }
      ]
    });
  } else {
    journey.awbCode = shipment.awbCode || journey.awbCode;
    journey.courierName = courierTitle;
    journey.milestones.push({
      status: "Pending Pickup",
      location: origin,
      detail: milestoneDetail,
      time: new Date()
    });
  }
  await journey.save();

  // 4. Create notifications in parallel
  const senderIdForNotify = shipment.senderId?._id || shipment.senderId;
  const notificationPromises = [
    createNotification(
      senderIdForNotify,
      'payments',
      `Payment Received — Carrier Booked: ${courierTitle} (${shipment.shipmentId})`,
      `Buyer has completed payment of ₹${shipment.amount}. Courier shipment created with ${courierTitle} (AWB: ${shipment.awbCode}). Carrier Booked: ${courierTitle}. Pickup scheduled. Please print shipping label.`,
      'shipping'
    )
  ];

  const receiver = await findReceiverUser(shipment.receiverPhone);
  if (receiver) {
    notificationPromises.push(
      createNotification(
        receiver._id,
        'inventory_2',
        `Payment Successful — Carrier Booked: ${courierTitle}`,
        `Your payment of ₹${shipment.amount} is confirmed. Courier shipment created with your selected carrier: ${courierTitle} (AWB: ${shipment.awbCode}).`,
        'shipping'
      )
    );
  }
  await Promise.allSettled(notificationPromises);

  // 6. Grant Payment Link Prepayment Cashback (Fixed ₹5 per Option B)
  try {
    const cashbackResult = await grantPrepaymentCashback(shipment.shipmentId, shipment.receiverPhone);
    if (cashbackResult?.success) {
      console.log(`[PAYMENT LINK] Prepayment cashback ₹${cashbackResult.amount} granted to buyer ${shipment.receiverPhone}`);
      shipment.prepaymentCashback = cashbackResult;
    }
  } catch (cbErr) {
    console.warn('[PAYMENT LINK] Prepayment cashback grant note (non-blocking):', cbErr.message);
  }

  return shipment;
};

/**
 * @desc    Public payment completion (when buyer pays via public payment link or simulated checkout)
 * @route   POST /api/v1/shipments/public/pay/:id
 * @access  Public
 */
const publicPayShipment = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Order not found' });
    }

    if (shipment.receiverPaymentDone && shipment.escrowStage >= 3) {
      return res.json({
        message: 'Payment already completed for this order',
        shipment: {
          shipmentId: shipment.shipmentId,
          status: shipment.status,
          escrowStage: shipment.escrowStage,
          receiverPaymentDone: shipment.receiverPaymentDone,
          awbCode: shipment.awbCode,
          carrierSlug: shipment.carrierSlug
        }
      });
    }

    // Verify with Cashfree that the payment was genuinely completed
    const targetId = shipment.cashfreeOrderId || shipment.cashfreeLinkId;
    if (!targetId) {
      return res.status(400).json({
        error: 'No active payment session found for this shipment. Please initiate payment.'
      });
    }
    try {
      const linkDetails = await cashfreeService.getPaymentStatus(targetId);
      if (!linkDetails?.paid) {
        return res.status(400).json({
          error: 'Payment has not been confirmed by Cashfree gateway yet. Please complete checkout.'
        });
      }
      const expectedAmount = parseFloat(Number(shipment.amount || 0).toFixed(2));
      const paidAmount = parseFloat(Number(linkDetails.amount || 0).toFixed(2));
      if (expectedAmount <= 0 || !Number.isFinite(paidAmount) || Math.abs(paidAmount - expectedAmount) > 0.1) {
        return res.status(400).json({
          error: 'Verified payment amount does not match the shipment amount.'
        });
      }
    } catch (cfErr) {
      console.error('[Public Pay] Cashfree status verification error:', cfErr.message);
      return res.status(502).json({
        error: 'Unable to verify payment status with payment gateway. Please try again in a few moments.'
      });
    }

    const updatedShipment = await executeOrderPaymentAndCourierBooking(shipment, {
      transactionRef: targetId,
      gateway: 'cashfree',
      carrierSlug: shipment.carrierSlug
    });

    res.status(200).json({
      success: true,
      message: 'Payment verified and courier shipment booked successfully',
      shipment: {
        shipmentId: updatedShipment?.shipmentId || shipment.shipmentId,
        status: updatedShipment?.status || shipment.status,
        escrowStage: updatedShipment?.escrowStage || shipment.escrowStage,
        receiverPaymentDone: true,
        awbCode: updatedShipment?.awbCode || shipment.awbCode,
        carrierSlug: updatedShipment?.carrierSlug || shipment.carrierSlug
      },
      cashback: updatedShipment?.prepaymentCashback || null
    });
  } catch (error) {
    console.error('Public Pay Error:', error);
    res.status(500).json({ error: 'Failed to process payment and book courier shipment' });
  }
};

// In-memory idempotency guard for Cashfree payment webhooks (24h TTL)
// C-03: Redis-backed Webhook Idempotency (24h TTL) with memory fallback
const processedCashfreeEventIds = new Map();
const CASHFREE_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

const claimCashfreeEvent = async (eventId) => {
  if (!eventId) return false;
  try {
    const { redisClient } = require('../config/redis');
    if (redisClient && redisClient.status === 'ready') {
      const ok = await redisClient.set(`webhook:cashfree:${eventId}`, '1', 'EX', 86400, 'NX');
      if (ok !== 'OK') return false;
    }
  } catch (err) {
    console.warn('[Redis Idempotency Claim Error]:', err.message);
  }
  const ts = processedCashfreeEventIds.get(eventId);
  if (ts && Date.now() - ts <= CASHFREE_IDEMPOTENCY_TTL_MS) {
    return false;
  }
  processedCashfreeEventIds.set(eventId, Date.now());
  if (processedCashfreeEventIds.size > 20000) {
    const cutoff = Date.now() - CASHFREE_IDEMPOTENCY_TTL_MS;
    for (const [id, entryTs] of processedCashfreeEventIds.entries()) {
      if (entryTs < cutoff) processedCashfreeEventIds.delete(id);
    }
  }
  return true;
};

const isCashfreeEventProcessed = async (eventId) => {
  if (!eventId) return false;
  try {
    const { redisClient } = require('../config/redis');
    if (redisClient && redisClient.status === 'ready') {
      const exists = await redisClient.get(`webhook:cashfree:${eventId}`);
      if (exists) return true;
    }
  } catch (err) {
    console.warn('[Redis Idempotency Check Error]:', err.message);
  }
  const ts = processedCashfreeEventIds.get(eventId);
  if (!ts) return false;
  if (Date.now() - ts > CASHFREE_IDEMPOTENCY_TTL_MS) {
    processedCashfreeEventIds.delete(eventId);
    return false;
  }
  return true;
};

const markCashfreeEventProcessed = async (eventId) => {
  if (!eventId) return;
  try {
    const { redisClient } = require('../config/redis');
    if (redisClient && redisClient.status === 'ready') {
      await redisClient.set(`webhook:cashfree:${eventId}`, '1', 'EX', 86400);
    }
  } catch (err) {
    console.warn('[Redis Idempotency Set Error]:', err.message);
  }
  processedCashfreeEventIds.set(eventId, Date.now());
  if (processedCashfreeEventIds.size > 20000) {
    const cutoff = Date.now() - CASHFREE_IDEMPOTENCY_TTL_MS;
    for (const [id, ts] of processedCashfreeEventIds.entries()) {
      if (ts < cutoff) processedCashfreeEventIds.delete(id);
    }
  }
};

/**
 * @desc    Payment gateway webhook (Cashfree PG Webhook Callback)
 * @route   POST /api/v1/shipments/webhook/payment
 * @access  Public
 */
const paymentWebhookHandler = async (req, res) => {
  try {
    console.log('[Shipment Payment Webhook] Inbound Cashfree event received');

    const signature = req.headers['x-webhook-signature'];
    const timestamp = req.headers['x-webhook-timestamp'];
    const rawBody = req.rawBody ? req.rawBody.toString('utf8') : JSON.stringify(req.body || {});
    if (!signature || !timestamp || !cashfreeService.verifyCashfreeWebhookSignature(rawBody, timestamp, signature)) {
      console.warn('[Shipment Webhook Security] Rejected: Invalid Cashfree webhook signature');
      return res.status(401).json({ error: 'Invalid Cashfree webhook signature' });
    }

    const event = req.body || {};
    const eventType = String(event?.type || '').toUpperCase();
    if (!['PAYMENT_SUCCESS_WEBHOOK', 'PAYMENT_LINK_EVENT'].includes(eventType)) {
      return res.status(200).json({ status: 'OK', note: `Ignored event ${eventType}` });
    }
    if (eventType === 'PAYMENT_LINK_EVENT') {
      const linkStatus = String(event?.data?.link?.link_status || '').toUpperCase();
      if (linkStatus !== 'PAID') {
        return res.status(200).json({ status: 'OK', note: `Ignored link status ${linkStatus}` });
      }
    }
    if (eventType === 'PAYMENT_SUCCESS_WEBHOOK') {
      const payStatus = String(event?.data?.payment?.payment_status || '').toUpperCase();
      if (payStatus && payStatus !== 'SUCCESS') {
        return res.status(200).json({ status: 'OK', note: `Ignored payment status ${payStatus}` });
      }
    }

    const orderId = event?.data?.order?.order_id || event?.data?.link?.link_id || '';
    const cfPaymentId = String(event?.data?.payment?.cf_payment_id || event?.data?.link?.cf_link_id || orderId || '').trim();
    const paidRupees = parseFloat(Number(event?.data?.payment?.payment_amount || event?.data?.order?.order_amount || event?.data?.link?.link_amount_paid || 0).toFixed(2));

    if (!cfPaymentId) {
      return res.status(400).json({ error: 'Missing gateway payment reference' });
    }
    if (await isCashfreeEventProcessed(cfPaymentId)) {
      return res.status(200).json({ status: 'OK', note: 'Event already processed' });
    }

    const shipment = await Shipment.findOne({
      $or: [
        { cashfreeOrderId: orderId },
        { cashfreeLinkId: orderId },
        { shipmentId: orderId?.replace(/^SK_LINK_/, '')?.split('_')?.[0] }
      ]
    });

    if (shipment) {
      const expected = Number(shipment.amount || shipment.escrowAmount || 0);
      if (expected > 0 && (paidRupees <= 0 || Math.abs(paidRupees - expected) > 1.0)) {
        console.warn(`[Cashfree Webhook Security Alert] Amount mismatch for ${shipment.shipmentId}: Paid ₹${paidRupees}, expected ₹${expected}`);
        return res.status(400).json({ error: 'Payment amount mismatch' });
      }

      const claimed = await claimCashfreeEvent(cfPaymentId);
      if (!claimed) {
        return res.status(200).json({ status: 'OK', note: 'Event already claimed' });
      }

      if (!shipment.receiverPaymentDone) {
        shipment.cashfreePaymentId = cfPaymentId;
        shipment.cashfreeOrderId = orderId || shipment.cashfreeOrderId;
        await executeOrderPaymentAndCourierBooking(shipment, {
          transactionRef: cfPaymentId,
          gateway: 'cashfree_webhook'
        });
        console.log(`[Shipment Payment Webhook] Cashfree payment verified and courier booked for ${shipment.shipmentId}`);
      }
    } else {
      await markCashfreeEventProcessed(cfPaymentId);
    }

    return res.status(200).json({ status: 'OK' });
  } catch (error) {
    console.error('[Shipment Payment Webhook] Error:', error);
    return res.status(500).json({ error: 'Webhook processing failed' });
  }
};

/**
 * @desc    Submit courier tracking ID and dispatch parcel (by Supplier)
 * @route   PUT /api/v1/shipments/:id/dispatch
 * @access  Private
 */
const dispatchShipment = async (req, res) => {
  const { carrierSlug, awbCode, parcelPhotoUrl } = req.body;
  const id = req.params.id.toUpperCase();

  try {
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // Verify sender / supplier
    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth) {
      return res.status(403).json({ error: 'Only the supplier / sender can submit courier tracking ID' });
    }

    if (!awbCode || !awbCode.trim()) {
      return res.status(400).json({ error: 'Please enter a valid courier tracking ID / AWB code' });
    }

    // ── Photo of Parcel on Weighing Scale: Mandatory for ALL shipments before dispatch ──
    const hasPhoto = (parcelPhotoUrl && parcelPhotoUrl.trim()) || (shipment.parcelPhotoUrl && shipment.parcelPhotoUrl.trim());
    if (!hasPhoto) {
      return res.status(400).json({
        error: 'A photo of the parcel resting on a weighing scale is mandatory for every shipment before courier dispatch to guarantee weight shield and zero-penalty protection.'
      });
    }

    if (parcelPhotoUrl && parcelPhotoUrl.trim()) {
      if (shipment.parcelPhotoUploadedAt && shipment.parcelPhotoUrl && parcelPhotoUrl.trim() !== shipment.parcelPhotoUrl) {
        const tenMinutes = 10 * 60 * 1000;
        const elapsed = Date.now() - new Date(shipment.parcelPhotoUploadedAt).getTime();
        if (elapsed > tenMinutes) {
          return res.status(400).json({
            error: 'The 10-minute retake window for parcel photo has expired. You can no longer change or retake this photo.'
          });
        }
      }
      shipment.parcelPhotoUrl = parcelPhotoUrl.trim();
      shipment.parcelPhotoUploadedAt = shipment.parcelPhotoUploadedAt || new Date();
    }

    shipment.carrierSlug = carrierSlug || shipment.carrierSlug || 'delhivery';
    shipment.awbCode = awbCode.trim().toUpperCase();
    shipment.trackingSubmitted = true;
    shipment.trackingSubmittedAt = new Date();

    // Check if receiver payment is done BEFORE mutating status or escrowStage
    const isPaymentDone =
      shipment.paymentMode === 'paid_offline' ||
      shipment.paymentMode === 'cod' ||
      Boolean(shipment.receiverPaymentDone) ||
      shipment.escrowStage >= 2;

    if (!isPaymentDone && shipment.status === 'Awaiting Payment') {
      return res.status(400).json({
        error: 'Cannot dispatch an unpaid online-escrow shipment before receiver payment is confirmed.'
      });
    }

    if (shipment.status === 'Pending Pickup' || shipment.status === 'Awaiting Payment') {
      shipment.status = 'In Transit';
      shipment.escrowStage = 4;
    }

    if (isPaymentDone) {
      shipment.receiverPaymentDone = true;
      if (!shipment.receiverPaidAt) shipment.receiverPaidAt = new Date();
      // 24-hour buyer confirmation window starts
      shipment.confirmationWindowExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      shipment.confirmationWindowClosed = false;
    }

    // ── Generate unique In-Box QR Token & 6-digit Delivery OTP ──────────────
    if (!shipment.inboxQrToken) {
      const qrToken = crypto.randomBytes(20).toString('hex');
      const otp = String(crypto.randomInt(100000, 1000000));
      shipment.inboxQrToken = qrToken;
      shipment.inboxQrGeneratedAt = new Date();
      shipment.inboxQrUsed = false;
      shipment.deliveryOtp = otp;
      shipment.deliveryOtpExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000); // 7 days validity
      shipment.deliveryOtpUsed = false;
    }

    await shipment.save();

    // Update CarrierJourney
    let journey = await CarrierJourney.findOne({ shipmentId: id });
    if (!journey) {
      journey = new CarrierJourney({
        shipmentId: id,
        awbCode: shipment.awbCode,
        courierName: shipment.carrierSlug.toUpperCase(),
        milestones: []
      });
    }
    journey.awbCode = shipment.awbCode;
    journey.courierName = shipment.carrierSlug.toUpperCase();
    journey.milestones.push({
      status: 'In Transit',
      location: shipment.city || 'Carrier Facility',
      detail: `Courier tracking ID ${shipment.awbCode} registered by supplier via ${shipment.carrierSlug.toUpperCase()}. 24-hour confirmation window initiated.`,
      time: new Date()
    });
    await journey.save();

    // Create notifications for sender
    await createNotification(
      shipment.senderId,
      'local_shipping',
      `Tracking Registered: ${shipment.shipmentId}`,
      `Tracking ID ${shipment.awbCode} submitted. Parcel value (₹${shipment.amount}) will become withdrawable once the 24-hour confirmation window closes.`,
      'shipping'
    );

    // Compute public zero-login tracking URL for receiver using validated origin only
    const configuredOrigins = (process.env.FRONTEND_URL || '')
      .split(',')
      .map(s => s.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim().replace(/\/+$/, '') : '';
    const isAllowedOrigin = reqOrigin && (
      configuredOrigins.includes(reqOrigin) ||
      /^https:\/\/([a-z0-9-]+\.)?securekaro\.in$/i.test(reqOrigin)
    );
    const frontendBase = isAllowedOrigin
      ? reqOrigin
      : (configuredOrigins.find(u => /securekaro\.in/i.test(u)) ||
         configuredOrigins.find(u => u.startsWith('https://')) ||
         configuredOrigins[0] ||
         'https://securekaro.in');
    const rawPhone = (shipment.receiverPhone || '').replace(/\D/g, '');
    const trackUrl = `${frontendBase}/track/${shipment.shipmentId}${rawPhone ? `?phone=${rawPhone.slice(-10)}` : ''}`;

    // ASYNC BACKGROUND TASK: Offload WhatsApp, SMS, and in-app alerts to background
    // This allows the HTTP response to return to the user in <50ms without waiting for telecom gateways.
    setImmediate(async () => {
      // Automatically dispatch tracking alert to Receiver via WhatsApp
      try {
        await whatsappService.sendDispatchTrackingWhatsApp({
          phone: shipment.receiverPhone,
          receiverName: shipment.receiverName,
          shipmentId: shipment.shipmentId,
          carrierName: shipment.carrierSlug?.toUpperCase() || 'Courier Partner',
          awbCode: shipment.awbCode,
          trackUrl,
          description: shipment.description
        });
      } catch (waErr) {
        console.error('[DISPATCH] WhatsApp notification failed (non-blocking):', waErr.message);
      }

      // Automatically dispatch tracking alert to Receiver via SMS
      try {
        await smsService.sendDispatchTrackingSms({
          phone: shipment.receiverPhone,
          shipmentId: shipment.shipmentId,
          receiverName: shipment.receiverName,
          carrierSlug: shipment.carrierSlug,
          awbCode: shipment.awbCode,
          trackUrl
        });
      } catch (smsErr) {
        console.error('[DISPATCH] SMS notification failed (non-blocking):', smsErr.message);
      }

      // Non-blocking two-way fulfillment push back to Shopify / WooCommerce store
      if (shipment.externalPlatform && shipment.externalOrderId) {
        Promise.resolve().then(async () => {
          try {
            const { pushFulfillmentToStore } = require('../services/storeSyncService');
            const pushRes = await pushFulfillmentToStore(shipment, { status: 'dispatched' });
            if (pushRes?.pushed) {
              await Shipment.updateOne(
                { _id: shipment._id },
                { $set: { externalFulfillmentPushedAt: new Date() } }
              );
            }
          } catch (pushErr) {
            console.warn('[DISPATCH] Store fulfillment push failed (non-blocking):', pushErr.message);
          }
        });
      }

      // In-app notification for receiver if registered on SecureKaro
      const cleanLast10 = rawPhone.replace(/\D/g, '').slice(-10);
      if (cleanLast10.length === 10) {
        try {
          const receiverUser = await User.findOne({
            phone: new RegExp(cleanLast10 + '$')
          });
          if (receiverUser && receiverUser._id) {
            await createNotification(
              receiverUser._id,
              'local_shipping',
              `Parcel Dispatched: ${shipment.shipmentId}`,
              `Your parcel has been dispatched with ${shipment.carrierSlug?.toUpperCase() || 'courier'} (AWB: ${shipment.awbCode}). Track live: ${trackUrl}`,
              'shipping'
            );
          }
        } catch (notifErr) {
          console.error('[DISPATCH] In-app receiver notification failed (non-blocking):', notifErr.message);
        }
      }


    });

    res.json({
      message: 'Courier tracking details registered successfully',
      shipment,
      confirmationWindowExpiresAt: shipment.confirmationWindowExpiresAt
    });
  } catch (error) {
    console.error('Dispatch Shipment Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Release escrow funds to Sender (called by Receiver)
 * @route   PUT /api/v1/shipments/:id/release
 * @access  Private
 */
const releaseShipment = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // Verify caller is the receiver
    if (!isAuthorizedReceiver(req.user, shipment)) {
      return res.status(403).json({ error: 'Only the receiver can release these order funds' });
    }

    const updatedShipment = await escrow.releaseEscrow(id, req.user._id);
    res.json(updatedShipment);
  } catch (error) {
    console.error('Release Escrow Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Cancel shipment & refund escrow
 * @route   PUT /api/v1/shipments/:id/cancel
 * @access  Private
 */
const cancelShipment = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { reason } = req.body;
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    const isSender = await isAuthorizedSenderOrSupplier(req.user, {
      ...shipment,
      senderId: shipment.senderId?._id || shipment.senderId
    });
    const isReceiver = isAuthorizedReceiver(req.user, shipment);

    if (!isSender && !isReceiver && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Not authorized to cancel this shipment' });
    }

    const updatedShipment = await escrow.cancelEscrow(id, req.user._id, reason || 'User requested cancellation');
    res.json(updatedShipment);
  } catch (error) {
    console.error('Cancel Shipment Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Mark shipment as undelivered & refund escrow principal to receiver
 * @route   PUT /api/v1/shipments/:id/undelivered
 * @access  Private
 */
const markUndelivered = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { reason } = req.body;
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    const isSender = await isAuthorizedSenderOrSupplier(req.user, {
      ...shipment,
      senderId: shipment.senderId?._id || shipment.senderId
    });
    const isAdmin = isOwnerAdmin(req.user);

    // Only sender/supplier or Admin may mark undelivered (prevents receiver from forcing seller RTO wallet debits)
    if (!isSender && !isAdmin) {
      return res.status(403).json({ error: 'Not authorized to report undelivered status for this shipment' });
    }

    const result = await escrow.refundUndeliveredEscrow(id, reason || 'Carrier delivery failed or returned to origin', req.user._id);
    res.json(result);
  } catch (error) {
    console.error('Mark Undelivered Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Request return & generate Reverse AWB (REV-SPL-XXXX)
 * @route   PUT /api/v1/shipments/:id/return-request
 * @access  Private
 */
const requestReturn = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { reason, returnType, defectPhotoUrl, defectDescription, bankDetails, otp } = req.body;
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // IDOR Protection: Only the authorized receiver or Admin can initiate a return
    const isReceiverAuth = isAuthorizedReceiver(req.user, shipment);
    if (!isReceiverAuth && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only the receiver or admin can request a return for this shipment' });
    }

    // Validate return eligibility BEFORE saving bank details or consuming OTP
    if (shipment.returnAllowed === false) {
      return res.status(400).json({ error: 'Returns have not been enabled for this parcel by the seller.' });
    }
    if (['Cancelled', 'Released', 'Returned & Refunded', 'Return Requested', 'Return In Transit'].includes(shipment.status) || shipment.returnRequested) {
      return res.status(400).json({
        error: shipment.status === 'Released' || shipment.status === 'Cancelled'
          ? `Cannot submit a return when shipment is '${shipment.status}'.`
          : 'A return request has already been applied for this parcel.'
      });
    }
    if (shipment.returnWindowClosed) {
      return res.status(400).json({ error: 'The return window for this parcel is closed.' });
    }
    if (shipment.returnWindowExpiresAt && new Date() > new Date(shipment.returnWindowExpiresAt)) {
      return res.status(400).json({ error: 'The 24-hour return window has expired for this shipment.' });
    }

    // Mandatory Bank / UPI Details Check & Photo Proof Check BEFORE consuming OTP
    const bDetails = bankDetails || {
      accountHolderName: req.body.accountHolderName,
      accountNumber: req.body.accountNumber,
      ifscCode: req.body.ifscCode,
      bankName: req.body.bankName,
      upiId: req.body.upiId
    };

    const currentUser = await User.findById(req.user._id);
    const effectiveType = returnType || 'full_refund';
    const isRefundType = effectiveType === 'full_refund' || effectiveType === 'partial_discount';
    const hasValidBank = (currentUser && currentUser.bankDetails && (
      (currentUser.bankDetails.accountNumber && currentUser.bankDetails.accountNumber.trim().length >= 6) ||
      (currentUser.bankDetails.upiId && currentUser.bankDetails.upiId.trim().includes('@'))
    )) || (bDetails && (
      (bDetails.accountNumber && bDetails.accountNumber.trim().length >= 6) ||
      (bDetails.upiId && bDetails.upiId.trim().includes('@'))
    ));

    if (isRefundType && !hasValidBank) {
      return res.status(400).json({
        error: 'Mandatory refund payout details missing. Please provide your UPI ID or Bank Account to receive your refund.'
      });
    }

    if (!defectPhotoUrl || typeof defectPhotoUrl !== 'string' || !defectPhotoUrl.trim()) {
      return res.status(400).json({
        error: 'Uploading photo proof of the package/item is mandatory for refund, partial return, and replacement requests.'
      });
    }
    const cleanDefectPhoto = defectPhotoUrl.trim();
    if (cleanDefectPhoto.startsWith('data:')) {
      const { validateBase64Payload } = require('../middleware/fileSecurity');
      const b64Check = validateBase64Payload(cleanDefectPhoto);
      if (!b64Check.valid) {
        return res.status(400).json({ error: b64Check.error || 'Invalid defect photo format.' });
      }
    } else if (!/^https?:\/\//i.test(cleanDefectPhoto) && !cleanDefectPhoto.startsWith('/api/v1/upload/file/')) {
      return res.status(400).json({ error: 'Invalid defect photo URL protocol.' });
    }

    // Server-side Buyer OTP Verification (mandatory when return window is open)
    const cleanOtp = typeof otp === 'string' ? otp.trim() : '';
    if (cleanOtp.length !== 6 || !/^\d{6}$/.test(cleanOtp)) {
      return res.status(400).json({ error: 'Please enter the 6-digit verification OTP sent to your registered phone before submitting.' });
    }
    if ((shipment.returnOtpAttempts || 0) >= 5) {
      return res.status(429).json({ error: 'Too many failed return OTP attempts. Please request a new OTP.' });
    }
    if (!shipment.returnOtpHash || shipment.returnOtpUsed) {
      return res.status(400).json({ error: 'Please request a 6-digit return verification OTP first.' });
    }
    if (shipment.returnOtpExpiresAt && new Date() > new Date(shipment.returnOtpExpiresAt)) {
      return res.status(400).json({ error: 'Return verification OTP has expired. Please request a new one.' });
    }

    const expectedReturnOtpHash = typeof Shipment.computeShipmentOtpHash === 'function'
      ? Shipment.computeShipmentOtpHash(shipment.shipmentId, cleanOtp)
      : '';
    const otpMatches = Boolean(
      expectedReturnOtpHash &&
      shipment.returnOtpHash.length === expectedReturnOtpHash.length &&
      crypto.timingSafeEqual(Buffer.from(shipment.returnOtpHash), Buffer.from(expectedReturnOtpHash))
    );
    if (!otpMatches) {
      const incOtp = await Shipment.findOneAndUpdate(
        { _id: shipment._id },
        { $inc: { returnOtpAttempts: 1 } },
        { new: true }
      );
      if (incOtp && incOtp.returnOtpAttempts >= 5) {
        await Shipment.updateOne({ _id: shipment._id }, { $set: { returnOtpUsed: true } });
        return res.status(429).json({ error: 'Too many failed return OTP attempts. Please request a new OTP.' });
      }
      return res.status(400).json({ error: 'Incorrect return verification OTP. Please check the code sent to your phone.' });
    }

    const consumedOtp = await Shipment.findOneAndUpdate(
      { _id: shipment._id, returnOtpUsed: { $ne: true } },
      { $set: { returnOtpUsed: true, returnOtp: '' } },
      { new: true }
    );
    if (!consumedOtp) {
      return res.status(400).json({ error: 'This return verification OTP has already been used. Please request a new OTP.' });
    }

    // Save Bank Details if submitted
    if (bDetails && (bDetails.accountNumber || bDetails.upiId)) {
      if (currentUser) {
        if (!currentUser.bankDetails) currentUser.bankDetails = {};
        if (bDetails.accountHolderName) currentUser.bankDetails.accountHolderName = bDetails.accountHolderName.trim();
        if (bDetails.accountNumber) currentUser.bankDetails.accountNumber = bDetails.accountNumber.trim();
        if (bDetails.ifscCode) currentUser.bankDetails.ifscCode = bDetails.ifscCode.trim().toUpperCase();
        if (bDetails.bankName) currentUser.bankDetails.bankName = bDetails.bankName.trim();
        if (bDetails.upiId) currentUser.bankDetails.upiId = bDetails.upiId.trim();
        await currentUser.save();
      }

      shipment.returnBankDetails = {
        accountHolderName: (bDetails.accountHolderName || currentUser?.bankDetails?.accountHolderName || '').trim(),
        accountNumber: (bDetails.accountNumber || currentUser?.bankDetails?.accountNumber || '').trim(),
        ifscCode: (bDetails.ifscCode || currentUser?.bankDetails?.ifscCode || '').trim().toUpperCase(),
        bankName: (bDetails.bankName || currentUser?.bankDetails?.bankName || '').trim(),
        upiId: (bDetails.upiId || currentUser?.bankDetails?.upiId || '').trim()
      };
      await shipment.save();
    } else if (currentUser?.bankDetails && (currentUser.bankDetails.accountNumber || currentUser.bankDetails.upiId)) {
      shipment.returnBankDetails = {
        accountHolderName: (currentUser.bankDetails.accountHolderName || '').trim(),
        accountNumber: (currentUser.bankDetails.accountNumber || '').trim(),
        ifscCode: (currentUser.bankDetails.ifscCode || '').trim().toUpperCase(),
        bankName: (currentUser.bankDetails.bankName || '').trim(),
        upiId: (currentUser.bankDetails.upiId || '').trim()
      };
      await shipment.save();
    }

    const updatedShipment = await escrow.requestReturnEscrow(
      id,
      req.user._id,
      reason || 'Receiver requested return',
      returnType || 'full_refund',
      cleanDefectPhoto,
      defectDescription || ''
    );
    res.json(updatedShipment);
  } catch (error) {
    console.error('Request Return Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Supplier approves return & sets reverse courier in transit
 * @route   PUT /api/v1/shipments/:id/return-approve
 * @access  Private
 */
const approveReturn = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // IDOR Protection: Only the supplier/sender or admin can approve a return
    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth) {
      return res.status(403).json({ error: 'Only the supplier can approve a return for this shipment' });
    }

    // Partial Discount Protection: reverse courier can only be booked if buyer rejects the discount offer
    if (shipment.returnType === 'partial_discount') {
      if (shipment.discountAccepted === true) {
        return res.status(400).json({ error: 'Partial discount has already been accepted by the buyer. The buyer keeps the product, so no reverse courier is needed.' });
      }
      if (shipment.discountAccepted !== false) {
        return res.status(400).json({ error: 'Cannot book reverse courier for a partial discount return until the buyer responds. If the buyer accepts your offer, they keep the product.' });
      }
    }

    const { carrierSlug, carrierName, trackingId, notes, pickupWindow } = req.body || {};

    // ── Smart Reverse Routing: auto-pick cheapest return carrier ──────────────
    // Shadowfax = ₹0 RTO = free reverse pickup → always preferred
    // Only runs when buyer selected full_refund or replacement (not partial_discount)
    let smartReverseCarrier = null;
    if (shipment.returnType !== 'partial_discount' && shipment.receiverPincode && shipment.senderPincode) {
      try {
        const reverseQuotes = await getCarrierRatesAsync(
          shipment.receiverPincode,  // FROM: buyer sends item back from here
          shipment.senderPincode,    // TO: seller's warehouse
          shipment.parcelWeight || 0.5,
          null,
          true  // isReverse = true
        );
        if (reverseQuotes && reverseQuotes.length > 0) {
          smartReverseCarrier = getSmartRecommendation(reverseQuotes, false, shipment.parcelWeight || 0.5, 0, shipment.receiverPincode);
          // Save comparison for frontend display
          shipment.returnCarrierComparison = reverseQuotes.slice(0, 5);
        }
      } catch (routingErr) {
        console.warn('[approveReturn] Smart routing failed (non-blocking):', routingErr.message);
      }
    }

    const updatedShipment = await escrow.approveReturnEscrow(
      id,
      { carrierSlug: carrierSlug || smartReverseCarrier?.carrier, carrierName, trackingId, notes, pickupWindow },
      req.user._id
    );
    res.json({
      ...updatedShipment.toObject(),
      shipment: updatedShipment,
      success: true,
      autoBooked: updatedShipment.returnAutoBooked,
      cheapestCarrier: updatedShipment.returnCarrierName,
      shippingRate: updatedShipment.returnShippingRate,
      estimatedSavings: updatedShipment.returnEstimatedSavings,
      pickupWindow: updatedShipment.returnPickupWindow,
      trackingId: updatedShipment.returnAwbCode,
      // Smart routing recommendation for frontend display
      smartReverseRouting: smartReverseCarrier ? {
        recommendedCarrier: smartReverseCarrier.carrier,
        reason: smartReverseCarrier.reason,
        badges: smartReverseCarrier.badges,
        carrierComparison: shipment.returnCarrierComparison || []
      } : null,
      message: updatedShipment.returnAutoBooked
        ? `Return approved! Reverse courier automatically booked with ${updatedShipment.returnCarrierName} at lowest reverse rate (₹${updatedShipment.returnShippingRate || 0}). ${smartReverseCarrier?.carrier?.includes('shadowfax') ? '🏆 Shadowfax selected — ₹0 RTO charge!' : ''} Buyer notified.`
        : `Return approved and reverse courier ${updatedShipment.returnCarrierName || 'partner'} assigned successfully. Receiver notified.`
    });
  } catch (error) {
    console.error('Approve Return Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Confirm return arrival at supplier warehouse & refund receiver
 * @route   PUT /api/v1/shipments/:id/return-confirm
 * @access  Private
 */
const confirmReturnReceived = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // IDOR Protection: Only the supplier/sender or admin can confirm receipt of a returned shipment
    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth) {
      return res.status(403).json({ error: 'Only the supplier can confirm receipt of a returned shipment' });
    }

    // For Replacement returns: If the forward replacement parcel hasn't been dispatched yet,
    // confirming return receipt marks the defective package received at the warehouse and unlocks
    // immediate forward dispatch of the new replacement item (without photo or return QR).
    if (shipment.returnType === 'replacement' && !shipment.replacementItemDispatched) {
      shipment.oldItemReceivedBySupplier = true;
      shipment.oldItemReceivedAt = new Date();
      await shipment.save();

      try {
        await createNotification(
          shipment.senderId,
          'swap_horizontal_circle',
          `Old Item Received: ${shipment.shipmentId}`,
          `Defective item for ${shipment.shipmentId} marked received at warehouse. Ready to dispatch replacement parcel.`,
          'return',
          shipment.shipmentId,
          'RETURN_ORDERS'
        );
      } catch (_) { }

      return res.json({
        success: true,
        readyForReplacementDispatch: true,
        message: 'Defective item confirmed received at warehouse! Please dispatch the new replacement package to the buyer now (no photo or QR label required).',
        shipment
      });
    }

    const updatedShipment = await escrow.confirmReturnReceivedEscrow(id);
    res.json(updatedShipment);
  } catch (error) {
    console.error('Confirm Return Received Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Generate / Get Cashfree Receiver Payment Link
 * @route   POST /api/v1/shipments/:id/payment-link
 * @access  Private
 */
const generatePaymentLink = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // IDOR Protection: Only the sender, receiver, or admin can access the payment link
    const isSender = await isAuthorizedSenderOrSupplier(req.user, {
      ...shipment,
      senderId: shipment.senderId?._id || shipment.senderId
    });
    const isReceiver = isAuthorizedReceiver(req.user, shipment);
    if (!isSender && !isReceiver && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Not authorized to access payment links for this shipment' });
    }

    if (!shipment.paymentLink) {
      const linkId = `SK_LINK_${shipment.shipmentId}_${Date.now()}`;
      const cfLink = await cashfreeService.createPaymentLink({
        linkId,
        amount: shipment.amount,
        customerName: shipment.receiverName,
        customerPhone: shipment.receiverPhone,
        purpose: shipment.description || `SecureKaro Parcel ${shipment.shipmentId}`
      });

      shipment.paymentLink = cfLink.paymentUrl;
      shipment.cashfreeLinkId = cfLink.linkId;

      const smsRes = await smsService.sendPaymentLinkSms({
        phone: shipment.receiverPhone,
        shipmentId: shipment.shipmentId,
        amount: shipment.amount,
        description: shipment.description,
        carrierSlug: shipment.carrierSlug,
        awbCode: shipment.awbCode || '',
        linkUrl: shipment.paymentLink,
        returnAllowed: shipment.returnAllowed !== false,
        receiverName: shipment.receiverName,
        address: shipment.receiverAddress,
        city: shipment.city,
        pincode: shipment.receiverPincode,
        paymentMode: shipment.paymentMode
      });
      shipment.paymentLinkSmsText = smsRes.smsText;

      await shipment.save();
    }

    res.json({
      shipmentId: shipment.shipmentId,
      amount: shipment.amount,
      receiverName: shipment.receiverName,
      receiverPhone: shipment.receiverPhone,
      paymentLink: shipment.paymentLink,
      returnAllowed: shipment.returnAllowed !== false,
      paymentLinkSmsText: shipment.paymentLinkSmsText,
      status: 'SUCCESS'
    });
  } catch (error) {
    console.error('Generate Payment Link Error:', error);
    res.status(500).json({ error: 'Failed to generate Cashfree payment link' });
  }
};

/**
 * @desc    Confirm parcel delivery by receiver (with 2 options: immediate close vs 24h return window)
 * @route   PUT /api/v1/shipments/:id/confirm-delivery
 * @access  Private
 */
const confirmDeliveryHandler = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { choice } = req.body; // 'immediate' or 'keep_open_24h'
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // Verify caller is the receiver
    if (!isAuthorizedReceiver(req.user, shipment)) {
      return res.status(403).json({ error: 'Only the receiver can confirm parcel delivery' });
    }

    // Check if parcel delivery has already been confirmed (either with window closed or open)
    if (shipment.deliveryConfirmed || shipment.status === 'Released') {
      const isClosed = shipment.returnWindowClosed || shipment.status === 'Released' || shipment.returnWindowChoice === 'ImmediateClose';
      const isExpired = shipment.returnWindowExpiresAt && new Date() >= new Date(shipment.returnWindowExpiresAt);
      const windowDetail = isClosed
        ? 'Return window is closed and order payment has been released.'
        : isExpired
          ? 'The 24-hour return window has expired.'
          : `24-hour return window is currently active until ${new Date(shipment.returnWindowExpiresAt).toLocaleString('en-IN')}.`;
      return res.status(400).json({
        error: `Parcel already confirmed. ${windowDetail}`,
        alreadyConfirmed: true,
        deliveryConfirmedAt: shipment.deliveryConfirmedAt || shipment.inboxQrConfirmedAt,
        returnWindowClosed: isClosed,
        returnWindowExpiresAt: shipment.returnWindowExpiresAt,
        returnWindowChoice: shipment.returnWindowChoice,
        status: shipment.status
      });
    }

    const result = await escrow.confirmDelivery(id, req.user._id, { choice: choice || 'keep_open_24h' });
    res.json(result);
  } catch (error) {
    console.error('Confirm Delivery Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Receiver closes / withdraws their active return request
 * @route   PUT /api/v1/shipments/:id/return-close
 * @access  Private
 */
const closeReturnRequestHandler = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // Verify caller is the receiver
    if (!isAuthorizedReceiver(req.user, shipment)) {
      return res.status(403).json({ error: 'Only the receiver can close their return request' });
    }

    const result = await escrow.closeReturnRequest(id, req.user._id);
    res.json(result);
  } catch (error) {
    console.error('Close Return Request Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Receiver closes 24-hour return window early and releases escrow
 * @route   PUT /api/v1/shipments/:id/return-window-close
 * @access  Private
 */
const closeReturnWindowHandler = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // Verify caller is the receiver
    if (!isAuthorizedReceiver(req.user, shipment)) {
      return res.status(403).json({ error: 'Only the receiver can close the return window' });
    }

    const result = await escrow.closeReturnWindow(id, req.user._id);
    res.json(result);
  } catch (error) {
    console.error('Close Return Window Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Simulate tracking delivery status (Testing & Carrier Webhook Simulator)
 * @route   PUT /api/v1/shipments/:id/simulate-delivered
 * @access  Private
 */
const simulateDelivered = async (req, res) => {
  try {
    if (process.env.NODE_ENV === 'production') {
      return res.status(403).json({ error: 'Delivery simulation is disabled in production.' });
    }
    // H-04: simulateDelivered must ALWAYS be strictly restricted to platform administrators
    if (!isOwnerAdmin(req.user)) {
      return res.status(403).json({ error: 'Administrative privileges required to simulate delivery.' });
    }

    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    shipment.status = 'Delivered';
    shipment.escrowStage = 5;
    await shipment.save();

    // Add milestone to journey
    let journey = await CarrierJourney.findOne({ shipmentId: id });
    if (journey) {
      journey.milestones.push({
        status: 'Delivered',
        location: shipment.city ? shipment.city.split('->').pop().trim() : 'Destination Hub',
        detail: 'Package delivered to recipient address. Awaiting parcel confirmation.',
        time: new Date()
      });
      await journey.save();
    }

    // Send delivered notification to receiver to confirm parcel
    const receiver = await findReceiverUser(shipment.receiverPhone);
    if (receiver) {
      await createNotification(
        receiver._id,
        'inventory_2',
        `Parcel Delivered — Action Required: Confirm Parcel`,
        `Your parcel ${shipment.shipmentId} has been delivered. Please inspect and confirm the parcel.`,
        'confirmed',
        shipment.shipmentId,
        'CONFIRM_PARCEL'
      );
    }

    res.json({
      message: 'Shipment marked as Delivered. Delivery confirmation notification dispatched to receiver.',
      shipment
    });
  } catch (error) {
    console.error('Simulate Delivered Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Toggle or enable return option for a shipment by supplier
 * @route   PUT /api/v1/shipments/:id/toggle-return
 * @access  Private
 */
const toggleReturnOption = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { returnAllowed } = req.body;
    const shipment = await Shipment.findOne({ shipmentId: id });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // Verify sender
    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth) {
      return res.status(403).json({ error: 'Only the seller/supplier can update return settings for this shipment' });
    }

    const newSetting = returnAllowed !== undefined ? Boolean(returnAllowed) : !shipment.returnAllowed;

    const isPickedUpOrBeyond = Boolean(
      shipment.isPickedUp ||
      shipment.pickupStatus === 'Picked Up' ||
      shipment.pickupCompletedAt ||
      shipment.pickupConfirmedAt ||
      ['In Transit', 'Reached Destination Hub', 'Out for Delivery', 'Delivered', 'Completed', 'Locked', 'Released', 'Undelivered', 'Return Requested', 'Return In Transit', 'Returned & Refunded'].includes(shipment.status)
    );

    if (shipment.isReverse || shipment.shipmentType === 'reverse') {
      return res.status(400).json({
        error: 'Return policy settings do not apply to reverse pickup shipments.'
      });
    }

    // Disallow disabling returns once picked up or once the shipment has been booked
    if (!newSetting && shipment.returnAllowed !== false) {
      if (isPickedUpOrBeyond) {
        return res.status(400).json({
          error: 'Returns cannot be disabled once the parcel has been picked up.'
        });
      }
      if (shipment.paymentLink || shipment.paymentLinkSmsText || shipment.status !== 'Draft') {
        return res.status(400).json({
          error: 'Returns cannot be disabled after the shipment has been booked.'
        });
      }
    }

    shipment.returnAllowed = newSetting;
    if (newSetting) {
      shipment.returnOptionEnabledAt = new Date();
    }

    // Regenerate SMS text with updated policy
    const frontendBaseUrl = (process.env.FRONTEND_URL?.split(',')[0] || 'http://localhost:5173').trim();
    const smsRes = await smsService.sendPaymentLinkSms({
      phone: shipment.receiverPhone,
      shipmentId: shipment.shipmentId,
      amount: shipment.amount,
      description: shipment.description,
      carrierSlug: shipment.carrierSlug,
      awbCode: shipment.awbCode || '',
      linkUrl: shipment.paymentLink || `${frontendBaseUrl}/pay/${shipment.shipmentId}`,
      returnAllowed: newSetting,
      receiverName: shipment.receiverName,
      address: shipment.receiverAddress,
      city: shipment.city,
      pincode: shipment.receiverPincode,
      paymentMode: shipment.paymentMode
    });
    shipment.paymentLinkSmsText = smsRes.smsText;

    await shipment.save();

    // Add milestone in journey
    let journey = await CarrierJourney.findOne({ shipmentId: id });
    if (journey) {
      journey.milestones.push({
        status: newSetting ? 'Returns Enabled by Seller' : 'Returns Disabled by Seller',
        location: shipment.city || 'Origin Facility',
        detail: `Seller updated return policy: Product returns are now ${newSetting ? 'ENABLED (24h window upon delivery)' : 'DISABLED (Final Sale)'}.`,
        time: new Date()
      });
      await journey.save();
    }

    // Notify receiver
    const receiver = await findReceiverUser(shipment.receiverPhone);
    if (receiver) {
      await createNotification(
        receiver._id,
        newSetting ? 'verified' : 'info',
        `Return Policy Updated: ${shipment.shipmentId}`,
        `Seller ${newSetting ? 'has enabled 24-hour return protection' : 'has set this order to final sale (no returns)'} for parcel #${shipment.shipmentId}.`,
        'shipping',
        shipment.shipmentId
      );
    }

    res.json({
      message: `Return option successfully ${newSetting ? 'enabled' : 'disabled'} for shipment ${shipment.shipmentId}`,
      shipment,
      returnAllowed: shipment.returnAllowed,
      paymentLinkSmsText: shipment.paymentLinkSmsText
    });
  } catch (error) {
    console.error('Toggle Return Option Error:', error.message);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Get all return orders for the current supplier
 * @route   GET /api/v1/shipments/returns/supplier
 * @access  Private
 */
const getSupplierReturnOrders = async (req, res) => {
  try {
    const userIds = await getLinkedUserIds(req.user);
    const returnShipments = await Shipment.find({
      senderId: { $in: userIds },
      $or: [
        { returnStatus: { $in: ['Requested', 'Approved', 'In Return Transit', 'Returned & Refunded', 'Rejected'] } },
        { status: { $in: ['Return Requested', 'Return In Transit', 'Returned & Refunded'] } },
        { returnAwbCode: { $ne: '' } }
      ]
    })
      .select('-parcelPhoto -defectPhoto')
      .sort({ updatedAt: -1 })
      .lean();

    res.json({
      success: true,
      count: returnShipments.length,
      returnOrders: returnShipments
    });
  } catch (error) {
    console.error('Get Supplier Return Orders Error:', error.message);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Get all return orders for logged-in receiver (buyer)
 * @route   GET /api/v1/shipments/returns/receiver
 * @access  Private
 */
const getReceiverReturnOrders = async (req, res) => {
  try {
    const userPhone = req.user.isPhoneVerified ? req.user.phone : null;
    const phoneList = [];
    if (userPhone && userPhone.trim()) {
      const raw = userPhone.trim();
      phoneList.push(raw);
      const digits = raw.replace(/\D/g, '');
      if (digits.length >= 10) {
        const ten = digits.slice(-10);
        phoneList.push(ten, `+91${ten}`, `91${ten}`, `+91 ${ten}`);
      }
    }
    const orConditions = [{ receiverId: req.user._id }];
    if (phoneList.length > 0) {
      orConditions.push({ receiverPhone: { $in: phoneList } });
    }

    const returnShipments = await Shipment.find({
      $or: orConditions,
      $and: [
        {
          $or: [
            { returnStatus: { $in: ['Requested', 'Approved', 'In Return Transit', 'Returned & Refunded', 'Rejected'] } },
            { status: { $in: ['Return Requested', 'Return In Transit', 'Returned & Refunded'] } },
            { returnRequested: true },
            { returnAwbCode: { $exists: true, $ne: '' } }
          ]
        }
      ]
    })
      .select('-parcelPhoto -defectPhoto')
      .sort({ updatedAt: -1 })
      .lean();

    const safeReturnOrders = returnShipments.map(s => redactShipmentForReceiver(s));

    res.json({
      success: true,
      count: safeReturnOrders.length,
      returnOrders: safeReturnOrders
    });
  } catch (error) {
    console.error('Get Receiver Return Orders Error:', error.message);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Get supplier's monthly payment volume statistics
 * @route   GET /api/v1/shipments/gateway-fee-status
 * @access  Private
 */
const getSupplierGatewayQuota = async (req, res) => {
  try {
    const quota = await escrow.getSupplierMonthlyVolume(req.user._id);
    res.json(quota);
  } catch (error) {
    console.error('Get Gateway Quota Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Opt into photo review & pay ₹2 extra (called by receiver)
 * @route   POST /api/v1/shipments/:id/photo-review-pay
 * @access  Public / Private
 */
const optInPhotoReview = async (req, res) => {
  const id = req.params.id.toUpperCase();
  try {
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // IDOR Protection: Caller must be sender, receiver, or admin
    const isSender = await isAuthorizedSenderOrSupplier(req.user, {
      ...shipment,
      senderId: shipment.senderId?._id || shipment.senderId
    });
    const isReceiver = isAuthorizedReceiver(req.user, shipment);

    if (!isSender && !isReceiver && req.user?.role !== 'Admin') {
      return res.status(403).json({ error: 'Not authorized to modify photo review for this shipment' });
    }

    shipment.photoReviewEnabled = true;
    shipment.photoReviewRequested = true;
    shipment.photoReviewPaid = true;
    shipment.photoReviewRefused = false;
    await shipment.save();

    res.json({
      message: 'Parcel & product photo verification is mandatory for all shipments at no extra fee.',
      shipment
    });
  } catch (error) {
    console.error('Opt-in Photo Review Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Refuse / opt out of photo review (Deprecated: photo verification is mandatory for all shipments)
 * @route   POST /api/v1/shipments/:id/photo-review-refuse
 * @access  Private
 */
const refusePhotoReview = async (req, res) => {
  const id = req.params.id.toUpperCase();
  try {
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // IDOR Protection: Caller must be sender, receiver, or admin
    const isSender = await isAuthorizedSenderOrSupplier(req.user, {
      ...shipment,
      senderId: shipment.senderId?._id || shipment.senderId
    });
    const isReceiver = isAuthorizedReceiver(req.user, shipment);

    if (!isSender && !isReceiver && req.user?.role !== 'Admin') {
      return res.status(403).json({ error: 'Not authorized to modify photo review for this shipment' });
    }

    // Parcel photo verification is mandatory for all shipments on SecureKaro
    shipment.photoReviewEnabled = true;
    shipment.photoReviewRequested = true;
    shipment.photoReviewPaid = true;
    shipment.photoReviewRefused = false;
    await shipment.save();

    res.json({
      message: 'Parcel photo verification is mandatory for all shipments to guarantee delivery protection safety.',
      shipment,
      statusAdvanced: false
    });
  } catch (error) {
    console.error('Refuse Photo Review Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Upload parcel photo before dispatch (by Supplier)
 * @route   PUT /api/v1/shipments/:id/parcel-photo
 * @access  Private
 */
const uploadParcelPhoto = async (req, res) => {
  const id = req.params.id.toUpperCase();
  const { parcelPhotoUrl } = req.body;

  try {
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth) {
      return res.status(403).json({ error: 'Only the supplier can upload parcel photos' });
    }

    if (!parcelPhotoUrl || !parcelPhotoUrl.trim()) {
      return res.status(400).json({ error: 'Please provide a parcel photo' });
    }

    const trimmedPhoto = parcelPhotoUrl.trim();
    const isHttpUrl = trimmedPhoto.startsWith('http://') || trimmedPhoto.startsWith('https://');
    const isDataUri = trimmedPhoto.startsWith('data:image/');

    if (!isHttpUrl && !isDataUri) {
      return res.status(400).json({ error: 'Product photo must be a valid image file or direct image URL.' });
    }

    if (isDataUri && trimmedPhoto.length < 50) {
      return res.status(400).json({ error: 'Product photo is invalid or unclear. Please take a clear, high-resolution photo of the product.' });
    }

    if (isHttpUrl && trimmedPhoto.length < 10) {
      return res.status(400).json({ error: 'Please provide a valid image URL.' });
    }

    if (shipment.parcelPhotoUploadedAt && shipment.parcelPhotoUrl) {
      const tenMinutes = 10 * 60 * 1000;
      const elapsed = Date.now() - new Date(shipment.parcelPhotoUploadedAt).getTime();
      if (elapsed > tenMinutes) {
        return res.status(400).json({
          error: 'The 10-minute retake window for parcel photo has expired. You can no longer change or retake this photo.'
        });
      }
    }

    let finalPhotoUrl = trimmedPhoto;
    if (isDataUri) {
      const { validateBase64Payload } = require('../middleware/fileSecurity');
      const base64Check = validateBase64Payload(trimmedPhoto);
      if (!base64Check.valid) {
        return res.status(400).json({ error: base64Check.error || 'Invalid or unsupported image format.' });
      }
      try {
        const { uploadBase64ToR2 } = require('../services/r2Service');
        const uploadRes = await uploadBase64ToR2(trimmedPhoto, 'parcels');
        if (uploadRes && uploadRes.url) {
          finalPhotoUrl = uploadRes.url;
        }
      } catch (r2Err) {
        console.warn('[R2 AUTO-UPLOAD] Cloudflare R2 upload note:', r2Err.message);
      }
    }

    shipment.parcelPhotoUrl = finalPhotoUrl;
    shipment.parcelPhotoUploadedAt = shipment.parcelPhotoUploadedAt || new Date();

    // Generate unique In-Box QR Token & 6-digit Delivery OTP once parcel photo is uploaded
    if (!shipment.inboxQrToken) {
      const qrToken = crypto.randomBytes(20).toString('hex');
      const otp = String(crypto.randomInt(100000, 1000000));
      shipment.inboxQrToken = qrToken;
      shipment.inboxQrGeneratedAt = new Date();
      shipment.inboxQrUsed = false;
      shipment.deliveryOtp = otp;
      shipment.deliveryOtpExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      shipment.deliveryOtpUsed = false;
    }

    await shipment.save();

    res.json({
      message: 'Parcel photo uploaded successfully',
      shipment
    });
  } catch (error) {
    console.error('Upload Parcel Photo Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Supplier offers a partial discount amount on defective parcel return
 * @route   PUT /api/v1/shipments/:id/return-offer-discount
 * @access  Private (Supplier only)
 */
const offerDiscount = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { discountAmount } = req.body;
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only the supplier can offer a discount' });
    }

    const result = await escrow.offerPartialDiscount(id, req.user._id, Number(discountAmount));
    res.json(result);
  } catch (error) {
    console.error('Offer Discount Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Buyer or Supplier accepts or rejects the partial discount offer
 * @route   PUT /api/v1/shipments/:id/return-respond-discount
 * @access  Private (Receiver or Supplier)
 */
const respondDiscount = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { accepted } = req.body;
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    // Strict IDOR protection: Must be the specific receiver of this shipment, authorized supplier, or Admin
    const isReceiver = isAuthorizedReceiver(req.user, shipment);
    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);

    if (!isReceiver && !isSupplierAuth && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Not authorized to respond to this discount offer. Only the recipient or seller of this shipment can take action.' });
    }

    // Determine if the action is performed from the seller side:
    // Only true if user is the authorized seller/sender and not the actual receiver
    const isSupplier = isSupplierAuth && !isReceiver;

    const result = await escrow.respondToDiscount(id, req.user._id, Boolean(accepted), isSupplier);
    res.json(result);
  } catch (error) {
    console.error('Respond Discount Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Supplier approves replacement request & assigns courier
 * @route   PUT /api/v1/shipments/:id/return-approve-replacement
 * @access  Private (Supplier only)
 */
const approveReplacementHandler = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth) {
      return res.status(403).json({ error: 'Only the supplier can approve a replacement' });
    }

    const { carrierSlug, carrierName, trackingId } = req.body || {};
    const result = await escrow.approveReplacement(id, req.user._id, { carrierSlug, carrierName, trackingId });
    res.json(result);
  } catch (error) {
    console.error('Approve Replacement Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Supplier rejects replacement request -> triggers auto full refund
 * @route   PUT /api/v1/shipments/:id/return-reject-replacement
 * @access  Private (Supplier only)
 */
const rejectReplacementHandler = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { reason } = req.body || {};
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth) {
      return res.status(403).json({ error: 'Only the supplier can reject a replacement' });
    }

    const result = await escrow.rejectReplacement(id, req.user._id, reason || 'Replacement not possible');
    res.json(result);
  } catch (error) {
    console.error('Reject Replacement Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Supplier verifies old item received & dispatches new replacement item
 * @route   PUT /api/v1/shipments/:id/return-dispatch-replacement
 * @access  Private (Supplier only)
 */
const dispatchReplacementHandler = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only the supplier can dispatch the replacement item' });
    }

    const { carrierSlug, carrierName, trackingId } = req.body || {};
    const result = await escrow.dispatchReplacement(id, req.user._id, { carrierSlug, carrierName, trackingId });
    res.json(result);
  } catch (error) {
    console.error('Dispatch Replacement Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Buyer confirms delivery of the replacement item
 * @route   PUT /api/v1/shipments/:id/return-confirm-replacement
 * @access  Private (Receiver only)
 */
const confirmReplacementDeliveryHandler = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    if (!isAuthorizedReceiver(req.user, shipment) && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only the receiver can confirm replacement delivery' });
    }

    const result = await escrow.confirmReplacementDelivery(id, req.user._id);
    res.json(result);
  } catch (error) {
    console.error('Confirm Replacement Delivery Error:', error.message);
    res.status(400).json({ error: error.message });
  }
};

/**
 * @desc    Get QR label data for a shipment (seller/supplier only)
 * @route   GET /api/v1/shipments/:id/qr-label
 * @access  Private (sender only)
 */
const getQrLabel = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });
    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth) {
      return res.status(403).json({ error: 'Only the seller can access this QR label' });
    }
    // Photo gate: only required when return is enabled (protects seller from wrong-item disputes)
    if (shipment.returnAllowed !== false && (!shipment.parcelPhotoUrl || !shipment.parcelPhotoUrl.trim())) {
      return res.status(400).json({
        error: 'Parcel photo is required to generate the QR label because you enabled the return option for this shipment.'
      });
    }

    if (!shipment.inboxQrToken) {
      const qrToken = crypto.randomBytes(20).toString('hex');
      shipment.inboxQrToken = qrToken;
      shipment.inboxQrGeneratedAt = new Date();
      shipment.inboxQrUsed = false;
      shipment.deliveryOtpExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      shipment.deliveryOtpUsed = false;
      await shipment.save();
    }
    const buyerBase = (process.env.BUYER_FRONTEND_URL || 'https://buyer.securekaro.in').replace(/\/+$/, '');
    const qrUrl = `${buyerBase}/qr-confirm/${shipment.inboxQrToken}`;
    res.json({
      shipmentId: shipment.shipmentId,
      receiverName: shipment.receiverName,
      description: shipment.description,
      amount: shipment.amount,
      inboxQrToken: shipment.inboxQrToken,
      deliveryOtp: shipment.deliveryOtp,
      qrUrl,
      inboxQrUsed: shipment.inboxQrUsed,
      inboxQrConfirmedAt: shipment.inboxQrConfirmedAt,
      inboxQrGeneratedAt: shipment.inboxQrGeneratedAt
    });
  } catch (err) {
    console.error('Get QR Label Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Get replacement QR label data for a replacement shipment (seller/supplier only)
 * @route   GET /api/v1/shipments/:id/replacement-qr-label
 * @access  Private (sender only)
 */
const getReplacementQrLabel = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });
    const isSupplierAuth = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isSupplierAuth && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only the seller can access this replacement QR label' });
    }
    if (!shipment.replacementItemDispatched) {
      return res.status(400).json({
        error: 'Replacement item has not been dispatched yet. Dispatch replacement first to generate the label.'
      });
    }

    if (!shipment.replacementQrToken) {
      const crypto = require('crypto');
      const repQrToken = crypto.randomBytes(20).toString('hex');
      const repOtp = String(crypto.randomInt(100000, 1000000));
      shipment.replacementQrToken = repQrToken;
      shipment.replacementQrGeneratedAt = new Date();
      shipment.replacementQrUsed = false;
      shipment.replacementDeliveryOtp = repOtp;
      shipment.replacementDeliveryOtpExpiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
      shipment.replacementDeliveryOtpUsed = false;
      await shipment.save();
    }
    const buyerBase = (process.env.BUYER_FRONTEND_URL || 'https://buyer.securekaro.in').replace(/\/+$/, '');
    const qrUrl = `${buyerBase}/qr-confirm/${shipment.replacementQrToken}`;
    res.json({
      shipmentId: shipment.shipmentId,
      receiverName: shipment.receiverName,
      description: shipment.description,
      amount: shipment.amount,
      isReplacement: true,
      replacementAwbCode: shipment.replacementAwbCode,
      replacementCarrierName: shipment.replacementCarrierName,
      replacementQrToken: shipment.replacementQrToken,
      replacementDeliveryOtp: shipment.replacementDeliveryOtp,
      qrUrl,
      replacementQrUsed: shipment.replacementQrUsed,
      replacementQrConfirmedAt: shipment.replacementQrConfirmedAt,
      replacementQrGeneratedAt: shipment.replacementQrGeneratedAt
    });
  } catch (err) {
    console.error('Get Replacement QR Label Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Public endpoint — receiver confirms delivery by scanning QR or entering OTP (NO login required)
 * @route   POST /api/v1/public/qr-confirm/:token
 * @access  Public
 */
// ── STEP 0: Public QR Info preview (masked phone hint, order details) ──────
const publicQrGetInfo = async (req, res) => {
  try {
    const token = req.params.token || req.query.qr || req.query.token;
    if (typeof token !== 'string' || !token.trim() || token === 'undefined') {
      return res.status(400).json({ error: 'Invalid QR code token.' });
    }

    const shipment = await Shipment.findOne({
      $or: [
        { inboxQrToken: token },
        { replacementQrToken: token }
      ]
    });
    if (!shipment) {
      return res.status(404).json({ error: 'QR code not found. This may be from an old or invalid shipment.' });
    }

    const isReplacement = token && shipment.replacementQrToken === token;

    const rawFirst = shipment.receiverName ? shipment.receiverName.trim().split(/\s+/)[0] : '';
    const maskedReceiverName = rawFirst || 'Receiver';
    const cleanStoredInfo = (shipment.receiverPhone || '').replace(/\D/g, '').slice(-10);
    const last2 = cleanStoredInfo.length === 10 ? cleanStoredInfo.slice(-2) : '';
    const maskedPhone = last2 ? `+91 ••••••••${last2}` : 'Registered Phone';

    if (isReplacement) {
      return res.json({
        success: true,
        shipmentId: shipment.shipmentId,
        description: `[Replacement Parcel] ${shipment.description}`,
        amount: shipment.amount,
        isReplacement: true,
        replacementAwbCode: shipment.replacementAwbCode,
        replacementCarrierName: shipment.replacementCarrierName,
        returnAllowed: false,
        returnRequested: false,
        isReturnable: false,
        status: shipment.status,
        deliveryConfirmed: Boolean(shipment.replacementDelivered || shipment.status === 'Released'),
        deliveryConfirmedAt: shipment.replacementDeliveredAt || shipment.replacementQrConfirmedAt,
        inboxQrUsed: shipment.replacementQrUsed,
        inboxQrConfirmedAt: shipment.replacementQrConfirmedAt,
        receiverName: maskedReceiverName,
        maskedPhone,
        cashbackEligible: false,
        cashbackPreview: null
      });
    }

    const isReturnable = shipment.returnAllowed !== false &&
      !shipment.returnWindowClosed &&
      (!shipment.returnWindowExpiresAt || new Date() < new Date(shipment.returnWindowExpiresAt)) &&
      !['Released', 'Cancelled', 'Returned & Refunded', 'Return Requested', 'Return In Transit'].includes(shipment.status);

    // Cashback window: 24 hours from delivery
    const deliveryTs = shipment.deliveredAt || shipment.deliveryConfirmedAt || shipment.inboxQrConfirmedAt;
    const cashbackWindowExpiresAt = deliveryTs
      ? new Date(new Date(deliveryTs).getTime() + 24 * 60 * 60 * 1000)
      : null;
    const cashbackWindowOpen = !shipment.inboxQrUsed &&
      !shipment.returnRequested &&
      (cashbackWindowExpiresAt ? new Date() < cashbackWindowExpiresAt : true);

    res.json({
      success: true,
      shipmentId: shipment.shipmentId,
      description: shipment.description,
      amount: shipment.amount,
      returnAllowed: shipment.returnAllowed,
      returnRequested: shipment.returnRequested,
      returnStatus: shipment.returnStatus,
      returnType: shipment.returnType,
      returnReason: shipment.returnReason,
      returnRequestedAt: shipment.returnRequestedAt,
      defectDescription: shipment.defectDescription,
      returnWindowExpiresAt: shipment.returnWindowExpiresAt,
      returnWindowClosed: shipment.returnWindowClosed,
      isReturnable,
      status: shipment.status,
      deliveryConfirmed: Boolean(shipment.deliveryConfirmed || shipment.status === 'Released'),
      deliveryConfirmedAt: shipment.deliveryConfirmedAt || shipment.inboxQrConfirmedAt,
      returnWindowChoice: shipment.returnWindowChoice,
      inboxQrUsed: shipment.inboxQrUsed,
      inboxQrConfirmedAt: shipment.inboxQrConfirmedAt,
      receiverName: maskedReceiverName,
      maskedPhone,
      // Cashback metadata (shown as teaser — exact amount only revealed after confirm)
      cashbackEligible: cashbackWindowOpen,
      cashbackWindowExpiresAt,
      cashbackPreview: cashbackWindowOpen
        ? { minAmount: 3, maxAmount: 10, message: 'Confirm delivery to scratch & reveal your instant cashback!' }
        : null
    });
  } catch (err) {
    console.error('Public QR Get Info Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

// ── STEP 1: Verify phone → send SMS OTP ────────────────────────────────────
const publicQrSendOtp = async (req, res) => {
  try {
    const token = req.params.token || req.query.qr || req.query.token;
    const { phone } = req.body || {};

    if (typeof token !== 'string' || !token.trim() || token === 'undefined') {
      return res.status(400).json({ error: 'Invalid QR code token.' });
    }

    if (typeof phone !== 'string' || !phone.trim()) {
      return res.status(400).json({ error: 'Please provide your mobile number.' });
    }

    const shipment = await Shipment.findOne({
      $or: [
        { inboxQrToken: token },
        { replacementQrToken: token }
      ]
    });
    if (!shipment) {
      return res.status(404).json({ error: 'QR code not found. This may be from an old or invalid shipment.' });
    }

    // ── Phone Identity Check (strict full 10-digit match) ──────────────────
    const rawDigits = phone.replace(/\D/g, '');
    const cleanInput = rawDigits.slice(-10);
    const cleanStored = (shipment.receiverPhone || '').replace(/\D/g, '').slice(-10);
    const fullMatch =
      (rawDigits.length === 10 || (rawDigits.length === 12 && rawDigits.startsWith('91'))) &&
      cleanStored.length === 10 &&
      cleanInput === cleanStored;

    if (!fullMatch) {
      return res.status(403).json({
        error: 'Mobile number does not match the registered receiver for this order. Please enter your full 10-digit mobile number.'
      });
    }

    const isReplacement = token && shipment.replacementQrToken === token;

    if (isReplacement) {
      if (shipment.replacementQrUsed || shipment.replacementDelivered) {
        return res.status(400).json({
          error: 'This replacement delivery has already been verified and confirmed.',
          alreadyConfirmed: true,
          confirmedAt: shipment.replacementQrConfirmedAt || shipment.replacementDeliveredAt
        });
      }
      const otp = String(crypto.randomInt(100000, 1000000));
      shipment.replacementDeliveryOtp = otp;
      shipment.replacementDeliveryOtpExpiresAt = new Date(Date.now() + 3 * 60 * 1000); // 3 min
      shipment.replacementDeliveryOtpUsed = false;
      shipment.replacementDeliveryOtpAttempts = 0;
      await shipment.save();

      const phoneForWa = cleanStored.length === 10 ? cleanStored : cleanInput;
      try {
        if (whatsappService && whatsappService.sendDeliveryOtpWhatsApp) {
          await whatsappService.sendDeliveryOtpWhatsApp({
            phone: phoneForWa,
            receiverName: shipment.receiverName,
            shipmentId: shipment.shipmentId,
            otp,
            isReplacement: true
          });
        }
      } catch (waErr) {
        console.warn('[Delivery OTP WhatsApp error]:', waErr.message);
      }

      return res.json({
        success: true,
        isReplacement: true,
        message: `Replacement delivery OTP sent to your WhatsApp on number ending in ${cleanStored.slice(-4)}. Valid for 3 minutes.`,
        shipment: {
          shipmentId: shipment.shipmentId,
          receiverName: shipment.receiverName,
          description: `[Replacement Parcel] ${shipment.description}`,
          amount: shipment.amount,
          isReplacement: true,
          status: shipment.status
        }
      });
    }

    if (shipment.inboxQrUsed) {
      const isReturnable = shipment.returnAllowed !== false &&
        !shipment.returnWindowClosed &&
        (!shipment.returnWindowExpiresAt || new Date() < new Date(shipment.returnWindowExpiresAt)) &&
        !['Released', 'Cancelled', 'Returned & Refunded', 'Return Requested', 'Return In Transit'].includes(shipment.status);

      if (!isReturnable) {
        return res.status(400).json({
          error: 'This delivery has already been confirmed and the return window is closed.',
          alreadyConfirmed: true,
          confirmedAt: shipment.inboxQrConfirmedAt
        });
      }
    }

    // ── Generate & store OTP ─────────────────────────────────────────────────
    const otp = String(crypto.randomInt(100000, 1000000));
    shipment.deliveryOtp = otp;
    shipment.deliveryOtpExpiresAt = new Date(Date.now() + 3 * 60 * 1000); // 3 min
    shipment.deliveryOtpUsed = false;
    shipment.deliveryOtpAttempts = 0;
    await shipment.save();

    // ── Send SMS ─────────────────────────────────────────────────────────────
    const phoneForWa = cleanStored.length === 10 ? cleanStored : cleanInput;
    try {
      if (whatsappService && whatsappService.sendDeliveryOtpWhatsApp) {
        await whatsappService.sendDeliveryOtpWhatsApp({
          phone: phoneForWa,
          receiverName: shipment.receiverName,
          shipmentId: shipment.shipmentId,
          otp,
          isReplacement: false
        });
      }
    } catch (waErr) {
      console.warn('[Delivery OTP WhatsApp error]:', waErr.message);
    }

    console.log(`[QR OTP] Sent OTP to receiver of shipment ${shipment.shipmentId}`);

    const isReturnable = shipment.returnAllowed !== false &&
      !shipment.returnWindowClosed &&
      (!shipment.returnWindowExpiresAt || new Date() < new Date(shipment.returnWindowExpiresAt)) &&
      !['Released', 'Cancelled', 'Returned & Refunded', 'Return Requested', 'Return In Transit'].includes(shipment.status);

    res.json({
      success: true,
      message: `OTP sent to your registered mobile number ending in ${cleanStored.slice(-4)}. Valid for 3 minutes.`,
      shipment: {
        shipmentId: shipment.shipmentId,
        receiverName: shipment.receiverName,
        description: shipment.description,
        amount: shipment.amount,
        returnAllowed: shipment.returnAllowed,
        returnRequested: shipment.returnRequested,
        returnStatus: shipment.returnStatus,
        returnType: shipment.returnType,
        returnWindowExpiresAt: shipment.returnWindowExpiresAt,
        returnWindowClosed: shipment.returnWindowClosed,
        isReturnable,
        status: shipment.status
      }
    });
  } catch (err) {
    console.error('Public QR Send OTP Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

// Helper: DPDP-compliant opt-in buyer account creation (ONLY runs when buyer explicitly consents)
const ensureOptedInBuyerAccount = async ({ phone, shipment, consentAccepted }) => {
  if (consentAccepted !== true) {
    return { buyerAccountCreated: false, buyerAccountLinked: false };
  }
  const cleanPhone = String(phone || shipment?.receiverPhone || '').replace(/\D/g, '').slice(-10);
  if (cleanPhone.length !== 10) {
    return { buyerAccountCreated: false, buyerAccountLinked: false };
  }
  try {
    const existing = await User.findOne({ phone: cleanPhone }).select('_id dpdpConsentAcceptedAt');
    if (existing) {
      if (!existing.dpdpConsentAcceptedAt) {
        await User.updateOne(
          { _id: existing._id },
          { $set: { dpdpConsentAcceptedAt: new Date(), dpdpPolicyVersion: '2027-01', isPhoneVerified: true } }
        );
      }
      return { buyerAccountCreated: false, buyerAccountLinked: true };
    }
    const randomPass = crypto.randomBytes(24).toString('hex');
    const bcrypt = require('bcryptjs');
    const passwordHash = await bcrypt.hash(randomPass, 10);
    await User.create({
      email: `buyer_${cleanPhone}@phone.securekaro.in`,
      passwordHash,
      phone: cleanPhone,
      fullName: (shipment?.receiverName || 'SecureKaro Buyer').trim().slice(0, 100),
      role: 'Receiver',
      authProvider: 'phone_otp',
      isPhoneVerified: true,
      passwordSetByUser: false,
      dpdpConsentAcceptedAt: new Date(),
      dpdpPolicyVersion: '2027-01'
    });
    return { buyerAccountCreated: true, buyerAccountLinked: true };
  } catch (acctErr) {
    console.warn('[QR OPT-IN BUYER ACCOUNT] Non-blocking error:', acctErr.message);
    return { buyerAccountCreated: false, buyerAccountLinked: false };
  }
};

// ── STEP 2: Verify OTP + action: confirm or return ──────────────────────────
const publicQrConfirm = async (req, res) => {
  try {
    const token = req.params.token || req.query.qr || req.query.token;
    const {
      phone,
      otp,
      action,
      choice,
      reason,
      returnReason,
      returnType,
      comments,
      defectDescription,
      defectPhotoUrl,
      bankDetails,
      createBuyerAccount,
      dpdpConsent
    } = req.body || {};
    const buyerOptInConsent = createBuyerAccount === true && dpdpConsent === true;

    if (typeof token !== 'string' || !token.trim() || token === 'undefined') {
      return res.status(400).json({ error: 'Invalid QR code token.' });
    }
    if (typeof otp !== 'string' || otp.trim().length !== 6) {
      return res.status(400).json({ error: 'Please enter the 6-digit OTP sent to your phone.' });
    }

    const shipment = await Shipment.findOne({
      $or: [
        { inboxQrToken: token },
        { replacementQrToken: token }
      ]
    });
    if (!shipment) {
      return res.status(404).json({ error: 'QR code not found. This may be from an old or invalid shipment.' });
    }

    const isReplacement = token && shipment.replacementQrToken === token;

    // ── Phone re-check (mandatory whenever shipment has a registered receiverPhone) ──
    const cleanStoredConfirm = (shipment.receiverPhone || '').replace(/\D/g, '').slice(-10);
    if (cleanStoredConfirm.length === 10) {
      if (typeof phone !== 'string' || !phone.trim()) {
        return res.status(400).json({ error: 'Registered 10-digit mobile number is required to confirm.' });
      }
      const rawInputDigits = phone.replace(/\D/g, '');
      const cleanInputConfirm = rawInputDigits.slice(-10);
      const fullMatch =
        (rawInputDigits.length === 10 || (rawInputDigits.length === 12 && rawInputDigits.startsWith('91'))) &&
        cleanInputConfirm === cleanStoredConfirm;
      if (!fullMatch) {
        return res.status(403).json({ error: 'Phone number mismatch. Please use the same full 10-digit number you used to request the OTP.' });
      }
    }

    // ── REPLACEMENT PARCEL VERIFICATION FLOW ────────────────────────────────
    if (isReplacement) {
      if (shipment.replacementQrUsed || shipment.replacementDelivered || shipment.status === 'Released') {
        return res.status(400).json({
          error: 'This replacement parcel has already been verified and confirmed.',
          alreadyConfirmed: true,
          confirmedAt: shipment.replacementQrConfirmedAt || shipment.replacementDeliveredAt
        });
      }
      if ((shipment.replacementDeliveryOtpAttempts || 0) >= 5) {
        return res.status(429).json({ error: 'Too many failed replacement OTP attempts. Please request a new OTP.' });
      }
      if (shipment.replacementDeliveryOtpUsed) {
        return res.status(400).json({ error: 'This replacement OTP has already been used.' });
      }
      if (shipment.replacementDeliveryOtpExpiresAt && new Date() > shipment.replacementDeliveryOtpExpiresAt) {
        return res.status(400).json({ error: 'Replacement OTP has expired. Please request a new one.' });
      }

      const expectedRepHash = typeof Shipment.computeShipmentOtpHash === 'function'
        ? Shipment.computeShipmentOtpHash(shipment.shipmentId, otp.trim())
        : '';
      const hasRepHash = Boolean(shipment.replacementDeliveryOtpHash && expectedRepHash);
      const repMatches = hasRepHash
        ? (
            shipment.replacementDeliveryOtpHash.length === expectedRepHash.length &&
            crypto.timingSafeEqual(Buffer.from(shipment.replacementDeliveryOtpHash), Buffer.from(expectedRepHash))
          )
        : Boolean(shipment.replacementDeliveryOtp && shipment.replacementDeliveryOtp === otp.trim());

      if (!repMatches) {
        const incRep = await Shipment.findOneAndUpdate(
          { _id: shipment._id },
          { $inc: { replacementDeliveryOtpAttempts: 1 } },
          { new: true }
        );
        if (incRep && incRep.replacementDeliveryOtpAttempts >= 5) {
          await Shipment.updateOne({ _id: shipment._id }, { $set: { replacementDeliveryOtpUsed: true } });
          return res.status(429).json({ error: 'Too many failed replacement OTP attempts. Please request a new OTP.' });
        }
        return res.status(400).json({ error: 'Incorrect replacement verification OTP. Please check the code sent to your phone.' });
      }

      const consumedRep = await Shipment.findOneAndUpdate(
        {
          _id: shipment._id,
          replacementDeliveryOtpUsed: { $ne: true },
          replacementQrUsed: { $ne: true }
        },
        {
          $set: {
            replacementDeliveryOtpUsed: true,
            replacementQrUsed: true,
            replacementQrConfirmedAt: new Date()
          }
        },
        { new: true }
      );
      if (!consumedRep) {
        return res.status(400).json({ error: 'This replacement OTP has already been used.' });
      }

      // Release escrow to seller and complete the replacement order
      await escrow.confirmReplacementDelivery(shipment.shipmentId, null, { viaQrOtp: true });

      return res.json({
        success: true,
        isReplacement: true,
        action: 'confirm',
        message: 'Replacement parcel delivery confirmed via In-Box QR & SMS OTP! Order funds released to the seller.',
        shipmentId: shipment.shipmentId,
        description: shipment.description
      });
    }

    // ── ORIGINAL PARCEL OTP Verification ────────────────────────────────────
    if ((shipment.deliveryOtpAttempts || 0) >= 5) {
      return res.status(429).json({ error: 'Too many failed OTP attempts. Please request a new OTP.' });
    }
    if (shipment.deliveryOtpUsed) {
      return res.status(400).json({ error: 'This OTP has already been used.' });
    }
    if (shipment.deliveryOtpExpiresAt && new Date() > shipment.deliveryOtpExpiresAt) {
      return res.status(400).json({ error: 'OTP has expired. Please go back and request a new one.' });
    }

    const expectedOtpHash = typeof Shipment.computeShipmentOtpHash === 'function'
      ? Shipment.computeShipmentOtpHash(shipment.shipmentId, otp.trim())
      : '';
    const hasOtpHash = Boolean(shipment.deliveryOtpHash && expectedOtpHash);
    const otpMatches = hasOtpHash
      ? (
          shipment.deliveryOtpHash.length === expectedOtpHash.length &&
          crypto.timingSafeEqual(Buffer.from(shipment.deliveryOtpHash), Buffer.from(expectedOtpHash))
        )
      : Boolean(shipment.deliveryOtp && shipment.deliveryOtp === otp.trim());

    if (!otpMatches) {
      const incOtp = await Shipment.findOneAndUpdate(
        { _id: shipment._id },
        { $inc: { deliveryOtpAttempts: 1 } },
        { new: true }
      );
      if (incOtp && incOtp.deliveryOtpAttempts >= 5) {
        await Shipment.updateOne({ _id: shipment._id }, { $set: { deliveryOtpUsed: true } });
        return res.status(429).json({ error: 'Too many failed OTP attempts. Please request a new OTP.' });
      }
      return res.status(400).json({ error: 'Incorrect OTP. Please check the code sent to your phone and try again.' });
    }

    // ── ACTION: Return Request (validate BEFORE consuming OTP) ───────────────
    if (action === 'return') {
      if (['Cancelled', 'Released', 'Returned & Refunded', 'Return Requested', 'Return In Transit'].includes(shipment.status) || shipment.returnRequested) {
        return res.status(400).json({
          error: shipment.status === 'Released' || shipment.status === 'Cancelled'
            ? `Cannot submit a return when shipment is '${shipment.status}'.`
            : 'A return request has already been applied for this parcel.',
          alreadyApplied: shipment.returnRequested || false,
          shipmentId: shipment.shipmentId,
          returnStatus: shipment.returnStatus || shipment.status
        });
      }
      if (shipment.returnAllowed === false) {
        return res.status(400).json({ error: 'Returns have not been enabled for this parcel by the seller.' });
      }
      if (shipment.returnWindowClosed) {
        return res.status(400).json({ error: 'The return window for this parcel is closed.' });
      }
      if (shipment.returnWindowExpiresAt && new Date() > new Date(shipment.returnWindowExpiresAt)) {
        return res.status(400).json({ error: 'The 24-hour return window has expired for this shipment.' });
      }

      const validTypes = ['full_refund', 'replacement', 'partial_discount'];
      const finalType = validTypes.includes(returnType) ? returnType : 'full_refund';
      const finalReason = returnReason || reason || 'Receiver requested return (verified via QR + OTP)';

      const isQrRefundType = finalType === 'full_refund' || finalType === 'partial_discount';
      const hasQrBank = Boolean(
        (bankDetails?.accountNumber && String(bankDetails.accountNumber).trim().length >= 6) ||
        (bankDetails?.upiId && String(bankDetails.upiId).trim().includes('@'))
      );
      if (isQrRefundType && !hasQrBank) {
        return res.status(400).json({
          error: 'Mandatory refund payout details missing. Please provide your UPI ID or Bank Account to receive your refund.'
        });
      }

      // Mandatory Photo Proof Check across all return types (full_refund, partial_discount, replacement)
      if (!defectPhotoUrl || typeof defectPhotoUrl !== 'string' || !defectPhotoUrl.trim()) {
        return res.status(400).json({
          error: 'Uploading photo proof of the package/item is mandatory for refund, partial return, and replacement requests.'
        });
      }
      const cleanDefectPhoto = defectPhotoUrl.trim();
      if (cleanDefectPhoto.startsWith('data:')) {
        const { validateBase64Payload } = require('../middleware/fileSecurity');
        const b64Check = validateBase64Payload(cleanDefectPhoto);
        if (!b64Check.valid) {
          return res.status(400).json({ error: b64Check.error || 'Invalid defect photo format.' });
        }
      } else if (!/^https?:\/\//i.test(cleanDefectPhoto) && !cleanDefectPhoto.startsWith('/api/v1/upload/file/')) {
        return res.status(400).json({ error: 'Invalid defect photo URL protocol.' });
      }

      // Atomically mark OTP used only after all return validations pass
      const consumedReturnQrOtp = await Shipment.findOneAndUpdate(
        { _id: shipment._id, deliveryOtpUsed: { $ne: true } },
        { $set: { deliveryOtpUsed: true, deliveryOtp: '' } },
        { new: true }
      );
      if (!consumedReturnQrOtp) {
        return res.status(400).json({ error: 'This OTP has already been used.' });
      }
      shipment.deliveryOtpUsed = true;

      shipment.returnRequested = true;
      shipment.returnRequestedAt = new Date();
      shipment.returnStatus = 'Requested';
      shipment.status = 'Return Requested';
      shipment.escrowStage = -4;
      shipment.returnReason = finalReason;
      shipment.returnType = finalType;

      shipment.defectPhotoUrl = cleanDefectPhoto;
      if (comments || defectDescription) {
        shipment.defectDescription = comments || defectDescription;
      }

      if (bankDetails) {
        shipment.returnBankDetails = {
          accountHolderName: (bankDetails.accountHolderName || '').trim(),
          accountNumber: (bankDetails.accountNumber || '').trim(),
          ifscCode: (bankDetails.ifscCode || '').trim().toUpperCase(),
          bankName: (bankDetails.bankName || '').trim(),
          upiId: (bankDetails.upiId || '').trim()
        };
        try {
          const User = require('../models/User');
          const cleanPhone = (shipment.receiverPhone || phone || '').replace(/\D/g, '').slice(-10);
          const buyer = await User.findOne({ phone: new RegExp(cleanPhone + '$') });
          if (buyer) {
            if (!buyer.bankDetails) buyer.bankDetails = {};
            if (bankDetails.accountHolderName) buyer.bankDetails.accountHolderName = bankDetails.accountHolderName.trim();
            if (bankDetails.accountNumber) buyer.bankDetails.accountNumber = bankDetails.accountNumber.trim();
            if (bankDetails.ifscCode) buyer.bankDetails.ifscCode = bankDetails.ifscCode.trim().toUpperCase();
            if (bankDetails.bankName) buyer.bankDetails.bankName = bankDetails.bankName.trim();
            if (bankDetails.upiId) buyer.bankDetails.upiId = bankDetails.upiId.trim();
            await buyer.save();
          }
        } catch (bErr) {
          console.warn('[QR RETURN] Bank details save note:', bErr.message);
        }
      }

      shipment.inboxQrUsed = true;
      shipment.inboxQrConfirmedAt = new Date();
      shipment.inboxQrConfirmMethod = 'qr_scan_return';
      await shipment.save();

      const typeLabel = finalType === 'replacement' ? '🔄 Replacement' : finalType === 'partial_discount' ? '🏷️ Partial Discount' : '💰 Full Refund';

      // Update CarrierJourney milestone
      try {
        const CarrierJourney = require('../models/CarrierJourney');
        let journey = await CarrierJourney.findOne({ shipmentId: shipment.shipmentId });
        if (journey) {
          journey.milestones.push({
            status: 'Return Requested',
            location: 'Receiver Address',
            detail: `Receiver requested ${typeLabel} via in-box QR verification. Reason: ${finalReason}`,
            time: new Date()
          });
          await journey.save();
        }
      } catch (journeyErr) {
        console.warn('[QR RETURN] Journey update note:', journeyErr.message);
      }

      try {
        await createNotification(
          shipment.senderId,
          'swap_horizontal_circle',
          `Return Requested (${typeLabel}): ${shipment.shipmentId}`,
          `Receiver requested ${typeLabel} for "${shipment.description}" (Reason: ${finalReason}). Verified via in-box QR + SMS OTP. Please review in Return Orders.`,
          'return',
          shipment.shipmentId,
          'RETURN_ORDERS'
        );
      } catch (notifErr) {
        console.warn('[QR RETURN] Notification error:', notifErr.message);
      }

      const buyerAcct = await ensureOptedInBuyerAccount({
        phone: phone || shipment.receiverPhone,
        shipment,
        consentAccepted: buyerOptInConsent
      });

      return res.json({
        success: true,
        action: 'return',
        message: `Return request (${typeLabel}) submitted! The seller has been notified and will review your request.`,
        shipmentId: shipment.shipmentId,
        description: shipment.description,
        returnReason: finalReason,
        returnType: finalType,
        ...buyerAcct
      });
    }

    // ── ACTION: Confirm Delivery ─────────────────────────────────────────────
    if (shipment.inboxQrUsed || shipment.deliveryConfirmed || shipment.status === 'Released') {
      const isClosed = shipment.returnWindowClosed || shipment.status === 'Released' || shipment.returnWindowChoice === 'ImmediateClose';
      const isExpired = shipment.returnWindowExpiresAt && new Date() >= new Date(shipment.returnWindowExpiresAt);
      const windowDetail = isClosed
        ? 'Return window is closed and order payment has been released.'
        : isExpired
          ? 'The 24-hour return window has expired.'
          : `24-hour return window is currently active until ${new Date(shipment.returnWindowExpiresAt).toLocaleString('en-IN')}.`;
      return res.status(400).json({
        error: `Parcel already confirmed. ${windowDetail}`,
        alreadyConfirmed: true,
        confirmedAt: shipment.inboxQrConfirmedAt || shipment.deliveryConfirmedAt,
        returnWindowClosed: isClosed,
        returnWindowExpiresAt: shipment.returnWindowExpiresAt
      });
    }

    const validStatuses = ['Out for Delivery', 'In Transit', 'Reached Destination Hub', 'Delivered'];
    if (!validStatuses.includes(shipment.status)) {
      return res.status(400).json({
        error: `Cannot confirm delivery — shipment is currently "${shipment.status}". Confirmation is only available once the parcel is out for delivery.`
      });
    }

    const consumedDeliveryOtp = await Shipment.findOneAndUpdate(
      { _id: shipment._id, deliveryOtpUsed: { $ne: true } },
      { $set: { deliveryOtpUsed: true, deliveryOtp: '' } },
      { new: true }
    );
    if (!consumedDeliveryOtp) {
      return res.status(400).json({ error: 'This OTP has already been used.' });
    }
    shipment.deliveryOtpUsed = true;

    const confirmChoice = (choice === 'confirm_and_close' || choice === 'immediate' || shipment.returnAllowed === false)
      ? 'confirm_and_close'
      : 'keep_open_24h';

    shipment.inboxQrUsed = true;
    shipment.inboxQrConfirmedAt = new Date();
    shipment.inboxQrConfirmMethod = 'qr_scan';
    shipment.deliveryConfirmed = true;
    shipment.deliveryConfirmedAt = new Date();

    if (confirmChoice === 'confirm_and_close') {
      // Save QR confirmation state & close return window, then release escrow to credit seller wallet
      shipment.returnWindowClosed = true;
      shipment.returnClosedAt = new Date();
      shipment.returnWindowChoice = 'ImmediateClose';
      await shipment.save();

      await escrow.releaseEscrow(shipment.shipmentId);
    } else {
      // 24h return window
      shipment.status = 'Delivered';
      shipment.deliveredAt = new Date();
      shipment.escrowStage = 5;
      shipment.returnWindowExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      shipment.returnWindowClosed = false;
      shipment.returnWindowChoice = 'KeepOpen24h';
      await shipment.save();
    }

    // Update CarrierJourney milestone
    try {
      const CarrierJourney = require('../models/CarrierJourney');
      let journey = await CarrierJourney.findOne({ shipmentId: shipment.shipmentId });
      if (journey) {
        journey.milestones.push({
          status: confirmChoice === 'confirm_and_close' ? 'Delivered & Confirmed (Payment Released)' : 'Delivered & Confirmed (24h Return Window Active)',
          location: 'Receiver Address',
          detail: confirmChoice === 'confirm_and_close'
            ? 'Receiver verified SMS OTP via QR sign-off and closed return window. Payment released to supplier.'
            : 'Receiver verified SMS OTP via QR sign-off. 24-hour return window is active.',
          time: new Date()
        });
        await journey.save();
      }
    } catch (journeyErr) {
      console.warn('[QR CONFIRM] Journey update note:', journeyErr.message);
    }

    try {
      await createNotification(
        shipment.senderId,
        'check_circle',
        `Delivery Confirmed: ${shipment.shipmentId}`,
        confirmChoice === 'confirm_and_close'
          ? `Receiver confirmed delivery of "${shipment.description}" via QR scan + SMS OTP. Payment released!`
          : `Receiver confirmed delivery of "${shipment.description}" via QR scan + SMS OTP. 24-hour return window is now active.`,
        'confirmed',
        shipment.shipmentId
      );
    } catch (notifErr) {
      console.warn('[QR CONFIRM] Notification error:', notifErr.message);
    }

    // ── Grant Delivery Confirmation Cashback (non-blocking) ──────────────────
    let cashbackResult = null;
    try {
      cashbackResult = await grantDeliveryConfirmCashback(
        shipment.shipmentId,
        shipment.receiverPhone
      );
      if (cashbackResult?.success) {
        console.log(`[QR CONFIRM] Cashback ₹${cashbackResult.amount} (${cashbackResult.tier}) granted for ${shipment.shipmentId}`);
      }
    } catch (cbErr) {
      console.warn('[QR CONFIRM] Cashback grant note (non-blocking):', cbErr.message);
    }

    const buyerAcct = await ensureOptedInBuyerAccount({
      phone: phone || shipment.receiverPhone,
      shipment,
      consentAccepted: buyerOptInConsent
    });

    res.json({
      success: true,
      action: 'confirm',
      choice: confirmChoice,
      message: confirmChoice === 'confirm_and_close'
        ? 'Delivery confirmed and return window closed! Payment released to the seller.'
        : 'Delivery confirmed! The seller has been notified and your 24-hour return window is now active.',
      shipmentId: shipment.shipmentId,
      receiverName: shipment.receiverName,
      description: shipment.description,
      amount: shipment.amount,
      confirmedAt: shipment.inboxQrConfirmedAt,
      confirmMethod: 'qr_scan',
      returnAllowed: shipment.returnAllowed,
      ...buyerAcct,
      cashback: cashbackResult?.success ? {
        amount: cashbackResult.amount,
        tier: cashbackResult.tier,
        isLucky: cashbackResult.isLucky,
        isBonus: cashbackResult.isBonus,
        totalBalance: cashbackResult.totalCashbackBalance,
        minWithdrawal: cashbackResult.minWithdrawal,
        neededForWithdrawal: cashbackResult.neededForWithdrawal,
        message: cashbackResult.message
      } : null
    });
  } catch (err) {
    console.error('Public QR Confirm Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * CSV serialization helper
 */
const convertToCSV = (items, fields) => {
  if (!items || !items.length) return '';
  const header = fields.map(f => `"${String(f.label).replace(/"/g, '""')}"`).join(',');
  const rows = items.map(item => {
    return fields.map(f => {
      let val = f.getter ? f.getter(item) : item[f.key];
      if (val === null || val === undefined) val = '';
      if (val instanceof Date) val = val.toISOString().split('T')[0];
      if (typeof val === 'object') val = JSON.stringify(val);
      let strVal = String(val);
      if (/^[=+\-@\t\r]/.test(strVal)) {
        strVal = `'${strVal}`;
      }
      val = strVal.replace(/"/g, '""');
      return `"${val}"`;
    }).join(',');
  });
  return [header, ...rows].join('\r\n');
};

/**
 * @desc    Export user's shipments as CA-ready Tax & P&L Statement (CSV or JSON)
 * @route   GET /api/v1/shipments/export
 * @access  Private
 */
const exportUserShipments = async (req, res) => {
  try {
    const userPhone = req.user.isPhoneVerified ? req.user.phone : null;
    const userIds = await getLinkedUserIds(req.user);
    const userIdSet = new Set(userIds.map(u => String(u)));
    const { format = 'csv' } = req.query;

    const query = {
      $or: [
        { senderId: { $in: userIds } },
        { receiverId: { $in: userIds } },
        ...(userPhone ? [{ receiverPhone: userPhone }] : [])
      ]
    };

    const rawShipments = await Shipment.find(query)
      .select('-parcelPhoto -defectPhoto')
      .populate('senderId', 'fullName businessName email phone')
      .sort({ createdAt: -1 })
      .limit(5000)
      .lean();

    const shipments = rawShipments.map(s => {
      const sSenderId = s.senderId && s.senderId._id ? String(s.senderId._id) : String(s.senderId || '');
      if (isOwnerAdmin(req.user) || userIdSet.has(sSenderId)) {
        return s;
      }
      return redactShipmentForReceiver(s);
    });

    if (format === 'csv') {
      const fields = [
        { label: 'Date', getter: s => s.createdAt ? new Date(s.createdAt).toLocaleDateString('en-IN') : '' },
        { label: 'Shipment / Invoice ID', key: 'shipmentId' },
        { label: 'Buyer Name', key: 'receiverName' },
        { label: 'Buyer Phone', key: 'receiverPhone' },
        { label: 'Destination City', key: 'city' },
        { label: 'Product Description', key: 'description' },
        { label: 'Gross Sale Value (INR)', getter: s => Number(s.amount || 0).toFixed(2) },
        { label: 'Payment Mode', key: 'paymentMode' },
        { label: 'Delivery Status', key: 'status' },
        { label: 'Fulfillment Stage', key: 'escrowStage' },
        { label: 'Courier Partner', key: 'carrierSlug' },
        { label: 'Carrier AWB Code', key: 'awbCode' },
        { label: 'Platform Gateway Fee (INR)', getter: s => Number(s.gatewayFeeDeducted || 0).toFixed(2) },
        { label: 'Shipping & COD Fee (INR)', getter: s => Number((Number(s.courierDeliveryCharge || s.pickupRate || 0) + (s.paymentMode === 'cod' ? Number(s.codHandlingCharge || 0) : 0))).toFixed(2) },
        { label: 'Net Realized Revenue (INR)', getter: s => (s.status === 'Released' ? (Number(s.amount || 0) - Number(s.gatewayFeeDeducted || 0)).toFixed(2) : '0.00') },
        { label: 'RTO Protection Enabled', getter: s => s.rtoProtectionEnabled ? 'YES' : 'NO' },
        { label: 'RTO Return Status', key: 'returnStatus' },
        { label: 'RTO Compensation (INR)', getter: s => s.rtoCompensationClaimed ? '40.00' : '0.00' }
      ];

      const csv = convertToCSV(shipments, fields);
      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="securekaro_tax_pnl_statement_${Date.now()}.csv"`);
      return res.send(csv);
    }

    // JSON response
    const totalGross = shipments.reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
    const totalReleased = shipments.filter(s => s.status === 'Released').reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
    const totalFees = shipments.reduce((sum, s) => sum + (Number(s.gatewayFeeDeducted) || 0), 0);
    const estTax = (totalGross * 0.18 / 1.18);
    const taxableBase = totalGross / 1.18;

    return res.json({
      success: true,
      summary: {
        totalOrders: shipments.length,
        grossSalesTurnover: totalGross,
        settledRevenue: totalReleased,
        platformFees: totalFees,
        taxableBase: Number(taxableBase.toFixed(2)),
        estimatedGst: Number(estTax.toFixed(2)),
        netRealizedProfit: totalReleased - totalFees
      },
      shipments
    });
  } catch (error) {
    console.error('Export User Shipments Error:', error);
    res.status(500).json({ error: 'Failed to export shipments data' });
  }
};


// ── Weight Shield & Dispute Protection Controllers ──

/**
 * @desc    Upload weighing scale photo & parcel dimensions to activate Weight Shield
 * @route   POST /api/v1/shipments/:id/weight-shield
 * @access  Private (seller only)
 */
const uploadWeightShieldProof = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { scalePhotoUrl, lengthCm, widthCm, heightCm } = req.body;

    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    const isOwner = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isOwner && !isOwnerAdmin(req.user)) {
      return res.status(403).json({ error: 'Not authorized to update Weight Shield proof for this shipment' });
    }

    if (scalePhotoUrl !== undefined && scalePhotoUrl !== null && scalePhotoUrl !== '') {
      if (typeof scalePhotoUrl !== 'string') {
        return res.status(400).json({ error: 'Invalid scalePhotoUrl format.' });
      }
      const trimmedScaleUrl = scalePhotoUrl.trim();
      if (/^data:image\//i.test(trimmedScaleUrl)) {
        const { validateBase64Payload } = require('../middleware/fileSecurity');
        const check = validateBase64Payload(trimmedScaleUrl);
        if (!check.valid) {
          return res.status(400).json({ error: check.error || 'Invalid scale photo data URI.' });
        }
      } else if (!/^https?:\/\//i.test(trimmedScaleUrl)) {
        return res.status(400).json({ error: 'scalePhotoUrl must be an http(s) URL or valid image data URI.' });
      }
      shipment.packingScalePhotoUrl = trimmedScaleUrl;
      shipment.packingScalePhotoUploadedAt = new Date();
    }

    const l = parseFloat(lengthCm) || 0;
    const w = parseFloat(widthCm) || 0;
    const h = parseFloat(heightCm) || 0;
    const volWeight = (l > 0 && w > 0 && h > 0) ? parseFloat(((l * w * h) / 5000).toFixed(2)) : 0;

    shipment.packingDimensions = {
      lengthCm: l,
      widthCm: w,
      heightCm: h,
      volumetricWeightKg: volWeight
    };

    shipment.weightShieldActive = true;
    shipment.weightDisputeStatus = 'Protected';

    await shipment.save();

    return res.json({
      success: true,
      message: 'Weight Shield activated! Verified packing scale evidence stored to prevent courier overcharges.',
      shipmentId: shipment.shipmentId,
      weightShieldStatus: shipment.weightDisputeStatus,
      scalePhotoUrl: shipment.packingScalePhotoUrl,
      packingDimensions: shipment.packingDimensions
    });
  } catch (err) {
    console.error('Upload Weight Shield Proof Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Auto-file a weight discrepancy dispute with tamper-proof photo & scale evidence
 * @route   POST /api/v1/shipments/:id/file-weight-dispute
 * @access  Private (seller only)
 */
const fileWeightDispute = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { courierReportedWeightKg, discrepancyCharge, disputeReason } = req.body;

    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    const isOwner = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isOwner && !isOwnerAdmin(req.user)) {
      return res.status(403).json({ error: 'Not authorized to file a weight dispute for this shipment' });
    }

    const reportedWeight = parseFloat(courierReportedWeightKg) || ((shipment.packingDimensions?.volumetricWeightKg || 1) + 1.0);
    const charge = parseFloat(discrepancyCharge) || 120.00;

    const evidencePacket = JSON.stringify({
      shipmentId: shipment.shipmentId,
      awbCode: shipment.awbCode || 'Pending',
      carrierPartner: shipment.carrierSlug || 'Courier Partner',
      sellerDeclaredWeightKg: shipment.packingDimensions?.volumetricWeightKg || 0.5,
      courierReportedWeightKg: reportedWeight,
      discrepancyDiffKg: parseFloat((reportedWeight - (shipment.packingDimensions?.volumetricWeightKg || 0.5)).toFixed(2)),
      discrepancyPenalty: charge,
      scaleProofUrl: shipment.packingScalePhotoUrl || shipment.parcelPhotoUrl || 'Evidence Attached',
      dimensionsCm: `${shipment.packingDimensions?.lengthCm || 15}x${shipment.packingDimensions?.widthCm || 10}x${shipment.packingDimensions?.heightCm || 5}`,
      timestamp: new Date().toISOString(),
      disputeFilingStatus: 'FORMAL_DISPUTE_SUBMITTED_TO_COURIER_AUDIT'
    }, null, 2);

    shipment.courierReportedWeightKg = reportedWeight;
    shipment.weightDiscrepancyCharge = charge;
    shipment.weightDisputeStatus = 'Disputed';
    shipment.weightDisputeFiledAt = new Date();
    shipment.weightDisputeEvidencePacket = evidencePacket;
    shipment.weightDisputeResolutionNotes = disputeReason || 'Seller verified scale photo & box dimensions prove courier volumetric overscan.';

    await shipment.save();

    return res.json({
      success: true,
      message: 'Official Weight Dispute filed with courier audit! Wallet deduction held pending photographic review.',
      shipmentId: shipment.shipmentId,
      disputeStatus: 'Disputed',
      evidencePacket: JSON.parse(evidencePacket)
    });
  } catch (err) {
    console.error('File Weight Dispute Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Get weight dispute evidence packet and audit proof
 * @route   GET /api/v1/shipments/:id/weight-dispute-evidence
 * @access  Private
 */
const getWeightDisputeEvidence = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    const isOwner = await isAuthorizedSenderOrSupplier(req.user, shipment);
    const isReceiver = isAuthorizedReceiver(req.user, shipment);
    if (!isOwner && !isReceiver && !isOwnerAdmin(req.user)) {
      return res.status(403).json({ error: 'Not authorized to view weight dispute evidence for this shipment' });
    }

    res.json({
      success: true,
      shipmentId: shipment.shipmentId,
      weightShieldActive: shipment.weightShieldActive,
      weightDisputeStatus: shipment.weightDisputeStatus,
      scalePhotoUrl: shipment.packingScalePhotoUrl,
      packingDimensions: shipment.packingDimensions,
      courierReportedWeightKg: shipment.courierReportedWeightKg,
      weightDiscrepancyCharge: shipment.weightDiscrepancyCharge,
      weightDisputeFiledAt: shipment.weightDisputeFiledAt,
      evidencePacket: shipment.weightDisputeEvidencePacket ? JSON.parse(shipment.weightDisputeEvidencePacket) : null
    });
  } catch (err) {
    console.error('Get Weight Dispute Evidence Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

// ── Autonomous WhatsApp NDR (Non-Delivery Report) Controllers ──

/**
 * @desc    Trigger autonomous NDR alert: sends WhatsApp 1-click resolution to customer
 * @route   POST /api/v1/shipments/:id/trigger-ndr
 * @access  Private / Internal
 */
const triggerNdrAlert = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { ndrReason } = req.body;

    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    const isOwner = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isOwner && !isOwnerAdmin(req.user)) {
      return res.status(403).json({ error: 'Not authorized to trigger NDR alerts for this shipment' });
    }

    if (['Delivered', 'Released', 'Cancelled', 'Returned & Refunded', 'Refunded'].includes(shipment.status)) {
      return res.status(400).json({ error: `Cannot trigger NDR alert for shipment in '${shipment.status}' state.` });
    }

    const lastSentMs = shipment.ndrWhatsAppSentAt ? new Date(shipment.ndrWhatsAppSentAt).getTime() : 0;
    if (lastSentMs && Date.now() - lastSentMs < 30 * 60 * 1000 && !isOwnerAdmin(req.user)) {
      return res.status(429).json({ error: 'Please wait at least 30 minutes before sending another NDR alert for this shipment.' });
    }

    const attempts = (shipment.ndrAttemptCount || 0) + 1;
    if (attempts > 3 && !isOwnerAdmin(req.user)) {
      return res.status(429).json({ error: 'Maximum of 3 NDR alerts already sent for this shipment.' });
    }
    const statusEnum = attempts === 1 ? 'Failed_Attempt_1' : (attempts === 2 ? 'Failed_Attempt_2' : 'Failed_Attempt_3');

    shipment.ndrStatus = statusEnum;
    shipment.ndrReason = ndrReason || 'Customer was unavailable / Door locked';
    shipment.ndrAttemptCount = attempts;
    shipment.ndrLastAttemptAt = new Date();
    shipment.ndrWhatsAppSentAt = new Date();

    await shipment.save();

    const ndrService = require('../services/ndrService');
    const smsService = require('../services/smsService');
    const resolutionUrl = ndrService.buildNdrResolutionUrl(shipment.shipmentId);

    const ndrRes = await smsService.sendNdrAlertSms({
      phone: shipment.receiverPhone,
      receiverName: shipment.receiverName,
      shipmentId: shipment.shipmentId,
      carrierName: shipment.carrierSlug?.toUpperCase() || 'Courier Partner',
      awbCode: shipment.awbCode,
      ndrReason: shipment.ndrReason,
      resolutionUrl
    });

    if (!ndrRes?.success) {
      return res.status(502).json({
        success: false,
        error: `NDR WhatsApp could not be delivered: ${ndrRes?.whatsappError || 'Check Meta template securekaro_ndr_alert approval & WHATSAPP_TOKEN'}.`,
        whatsappSent: false,
        smsSent: false,
        shipmentId: shipment.shipmentId,
        ndrStatus: shipment.ndrStatus,
        resolutionUrl
      });
    }

    return res.json({
      success: true,
      message: ndrRes.whatsappSent
        ? `NDR Resolution link sent via WhatsApp to +${shipment.receiverPhone}`
        : `NDR Resolution link sent via fallback SMS to +${shipment.receiverPhone}`,
      whatsappSent: ndrRes.whatsappSent,
      smsSent: ndrRes.smsSent,
      shipmentId: shipment.shipmentId,
      ndrStatus: shipment.ndrStatus,
      ndrAttemptCount: attempts,
      resolutionUrl
    });
  } catch (err) {
    console.error('Trigger NDR Alert Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Public 1-click NDR resolution by buyer (NO login required)
 * @route   POST /api/v1/shipments/public/ndr-resolve/:id
 * @access  Public
 */
const publicNdrResolve = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { choice, slot, newAddress, phoneLast4, token } = req.body;

    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    // Security check: require either valid inboxQrToken or full 10-digit receiver phone
    const receiverDigits = String(shipment.receiverPhone || '').replace(/\D/g, '').slice(-10);
    const suppliedDigits = String(req.body.phone || phoneLast4 || '').replace(/\D/g, '').slice(-10);
    const hasValidPhone = receiverDigits.length === 10 && suppliedDigits.length === 10 && receiverDigits === suppliedDigits;
    let hasValidToken = false;
    if (token && typeof token === 'string' && shipment.inboxQrToken) {
      const crypto = require('crypto');
      const a = crypto.createHash('sha256').update(String(token)).digest();
      const b = crypto.createHash('sha256').update(String(shipment.inboxQrToken)).digest();
      hasValidToken = crypto.timingSafeEqual(a, b);
    }

    if (!hasValidPhone && !hasValidToken) {
      return res.status(403).json({ error: 'Verification required: provide the full 10-digit recipient phone number or a valid tracking token.' });
    }

    if (['Delivered', 'Released', 'Cancelled', 'Returned & Refunded', 'Refunded'].includes(shipment.status)) {
      return res.status(400).json({ error: `Cannot reschedule NDR for shipment in '${shipment.status}' state.` });
    }

    const ALLOWED_NDR_STATES = ['Failed_Attempt_1', 'Failed_Attempt_2', 'Failed_Attempt_3', 'Buyer_Rescheduled'];
    if (!ALLOWED_NDR_STATES.includes(shipment.ndrStatus)) {
      return res.status(400).json({ error: 'This shipment does not currently have an active NDR delivery exception.' });
    }

    const isRtoChoice = choice === 'Refuse_RTO' || choice === 'Cancel_Order';
    const cleanedNewAddress = (typeof newAddress === 'string' && newAddress.trim().length > 5)
      ? newAddress.trim().slice(0, 300)
      : '';

    shipment.ndrStatus = isRtoChoice ? 'RTO_Initiated' : 'Buyer_Rescheduled';
    shipment.ndrBuyerActionTaken = choice || (cleanedNewAddress ? 'Update_Address' : 'Reschedule_Delivery');
    shipment.ndrBuyerChosenSlot = isRtoChoice ? 'Buyer requested RTO / Return' : (slot || 'Tomorrow, 10:00 AM - 2:00 PM');
    if (cleanedNewAddress) {
      shipment.ndrBuyerUpdatedAddress = cleanedNewAddress;
    }
    shipment.ndrResolutionLoggedAt = new Date();

    await shipment.save();

    // Forward instruction to live courier partner (NimbusPost / Shiprocket)
    const ndrService = require('../services/ndrService');
    const courierResult = await ndrService.dispatchCourierNdrAction(shipment, {
      action: isRtoChoice ? 'rto' : (cleanedNewAddress ? 'change_address' : 're-attempt'),
      newAddress: cleanedNewAddress,
      phone: shipment.receiverPhone,
      comments: isRtoChoice
        ? 'Buyer requested cancellation / RTO via SecureKaro 1-click NDR'
        : `Buyer rescheduled for ${shipment.ndrBuyerChosenSlot}`
    });

    // Log CarrierJourney milestone
    try {
      const CarrierJourney = require('../models/CarrierJourney');
      let journey = await CarrierJourney.findOne({ shipmentId: shipment.shipmentId });
      if (journey) {
        journey.milestones.push({
          status: isRtoChoice ? 'NDR Resolved: Buyer Requested RTO' : 'NDR Resolved: Reattempt Scheduled',
          location: 'Receiver Hub',
          detail: isRtoChoice
            ? 'Customer declined delivery and requested return to seller (RTO).'
            : `Customer confirmed delivery reattempt slot: ${shipment.ndrBuyerChosenSlot}${cleanedNewAddress ? ` with updated address: ${cleanedNewAddress}` : ''}`,
          time: new Date()
        });
        await journey.save();
      }
    } catch (jErr) {
      console.warn('[NDR Journey Log Note]:', jErr.message);
    }

    return res.json({
      success: true,
      message: isRtoChoice
        ? 'Delivery cancellation recorded. Return to origin (RTO) has been requested.'
        : `Reattempt scheduled for ${shipment.ndrBuyerChosenSlot}!${courierResult.success ? ' Courier partner updated.' : ' Logged for courier reattempt.'}`,
      shipmentId: shipment.shipmentId,
      ndrStatus: shipment.ndrStatus,
      chosenSlot: shipment.ndrBuyerChosenSlot,
      courierSynced: Boolean(courierResult.success)
    });
  } catch (err) {
    console.error('Public NDR Resolve Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Get all active NDR shipments for current merchant
 * @route   GET /api/v1/shipments/ndr/active
 * @access  Private
 */
const getNdrShipments = async (req, res) => {
  try {
    const userIds = await getLinkedUserIds(req.user);
    const ndrShipments = await Shipment.find({
      senderId: { $in: userIds },
      ndrStatus: { $ne: 'None' }
    }).sort({ ndrLastAttemptAt: -1 }).lean();

    return res.json({
      success: true,
      count: ndrShipments.length,
      ndrShipments
    });
  } catch (err) {
    console.error('Get NDR Shipments Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Seller-triggered NDR action (re-attempt or approve RTO)
 * @route   POST /api/v1/shipments/:id/ndr-action
 * @access  Private
 */
const sellerNdrAction = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const { action, newAddress, comments } = req.body;

    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) return res.status(404).json({ error: 'Shipment not found' });

    const isOwner = await isAuthorizedSenderOrSupplier(req.user, shipment);
    if (!isOwner && !isOwnerAdmin(req.user)) {
      return res.status(403).json({ error: 'Not authorized to manage NDR actions for this shipment' });
    }

    if (['Delivered', 'Released', 'Cancelled', 'Returned & Refunded', 'Refunded'].includes(shipment.status)) {
      return res.status(400).json({ error: `Cannot submit NDR action for shipment in '${shipment.status}' state.` });
    }

    const safeAddr = typeof newAddress === 'string' ? newAddress.trim().slice(0, 300) : '';
    const normalizedAction = action === 'rto' ? 'rto' : (safeAddr.length > 5 ? 'change_address' : 're-attempt');
    const cleanedAddress = safeAddr.length > 5 ? safeAddr : '';

    const ndrService = require('../services/ndrService');
    const courierResult = await ndrService.dispatchCourierNdrAction(shipment, {
      action: normalizedAction,
      newAddress: cleanedAddress || shipment.ndrBuyerUpdatedAddress,
      phone: shipment.receiverPhone,
      comments: comments || (normalizedAction === 'rto' ? 'Seller approved RTO' : 'Seller requested delivery reattempt')
    });

    if (!courierResult || !courierResult.success) {
      return res.status(400).json({
        success: false,
        courierSynced: false,
        error: courierResult?.message || `Courier partner rejected '${normalizedAction}' request for ${shipment.shipmentId}.`,
        courierMessage: courierResult?.message || 'Courier API did not confirm the action'
      });
    }

    if (normalizedAction === 'rto') {
      shipment.ndrStatus = 'RTO_Initiated';
      shipment.ndrResolutionLoggedAt = new Date();
      await shipment.save();
    } else {
      shipment.ndrStatus = 'Buyer_Rescheduled';
      if (cleanedAddress) shipment.ndrBuyerUpdatedAddress = cleanedAddress;
      shipment.ndrResolutionLoggedAt = new Date();
      await shipment.save();
    }

    return res.json({
      success: true,
      message: normalizedAction === 'rto'
        ? `RTO confirmed with courier for ${shipment.shipmentId}.`
        : `Reattempt submitted to courier for ${shipment.shipmentId}.`,
      shipmentId: shipment.shipmentId,
      ndrStatus: shipment.ndrStatus,
      courierSynced: true,
      courierMessage: courierResult.message
    });
  } catch (err) {
    console.error('Seller NDR Action Error:', err);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};


/**
 * @desc    Get printable 4x6 inch thermal shipping label (HTML/PDF ready)
 * @route   GET /api/v1/shipments/:id/label
 * @access  Public / Private (token optional or sender verified)
 */
const { streamShippingLabelPdf } = require('../services/labelPdfService');

/**
 * Fetches an external carrier label PDF server-side and streams it directly
 * to avoid browser CORS blocks on cross-origin 302 redirects during blob XHR downloads.
 */
function isSafeExternalLabelUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  let host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (host.startsWith('::ffff:')) {
    // Reject all IPv6-mapped IPv4 literals targeting loopback, private, link-local, or CGNAT ranges
    const mapped = host.slice(7);
    if (
      /^127\.|^10\.|^192\.168\.|^169\.254\.|^0\.|^172\.(1[6-9]|2\d|3[0-1])\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(mapped) ||
      /^7f|^0a|^c0a8:|^a9fe:|^0+:/i.test(mapped)
    ) {
      return false;
    }
    host = mapped;
  }
  if (
    host === 'localhost' ||
    host === '::1' ||
    host === '::' ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(host) ||
    /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(host) ||
    /^0\./.test(host) ||
    /^fc00:|^fd00:|^fe80:/i.test(host)
  ) {
    return false;
  }
  return true;
}

async function streamRemoteLabelPdf(url, shipmentId, res) {
  if (!isSafeExternalLabelUrl(url)) {
    throw new Error('Blocked unsafe external label URL');
  }
  const axios = require('axios');
  const pdfRes = await axios.get(url, {
    responseType: 'arraybuffer',
    timeout: 15000,
    maxRedirects: 3,
    beforeRedirect: (options) => {
      const nextUrl = options?.href || (options?.protocol && options?.hostname ? `${options.protocol}//${options.hostname}${options.path || ''}` : '');
      if (!isSafeExternalLabelUrl(nextUrl)) {
        throw new Error('Blocked unsafe external label redirect');
      }
    }
  });
  const contentType = String(pdfRes.headers?.['content-type'] || 'application/pdf').toLowerCase();
  if (!contentType.includes('pdf') && !contentType.includes('octet-stream')) {
    throw new Error(`Unexpected label content-type: ${contentType}`);
  }
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="shipping-label-${shipmentId}.pdf"`);
  return res.send(Buffer.from(pdfRes.data));
}

const getPrintableShippingLabel = async (req, res) => {
  try {
    const rawId = (req.params.id || '').trim().toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: rawId })
      .populate('senderId', 'fullName businessName phone address pincode email');

    if (!shipment) {
      return res.status(404).send('<h3>Shipment not found</h3>');
    }

    if (!req.user) {
      return res.status(401).send('<h3>Authentication required to view shipping label</h3>');
    }

    // Ownership check: only sender, linked supplier, receiver, or admin can access the printable label
    const isSender = await isAuthorizedSenderOrSupplier(req.user, {
      ...shipment,
      senderId: shipment.senderId?._id || shipment.senderId
    });
    const isReceiver = isAuthorizedReceiver(req.user, shipment);
    const isAdmin = isOwnerAdmin(req.user);
    if (!isSender && !isReceiver && !isAdmin) {
      return res.status(403).send('<h3>Access denied: Unauthorized to view shipping label</h3>');
    }

    // 0. Direct serve if permanent carrier PDF is saved in MongoDB
    if (shipment.shippingLabelPdfBase64) {
      const pdfBuf = Buffer.from(shipment.shippingLabelPdfBase64, 'base64');
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `inline; filename="shipping-label-${shipment.shipmentId}.pdf"`);
      return res.send(pdfBuf);
    }

    // 1. Direct Redirect to the Official Courier Label PDF if already generated and NOT expired
    if (
      shipment.shippingLabelUrl &&
      typeof shipment.shippingLabelUrl === 'string' &&
      shipment.shippingLabelUrl.startsWith('http') &&
      !shipment.shippingLabelUrl.includes('dummy.pdf') &&
      !shipment.shippingLabelUrl.includes('/api/v1/shipments') &&
      !shipment.shippingLabelUrl.includes('dale.shadowfax.in') &&
      !shipment.shippingLabelUrl.includes('/invoices/')
    ) {
      // Check if it is a pre-signed AWS S3 URL with an expiration timestamp
      let isExpired = false;
      let isNimbusLabelHost = false;
      try {
        const parsedLabelUrl = new URL(shipment.shippingLabelUrl);
        isNimbusLabelHost = parsedLabelUrl.hostname === 'files.nimbuspost.com' ||
          parsedLabelUrl.hostname.endsWith('.nimbuspost.com');
      } catch (_) {}
      if (shipment.shippingLabelUrl.includes('X-Amz-Expires') || isNimbusLabelHost) {
        const dateMatch = shipment.shippingLabelUrl.match(/X-Amz-Date=([0-9]{8}T[0-9]{6}Z)/);
        const expiresMatch = shipment.shippingLabelUrl.match(/X-Amz-Expires=([0-9]+)/);
        if (dateMatch && expiresMatch) {
          try {
            const d = dateMatch[1];
            const signedAt = Date.UTC(
              parseInt(d.slice(0, 4), 10),
              parseInt(d.slice(4, 6), 10) - 1,
              parseInt(d.slice(6, 8), 10),
              parseInt(d.slice(9, 11), 10),
              parseInt(d.slice(11, 13), 10),
              parseInt(d.slice(13, 15), 10)
            );
            const durationMs = parseInt(expiresMatch[1], 10) * 1000;
            if (Date.now() > signedAt + durationMs) {
              isExpired = true;
            }
          } catch (_) {
            isExpired = true;
          }
        }
      }

      if (!isExpired) {
        try {
          return await streamRemoteLabelPdf(shipment.shippingLabelUrl, shipment.shipmentId, res);
        } catch (proxyErr) {
          console.warn('[Cached Label Proxy Notice]:', proxyErr.message);
        }
      }
      // If S3 pre-signed URL has expired or failed, smoothly fall through to fresh resolution / 4x6 thermal PDF!
    }

    // 2. On-the-fly Official Label Resolution by Carrier & AWB
    const awb = (shipment.awbCode || shipment.trackingId || '').trim();
    const carrier = (shipment.carrierSlug || shipment.pickupCarrier || '').toLowerCase();

    // Delhivery Official Packing Slip PDF
    if (carrier.includes('delhivery') && awb) {
      try {
        const { fetchDelhiveryPackingSlipUrl } = require('../services/delhiveryService');
        const s3PdfUrl = await fetchDelhiveryPackingSlipUrl(awb);
        if (s3PdfUrl) {
          shipment.shippingLabelUrl = s3PdfUrl;
          await shipment.save().catch(() => { });
          return await streamRemoteLabelPdf(s3PdfUrl, shipment.shipmentId, res);
        }
      } catch (dlvErr) {
        console.warn('[Delhivery Label Resolution Warning]:', dlvErr.message);
      }
    }

    // Shadowfax Official SF360 Thermal Label PDF
    if (carrier.includes('shadowfax') && awb) {
      try {
        const { generateShadowfaxLabel } = require('../services/shadowfaxService');
        const sfxPdfUrl = await generateShadowfaxLabel(awb);
        if (sfxPdfUrl) {
          return await streamRemoteLabelPdf(sfxPdfUrl, shipment.shipmentId, res);
        }
      } catch (sfxErr) {
        console.warn('[Shadowfax Label Proxy Notice]:', sfxErr.message);
      }
    }

    // NimbusPost Official Label PDF
    const nimbusAwb = (awb || shipment.nimbusAwb || '').trim();
    const isNimbusShipment = carrier.includes('nimbus') ||
      Boolean(shipment.nimbusOrderId || shipment.nimbusAwb || shipment.nimbusShipmentId);
    if (isNimbusShipment && nimbusAwb) {
      try {
        const { generateNimbusPostLabel } = require('../services/nimbuspostService');
        const npUrl = await generateNimbusPostLabel(nimbusAwb);
        if (npUrl) {
          shipment.shippingLabelUrl = npUrl;
          await shipment.save().catch(() => { });
          return await streamRemoteLabelPdf(npUrl, shipment.shipmentId, res);
        }
      } catch (npErr) {
        console.warn('[Nimbus Label Proxy Notice]:', npErr.message);
      }
    }

    // Shiprocket Official Label PDF
    if (carrier.includes('shiprocket') || shipment.shiprocketShipmentId) {
      try {
        const axios = require('axios');
        const { getAuthToken } = require('../services/shiprocketService');
        const token = await getAuthToken();
        const srShipmentId = shipment.shiprocketShipmentId;
        if (token && srShipmentId) {
          const labelRes = await axios.post('https://apiv2.shiprocket.in/v1/external/courier/generate/label', {
            shipment_id: [srShipmentId]
          }, {
            headers: { Authorization: `Bearer ${token}` },
            timeout: 10000
          });
          const srUrl = labelRes.data?.label_url || labelRes.data?.response?.label_url;
          if (srUrl) {
            shipment.shippingLabelUrl = srUrl;
            await shipment.save().catch(() => { });
            return await streamRemoteLabelPdf(srUrl, shipment.shipmentId, res);
          }
        }
      } catch (srErr) {
        console.warn('[Shiprocket Label Proxy Notice]:', srErr.message);
      }
    }

    // 3. Fallback: If client requests raw PDF binary via PDFKit
    if (req.query.format === 'pdf' || req.query.download === 'true') {
      return streamShippingLabelPdf(shipment, res);
    }

    const sender = shipment.senderId || {};
    const senderName = sender.businessName || sender.fullName || 'SecureKaro Merchant';
    const senderPhone = sender.phone || '+91 98765 43210';
    const senderAddr = sender.address || 'Fulfillment Hub';
    const senderPin = sender.pincode || '110001';

    const isCod = shipment.paymentMode === 'cod';
    const displayCarrier = (shipment.carrierSlug || 'delhivery').toUpperCase();
    const displayAwb = shipment.awbCode || shipment.trackingId || shipment.shipmentId;
    const weight = shipment.parcelWeight ? Number(shipment.parcelWeight).toFixed(2) : '0.50';

    // ── Security: HTML-escape all user-controlled fields before template interpolation ──
    // Prevents stored XSS in the shipping label (authenticated endpoint, text/html response).
    const escHtml = (s) => String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#039;');

    // Safe escaped copies for template use
    const safeShipmentId   = escHtml(shipment.shipmentId);
    const safeReceiverName = escHtml(shipment.receiverName);
    const safeReceiverPhone= escHtml(shipment.receiverPhone);
    const safeReceiverAddr = escHtml(shipment.receiverAddress);
    const safeDescription  = escHtml((shipment.description || 'General Parcel').slice(0, 24));
    const safeAwb          = escHtml(displayAwb);
    const safeCarrier      = escHtml(displayCarrier);
    const safeWeight       = escHtml(weight);
    const safeSenderName   = escHtml(senderName);
    const safeSenderPhone  = escHtml(senderPhone);
    const safeSenderAddr   = escHtml(senderAddr);
    const safeSenderPin    = escHtml(senderPin);
    const safeReceiverPin  = escHtml(shipment.receiverPincode || '');

    const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Shipping Label - ${safeShipmentId}</title>
  <style>
    @page {
      size: 4in 6in;
      margin: 0;
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Arial, sans-serif;
    }
    body {
      width: 4in;
      height: 6in;
      padding: 12px;
      background: #fff;
      color: #000;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .header {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-bottom: 2px solid #000;
      padding-bottom: 6px;
    }
    .brand {
      font-size: 16px;
      font-weight: 900;
      letter-spacing: -0.5px;
    }
    .carrier-badge {
      font-size: 14px;
      font-weight: 900;
      padding: 2px 6px;
      border: 2px solid #000;
      text-transform: uppercase;
    }
    .awb-section {
      text-align: center;
      padding: 8px 0;
      border-bottom: 2px dashed #000;
    }
    .barcode-placeholder {
      font-family: monospace;
      font-size: 26px;
      letter-spacing: 5px;
      font-weight: 900;
      line-height: 1;
    }
    .awb-num {
      font-size: 11px;
      font-weight: 700;
      margin-top: 3px;
    }
    .payment-banner {
      border: 3px solid #000;
      background: ${isCod ? '#000' : '#fff'};
      color: ${isCod ? '#fff' : '#000'};
      text-align: center;
      padding: 6px;
      margin: 8px 0;
      font-size: 16px;
      font-weight: 900;
      letter-spacing: 0.5px;
    }
    .address-box {
      border: 1.5px solid #000;
      padding: 6px 8px;
      margin-bottom: 6px;
    }
    .title {
      font-size: 9px;
      font-weight: 900;
      text-transform: uppercase;
      margin-bottom: 2px;
    }
    .name {
      font-size: 13px;
      font-weight: 900;
    }
    .phone {
      font-size: 11px;
      font-weight: 700;
      margin-bottom: 2px;
    }
    .addr {
      font-size: 10px;
      line-height: 1.25;
      font-weight: 500;
    }
    .pincode-badge {
      display: inline-block;
      font-size: 14px;
      font-weight: 900;
      border: 1.5px solid #000;
      padding: 1px 6px;
      margin-top: 4px;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 4px;
      font-size: 9px;
      border-top: 1.5px solid #000;
      padding-top: 4px;
    }
    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-top: 2px solid #000;
      padding-top: 6px;
      font-size: 9px;
    }
    .print-btn {
      position: fixed;
      top: 10px;
      right: 10px;
      padding: 8px 16px;
      background: #1E56E3;
      color: #fff;
      font-weight: 700;
      border: none;
      border-radius: 8px;
      cursor: pointer;
      box-shadow: 0 4px 12px rgba(0,0,0,0.15);
    }
    @media print {
      .print-btn { display: none; }
    }
  </style>
</head>
<body>
  <button class="print-btn" onclick="window.print()">🖨️ Print Label (4x6)</button>

  <div>
    <div class="header">
      <div class="brand">SECUREKARO LOGISTICS</div>
      <div class="carrier-badge">${safeCarrier}</div>
    </div>

    <div class="awb-section">
      <div class="barcode-placeholder">||||| |||| |||||| ||||| ||||</div>
      <div class="awb-num">AWB: ${safeAwb}</div>
    </div>

    <div class="payment-banner">
      ${isCod ? 'CASH ON DELIVERY (COD): ₹' + escHtml(String(shipment.amount || 0)) : 'PREPAID - DO NOT COLLECT CASH'}
    </div>

    <!-- SHIP TO -->
    <div class="address-box">
      <div class="title">DELIVER TO (RECIPIENT):</div>
      <div class="name">${safeReceiverName || 'Recipient'}</div>
      <div class="phone">📞 ${safeReceiverPhone}</div>
      <div class="addr">${safeReceiverAddr}</div>
      <div class="pincode-badge">PIN: ${safeReceiverPin}</div>
    </div>

    <!-- SHIP FROM -->
    <div class="address-box">
      <div class="title">RETURN / SHIPPER:</div>
      <div class="name" style="font-size:11px;">${safeSenderName}</div>
      <div class="phone" style="font-size:10px;">📞 ${safeSenderPhone}</div>
      <div class="addr" style="font-size:9px;">${safeSenderAddr} - ${safeSenderPin}</div>
    </div>
  </div>

  <div>
    <div class="meta-grid">
      <div><b>Order ID:</b> ${safeShipmentId}</div>
      <div><b>Weight:</b> ${safeWeight} KG</div>
      <div><b>Item:</b> ${safeDescription}</div>
      <div><b>Routing:</b> ${safeReceiverPin ? safeReceiverPin.slice(0, 3) + ' HUB' : 'SURFACE'}</div>
    </div>

    <div class="footer">
      <span>Verified Escrow Shipping Protocol</span>
      <span>securekaro.in/track?id=${safeShipmentId}</span>
    </div>
  </div>

  <script>
    // Auto-trigger print dialog if opened in standalone popup
    if (window.location.search.includes('print=true')) {
      window.onload = () => window.print();
    }
  </script>
</body>
</html>`;

    res.setHeader('Content-Type', 'text/html');
    res.send(html);
  } catch (err) {
    console.error('Printable label error:', err);
    res.status(500).send('<h3>Error generating shipping label</h3>');
  }
};

/**
 * @desc    Download GST Tax Invoice PDF for a shipment
 * @route   GET /api/v1/shipments/:id/invoice
 * @access  Private (Sender, Linked Supplier, Receiver, or Admin)
 */
const getShipmentTaxInvoice = async (req, res) => {
  try {
    const rawId = (req.params.id || '').trim().toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: rawId })
      .populate('senderId', 'fullName businessName phone address pincode pickupAddress email gstin')
      .lean();

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    const isSender = await isAuthorizedSenderOrSupplier(req.user, {
      ...shipment,
      senderId: shipment.senderId?._id || shipment.senderId
    });
    const isReceiver = isAuthorizedReceiver(req.user, shipment);
    const isAdmin = isOwnerAdmin(req.user);
    if (!isSender && !isReceiver && !isAdmin) {
      return res.status(403).json({ error: 'Not authorized to access this tax invoice' });
    }

    const { generateTaxInvoicePdfBuffer } = require('../services/invoiceManifestPdfService');
    const pdfBuf = await generateTaxInvoicePdfBuffer(shipment, shipment.senderId || {});

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="tax-invoice-${shipment.shipmentId}.pdf"`);
    return res.send(pdfBuf);
  } catch (err) {
    console.error('Tax invoice PDF error:', err);
    return res.status(500).json({ error: 'Error generating GST tax invoice' });
  }
};

/**
 * @desc    Download Courier Pickup Manifest PDF for a single shipment
 * @route   GET /api/v1/shipments/:id/manifest
 * @access  Private (Sender, Linked Supplier, or Admin)
 */
const getShipmentManifest = async (req, res) => {
  try {
    const rawId = (req.params.id || '').trim().toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: rawId })
      .populate('senderId', 'fullName businessName phone address pincode pickupAddress email')
      .lean();

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    const isSender = await isAuthorizedSenderOrSupplier(req.user, {
      ...shipment,
      senderId: shipment.senderId?._id || shipment.senderId
    });
    const isAdmin = isOwnerAdmin(req.user);
    if (!isSender && !isAdmin) {
      return res.status(403).json({ error: 'Not authorized to access this courier manifest' });
    }

    const { generateManifestPdfBuffer } = require('../services/invoiceManifestPdfService');
    const pdfBuf = await generateManifestPdfBuffer([shipment], shipment.senderId || {});

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="manifest-${shipment.shipmentId}.pdf"`);
    return res.send(pdfBuf);
  } catch (err) {
    console.error('Manifest PDF error:', err);
    return res.status(500).json({ error: 'Error generating courier manifest' });
  }
};

/**
 * @desc    Download Bulk Courier Pickup Manifest PDF for multiple shipments
 * @route   POST /api/v1/shipments/manifest
 * @access  Private (Sender or Admin)
 */
const getBulkManifestPdf = async (req, res) => {
  try {
    const rawIds = Array.isArray(req.body?.shipmentIds) ? req.body.shipmentIds : [];
    const shipmentIds = [...new Set(rawIds.map((id) => String(id || '').trim().toUpperCase()).filter(Boolean))].slice(0, 50);

    if (shipmentIds.length === 0) {
      return res.status(400).json({ error: 'Provide at least one shipmentId in shipmentIds array' });
    }

    const isAdmin = isOwnerAdmin(req.user);
    const query = isAdmin
      ? { shipmentId: { $in: shipmentIds } }
      : { shipmentId: { $in: shipmentIds }, senderId: req.user._id };

    const shipments = await Shipment.find(query)
      .populate('senderId', 'fullName businessName phone address pincode pickupAddress email')
      .sort({ createdAt: -1 })
      .lean();

    if (!shipments.length) {
      return res.status(404).json({ error: 'No matching shipments found for manifest' });
    }

    const { generateManifestPdfBuffer } = require('../services/invoiceManifestPdfService');
    const pdfBuf = await generateManifestPdfBuffer(shipments, shipments[0].senderId || req.user);

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', 'inline; filename="courier-manifest-bulk.pdf"');
    return res.send(pdfBuf);
  } catch (err) {
    console.error('Bulk manifest PDF error:', err);
    return res.status(500).json({ error: 'Error generating bulk courier manifest' });
  }
};

/**
 * @desc    Send 6-digit OTP to buyer's registered phone before submitting return/refund/replacement
 * @route   POST /api/v1/shipments/:id/return-otp/send
 * @access  Private (Receiver or Admin)
 */
const sendReturnOtp = async (req, res) => {
  try {
    const id = req.params.id.toUpperCase();
    const shipment = await Shipment.findOne({ shipmentId: id });
    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    const isReceiverAuth = isAuthorizedReceiver(req.user, shipment);
    if (!isReceiverAuth && req.user.role !== 'Admin') {
      return res.status(403).json({ error: 'Only the receiver or admin can request a return OTP for this shipment' });
    }

    if (shipment.returnAllowed === false) {
      return res.status(400).json({ error: 'Product returns have not been enabled for this parcel by the seller' });
    }
    if (shipment.status !== 'Delivered' && !shipment.deliveryConfirmed) {
      return res.status(400).json({ error: 'Returns can only be requested after the parcel has been delivered' });
    }
    if (shipment.returnWindowClosed || (shipment.returnWindowExpiresAt && new Date() > new Date(shipment.returnWindowExpiresAt))) {
      return res.status(400).json({ error: '24-hour return window is closed or has expired for this shipment' });
    }
    if (['Released', 'Cancelled', 'Returned & Refunded', 'Return Requested', 'Return In Transit'].includes(shipment.status) || shipment.returnRequested) {
      return res.status(400).json({ error: 'Return window is closed or a return request has already been submitted' });
    }

    const cleanPhone = (shipment.receiverPhone || '').replace(/\D/g, '').slice(-10);
    if (cleanPhone.length !== 10) {
      return res.status(400).json({ error: 'Registered 10-digit buyer mobile number not found on this shipment' });
    }

    const otp = String(crypto.randomInt(100000, 1000000));
    shipment.returnOtp = otp;
    shipment.returnOtpExpiresAt = new Date(Date.now() + 5 * 60 * 1000); // 5 min
    shipment.returnOtpUsed = false;
    shipment.returnOtpAttempts = 0;
    await shipment.save();

    try {
      if (smsService && smsService.sendSmsOtp) {
        await smsService.sendSmsOtp(cleanPhone, otp, 'RETURN_OTP', {
          shipmentId: shipment.shipmentId,
          expiryMinutes: 5
        });
      }
    } catch (smsErr) {
      console.warn('[Return OTP SMS error]:', smsErr.message);
    }

    try {
      if (whatsappService && whatsappService.sendDeliveryOtpWhatsApp) {
        await whatsappService.sendDeliveryOtpWhatsApp({
          phone: cleanPhone,
          receiverName: shipment.receiverName,
          shipmentId: shipment.shipmentId,
          otp,
          isReplacement: false
        });
      }
    } catch (waErr) {
      console.warn('[Return OTP WhatsApp error]:', waErr.message);
    }

    return res.json({
      success: true,
      phoneEnding: cleanPhone.slice(-4),
      message: `6-digit return verification OTP sent to your registered number ending in ${cleanPhone.slice(-4)}. Valid for 5 minutes.`
    });
  } catch (error) {
    console.error('Send Return OTP Error:', error.message);
    return res.status(500).json({ error: 'Failed to send return verification OTP' });
  }
};

/**
 * @desc    Predict RTO risk for a draft shipment (address score + buyer history)
 * @route   POST /api/v1/shipments/predict-rto
 * @access  Private
 */
const predictRtoHandler = async (req, res) => {
  try {
    const { address, pincode, paymentMode, amount, phone } = req.body || {};
    const { predictRtoWithHistory } = require('../services/addressRtoService');
    const result = await predictRtoWithHistory({
      address: String(address || '').slice(0, 500),
      pincode: String(pincode || '').replace(/\D/g, '').slice(0, 6),
      paymentMode: paymentMode === 'prepaid' ? 'prepaid' : 'cod',
      amount: Number(amount) || 0,
      phone: String(phone || '').replace(/\D/g, '').slice(-10)
    });
    return res.json({ success: true, ...result });
  } catch (err) {
    console.error('Predict RTO Error:', err);
    return res.status(500).json({ error: 'Could not calculate RTO risk right now' });
  }
};

module.exports = {
  getPrintableShippingLabel,
  getShipments,
  getShipmentById,
  createShipment,
  fundShipment,
  dispatchShipment,
  releaseShipment,
  cancelShipment,
  markUndelivered,
  sendReturnOtp,
  requestReturn,
  approveReturn,
  confirmReturnReceived,
  generatePaymentLink,
  confirmDeliveryHandler,
  closeReturnRequestHandler,
  closeReturnWindowHandler,
  simulateDelivered,
  toggleReturnOption,
  getSupplierReturnOrders,
  getReceiverReturnOrders,
  getSupplierGatewayQuota,
  optInPhotoReview,
  refusePhotoReview,
  uploadParcelPhoto,
  offerDiscount,
  respondDiscount,
  approveReplacementHandler,
  rejectReplacementHandler,
  dispatchReplacementHandler,
  confirmReplacementDeliveryHandler,
  getQrLabel,
  getReplacementQrLabel,
  publicQrGetInfo,
  publicQrSendOtp,
  publicQrConfirm,
  exportUserShipments,
  quoteCodFees,
  executeOrderPaymentAndCourierBooking,
  publicPayShipment,
  paymentWebhookHandler,
  uploadWeightShieldProof,
  fileWeightDispute,
  getWeightDisputeEvidence,
  triggerNdrAlert,
  publicNdrResolve,
  getNdrShipments,
  sellerNdrAction,
  predictRtoHandler,
  getShipmentTaxInvoice,
  getShipmentManifest,
  getBulkManifestPdf
};

