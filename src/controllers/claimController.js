const Claim = require('../models/Claim');
const Shipment = require('../models/Shipment');
const escrow = require('../services/escrow');
const { createNotification } = require('../services/notification');

/**
 * Helper: Generate Claim ID in form CLM-XXXX-X
 */
const generateClaimId = () => {
  const crypto = require('crypto');
  const num = crypto.randomInt(1000, 10000);
  const char = String.fromCharCode(65 + crypto.randomInt(0, 26));
  return `CLM-${num}-${char}`;
};

/**
 * Helper: Tolerant phone match (supports +91, spaces, 10-digit)
 * Strictly requires 10 digits on both sides to avoid short-string matches.
 */
const isReceiverMatch = (userPhone, shipmentPhone) => {
  if (!userPhone || !shipmentPhone) return false;
  const uDigits = String(userPhone).replace(/\D/g, '').slice(-10);
  const sDigits = String(shipmentPhone).replace(/\D/g, '').slice(-10);
  return Boolean(uDigits.length === 10 && sDigits.length === 10 && uDigits === sDigits);
};

/**
 * @desc    File a new dispute claim (locks escrow)
 * @route   POST /api/v1/claims
 * @access  Private
 */
const fileClaim = async (req, res) => {
  const { shipmentId, reason, description, evidenceUrls } = req.body;

  try {
    if (typeof shipmentId !== 'string' || !shipmentId.trim() || typeof reason !== 'string' || !reason.trim()) {
      return res.status(400).json({ error: 'Valid shipmentId and reason strings are required' });
    }
    if (reason.trim().length > 500 || (typeof description === 'string' && description.trim().length > 2000)) {
      return res.status(400).json({ error: 'Reason or description exceeds maximum allowed length.' });
    }

    const shipment = await Shipment.findOne({ shipmentId: shipmentId.toUpperCase() });
    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    // Verify caller is either sender or receiver
    const isSender = Boolean(shipment.senderId && shipment.senderId.toString() === req.user._id.toString());
    const isReceiver = Boolean(
      (shipment.receiverId && shipment.receiverId.toString() === req.user._id.toString()) ||
      (req.user.isPhoneVerified && isReceiverMatch(req.user.phone, shipment.receiverPhone))
    );

    const isClaimAdmin = req.user.role === 'Admin' || req.user.role === 'super_admin' || req.user.isAdmin;
    if (!isSender && !isReceiver && !isClaimAdmin) {
      return res.status(403).json({ error: 'Not authorized to file a claim on this shipment' });
    }

    if (['Released', 'Cancelled', 'Returned & Refunded', 'Undelivered', 'Refunded'].includes(shipment.status) || shipment.escrowStage === 6) {
      return res.status(400).json({
        error: `Cannot file a new claim because shipment is already in '${shipment.status}' state.`
      });
    }

    // Check if a claim already exists for this shipment
    const existingClaim = await Claim.findOne({ shipmentId: shipmentId.toUpperCase() });
    if (existingClaim) {
      return res.status(400).json({ 
        error: 'A dispute claim has already been filed for this shipment',
        claimId: existingClaim.claimId,
        status: existingClaim.status
      });
    }

    const claimRole = isSender ? 'supplier' : 'receiver';
    const cleanDesc = (description && description.trim()) ? description.trim() : reason;

    // Lock the escrow in DB if active
    try {
      await escrow.lockEscrow(shipmentId, req.user);
    } catch (escrowErr) {
      console.warn('[CLAIM] Lock escrow note:', escrowErr.message);
    }

    const claimId = generateClaimId();

    const claim = new Claim({
      claimId,
      shipmentId: shipmentId.toUpperCase(),
      filedBy: req.user._id,
      role: claimRole,
      reason,
      description: cleanDesc,
      evidenceUrls: Array.isArray(evidenceUrls)
        ? evidenceUrls
            .slice(0, 10)
            .filter(
              (u) =>
                typeof u === 'string' &&
                (u.startsWith('http://') ||
                  u.startsWith('https://') ||
                  /^data:image\/(png|jpeg|jpg|webp);base64,/i.test(u.trim()))
            )
            .map((u) => u.trim())
        : [],
      status: 'Under Review'
    });

    await claim.save();

    // Update shipment with authoritative claim information
    shipment.hasActiveClaim = true;
    shipment.claimId = claimId;
    shipment.claimReason = reason;
    shipment.claimDescription = cleanDesc;
    shipment.claimStatus = 'Under Review';
    shipment.claimFiledAt = new Date();
    shipment.claimFiledByRole = claimRole;
    if (shipment.status !== 'Cancelled' && shipment.status !== 'Returned & Refunded') {
      shipment.status = 'Locked';
      shipment.escrowStage = -1;
    }
    await shipment.save();

    // 1. Notify the filer
    await createNotification(
      req.user._id,
      'gavel',
      `Claim Filed — ${claimId}`,
      `Your dispute claim for "${reason}" on shipment ${shipmentId} has been submitted. Order payment is protected in escrow while support reviews it.`,
      'alert'
    );

    // 2. Notify the other party
    const counterPartyId = isReceiver ? shipment.senderId : shipment.receiverId;
    if (counterPartyId) {
      await createNotification(
        counterPartyId,
        'gavel',
        `Dispute Claim Raised: ${shipment.shipmentId}`,
        `The ${claimRole === 'receiver' ? 'buyer' : 'seller'} has filed a dispute claim (${claimId}) regarding: "${reason}". Order funds are secured in escrow.`,
        'alert'
      );
    }

    res.status(201).json({ claim, shipment });
  } catch (error) {
    console.error('File Claim Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Get dispute claim details by Shipment ID
 * @route   GET /api/v1/claims/:shipmentId
 * @access  Private
 */
const getClaimByShipmentId = async (req, res) => {
  try {
    const shipmentId = req.params.shipmentId.toUpperCase();
    const claim = await Claim.findOne({ shipmentId }).populate('filedBy', 'fullName email phone');

    if (!claim) {
      return res.status(404).json({ error: 'No dispute claim found for this shipment' });
    }

    // Verify user is either sender or receiver
    const shipment = await Shipment.findOne({ shipmentId });
    if (!shipment) {
      return res.status(404).json({ error: 'Associated shipment not found' });
    }

    const isSender = Boolean(shipment.senderId && shipment.senderId.toString() === req.user._id.toString());
    const isReceiver = Boolean(
      (shipment.receiverId && shipment.receiverId.toString() === req.user._id.toString()) ||
      (req.user.isPhoneVerified && isReceiverMatch(req.user.phone, shipment.receiverPhone))
    );

    const isClaimAdmin = req.user.role === 'Admin' || req.user.role === 'super_admin' || req.user.isAdmin;
    if (!isSender && !isReceiver && !isClaimAdmin) {
      return res.status(403).json({ error: 'Not authorized to view this claim' });
    }

    res.json(claim);
  } catch (error) {
    console.error('Get Claim Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Get count of active claims filed by current user
 * @route   GET /api/v1/claims/my-count
 * @access  Private
 */
const getMyClaimsCount = async (req, res) => {
  try {
    const count = await Claim.countDocuments({ filedBy: req.user._id, status: 'Under Review' });
    res.json({ count });
  } catch (error) {
    console.error('Get Claims Count Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Get current user's filed claims enriched with shipment amount/status
 * @route   GET /api/v1/claims/my
 * @access  Private
 */
const getMyClaims = async (req, res) => {
  try {
    const claims = await Claim.find({ filedBy: req.user._id })
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    if (!claims.length) {
      return res.json({ success: true, claims: [] });
    }

    const shipmentIds = claims.map(c => c.shipmentId);
    const shipments = await Shipment.find({ shipmentId: { $in: shipmentIds } })
      .select('shipmentId amount status')
      .lean();
    const shipmentMap = new Map(shipments.map(s => [s.shipmentId, s]));

    const enriched = claims.map(c => {
      const ship = shipmentMap.get(c.shipmentId);
      return {
        ...c,
        amount: ship?.amount ?? 0,
        shipmentStatus: ship?.status || 'Locked'
      };
    });

    return res.json({ success: true, claims: enriched });
  } catch (error) {
    console.error('Get My Claims Error:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

module.exports = {
  fileClaim,
  getClaimByShipmentId,
  getMyClaimsCount,
  getMyClaims
};

