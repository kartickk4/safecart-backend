const path = require('path');
const fs = require('fs');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const JWT_SECRET = process.env.JWT_SECRET;

const generateAccessToken = (userOrId, tokenVersion = 0) => {
  let id = userOrId;
  let version = tokenVersion;
  if (userOrId && typeof userOrId === 'object' && userOrId._id) {
    id = userOrId._id;
    version = userOrId.tokenVersion !== undefined ? userOrId.tokenVersion : 0;
  }
  return jwt.sign({ id, tokenVersion: version }, JWT_SECRET, {
    expiresIn: '7d',
    algorithm: 'HS256',
    issuer: 'securekaro-api',
    audience: 'securekaro-app'
  });
};

const setAuthCookie = (res, token) => {
  if (!res || !token) return;
  try {
    res.cookie('token', token, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      maxAge: 7 * 24 * 60 * 60 * 1000
    });
  } catch (_) {}
};

function loadMod(type, name) {
  const candidates = [
    path.resolve(__dirname, '..', type, name),
    path.resolve(__dirname, type, name),
    path.resolve(__dirname, name),
    path.resolve(process.cwd(), 'src', type, name),
    path.resolve(process.cwd(), type, name),
    path.resolve(process.cwd(), name)
  ];
  for (const c of candidates) {
    if (fs.existsSync(c + '.js')) return require(c + '.js');
    if (fs.existsSync(c)) return require(c);
  }
  try { return require(`../${type}/${name}`); } catch {}
  try { return require(`./${type}/${name}`); } catch {}
  return require(`./${name}`);
}

const User = loadMod('models', 'User');
const Shipment = loadMod('models', 'Shipment');
const WalletTransaction = loadMod('models', 'WalletTransaction');
const SystemConfig = loadMod('models', 'SystemConfig');
const { maskBankDetails } = loadMod('utils', 'maskBankDetails');
const kycVerificationService = loadMod('services', 'kycVerificationService');
const aiRouterService = loadMod('services', 'aiRouterService');
const deepvueService = loadMod('services', 'deepvueService');
const aadhaarQrService = loadMod('services', 'aadhaarQrService');

/**
 * @desc    Get current user profile details
 * @route   GET /api/v1/profile
 * @access  Private
 */
const getProfile = async (req, res) => {
  try {
    // Sync verified KYC status (Instant or Full) from verified sibling account on every profile fetch
    if (req.user) {
      try {
        const { syncVerifiedKycFromSibling } = require('./authController');
        if (typeof syncVerifiedKycFromSibling === 'function') {
          await syncVerifiedKycFromSibling(req.user);
        }
      } catch (kycSyncErr) {
        console.warn('[getProfile] Sibling KYC sync notice:', kycSyncErr.message);
      }
    }

    // If not pro on this role, check if user is pro on their verified other role account
    if (req.user && !req.user.isPro && req.user.isEmailVerified === true && req.user.email) {
      const proSibling = await User.findOne({
        email: req.user.email.toLowerCase().trim(),
        isEmailVerified: true,
        isPro: true
      });
      if (proSibling && proSibling.proUpgradedAt && (Date.now() - new Date(proSibling.proUpgradedAt).getTime()) < 30 * 24 * 60 * 60 * 1000) {
        req.user.isPro = true;
        req.user.proPlan = proSibling.proPlan || 'Pro';
        req.user.proUpgradedAt = proSibling.proUpgradedAt;
        await req.user.save();
      }
    }

    // Check if bank details are missing on this account but exist on a verified sibling account
    if (req.user && (!req.user.bankDetails || !req.user.bankDetails.accountNumber) && req.user.isEmailVerified === true && req.user.email) {
      const bankSibling = await User.findOne({
        email: req.user.email.toLowerCase().trim(),
        isEmailVerified: true,
        'bankDetails.accountNumber': { $exists: true, $ne: '' }
      });
      if (bankSibling && bankSibling.bankDetails && bankSibling.bankDetails.accountNumber) {
        req.user.bankDetails = {
          accountHolderName: bankSibling.bankDetails.accountHolderName || '',
          accountNumber: bankSibling.bankDetails.accountNumber || '',
          ifscCode: bankSibling.bankDetails.ifscCode || '',
          bankName: bankSibling.bankDetails.bankName || '',
          upiId: bankSibling.bankDetails.upiId || ''
        };
        await req.user.save();
      }
    }
    // Calculate user's total shipments count
    let totalShipments = Number(req.user.totalShipments || 0);
    if (!totalShipments && Shipment) {
      try {
        totalShipments = await Shipment.countDocuments({ senderId: req.user._id });
        if (totalShipments > 0) {
          req.user.totalShipments = totalShipments;
          await req.user.save();
        }
      } catch {}
    }
    const userJson = req.user.toObject ? req.user.toObject() : { ...req.user };
    if (userJson.bankDetails) userJson.bankDetails = maskBankDetails(userJson.bankDetails);
    userJson.kycStatus = userJson.kycStatus || 'unverified';
    userJson.kycTier = userJson.kycTier || 'none';
    userJson.kycFullStatus = userJson.kycFullStatus || 'none';
    userJson.kycFullReviewReason = userJson.kycFullReviewReason || '';
    delete userJson.kycFullDocs;
    userJson.totalShipments = totalShipments;
    userJson.shipmentsCount = totalShipments;
    const isGoogleUser = userJson.authProvider === 'google' || (Boolean(userJson.googleId) && !userJson.phone);
    userJson.requiresPhoneVerification = isGoogleUser && (!userJson.phone || userJson.isPhoneVerified !== true);
    try {
      const pwdCheck = await User.findById(req.user._id).select('+passwordHash authProvider googleId passwordSetByUser').lean();
      userJson.hasPassword = hasUserSetPassword(pwdCheck);
    } catch {
      userJson.hasPassword = false;
    }
    try {
      const sysConfig = await SystemConfig.findOne({ configKey: 'GLOBAL_CONFIG' })
        .select('welcomeFirstOrderCashbackEnabled welcomeFirstOrderCashbackAmount welcomeFirstOrderMaxUsers welcomeFirstOrderClaimedCount')
        .lean();
      const maxUsers = sysConfig?.welcomeFirstOrderMaxUsers !== undefined ? Number(sysConfig.welcomeFirstOrderMaxUsers) : 100;
      const claimedCount = Number(sysConfig?.welcomeFirstOrderClaimedCount || 0);
      const amount = sysConfig?.welcomeFirstOrderCashbackAmount !== undefined ? Number(sysConfig.welcomeFirstOrderCashbackAmount) : 50;
      const enabled = sysConfig?.welcomeFirstOrderCashbackEnabled !== false;
      const remainingSlots = enabled ? Math.max(0, maxUsers - claimedCount) : 0;

      let eligible = enabled && remainingSlots > 0 && !req.user.welcomeShippingDiscountClaimed && totalShipments === 0;
      if (eligible) {
        const sensitiveIds = await User.findById(req.user._id).select('phone kycPanHash kycAadhaarHash').lean();
        const identityOr = [];
        const tenPhone = String(sensitiveIds?.phone || '').replace(/\D/g, '').slice(-10);
        if (tenPhone.length === 10) {
          identityOr.push({ phone: { $in: [tenPhone, `+91${tenPhone}`, `91${tenPhone}`] } });
        }
        if (sensitiveIds?.kycPanHash) identityOr.push({ kycPanHash: sensitiveIds.kycPanHash });
        if (sensitiveIds?.kycAadhaarHash) identityOr.push({ kycAadhaarHash: sensitiveIds.kycAadhaarHash });
        if (identityOr.length > 0) {
          const siblingClaimed = await User.findOne({
            _id: { $ne: req.user._id },
            welcomeShippingDiscountClaimed: true,
            $or: identityOr
          }).select('_id').lean();
          if (siblingClaimed) eligible = false;
        }
      }

      userJson.welcomeOffer = {
        enabled,
        amount,
        maxUsers,
        claimedCount,
        remainingSlots,
        eligible
      };
    } catch {
      userJson.welcomeOffer = { enabled: true, amount: 50, maxUsers: 100, claimedCount: 0, remainingSlots: 100, eligible: false };
    }
    res.json(userJson);
  } catch (error) {
    console.error('Get Profile Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Update user profile or payout bank details
 * @route   PUT /api/v1/profile
 * @access  Private
 */
const updateProfile = async (req, res) => {
  // SECURITY: Block mass-assignment of any kyc* fields via profile update
  const bodyKeys = Object.keys(req.body || {});
  if (bodyKeys.some((k) => k.toLowerCase().startsWith('kyc'))) {
    return res.status(403).json({
      error: 'KYC fields are read-only and cannot be modified via profile update.'
    });
  }

  const { fullName, avatarUrl, bankDetails, role, phone, email } = req.body;

  try {
    const user = await User.findById(req.user._id).select('+passwordHash');

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Update basic fields if provided (SECURITY: Admin privilege cannot be self-assigned)
    if (fullName) user.fullName = fullName.trim();
    if (avatarUrl !== undefined) user.avatarUrl = avatarUrl;
    // SECURITY: Role switches must go through POST /api/v1/auth/switch-role (dual-account isolation).
    if (req.body.platformType !== undefined) {
      user.platformType = req.body.platformType;
    }

    // DPDP Act, 2023 Section 14 Right to Nominate
    if (req.body.nominee && typeof req.body.nominee === 'object') {
      user.nominee = {
        name: String(req.body.nominee.name || '').trim().slice(0, 120),
        relationship: String(req.body.nominee.relationship || '').trim().slice(0, 60),
        email: String(req.body.nominee.email || '').trim().toLowerCase().slice(0, 120),
        phone: String(req.body.nominee.phone || '').trim().slice(0, 20),
        updatedAt: new Date()
      };
    }

    // SECURITY: Require current password confirmation before changing critical identifiers (email/phone) (#15)
    const isEmailChanging = Boolean(email && email.toLowerCase().trim() !== user.email?.toLowerCase().trim());
    // Only considered changing if user already had a phone number, NOT when setting phone for the first time
    const isPhoneChanging = Boolean(user.phone && phone && phone.trim().replace(/\s+/g, '') !== user.phone.trim().replace(/\s+/g, ''));

    if (isEmailChanging || isPhoneChanging) {
      const isOtpPlaceholder = user.email && (
        user.email.endsWith('@securekaro-otp.in') ||
        user.email.endsWith('@safecart-otp.in') ||
        user.email.includes('-otp.in')
      );
      const hasPassword = Boolean(user.passwordHash && !user.googleId && !isOtpPlaceholder);

      if (hasPassword) {
        const { currentPassword } = req.body;
        if (!currentPassword) {
          return res.status(401).json({
            error: 'Current account password is required to change your email or phone number for security.'
          });
        }
        const isMatch = await bcrypt.compare(currentPassword, user.passwordHash);
        if (!isMatch) {
          return res.status(401).json({
            error: 'Incorrect current password. Changing your email or phone number was denied.'
          });
        }
      }
    }

    if (phone) {
      const normalizedPhone = phone.trim();
      const last10 = normalizedPhone.replace(/\D/g, '').slice(-10);
      if (last10.length !== 10) {
        return res.status(400).json({ error: 'Please enter a valid 10-digit mobile number.' });
      }
      const phoneVariants = [
        normalizedPhone,
        last10,
        `+91${last10}`,
        `+91 ${last10}`
      ];

      const existingPhoneUsers = await User.find({
        phone: { $in: phoneVariants },
        _id: { $ne: user._id }
      });

      for (const existingPhone of existingPhoneUsers) {
        const isPlaceholder = existingPhone.email && (
          existingPhone.email.endsWith('@securekaro-otp.in') ||
          existingPhone.email.endsWith('@safecart-otp.in') ||
          existingPhone.email.includes('-otp.in')
        );

        if (isPlaceholder) {
          // SECURITY: Do not delete an existing Phone-OTP account before caller proves phone ownership via OTP.
          return res.status(400).json({ error: 'This phone number is already registered with another account.' });
        } else if (existingPhone.email && existingPhone.email.toLowerCase().trim() !== user.email?.toLowerCase().trim()) {
          return res.status(400).json({ error: 'This phone number is already registered with another account.' });
        }
      }

      // If phone number is changing, unverify it until OTP is completed
      if (user.phone !== normalizedPhone) {
        user.phone = normalizedPhone;
        user.isPhoneVerified = false;
      }
    }

    if (email) {
      const normalizedEmail = email.toLowerCase().trim();
      if (normalizedEmail !== (user.email || '').toLowerCase().trim()) {
        return res.status(403).json({
          error: 'Email address cannot be changed directly. Please verify your new email via Email OTP first.'
        });
      }
    }

    // Update address & pickup location details if provided
    if (req.body.address !== undefined) user.address = (req.body.address || '').trim();
    if (req.body.city !== undefined) user.city = (req.body.city || '').trim();
    if (req.body.state !== undefined) user.state = (req.body.state || '').trim();
    if (req.body.pincode !== undefined) user.pincode = (req.body.pincode || '').trim();

    if (req.body.pickupAddress !== undefined) {
      const pa = req.body.pickupAddress || {};
      user.pickupAddress = {
        street: pa.street !== undefined ? (pa.street || '').trim() : (user.pickupAddress?.street || user.address || ''),
        city: pa.city !== undefined ? (pa.city || '').trim() : (user.pickupAddress?.city || user.city || ''),
        state: pa.state !== undefined ? (pa.state || '').trim() : (user.pickupAddress?.state || user.state || ''),
        pincode: pa.pincode !== undefined ? (pa.pincode || '').trim() : (user.pickupAddress?.pincode || user.pincode || ''),
        landmark: pa.landmark !== undefined ? (pa.landmark || '').trim() : (user.pickupAddress?.landmark || '')
      };
      if (pa.street && !user.address) user.address = (pa.street || '').trim();
      if (pa.city && !user.city) user.city = (pa.city || '').trim();
      if (pa.state && !user.state) user.state = (pa.state || '').trim();
      if (pa.pincode && !user.pincode) user.pincode = (pa.pincode || '').trim();
    } else if (req.body.address || req.body.city || req.body.state || req.body.pincode) {
      user.pickupAddress = {
        street: user.address || '',
        city: user.city || '',
        state: user.state || '',
        pincode: user.pincode || '',
        landmark: user.pickupAddress?.landmark || ''
      };
    }

    // Update bank details if provided (strictly requires server-verified single-use bankUpdateToken)
    if (bankDetails && typeof bankDetails === 'object') {
      const prevHolder = (user.bankDetails?.accountHolderName || '').trim();
      const prevAcc = (user.bankDetails?.accountNumber || '').trim();
      const prevIfsc = (user.bankDetails?.ifscCode || '').toUpperCase().trim();
      const prevBank = (user.bankDetails?.bankName || '').trim();
      const prevUpi = (user.bankDetails?.upiId || '').toLowerCase().trim();

      const nextHolder = (bankDetails.accountHolderName !== undefined ? bankDetails.accountHolderName : prevHolder).trim();
      const rawNextAcc = (bankDetails.accountNumber !== undefined ? bankDetails.accountNumber : prevAcc).trim();
      // Preserve existing accountNumber if frontend sent a masked value like ••••1234
      const nextAcc = rawNextAcc.includes('•') || rawNextAcc.includes('*') ? prevAcc : rawNextAcc;
      const nextIfsc = (bankDetails.ifscCode !== undefined ? bankDetails.ifscCode : prevIfsc).toUpperCase().trim();
      const nextBank = (bankDetails.bankName !== undefined ? bankDetails.bankName : prevBank).trim();
      const nextUpi = (bankDetails.upiId !== undefined ? bankDetails.upiId : prevUpi).toLowerCase().trim();

      const bankActuallyChanged = (
        nextHolder !== prevHolder ||
        nextAcc !== prevAcc ||
        nextIfsc !== prevIfsc ||
        nextBank !== prevBank ||
        nextUpi !== prevUpi
      );

      if (bankActuallyChanged) {
        // Server-side name-match & format check before consuming OTP token
        if (nextAcc && !nextHolder) {
          return res.status(400).json({ error: 'Account Holder Name is required when saving a bank account.' });
        }
        if (nextIfsc && !/^[A-Z]{4}0[A-Z0-9]{6}$/.test(nextIfsc)) {
          return res.status(400).json({ error: 'Please enter a valid 11-character IFSC code (e.g., HDFC0001234).' });
        }
        if (nextUpi && !/^[a-zA-Z0-9.\-_]{2,256}@[a-zA-Z]{2,64}$/.test(nextUpi)) {
          return res.status(400).json({ error: 'Please enter a valid UPI ID (e.g., name@okhdfcbank).' });
        }
        if (nextHolder) {
          const { matchNames } = loadMod('services', 'kycVerificationService');
          const referenceNames = [
            user.fullName,
            user.kycData?.panName,
            user.kycData?.aadhaarName,
            user.kycFullDocs?.panName
          ].filter((n) => {
            const s = String(n || '').trim();
            return s.length >= 2 && !/^(Supplier|Receiver|User)\s+\d+$/i.test(s);
          });

          if (typeof matchNames === 'function' && referenceNames.length > 0) {
            const isNameMatched = referenceNames.some((refName) => matchNames(refName, nextHolder).matched);
            if (!isNameMatched) {
              return res.status(400).json({
                error: 'Bank Account Holder Name must match your registered Profile / KYC (PAN or Aadhaar) name.'
              });
            }
          }
        }

        const { bankUpdateToken } = req.body || {};
        if (!bankUpdateToken || typeof bankUpdateToken !== 'string') {
          return res.status(403).json({
            error: 'OTP verification is required on the server to update your payout bank or UPI details.'
          });
        }

        let decodedBank;
        try {
          decodedBank = jwt.verify(bankUpdateToken.trim(), JWT_SECRET, {
            algorithms: ['HS256'],
            issuer: 'securekaro-api',
            audience: 'securekaro-app'
          });
        } catch {
          return res.status(403).json({
            error: 'Expired or invalid bank verification token. Please verify via OTP again.'
          });
        }

        if (
          !decodedBank ||
          decodedBank.purpose !== 'bank_details_update' ||
          decodedBank.id !== user._id.toString() ||
          !decodedBank.jti
        ) {
          return res.status(403).json({ error: 'Invalid bank verification token.' });
        }

        const crypto = require('crypto');
        const hashedJti = crypto.createHash('sha256').update(String(decodedBank.jti)).digest('hex');
        const Otp = loadMod('models', 'Otp');
        const consumedToken = await Otp.findOneAndDelete({
          identifier: user._id.toString(),
          type: 'bank_update_token',
          otp: hashedJti
        });
        if (!consumedToken || (Date.now() - new Date(consumedToken.createdAt).getTime() > 10 * 60 * 1000)) {
          return res.status(403).json({
            error: 'Bank verification token has expired or already been used. Please verify via OTP again.'
          });
        }

        user.bankDetails = {
          accountHolderName: nextHolder,
          accountNumber: nextAcc,
          ifscCode: nextIfsc,
          bankName: nextBank,
          upiId: nextUpi
        };

        // Mark timestamp for 2-hour security cooling-off period
        user.payoutDetailsUpdatedAt = new Date();

        try {
          const { logSecurityEvent } = require('../utils/securityMonitor');
          logSecurityEvent({
            event: 'BANK_DETAILS_UPDATED',
            severity: 'high',
            userId: user._id,
            req,
            details: {
              accountChanged: nextAcc !== prevAcc,
              upiChanged: nextUpi !== prevUpi
            }
          });
        } catch (_) {}

        try {
          const { createNotification } = loadMod('services', 'notification');
          if (createNotification) {
            await createNotification(
              user._id,
              'security',
              'Payout Bank / UPI Details Updated',
              'Your payout destination was updated. For your security, withdrawals are locked for a 2-hour cooling-off period.',
              'security'
            );
          }
        } catch (_) {}

        if (user.email && !isPlaceholderOtpEmail(user.email)) {
          try {
            const emailService = loadMod('services', 'emailService');
            if (emailService && emailService.sendBankDetailsChangedAlert) {
              await emailService.sendBankDetailsChangedAlert(user.email, user.fullName || 'User');
            }
          } catch (_) {}
        }

        // Sync updated bank details across verified sibling accounts only
        try {
          const syncConditions = [];
          if (user.isEmailVerified && user.email) {
            syncConditions.push({ email: user.email.toLowerCase().trim(), isEmailVerified: true });
          }
          if (user.isPhoneVerified && user.phone) {
            syncConditions.push({ phone: user.phone.trim(), isPhoneVerified: true });
          }
          if (syncConditions.length > 0) {
            await User.updateMany(
              { $or: syncConditions },
              {
                $set: {
                  bankDetails: user.bankDetails,
                  payoutDetailsUpdatedAt: user.payoutDetailsUpdatedAt
                }
              }
            );
          }
        } catch (syncErr) {
          console.warn('[PROFILE] Bank details sync warning:', syncErr.message);
        }
      }
    }

    const isOtpPlaceholderEmail = user.email && (
      user.email.endsWith('@securekaro-otp.in') ||
      user.email.endsWith('@safecart-otp.in') ||
      user.email.includes('-otp.in')
    );

    if ((isEmailChanging && !isOtpPlaceholderEmail) || isPhoneChanging) {
      // Invalidate existing session tokens so stolen tokens cannot persist after identity change (#11 & #16)
      user.tokenVersion = (user.tokenVersion || 0) + 1;
      const { logSecurityEvent } = require('../utils/securityMonitor');
      logSecurityEvent({
        event: 'SENSITIVE_ACCOUNT_CHANGE',
        severity: 'medium',
        userId: user._id,
        req,
        details: { emailChanged: Boolean(isEmailChanging && !isOtpPlaceholderEmail), phoneChanged: Boolean(isPhoneChanging) }
      });
    }

    const updatedUser = await user.save();

    // Exclude password hash from response and mask bank account number
    const userResponse = updatedUser.toObject ? updatedUser.toObject() : { ...updatedUser };
    delete userResponse.passwordHash;
    if (userResponse.bankDetails) userResponse.bankDetails = maskBankDetails(userResponse.bankDetails);

    // Issue refreshed accessToken with updated tokenVersion so current valid session is not interrupted
    const freshToken = generateAccessToken(updatedUser);
    setAuthCookie(res, freshToken);
    userResponse.accessToken = freshToken;

    res.json(userResponse);
  } catch (error) {
    console.error('Update Profile Error:', error);
    res.status(500).json({ error: process.env.NODE_ENV === 'production' ? 'Failed to update profile.' : (error.message || 'Internal Server Error') });
  }
};

/**
 * @desc    Upgrade to Pro plan, applying referral credits as discount
 * @route   POST /api/v1/profile/upgrade-pro
 * @access  Private
 */
const upgradeProPlan = async (req, res) => {
  try {
    const user = await User.findById(req.user._id);
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (user.isPro) {
      return res.status(400).json({ error: 'You are already on the Pro plan.' });
    }

    const PRO_PRICE = 199; // ₹199/month
    const availableCredits = Number(user.referralCredits) || 0;
    // Apply referral credits as discount (max = PRO_PRICE, cannot go negative)
    const creditsToApply = Math.min(availableCredits, PRO_PRICE);
    const finalPrice = PRO_PRICE - creditsToApply;

    // Atomic upgrade: prevents concurrent double-charge or double-spending referralCredits
    const now = new Date();
    const upgradedUser = await User.findOneAndUpdate(
      {
        _id: req.user._id,
        isPro: { $ne: true },
        walletBalance: { $gte: finalPrice },
        referralCredits: { $gte: creditsToApply }
      },
      {
        $inc: {
          walletBalance: -finalPrice,
          referralCredits: -creditsToApply,
          referralCreditUsed: creditsToApply
        },
        $set: {
          isPro: true,
          proPlan: 'Pro',
          proUpgradedAt: now
        }
      },
      { new: true }
    );

    if (!upgradedUser) {
      return res.status(402).json({
        error: `Unable to complete Pro upgrade (already upgraded or insufficient balance: ₹${finalPrice.toFixed(2)}).`,
        requiredAmount: finalPrice
      });
    }

    if (finalPrice > 0) {
      try {
        const { recordTransaction } = loadMod('services', 'walletService');
        const after = Number(upgradedUser.walletBalance);
        await recordTransaction({
          userId: upgradedUser._id,
          type: 'debit',
          amount: finalPrice,
          source: 'freight_deduction',
          description: `Pro Plan upgrade fee (after ₹${creditsToApply} referral credit)`,
          idempotencyKey: `PRO_UPGRADE_${upgradedUser._id}_${Date.now()}`,
          balanceBefore: after + finalPrice,
          balanceAfter: after
        });
      } catch (_) {}
    }

    if (upgradedUser.email && upgradedUser.isEmailVerified === true) {
      await User.updateMany(
        { email: upgradedUser.email.toLowerCase().trim(), isEmailVerified: true },
        { $set: { isPro: true, proPlan: 'Pro', proUpgradedAt: now } }
      );
    }

    const userResponse = upgradedUser.toObject();
    delete userResponse.passwordHash;
    if (userResponse.bankDetails) userResponse.bankDetails = maskBankDetails(userResponse.bankDetails);

    console.log(`[PRO UPGRADE] ${user.fullName} upgraded to Pro. Credits used: ₹${creditsToApply}, Final price: ₹${finalPrice}`);

    res.json({
      success: true,
      message: `Pro plan activated! ${creditsToApply > 0 ? `₹${creditsToApply} referral credit applied.` : ''} ${finalPrice > 0 ? `₹${finalPrice} to be paid.` : 'Fully covered by referral credits!'}`,
      finalPrice,
      creditsApplied: creditsToApply,
      remainingCredits: user.referralCredits,
      user: userResponse
    });
  } catch (error) {
    console.error('Pro Upgrade Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Get referral stats for current user
 * @route   GET /api/v1/profile/referral-stats
 * @access  Private
 */
const getReferralStats = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select(
      'referralCode referralCredits totalReferralEarned referralCreditUsed walletBalance fullName'
    );
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (!user.referralCode) {
      user.referralCode = `SK-${user._id.toString().slice(-6).toUpperCase()}`;
      await user.save();
    }

    // Auto-credit any existing legacy referral credits directly to user's walletBalance atomically
    if (Number(user.referralCredits) > 0) {
      const creditsToTransfer = Number(user.referralCredits);
      const userBefore = await User.findOneAndUpdate(
        { _id: user._id, referralCredits: creditsToTransfer },
        { $inc: { walletBalance: creditsToTransfer }, $set: { referralCredits: 0 } },
        { new: false }
      );
      if (userBefore) {
        const balBefore = Number(userBefore.walletBalance) || 0;
        const balAfter = parseFloat((balBefore + creditsToTransfer).toFixed(2));
        user.walletBalance = balAfter;
        user.referralCredits = 0;

        try {
          await WalletTransaction.create({
            userId: user._id,
            sellerId: user._id,
            type: 'credit',
            source: 'referral_reward',
            amount: creditsToTransfer,
            balanceBefore: balBefore,
            balanceAfter: balAfter,
            description: 'Referral Reward credited to Wallet (withdrawable or shipping use)',
            idempotencyKey: `REF_MIGRATE_${user._id}_${Date.now()}`,
            referenceId: `REF_${Date.now()}`
          });
        } catch (txErr) {
          console.warn('[REFERRAL] Migration tx error:', txErr.message);
        }
      }
    }

    // Count how many sellers this user has referred
    const referralCount = await User.countDocuments({ referredBy: user._id });

    // Count how many referred sellers have completed their first shipment
    // (i.e. referral credits were actually earned)
    const earnedReferrals = Math.floor((Number(user.totalReferralEarned) || 0) / 30);

    const frontendUrls = (process.env.FRONTEND_URL || '').split(',').map(s => s.trim()).filter(Boolean);
    const prodUrl = frontendUrls.find(u => u.includes('securekaro.in') || (!u.includes('localhost') && !u.includes('127.0.0.1') && u.startsWith('http')));
    const devUrl = frontendUrls.find(u => u.includes('5173') || u.includes('3000') || u.includes('3001'));
    const baseUrl = (process.env.NODE_ENV === 'production' || prodUrl)
      ? (prodUrl || 'https://securekaro.in')
      : (devUrl || 'https://securekaro.in');

    res.json({
      referralCode: user.referralCode,
      referralLink: `${baseUrl}/signup?ref=${user.referralCode}`,
      referralCredits: user.referralCredits || 0,
      walletBalance: user.walletBalance || 0,
      totalReferralEarned: user.totalReferralEarned || 0,
      referralCreditUsed: user.referralCreditUsed || 0,
      totalReferred: referralCount,
      earnedReferrals,
      pendingReferrals: Math.max(0, referralCount - earnedReferrals),
      rewardPerReferral: 30
    });
  } catch (error) {
    console.error('Referral Stats Error:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Send phone verification OTP to logged-in user
 * @route   POST /api/v1/profile/send-phone-otp
 * @access  Private
 */
const sendPhoneVerificationOtp = async (req, res) => {
  const isOldPhoneStep = Boolean(req.body?.isOldPhoneStep);
  // If verifying old/current phone, always use authenticated user's current registered phone
  const targetPhone = isOldPhoneStep
    ? (req.user?.phone || '').toString().trim()
    : (req.body?.phone || req.user?.phone || '').toString().trim();

  if (!targetPhone) {
    return res.status(400).json({ 
      error: isOldPhoneStep ? 'No existing registered phone found on your account.' : 'Please enter a valid mobile number.' 
    });
  }

  const normalizedPhone = targetPhone.replace(/\s+/g, '');
  const { validateIndianMobile, checkAndRecordSmsQuota } = loadMod('utils', 'smsPumpingGuard');
  const phoneCheck = validateIndianMobile(normalizedPhone);
  if (!phoneCheck.valid) {
    return res.status(400).json({ error: phoneCheck.error });
  }
  const digits = phoneCheck.clean10;

  try {
    // If this is the NEW phone step, make sure it is not taken by another user with the same role
    if (!isOldPhoneStep) {
      const last10 = digits.slice(-10);
      const phoneVariants = [
        normalizedPhone,
        last10,
        `+91${last10}`,
        `+91 ${last10}`
      ];

      const existingUsers = await User.find({
        phone: { $in: phoneVariants },
        role: req.user.role,
        _id: { $ne: req.user._id }
      });

      for (const existing of existingUsers) {
        const isPlaceholder = existing.email && (
          existing.email.endsWith('@securekaro-otp.in') ||
          existing.email.endsWith('@safecart-otp.in') ||
          existing.email.includes('-otp.in')
        );
        if (isPlaceholder) {
          await User.deleteOne({ _id: existing._id });
        } else if (existing.email && existing.email.toLowerCase().trim() !== req.user.email?.toLowerCase().trim()) {
          return res.status(400).json({ error: 'This mobile number is already registered and verified with another account.' });
        }
      }
    }

    // Anti-SMS-Pumping: enforce 60s cooldown & hourly/daily per-phone caps
    const smsQuota = checkAndRecordSmsQuota(digits);
    if (!smsQuota.allowed) {
      res.setHeader('Retry-After', String(smsQuota.retryAfterSec));
      return res.status(smsQuota.status).json({
        error: smsQuota.error,
        retryAfterSec: smsQuota.retryAfterSec
      });
    }

    const Otp = loadMod('models', 'Otp');
    const bcrypt = require('bcryptjs');
    // Generate 6-digit cryptographically secure OTP
    const crypto = require('crypto');
    const otpCode = crypto.randomInt(100000, 1000000).toString();

    // Normalize to last 10 digits for consistent storage
    const otpIdentifier = digits;

    // Clear older OTPs for this phone (all phone format variants)
    await Otp.deleteMany({
      type: 'phone',
      identifier: { $in: [normalizedPhone, otpIdentifier, `+91${otpIdentifier}`] }
    });

    // Store OTP hashed (consistent with authController)
    const hashedOtp = await bcrypt.hash(otpCode, 8);
    await Otp.create({
      identifier: otpIdentifier,
      otp: hashedOtp,
      type: 'phone',
      role: req.user?.role || 'Supplier'
    });

    // Step 1 (Current phone authorization) -> DLT Template 232354 (PHONE_UPDATE)
    // Step 2 (Verify new phone number)    -> DLT Template 232310 (PHONE_UPDATE_STEP2 / SIGNUP_AUTH)
    const smsPurpose = isOldPhoneStep ? 'PHONE_UPDATE' : 'PHONE_UPDATE_STEP2';
    const smsService = loadMod('services', 'smsService');
    try {
      if (smsService && smsService.sendSmsOtp) {
        await smsService.sendSmsOtp(phoneCheck.e164, otpCode, smsPurpose, { quotaChecked: true });
      }
    } catch (smsErr) {
      console.warn('[SMS Dispatch Warning]:', smsErr.message);
    }

    return res.json({
      message: `Verification OTP sent to ${normalizedPhone}. Valid for 3 minutes.`,
      isOldPhoneStep
    });
  } catch (error) {
    console.error('Send Phone OTP Error:', error);
    return res.status(500).json({ error: 'Failed to send verification OTP. Please try again.' });
  }
};

/**
 * @desc    Verify phone OTP (supports Step 1 old phone authorization and Step 2 new phone commit)
 * @route   POST /api/v1/profile/verify-phone-otp
 * @access  Private
 */
const verifyPhoneOtp = async (req, res) => {
  const { phone, otp, isOldPhoneStep } = req.body;
  const isOld = Boolean(isOldPhoneStep);
  const targetPhone = isOld
    ? (req.user?.phone || phone || '').toString().trim()
    : (phone || req.user?.phone || '').toString().trim();

  if (!targetPhone || !otp) {
    return res.status(400).json({ error: 'Both mobile number and 6-digit OTP code are required.' });
  }

  const normalizedPhone = targetPhone.replace(/\s+/g, '');

  try {
    const Otp = loadMod('models', 'Otp');
    const bcrypt = require('bcryptjs');
    // Normalize to last 10 digits (consistent with how it was stored)
    const otpIdentifier = normalizedPhone.replace(/\D/g, '').slice(-10);

    const validOtp = await Otp.findOne({
      identifier: { $in: [otpIdentifier, normalizedPhone, `+91${otpIdentifier}`] },
      type: 'phone'
    }).sort({ createdAt: -1 });

    if (!validOtp || (Date.now() - new Date(validOtp.createdAt).getTime() > 3 * 60 * 1000)) {
      if (validOtp) await Otp.deleteOne({ _id: validOtp._id });
      return res.status(400).json({ error: 'Invalid or expired OTP. Please check the code or request a new one.' });
    }

    // Check attempt limit
    if ((validOtp.attempts || 0) >= 5) {
      await Otp.deleteOne({ _id: validOtp._id });
      return res.status(429).json({ error: 'Too many failed attempts. Please request a new OTP.' });
    }

    const inputOtp = String(otp).trim();
    let isMatch = false;
    try {
      isMatch = await bcrypt.compare(inputOtp, validOtp.otp);
    } catch (_) {
      isMatch = false;
    }

    if (!isMatch) {
      await Otp.findOneAndUpdate({ _id: validOtp._id, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } });
      return res.status(400).json({ error: 'Invalid or expired OTP. Please check the code or request a new one.' });
    }

    // Atomically consume OTP so concurrent requests cannot reuse it
    const consumedPhoneOtp = await Otp.findOneAndDelete({ _id: validOtp._id });
    if (!consumedPhoneOtp) {
      return res.status(400).json({ error: 'Invalid or expired OTP. Please check the code or request a new one.' });
    }

    // STEP 1: If verifying old phone, return short-lived signed proof token without changing user profile phone
    if (isOld) {
      const oldPhoneToken = jwt.sign(
        { id: req.user._id.toString(), purpose: 'old_phone_verified' },
        JWT_SECRET,
        { expiresIn: '10m', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
      );
      return res.json({
        message: 'Current mobile number verified! Please proceed to enter and verify your new mobile number.',
        oldPhoneVerified: true,
        oldPhoneToken
      });
    }

    // STEP 2: If user already had a verified phone, require valid Step-1 oldPhoneToken
    const currentUserDoc = await User.findById(req.user._id).select('phone isPhoneVerified');
    if (currentUserDoc?.phone && currentUserDoc.isPhoneVerified) {
      const { oldPhoneToken } = req.body;
      if (oldPhoneToken) {
        try {
          const decodedStep1 = jwt.verify(String(oldPhoneToken), JWT_SECRET, {
            algorithms: ['HS256'],
            issuer: 'securekaro-api',
            audience: 'securekaro-app'
          });
          if (decodedStep1.id !== req.user._id.toString() || decodedStep1.purpose !== 'old_phone_verified') {
            return res.status(403).json({ error: 'Invalid old phone verification token.' });
          }
        } catch (_) {
          return res.status(403).json({ error: 'Expired or invalid old phone verification token. Please verify your current number again.' });
        }
      } else {
        return res.status(403).json({ error: 'Current mobile number verification (Step 1) is required before changing your phone number.' });
      }
    }

    // STEP 2: Verifying new phone number and committing to profile
    const last10 = normalizedPhone.replace(/\D/g, '').slice(-10);
    const phoneVariants = [
      normalizedPhone,
      last10,
      `+91${last10}`,
      `+91 ${last10}`
    ];
    const existingPhoneUsers = await User.find({
      phone: { $in: phoneVariants },
      role: req.user.role,
      _id: { $ne: req.user._id }
    });
    for (const p of existingPhoneUsers) {
      if (p.email && (p.email.endsWith('@securekaro-otp.in') || p.email.endsWith('@safecart-otp.in') || p.email.includes('-otp.in'))) {
        await User.deleteOne({ _id: p._id });
      } else if (p.email && p.email.toLowerCase().trim() !== req.user.email?.toLowerCase().trim()) {
        return res.status(400).json({ error: 'This mobile number is already registered and verified with another account.' });
      }
    }

    // Update user profile
    const user = await User.findById(req.user._id);
    user.phone = normalizedPhone;
    user.isPhoneVerified = true;
    await user.save();

    // Sync sibling account only when email is verified on both sides
    if (user.email && user.isEmailVerified === true) {
      await User.updateMany(
        { email: user.email.toLowerCase().trim(), isEmailVerified: true, _id: { $ne: user._id } },
        { $set: { phone: normalizedPhone, isPhoneVerified: true } }
      );
    }

    const accessToken = generateAccessToken(user);
    setAuthCookie(res, accessToken);

    const userResponse = user.toObject ? user.toObject() : { ...user };
    delete userResponse.passwordHash;
    if (userResponse.bankDetails) userResponse.bankDetails = maskBankDetails(userResponse.bankDetails);
    userResponse.requiresPhoneVerification = false;

    return res.json({
      message: 'Mobile number updated and verified successfully!',
      isPhoneVerified: true,
      phone: user.phone,
      accessToken,
      user: userResponse
    });
  } catch (error) {
    console.error('Verify Phone OTP Error:', error);
    return res.status(500).json({ error: 'Verification failed. Please try again.' });
  }
};

const hasUserSetPassword = (user) => {
  if (!user || !user.passwordHash) return false;
  if (user.passwordSetByUser === true) return true;
  if (user.authProvider === 'google' || user.authProvider === 'phone_otp' || Boolean(user.googleId)) return false;
  return true;
};

const isPlaceholderOtpEmail = (value) => {
  if (!value) return false;
  const lower = String(value).toLowerCase().trim();
  return (
    lower.endsWith('@securekaro-otp.in') ||
    lower.endsWith('@safecart-otp.in') ||
    lower.includes('-otp.in')
  );
};

/**
 * @desc    Send OTP to current or new email address for verified email change
 * @route   POST /api/v1/profile/send-email-otp
 * @access  Private
 */
const sendEmailVerificationOtp = async (req, res) => {
  const isOldEmailStep = Boolean(req.body.isOldEmailStep);
  const rawTarget = isOldEmailStep ? req.user?.email : req.body.email;
  const normalizedEmail = (rawTarget || '').toString().toLowerCase().trim();

  if (!normalizedEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail)) {
    return res.status(400).json({
      error: isOldEmailStep
        ? 'No existing registered email found on your account.'
        : 'Please enter a valid email address.'
    });
  }

  if (isOldEmailStep && isPlaceholderOtpEmail(normalizedEmail)) {
    return res.status(400).json({
      error: 'Your account currently uses a temporary OTP email. Please enter and verify your new email directly.'
    });
  }

  try {
    if (!isOldEmailStep) {
      if (isPlaceholderOtpEmail(normalizedEmail)) {
        return res.status(400).json({ error: 'Please enter a valid personal or business email address.' });
      }
      if (normalizedEmail === (req.user?.email || '').toLowerCase().trim() && req.user?.isEmailVerified) {
        return res.status(400).json({ error: 'This email address is already verified on your account.' });
      }
      const existingEmail = await User.findOne({ email: normalizedEmail, _id: { $ne: req.user._id } });
      if (existingEmail) {
        return res.status(400).json({ error: 'This email is already registered with another account.' });
      }

      try {
        const emailVerifierService = loadMod('services', 'emailVerifierService');
        if (emailVerifierService && emailVerifierService.verifyEmailAddress) {
          const validation = await emailVerifierService.verifyEmailAddress(normalizedEmail);
          if (validation && validation.valid === false) {
            return res.status(400).json({ error: validation.reason || 'Please enter a valid, deliverable email address.' });
          }
        }
      } catch (verifyErr) {
        console.warn('[PROFILE EMAIL OTP] Deliverability check warning:', verifyErr.message);
      }
    }

    const Otp = loadMod('models', 'Otp');
    const latestOtp = await Otp.findOne({ identifier: normalizedEmail, type: 'email' }).sort({ createdAt: -1 });
    if (latestOtp) {
      const elapsedSec = Math.floor((Date.now() - new Date(latestOtp.createdAt).getTime()) / 1000);
      if (elapsedSec < 60) {
        const retryAfterSec = 60 - elapsedSec;
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          error: `Please wait ${retryAfterSec} seconds before requesting another email OTP.`,
          retryAfterSec
        });
      }
    }

    const bcrypt = require('bcryptjs');
    const crypto = require('crypto');
    const otpCode = crypto.randomInt(100000, 1000000).toString();

    await Otp.deleteMany({ type: 'email', identifier: normalizedEmail });
    const hashedOtp = await bcrypt.hash(otpCode, 8);
    await Otp.create({
      identifier: normalizedEmail,
      otp: hashedOtp,
      type: 'email',
      role: req.user?.role || 'Supplier'
    });

    const emailService = loadMod('services', 'emailService');
    if (emailService && emailService.sendOtpEmail) {
      await emailService.sendOtpEmail(normalizedEmail, otpCode, req.user?.role || 'User');
    }

    return res.json({
      message: `Verification OTP sent to ${normalizedEmail}. Valid for 5 minutes.`,
      isOldEmailStep
    });
  } catch (error) {
    console.error('Send Email OTP Error:', error);
    return res.status(500).json({ error: 'Failed to send email verification OTP. Please try again.' });
  }
};

/**
 * @desc    Verify email OTP (supports Step 1 old email authorization and Step 2 new email commit)
 * @route   POST /api/v1/profile/verify-email-otp
 * @access  Private
 */
const verifyEmailOtp = async (req, res) => {
  const { email, otp, isOldEmailStep } = req.body;
  const isOld = Boolean(isOldEmailStep);
  const targetEmail = isOld
    ? (req.user?.email || email || '').toString().toLowerCase().trim()
    : (email || req.user?.email || '').toString().toLowerCase().trim();

  if (!targetEmail || !otp) {
    return res.status(400).json({ error: 'Both email address and 6-digit OTP code are required.' });
  }

  try {
    const Otp = loadMod('models', 'Otp');
    const bcrypt = require('bcryptjs');

    const validOtp = await Otp.findOne({
      identifier: targetEmail,
      type: 'email'
    }).sort({ createdAt: -1 });

    if (!validOtp || (Date.now() - new Date(validOtp.createdAt).getTime() > 5 * 60 * 1000)) {
      if (validOtp) await Otp.deleteOne({ _id: validOtp._id });
      return res.status(400).json({ error: 'Invalid or expired OTP. Please check the code or request a new one.' });
    }

    if ((validOtp.attempts || 0) >= 5) {
      await Otp.deleteOne({ _id: validOtp._id });
      return res.status(429).json({ error: 'Too many failed attempts. Please request a new OTP.' });
    }

    const inputOtp = String(otp).trim();
    let isMatch = false;
    try {
      isMatch = await bcrypt.compare(inputOtp, validOtp.otp);
    } catch (_) {
      isMatch = false;
    }

    if (!isMatch) {
      await Otp.findOneAndUpdate({ _id: validOtp._id, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } });
      return res.status(400).json({ error: 'Invalid or expired OTP. Please check the code or request a new one.' });
    }

    // Atomically consume OTP so concurrent requests cannot reuse it
    const consumedOtp = await Otp.findOneAndDelete({ _id: validOtp._id });
    if (!consumedOtp) {
      return res.status(400).json({ error: 'Invalid or expired OTP. Please check the code or request a new one.' });
    }

    // STEP 1: Verifying existing verified email -> return short-lived signed proof token
    if (isOld) {
      const oldEmailToken = jwt.sign(
        { id: req.user._id.toString(), purpose: 'old_email_verified' },
        JWT_SECRET,
        { expiresIn: '10m' }
      );
      return res.json({
        message: 'Current email verified! Please proceed to enter and verify your new email address.',
        oldEmailVerified: true,
        oldEmailToken
      });
    }

    // STEP 2: If user already has a verified non-placeholder email, require valid Step-1 oldEmailToken
    const currentUserDoc = await User.findById(req.user._id).select('email isEmailVerified');
    if (currentUserDoc?.email && currentUserDoc.isEmailVerified && !isPlaceholderOtpEmail(currentUserDoc.email)) {
      const { oldEmailToken } = req.body;
      if (!oldEmailToken) {
        return res.status(403).json({
          error: 'Current email verification (Step 1) is required before changing your email address.'
        });
      }
      try {
        const decodedStep1 = jwt.verify(String(oldEmailToken), JWT_SECRET);
        if (decodedStep1.id !== req.user._id.toString() || decodedStep1.purpose !== 'old_email_verified') {
          return res.status(403).json({ error: 'Invalid current email verification token.' });
        }
      } catch (_) {
        return res.status(403).json({
          error: 'Expired or invalid current email verification token. Please verify your current email again.'
        });
      }
    }

    const existingEmail = await User.findOne({ email: targetEmail, _id: { $ne: req.user._id } });
    if (existingEmail) {
      return res.status(400).json({ error: 'This email is already registered with another account.' });
    }

    const user = await User.findById(req.user._id);
    const emailChanged = user.email?.toLowerCase().trim() !== targetEmail;
    user.email = targetEmail;
    user.isEmailVerified = true;

    if (emailChanged && !isPlaceholderOtpEmail(currentUserDoc?.email)) {
      user.tokenVersion = (user.tokenVersion || 0) + 1;
      try {
        const { logSecurityEvent } = require('../utils/securityMonitor');
        logSecurityEvent({
          event: 'SENSITIVE_ACCOUNT_CHANGE',
          severity: 'medium',
          userId: user._id,
          req,
          details: { emailChanged: true, verifiedViaOtp: true }
        });
      } catch (_) {}
    }

    await user.save();

    const accessToken = generateAccessToken(user);
    setAuthCookie(res, accessToken);

    const userResponse = user.toObject ? user.toObject() : { ...user };
    delete userResponse.passwordHash;
    if (userResponse.bankDetails) userResponse.bankDetails = maskBankDetails(userResponse.bankDetails);

    return res.json({
      message: 'Email address updated and verified successfully!',
      isEmailVerified: true,
      email: user.email,
      accessToken,
      user: userResponse
    });
  } catch (error) {
    console.error('Verify Email OTP Error:', error);
    return res.status(500).json({ error: 'Email verification failed. Please try again.' });
  }
};

/**
 * @desc    Direct password change disabled — requires server-signed email confirmation link
 * @route   PUT /api/v1/profile/change-password
 * @access  Private
 */
const changePassword = async (req, res) => {
  return res.status(403).json({
    error: 'Direct password change is disabled for security. Please request a confirmation link sent to your registered email.'
  });
};

const maskEmailForDisplay = (email) => {
  const str = String(email || '').trim();
  const [local, domain] = str.split('@');
  if (!local || !domain) return '***';
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}***@${domain}`;
};

/**
 * @desc    Request a server-signed, single-use email confirmation link to change/set password
 * @route   POST /api/v1/profile/request-password-change
 * @access  Private
 */
const requestPasswordChangeLink = async (req, res) => {
  try {
    const { currentPassword } = req.body || {};
    const user = await User.findById(req.user._id).select('+passwordHash +passwordChangeTokenHash +passwordChangeTokenExpiresAt +passwordChangeRequestedAt email isEmailVerified fullName role tokenVersion authProvider googleId passwordSetByUser');
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    if (String(user.email || '').toLowerCase().trim() === 'demo@securekaro.in') {
      return res.status(403).json({
        error: 'Demo account password cannot be modified.'
      });
    }

    if (!user.email || isPlaceholderOtpEmail(user.email) || user.isEmailVerified !== true) {
      return res.status(400).json({
        error: 'Please add and verify a real email address on your profile first before changing your password.'
      });
    }

    if (hasUserSetPassword(user)) {
      if (!currentPassword || typeof currentPassword !== 'string') {
        return res.status(401).json({ error: 'Please enter your current password first.' });
      }
      const isMatch = await bcrypt.compare(currentPassword, user.passwordHash);
      if (!isMatch) {
        return res.status(401).json({ error: 'Current password is incorrect.' });
      }
    }

    if (user.passwordChangeRequestedAt) {
      const elapsedSec = Math.floor((Date.now() - new Date(user.passwordChangeRequestedAt).getTime()) / 1000);
      if (elapsedSec < 60) {
        const retryAfterSec = 60 - elapsedSec;
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          error: `Please wait ${retryAfterSec} seconds before requesting another confirmation link.`,
          retryAfterSec
        });
      }
    }

    const crypto = require('crypto');
    const userKey = user._id.toString();
    const rawJti = crypto.randomBytes(32).toString('hex');
    const hashedJti = crypto.createHash('sha256').update(rawJti).digest('hex');

    user.passwordChangeTokenHash = hashedJti;
    user.passwordChangeTokenExpiresAt = new Date(Date.now() + 15 * 60 * 1000);
    user.passwordChangeRequestedAt = new Date();
    await user.save();

    const signedToken = jwt.sign(
      {
        id: userKey,
        jti: rawJti,
        tv: Number(user.tokenVersion || 0),
        purpose: 'password_change_link'
      },
      JWT_SECRET,
      { expiresIn: '15m', algorithm: 'HS256' }
    );

    const configuredOrigins = (process.env.FRONTEND_URL || '')
      .split(',')
      .map(s => s.trim().replace(/\/+$/, ''))
      .filter(Boolean);
    const requestOrigin = typeof req.headers.origin === 'string'
      ? req.headers.origin.trim().replace(/\/+$/, '')
      : '';
    const isAllowedRequestOrigin = requestOrigin && (
      configuredOrigins.includes(requestOrigin) ||
      /^https:\/\/([a-z0-9-]+\.)?securekaro\.in$/i.test(requestOrigin)
    );
    const frontendBase = isAllowedRequestOrigin
      ? requestOrigin
      : (configuredOrigins.find(u => /securekaro\.in/i.test(u)) ||
         configuredOrigins.find(u => u.startsWith('https://')) ||
         configuredOrigins[0] ||
         'https://securekaro.in');
    const confirmUrl = `${frontendBase}/?action=confirm-password-change&token=${encodeURIComponent(signedToken)}`;

    const emailService = loadMod('services', 'emailService');
    if (emailService && emailService.sendPasswordChangeConfirmationLink) {
      const sendRes = await emailService.sendPasswordChangeConfirmationLink(
        user.email,
        user.fullName || 'User',
        confirmUrl
      );
      if (sendRes && sendRes.success === false) {
        user.passwordChangeTokenHash = null;
        user.passwordChangeTokenExpiresAt = null;
        await user.save();
        return res.status(502).json({ error: 'Unable to send confirmation email right now. Please try again.' });
      }
    }

    return res.json({
      success: true,
      message: `Confirmation link sent to ${maskEmailForDisplay(user.email)}. Click the link in your email within 15 minutes to set your new password.`
    });
  } catch (error) {
    console.error('Request Password Change Link Error:', error);
    return res.status(500).json({ error: 'Failed to send password confirmation link. Please try again.' });
  }
};

/**
 * @desc    Read-only validation of server-signed password change token (safe against email scanners)
 * @route   POST /api/v1/profile/verify-password-change-token
 * @access  Public (Token-authenticated)
 */
const verifyPasswordChangeToken = async (req, res) => {
  try {
    const { token } = req.body || {};
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ valid: false, error: 'Missing password change confirmation token.' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token.trim(), JWT_SECRET, { algorithms: ['HS256'] });
    } catch {
      return res.status(400).json({ valid: false, error: 'This confirmation link is invalid or has expired.' });
    }

    if (!decoded || decoded.purpose !== 'password_change_link' || !decoded.id || !decoded.jti) {
      return res.status(400).json({ valid: false, error: 'Invalid confirmation link.' });
    }

    const crypto = require('crypto');
    const hashedJti = crypto.createHash('sha256').update(String(decoded.jti)).digest('hex');
    const user = await User.findById(decoded.id).select('email tokenVersion +passwordChangeTokenHash +passwordChangeTokenExpiresAt');

    const storedBuf = user?.passwordChangeTokenHash ? Buffer.from(user.passwordChangeTokenHash, 'hex') : null;
    const incomingBuf = Buffer.from(hashedJti, 'hex');
    const hashMatches = Boolean(storedBuf && storedBuf.length === incomingBuf.length && crypto.timingSafeEqual(storedBuf, incomingBuf));

    if (
      !user ||
      !hashMatches ||
      !user.passwordChangeTokenExpiresAt ||
      new Date(user.passwordChangeTokenExpiresAt).getTime() <= Date.now()
    ) {
      return res.status(400).json({ valid: false, error: 'This confirmation link has expired or already been used.' });
    }

    if (Number(user.tokenVersion || 0) !== Number(decoded.tv || 0)) {
      return res.status(400).json({ valid: false, error: 'This confirmation link is no longer valid. Please request a new one.' });
    }

    return res.json({
      valid: true,
      maskedEmail: maskEmailForDisplay(user.email)
    });
  } catch (error) {
    console.error('Verify Password Change Token Error:', error);
    return res.status(500).json({ valid: false, error: 'Unable to validate confirmation link.' });
  }
};

/**
 * @desc    Confirm password change via single-use server-signed email link token
 * @route   POST /api/v1/profile/confirm-password-change
 * @access  Public (Token-authenticated, atomic single-use)
 */
const confirmPasswordChange = async (req, res) => {
  try {
    const { token, newPassword } = req.body || {};
    if (!token || typeof token !== 'string') {
      return res.status(400).json({ error: 'Missing password change confirmation token.' });
    }
    if (typeof newPassword !== 'string' || newPassword.trim().length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters long.' });
    }
    if (newPassword.length > 128) {
      return res.status(400).json({ error: 'Password must not exceed 128 characters.' });
    }

    let decoded;
    try {
      decoded = jwt.verify(token.trim(), JWT_SECRET, { algorithms: ['HS256'] });
    } catch {
      return res.status(400).json({ error: 'This confirmation link is invalid or has expired.' });
    }

    if (!decoded || decoded.purpose !== 'password_change_link' || !decoded.id || !decoded.jti) {
      return res.status(400).json({ error: 'Invalid confirmation link.' });
    }

    const crypto = require('crypto');
    const hashedJti = crypto.createHash('sha256').update(String(decoded.jti)).digest('hex');

    // Atomically consume single-use token so it cannot be replayed
    const user = await User.findOneAndUpdate(
      {
        _id: decoded.id,
        passwordChangeTokenHash: hashedJti,
        passwordChangeTokenExpiresAt: { $gt: new Date() }
      },
      {
        $set: {
          passwordChangeTokenHash: null,
          passwordChangeTokenExpiresAt: null
        }
      },
      { new: true }
    ).select('+passwordHash');

    if (!user) {
      return res.status(400).json({ error: 'This confirmation link has expired or already been used.' });
    }

    if (Number(user.tokenVersion || 0) !== Number(decoded.tv || 0)) {
      return res.status(400).json({ error: 'This confirmation link is no longer valid. Please request a new one.' });
    }

    if (user.passwordHash) {
      const isSame = await bcrypt.compare(newPassword, user.passwordHash);
      if (isSame) {
        return res.status(400).json({ error: 'New password must be different from your current password.' });
      }
    }

    const salt = await bcrypt.genSalt(12);
    const newPasswordHash = await bcrypt.hash(newPassword, salt);
    user.passwordHash = newPasswordHash;
    user.authProvider = 'local';
    user.passwordSetByUser = true;
    user.failedLoginAttempts = 0;
    user.lockUntil = null;
    user.tokenVersion = (user.tokenVersion || 0) + 1;

    try {
      const { logSecurityEvent } = require('../utils/securityMonitor');
      logSecurityEvent({
        event: 'PASSWORD_CHANGED_VIA_EMAIL_LINK',
        severity: 'medium',
        userId: user._id,
        req
      });
    } catch (_) {}

    await user.save();

    // Keep verified sibling role accounts (Supplier / Receiver) under the same verified email in sync
    if (user.email && !isPlaceholderOtpEmail(user.email) && user.isEmailVerified === true) {
      await User.updateMany(
        {
          _id: { $ne: user._id },
          email: user.email.toLowerCase().trim(),
          isEmailVerified: true
        },
        {
          $set: {
            passwordHash: newPasswordHash,
            authProvider: 'local',
            passwordSetByUser: true,
            failedLoginAttempts: 0,
            lockUntil: null
          },
          $inc: { tokenVersion: 1 }
        }
      );
    }

    if (user.email && !isPlaceholderOtpEmail(user.email)) {
      try {
        const emailService = loadMod('services', 'emailService');
        if (emailService && emailService.sendPasswordChangedAlert) {
          await emailService.sendPasswordChangedAlert(user.email, user.fullName || 'User');
        }
      } catch (_) {}
    }

    res.clearCookie('securekaro_token');
    res.clearCookie('token', { httpOnly: true, secure: true, sameSite: 'none' });
    return res.json({
      success: true,
      message: 'Password updated successfully! All previous sessions have been signed out for security. Please sign in with your new password.'
    });
  } catch (error) {
    console.error('Confirm Password Change Error:', error);
    return res.status(500).json({ error: 'Failed to update password. Please try again.' });
  }
};

/**
 * @desc    Send OTP to registered phone or email to authorize payout bank/UPI update
 * @route   POST /api/v1/profile/send-bank-otp
 * @access  Private
 */
const sendBankVerificationOtp = async (req, res) => {
  try {
    const method = req.body?.method === 'email' ? 'email' : 'phone';
    const user = await User.findById(req.user._id).select('phone isPhoneVerified email isEmailVerified role fullName');
    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    const Otp = loadMod('models', 'Otp');
    const userKey = user._id.toString();
    const otpType = method === 'email' ? 'bank_update_email' : 'bank_update_phone';

    const latestOtp = await Otp.findOne({ identifier: userKey, type: otpType }).sort({ createdAt: -1 });
    if (latestOtp) {
      const elapsedSec = Math.floor((Date.now() - new Date(latestOtp.createdAt).getTime()) / 1000);
      if (elapsedSec < 60) {
        const retryAfterSec = 60 - elapsedSec;
        res.setHeader('Retry-After', String(retryAfterSec));
        return res.status(429).json({
          error: `Please wait ${retryAfterSec} seconds before requesting another OTP.`,
          retryAfterSec
        });
      }
    }

    const crypto = require('crypto');
    const otpCode = crypto.randomInt(100000, 1000000).toString();
    const hashedOtp = await bcrypt.hash(otpCode, 8);

    if (method === 'email') {
      if (!user.email || isPlaceholderOtpEmail(user.email)) {
        return res.status(400).json({ error: 'No verified real email found on your account. Use Mobile OTP instead.' });
      }
      await Otp.deleteMany({ identifier: userKey, type: otpType });
      await Otp.create({ identifier: userKey, otp: hashedOtp, type: otpType, role: user.role || 'Supplier' });

      const emailService = loadMod('services', 'emailService');
      if (emailService && emailService.sendOtpEmail) {
        await emailService.sendOtpEmail(user.email, otpCode, user.role || 'User');
      }
      return res.json({
        success: true,
        method: 'email',
        message: `Verification OTP sent to ${maskEmailForDisplay(user.email)}.`
      });
    }

    if (!user.phone) {
      return res.status(400).json({ error: 'No registered mobile number found on your account. Use Email OTP instead.' });
    }
    const { validateIndianMobile, checkAndRecordSmsQuota } = loadMod('utils', 'smsPumpingGuard');
    const phoneCheck = validateIndianMobile(user.phone.replace(/\s+/g, ''));
    if (!phoneCheck.valid) {
      return res.status(400).json({ error: phoneCheck.error });
    }
    const smsQuota = checkAndRecordSmsQuota(phoneCheck.clean10);
    if (!smsQuota.allowed) {
      res.setHeader('Retry-After', String(smsQuota.retryAfterSec));
      return res.status(smsQuota.status).json({ error: smsQuota.error, retryAfterSec: smsQuota.retryAfterSec });
    }

    await Otp.deleteMany({ identifier: userKey, type: otpType });
    await Otp.create({ identifier: userKey, otp: hashedOtp, type: otpType, role: user.role || 'Supplier' });

    const smsService = loadMod('services', 'smsService');
    if (smsService && smsService.sendSmsOtp) {
      await smsService.sendSmsOtp(phoneCheck.e164, otpCode, 'BANK_DETAILS_UPDATE', { quotaChecked: true });
    }
    return res.json({
      success: true,
      method: 'phone',
      message: `Verification OTP sent via SMS to +91 ••••••${phoneCheck.clean10.slice(-4)}.`
    });
  } catch (error) {
    console.error('Send Bank OTP Error:', error);
    return res.status(500).json({ error: 'Failed to send bank verification OTP.' });
  }
};

/**
 * @desc    Verify bank OTP and issue single-use server-signed bankUpdateToken
 * @route   POST /api/v1/profile/verify-bank-otp
 * @access  Private
 */
const verifyBankVerificationOtp = async (req, res) => {
  try {
    const method = req.body?.method === 'email' ? 'email' : 'phone';
    const otp = String(req.body?.otp || '').trim();
    if (!otp || otp.length < 4) {
      return res.status(400).json({ error: 'Please enter the 6-digit verification OTP.' });
    }

    const Otp = loadMod('models', 'Otp');
    const userKey = req.user._id.toString();
    const otpType = method === 'email' ? 'bank_update_email' : 'bank_update_phone';

    const validOtp = await Otp.findOne({ identifier: userKey, type: otpType }).sort({ createdAt: -1 });
    if (!validOtp || (Date.now() - new Date(validOtp.createdAt).getTime() > 5 * 60 * 1000)) {
      if (validOtp) await Otp.deleteOne({ _id: validOtp._id });
      return res.status(400).json({ error: 'Invalid or expired OTP. Please request a new one.' });
    }

    if ((validOtp.attempts || 0) >= 5) {
      await Otp.deleteOne({ _id: validOtp._id });
      return res.status(429).json({ error: 'Too many failed attempts. Please request a new OTP.' });
    }

    const isMatch = await bcrypt.compare(otp, validOtp.otp);
    if (!isMatch) {
      await Otp.findOneAndUpdate({ _id: validOtp._id, attempts: { $lt: 5 } }, { $inc: { attempts: 1 } });
      return res.status(400).json({ error: 'Invalid or expired OTP. Please check the code.' });
    }

    const consumed = await Otp.findOneAndDelete({ _id: validOtp._id });
    if (!consumed) {
      return res.status(400).json({ error: 'OTP already used. Please request a new one.' });
    }

    const crypto = require('crypto');
    const rawJti = crypto.randomBytes(32).toString('hex');
    const hashedJti = crypto.createHash('sha256').update(rawJti).digest('hex');

    await Otp.deleteMany({ identifier: userKey, type: 'bank_update_token' });
    await Otp.create({
      identifier: userKey,
      otp: hashedJti,
      type: 'bank_update_token',
      role: req.user?.role || 'Supplier'
    });

    const bankUpdateToken = jwt.sign(
      { id: userKey, jti: rawJti, purpose: 'bank_details_update' },
      JWT_SECRET,
      { expiresIn: '10m', algorithm: 'HS256', issuer: 'securekaro-api', audience: 'securekaro-app' }
    );

    return res.json({
      success: true,
      bankUpdateToken,
      message: 'Identity verified! Saving your payout bank details...'
    });
  } catch (error) {
    console.error('Verify Bank OTP Error:', error);
    return res.status(500).json({ error: 'Failed to verify OTP. Please try again.' });
  }
};

/**
 * @desc    Apply referral code after account creation and OTP verification
 * @route   POST /api/v1/profile/apply-referral
 * @access  Private
 */
const applyReferralCode = async (req, res) => {
  try {
    const { code } = req.body;
    if (!code || !code.trim()) {
      return res.status(400).json({ error: 'Please enter a referral code.' });
    }

    const cleanCode = code.trim().toUpperCase();
    const user = await User.findById(req.user._id);

    if (!user) {
      return res.status(404).json({ error: 'User not found.' });
    }

    if (String(user.email || '').toLowerCase().trim() === 'demo@securekaro.in') {
      return res.status(403).json({ error: 'Demo account cannot apply referral codes.' });
    }

    if (user.referredBy || user.referralRewardGranted) {
      return res.status(400).json({ error: 'You have already applied a referral code to this account.' });
    }

    if (user.referralCode === cleanCode) {
      return res.status(400).json({ error: 'You cannot use your own referral code.' });
    }

    const referrer = await User.findOne({ referralCode: cleanCode });
    if (!referrer) {
      return res.status(404).json({ error: `Referral code "${cleanCode}" is invalid or does not exist.` });
    }

    // Anti-self-referral & circular-referral protections
    const normEmail = (v) => String(v || '').toLowerCase().trim();
    const normPhone10 = (v) => String(v || '').replace(/\D/g, '').slice(-10);
    const sameEmail = normEmail(user.email) && normEmail(user.email) === normEmail(referrer.email);
    const samePhone = normPhone10(user.phone).length === 10 && normPhone10(user.phone) === normPhone10(referrer.phone);
    const samePan = Boolean(user.kycPanHash && referrer.kycPanHash && user.kycPanHash === referrer.kycPanHash);
    const sameAadhaar = Boolean(user.kycAadhaarHash && referrer.kycAadhaarHash && user.kycAadhaarHash === referrer.kycAadhaarHash);
    const isCircular = Boolean(referrer.referredBy && referrer.referredBy.toString() === user._id.toString());

    if (referrer._id.toString() === user._id.toString() || sameEmail || samePhone || samePan || sameAadhaar || isCircular) {
      return res.status(400).json({ error: 'Self-referral or linked-account referral is not permitted.' });
    }

    const updatedUser = await User.findOneAndUpdate(
      { _id: user._id, referredBy: null },
      { $set: { referredBy: referrer._id } },
      { new: true }
    );
    if (!updatedUser) {
      return res.status(400).json({ error: 'You have already applied a referral code to this account.' });
    }

    // Sync to verified sibling account only when caller's email is verified
    if (user.isEmailVerified === true && user.email) {
      await User.updateMany(
        { email: user.email.toLowerCase().trim(), isEmailVerified: true, referredBy: null },
        { $set: { referredBy: referrer._id } }
      );
    }

    const userResponse = user.toObject ? user.toObject() : { ...user };
    delete userResponse.passwordHash;
    if (userResponse.bankDetails) userResponse.bankDetails = maskBankDetails(userResponse.bankDetails);

    return res.json({
      success: true,
      message: `🎉 Referral code ${cleanCode} applied! Linked with ${referrer.fullName || 'merchant'}.`,
      referrerName: referrer.fullName || 'Referrer',
      user: userResponse
    });
  } catch (error) {
    console.error('Apply Referral Error:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Export personal data summary (DPDP Act, 2023 - Section 11 Right to Access)
 * @route   GET /api/v1/profile/export
 * @access  Private
 */
const exportPersonalData = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).lean();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    let shipmentsSummary = [];
    if (Shipment) {
      try {
        shipmentsSummary = await Shipment.find({
          $or: [{ senderId: user._id }, { supplier: user._id }, { receiverId: user._id }]
        })
          .select('trackingId carrier status createdAt deliveryAddress.city deliveryAddress.state')
          .sort({ createdAt: -1 })
          .limit(100)
          .lean();
      } catch (_) {}
    }

    const maskValue = (val) => {
      if (!val || typeof val !== 'string') return '';
      const trimmed = val.trim();
      return trimmed.length > 4 ? `${'X'.repeat(trimmed.length - 4)}${trimmed.slice(-4)}` : trimmed;
    };

    return res.json({
      exportedAt: new Date().toISOString(),
      framework: 'Digital Personal Data Protection Act, 2023 (Section 11 - Right to Access)',
      dataFiduciary: {
        name: 'SecureKaro Logistics',
        grievanceEmail: 'logistic@securekaro.in'
      },
      personalData: {
        id: user._id,
        fullName: user.fullName,
        email: user.email,
        phone: user.phone || '',
        role: user.role,
        address: user.address || '',
        city: user.city || '',
        state: user.state || '',
        pincode: user.pincode || '',
        pickupAddress: user.pickupAddress || {},
        bankDetailsMasked: {
          accountHolderName: user.bankDetails?.accountHolderName || '',
          accountNumber: maskValue(user.bankDetails?.accountNumber),
          ifscCode: user.bankDetails?.ifscCode || '',
          bankName: user.bankDetails?.bankName || '',
          upiId: user.bankDetails?.upiId || ''
        },
        nominee: user.nominee || null,
        createdAt: user.createdAt
      },
      consentAuditTrail: user.consentRecord || null,
      thirdPartyProcessors: [
        'Delhivery (Courier & Carriage)',
        'Blue Dart Express (Courier & Carriage)',
        'DTDC Express (Courier & Carriage)',
        'Shadowfax Technologies (Courier & Carriage)',
        'Cashfree Payments India Pvt. Ltd. (Payment Aggregator)'
      ],
      shipmentsSummary: {
        totalReturned: shipmentsSummary.length,
        records: shipmentsSummary
      }
    });
  } catch (error) {
    console.error('DPDP Export Data Error:', error);
    return res.status(500).json({ error: 'Failed to export personal data summary.' });
  }
};

/**
 * @desc    Delete account and permanently erase personal data (DPDP Act, 2023 - Section 12(3) Right to Erasure)
 * @route   DELETE /api/v1/profile/account
 * @access  Private
 */
const deleteAccount = async (req, res) => {
  try {
    const user = req.user;
    if (!user) {
      return res.status(401).json({ error: 'Not authorized' });
    }

    // 1. Check if user has active shipments in transit
    let Shipment;
    try {
      Shipment = loadMod('models', 'Shipment');
    } catch {}

    if (Shipment) {
      const activeShipment = await Shipment.findOne({
        $or: [{ senderId: user._id }, { receiverId: user._id }],
        status: {
          $in: [
            'Created',
            'Funded',
            'Picked Up',
            'Dispatched',
            'In Transit',
            'Reached Destination Hub',
            'Out for Delivery',
            'Delivered',
            'Return Requested',
            'Return In Transit',
            'Replacement In Transit',
            'Locked'
          ]
        }
      });

      if (activeShipment) {
        return res.status(400).json({
          error: 'Cannot erase account while shipments are currently in transit or pending return resolution. Please wait for ongoing deliveries to conclude before closing your account.'
        });
      }
    }

    // 2. Check if user has unwithdrawn wallet balance
    if (user.walletBalance && user.walletBalance > 1) {
      return res.status(400).json({
        error: `You have an active wallet balance of ₹${user.walletBalance}. Please withdraw your funds to your bank account before deleting your account.`
      });
    }

    // 3. DPDP Act, 2023 Anonymization / Erasure:
    // Under Section 12(3), personal data is permanently wiped from active systems
    const deletedId = user._id.toString();
    user.fullName = 'Deleted User';
    user.phone = undefined;
    user.address = '';
    user.city = '';
    user.state = '';
    user.pincode = '';
    user.pickupAddress = { street: '', city: '', state: '', pincode: '', landmark: '' };
    user.bankDetails = { accountHolderName: '', accountNumber: '', ifscCode: '', bankName: '', upiId: '' };
    user.avatarUrl = '';
    user.googleId = '';
    user.isPhoneVerified = false;
    user.email = `deleted-${deletedId}@deleted.securekaro.in`;
    user.isDeleted = true;
    user.deletedAt = new Date();
    user.deletionReason = req.body?.reason || 'User requested erasure under DPDP Act 2023';
    user.tokenVersion = (user.tokenVersion || 0) + 1;

    await user.save();
    res.clearCookie('token', { httpOnly: true, secure: true, sameSite: 'none' });
    const { logSecurityEvent } = require('../utils/securityMonitor');
    logSecurityEvent({ event: 'ACCOUNT_ERASED_DPDP', severity: 'medium', userId: deletedId, req });

    return res.json({
      success: true,
      message: 'Your account and personal data have been permanently erased in compliance with Section 12(3) of the Digital Personal Data Protection Act, 2023 (DPDP Act).'
    });
  } catch (error) {
    console.error('DPDP Delete Account Error:', error);
    return res.status(500).json({ error: 'Failed to process account deletion request. Please contact logistic@securekaro.in.' });
  }
};

/**
 * @desc    Get current user's KYC verification status
 * @route   GET /api/v1/profile/kyc/status
 * @access  Private
 */
const getKycStatus = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authorized' });
    }
    return res.json({
      kycStatus: req.user.kycStatus || 'unverified',
      kycTier: req.user.kycTier || 'none',
      kycFullStatus: req.user.kycFullStatus || 'none',
      kycFullSubmittedAt: req.user.kycFullSubmittedAt || null,
      kycFullReviewedAt: req.user.kycFullReviewedAt || null,
      kycFullReviewReason: req.user.kycFullReviewReason || '',
      kycFullBusinessDocType: req.user.kycFullDocs?.businessDocType || '',
      kycDpdpConsent: req.user.kycDpdpConsent || {
        consented: false,
        consentedAt: null,
        version: 'DPDP-KYC-v1.0',
        scope: ''
      },
      kycVerifiedName: req.user.kycVerifiedName || '',
      kycPanMasked: req.user.kycPanMasked || '',
      kycAadhaarLast4: req.user.kycAadhaarLast4 || '',
      kycQrSignatureVerified: Boolean(req.user.kycQrSignatureVerified),
      kycVerifiedAt: req.user.kycVerifiedAt || null,
      kycReviewReason: req.user.kycReviewReason || '',
      isPhoneVerified: Boolean(req.user.isPhoneVerified),
      isEmailVerified: Boolean(req.user.isEmailVerified)
    });
  } catch (error) {
    console.error('Get KYC Status Error:', error);
    return res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc    Verify user identity (PAN + Aadhaar Secure QR / Fallback + Selfie + Pickup Address)
 * @route   POST /api/v1/profile/kyc/verify
 * @access  Private (requires verified phone & email)
 */
const verifyKyc = async (req, res) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authorized' });
    }
    if (req.user.isPhoneVerified !== true || req.user.isEmailVerified !== true) {
      return res.status(403).json({
        error: 'Both phone number and email address must be verified before starting KYC verification.'
      });
    }

    const result = await kycVerificationService.verifyUserKyc({
      user: req.user,
      payload: req.body || {}
    });

    return res.json(result);
  } catch (error) {
    if (error && error.statusCode) {
      return res.status(error.statusCode).json({
        error: error.message,
        ...(error.extra || {})
      });
    }
    if (error && error.code === 11000) {
      return res.status(409).json({
        error: 'This PAN or Aadhaar is already linked to another verified account.'
      });
    }
    console.error('Verify KYC Error:', error);
    return res.status(500).json({ error: 'Failed to process KYC verification.' });
  }
};

/**
 * @desc    Submit Tier 2 (Normal / Full) KYC documents for 24-hour Admin review
 * @route   POST /api/v1/profile/kyc/full
 * @access  Private (requires verified phone, email & Instant KYC)
 */
const submitFullKyc = async (req, res, deps = {}) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authorized' });
    }
    if (req.user.isPhoneVerified !== true || req.user.isEmailVerified !== true) {
      return res.status(403).json({
        error: 'Both phone number and email address must be verified before starting Full KYC.'
      });
    }

    const svc = deps.kycVerificationService || kycVerificationService;
    const result = await svc.submitFullKyc({
      user: req.user,
      payload: req.body || {},
      deps
    });

    return res.json(result);
  } catch (error) {
    if (error && error.statusCode) {
      return res.status(error.statusCode).json({
        error: error.message,
        ...(error.extra || {})
      });
    }
    if (error && error.code === 11000) {
      return res.status(409).json({
        error: 'This PAN or Aadhaar is already linked to another verified account.'
      });
    }
    console.error('Submit Full KYC Error:', error);
    return res.status(500).json({ error: 'Failed to submit Full KYC documents.' });
  }
};

function isValidBase64Image(rawImage) {
  const raw = typeof rawImage === 'string' ? rawImage.trim() : '';
  if (!raw || raw.length > 10 * 1024 * 1024) return false;
  const isDataUri = /^data:image\/(jpeg|jpg|png|webp);base64,[A-Za-z0-9+/=\s]+$/i.test(raw);
  const isRawBase64 = !raw.startsWith('data:') && /^[A-Za-z0-9+/=\s]+$/.test(raw);
  if (!isDataUri && !isRawBase64) return false;
  const base64Payload = raw.includes(';base64,') ? raw.split(';base64,')[1].trim() : raw;
  return base64Payload.length >= 50;
}

/**
 * @desc    Pre-check a captured PAN card image with Vision OCR before full KYC submission
 * @route   POST /api/v1/profile/kyc/precheck-pan
 * @access  Private (requires verified phone & email)
 */
const precheckPan = async (req, res, deps) => {
  try {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authorized' });
    }
    if (req.user.isPhoneVerified !== true || req.user.isEmailVerified !== true) {
      return res.status(403).json({
        error: 'Both phone number and email address must be verified before starting KYC verification.'
      });
    }

    const { panNumber, panImage } = req.body || {};
    const normalizedPan = String(panNumber || '').trim().toUpperCase().replace(/\s+/g, '');
    if (!kycVerificationService.PAN_REGEX.test(normalizedPan)) {
      return res.status(400).json({
        success: false,
        readable: false,
        matchesEnteredPan: false,
        extractedPanMasked: '',
        extractedName: '',
        instruction: 'Enter a valid 10-character PAN number (e.g., ABCDE1234F) before capturing your PAN card.',
        error: 'Invalid PAN format. Expected 10-character PAN (e.g., ABCDE1234F).'
      });
    }

    const rawImage = typeof panImage === 'string' ? panImage.trim() : '';
    if (!isValidBase64Image(rawImage)) {
      return res.status(400).json({
        success: false,
        readable: false,
        matchesEnteredPan: false,
        extractedPanMasked: '',
        extractedName: '',
        instruction: 'Please capture a clear photo of your PAN card.',
        error: 'Valid base64 PAN card image is required.'
      });
    }

    const aiSvc = (deps && typeof deps === 'object' && deps.aiRouterService)
      ? deps.aiRouterService
      : aiRouterService;

    let ocr = null;
    try {
      ocr = await aiSvc.extractKycDocumentFromImage(rawImage, 'pan');
    } catch (ocrErr) {
      console.warn('PAN precheck OCR error:', ocrErr && ocrErr.message ? ocrErr.message : ocrErr);
      ocr = null;
    }

    // Fail closed if AI extraction fails or is unavailable
    if (!ocr || typeof ocr !== 'object' || ocr.extracted !== true) {
      return res.json({
        success: false,
        readable: false,
        matchesEnteredPan: false,
        extractedPanMasked: '',
        extractedName: '',
        instruction: 'Could not read your PAN card clearly. Hold the card steady in bright, even light without glare and retake.'
      });
    }

    // Fail closed if tamper, screen moire, or digital overlay is detected
    if (ocr.isLikelyTampered === true) {
      return res.json({
        success: false,
        readable: false,
        matchesEnteredPan: false,
        extractedPanMasked: '',
        extractedName: '',
        instruction: 'Photo looks like a screen capture, heavy glare, or edited image. Place your physical PAN card on a flat surface in good light and retake.'
      });
    }

    // Fail closed if document is invalid, wrong document type, blurry, or low confidence
    if (
      ocr.isValidDocument !== true ||
      (ocr.documentType && ocr.documentType !== 'pan') ||
      (typeof ocr.confidence === 'number' && ocr.confidence < 0.5)
    ) {
      const wrongDoc = ocr.documentType && ocr.documentType !== 'pan' && ocr.documentType !== 'unknown';
      return res.json({
        success: false,
        readable: false,
        matchesEnteredPan: false,
        extractedPanMasked: '',
        extractedName: '',
        instruction: wrongDoc
          ? 'This does not look like a PAN card. Please capture the front of your physical PAN card.'
          : 'PAN card is blurry, cut off, or too dark to read. Fit all four corners inside the frame in bright light and retake.'
      });
    }

    const extractedPan = String(ocr.documentNumber || '').trim().toUpperCase().replace(/\s+/g, '');
    const extractedName = String(ocr.fullName || '').trim();

    // Fail closed if 10-character PAN number could not be extracted cleanly
    if (!kycVerificationService.PAN_REGEX.test(extractedPan)) {
      return res.json({
        success: false,
        readable: false,
        matchesEnteredPan: false,
        extractedPanMasked: '',
        extractedName,
        instruction: 'Could not clearly read the 10-character PAN number on the card. Move closer so the PAN number is sharp and free of glare, then retake.'
      });
    }

    const extractedPanMasked = kycVerificationService.maskPan(extractedPan);
    const matchesEnteredPan = extractedPan === normalizedPan;

    if (!matchesEnteredPan) {
      return res.json({
        success: false,
        readable: true,
        matchesEnteredPan: false,
        extractedPanMasked,
        extractedName,
        instruction: `The PAN number on the card (${extractedPanMasked}) does not match the PAN you entered. Check your entered PAN or retake with the matching PAN card.`
      });
    }

    let panRegistryVerified = false;
    let registryFullName = null;
    const deepvueSvc = (deps && typeof deps === 'object' && deps.deepvueService)
      ? deps.deepvueService
      : deepvueService;
    if (deepvueSvc && typeof deepvueSvc.verifyPanWithDeepvue === 'function') {
      try {
        const deepvueResult = await deepvueSvc.verifyPanWithDeepvue(normalizedPan);
        if (deepvueResult && deepvueResult.configured) {
          if (deepvueResult.valid === false) {
            return res.json({
              success: false,
              readable: true,
              matchesEnteredPan: true,
              extractedPanMasked,
              extractedName,
              panRegistryVerified: false,
              instruction: 'This PAN number is invalid or does not exist in Income Tax records. Check your PAN and try again.'
            });
          }
          if (deepvueResult.valid === true) {
            panRegistryVerified = true;
            registryFullName = deepvueResult.fullName ? String(deepvueResult.fullName).trim() : null;
          }
        }
      } catch (dvErr) {
        console.warn('PAN precheck Deepvue error:', dvErr && dvErr.message ? dvErr.message : dvErr);
      }
    }

    const responsePayload = {
      success: true,
      readable: true,
      matchesEnteredPan: true,
      extractedPanMasked,
      extractedName,
      instruction: 'PAN card is clear and matches your entered PAN.'
    };
    if (panRegistryVerified) {
      responsePayload.panRegistryVerified = true;
      if (registryFullName) {
        responsePayload.registryFullName = registryFullName;
      }
    }

    return res.json(responsePayload);
  } catch (error) {
    console.error('Precheck PAN Error:', error);
    return res.status(500).json({
      success: false,
      readable: false,
      matchesEnteredPan: false,
      extractedPanMasked: '',
      extractedName: '',
      instruction: 'Unable to verify PAN card photo right now. Please retake and try again.',
      error: 'Failed to pre-check PAN card.'
    });
  }
};

/**
 * @desc    Pre-check Aadhaar Secure QR or front+back card photos before continuing KYC
 * @route   POST /api/v1/profile/kyc/precheck-aadhaar
 * @access  Private (requires verified phone & email)
 */
const precheckAadhaar = async (req, res, deps) => {
  const emptyAadhaarResponse = (overrides = {}) => ({
    success: false,
    readable: false,
    qrSignatureVerified: false,
    extractedAadhaarMasked: '',
    extractedName: '',
    extractedDob: '',
    extractedGender: '',
    extractedFatherName: '',
    extractedAddress: '',
    maskBoxes: [],
    instruction: '',
    ...overrides
  });

  try {
    if (!req.user) {
      return res.status(401).json({ error: 'Not authorized' });
    }
    if (req.user.isPhoneVerified !== true || req.user.isEmailVerified !== true) {
      return res.status(403).json({
        error: 'Both phone number and email address must be verified before starting KYC verification.'
      });
    }

    const { aadhaarQrRaw, aadhaarNumber, aadhaarFrontImage, aadhaarBackImage } = req.body || {};
    const qrSvc = (deps && typeof deps === 'object' && deps.aadhaarQrService)
      ? deps.aadhaarQrService
      : aadhaarQrService;
    const aiSvc = (deps && typeof deps === 'object' && deps.aiRouterService)
      ? deps.aiRouterService
      : aiRouterService;

    const trimmedQr = typeof aadhaarQrRaw === 'string' ? aadhaarQrRaw.trim() : '';

    // Mode 1: UIDAI Secure QR payload
    if (trimmedQr.length > 0) {
      let qrData = null;
      try {
        qrData = qrSvc.parseAadhaarSecureQr(trimmedQr);
      } catch (_qrErr) {
        return res.json(emptyAadhaarResponse({
          instruction: 'Could not decode Aadhaar Secure QR code. Please scan the official UIDAI QR code on your Aadhaar card or e-Aadhaar.'
        }));
      }

      const last4 = String(qrData.aadhaarLast4 || '').trim();
      const extractedAadhaarMasked = last4 ? `XXXX-XXXX-${last4}` : '';
      const extractedName = String(qrData.name || '').trim();
      const extractedDob = String(qrData.dob || '').trim();
      const extractedGender = String(qrData.gender || '').trim();
      const extractedFatherName = String(qrData.careOf || '').trim();
      const extractedAddress = String(qrData.address || '').trim();
      const qrSignatureVerified = Boolean(qrData.signatureVerified);

      if (aadhaarNumber && String(aadhaarNumber).trim().length > 0) {
        const cleanAadhaar = String(aadhaarNumber).replace(/[\s-]+/g, '');
        if (!qrSvc.isValidAadhaarNumber(cleanAadhaar)) {
          return res.status(400).json(emptyAadhaarResponse({
            instruction: 'Enter a valid 12-digit Aadhaar number (Verhoeff checksum failed).',
            error: 'Invalid 12-digit Aadhaar number.'
          }));
        }
        if (last4 && cleanAadhaar.slice(-4) !== last4) {
          return res.json(emptyAadhaarResponse({
            readable: true,
            qrSignatureVerified,
            extractedAadhaarMasked,
            extractedName,
            extractedDob,
            extractedGender,
            extractedAddress,
            instruction: `The Aadhaar QR (${extractedAadhaarMasked}) does not match the Aadhaar number you entered.`
          }));
        }
      }

      return res.json({
        success: true,
        readable: true,
        qrSignatureVerified,
        extractedAadhaarMasked,
        extractedName,
        extractedDob,
        extractedGender,
        extractedFatherName,
        extractedAddress,
        maskBoxes: [],
        instruction: qrSignatureVerified
          ? 'Aadhaar Secure QR decoded and UIDAI signature verified.'
          : 'Aadhaar Secure QR decoded. Please verify your details before continuing.'
      });
    }

    // Mode 2: 12-digit Aadhaar number + front & back card images via Vision OCR
    const cleanAadhaar = String(aadhaarNumber || '').replace(/[\s-]+/g, '');
    if (!qrSvc.isValidAadhaarNumber(cleanAadhaar)) {
      return res.status(400).json(emptyAadhaarResponse({
        instruction: 'Enter a valid 12-digit Aadhaar number or scan your Aadhaar Secure QR code.',
        error: 'Valid 12-digit Aadhaar number or Aadhaar Secure QR is required.'
      }));
    }

    const rawFront = typeof aadhaarFrontImage === 'string' ? aadhaarFrontImage.trim() : '';
    const rawBack = typeof aadhaarBackImage === 'string' ? aadhaarBackImage.trim() : '';
    if (!isValidBase64Image(rawFront) || !isValidBase64Image(rawBack)) {
      return res.status(400).json(emptyAadhaarResponse({
        instruction: 'Please capture clear photos of both the front and back of your Aadhaar card.',
        error: 'Valid base64 Aadhaar front and back images are required.'
      }));
    }

    let frontOcr = null;
    let backOcr = null;
    try {
      [frontOcr, backOcr] = await Promise.all([
        aiSvc.extractKycDocumentFromImage(rawFront, 'aadhaar_front'),
        aiSvc.extractKycDocumentFromImage(rawBack, 'aadhaar_back')
      ]);
    } catch (ocrErr) {
      console.warn('Aadhaar precheck OCR error:', ocrErr && ocrErr.message ? ocrErr.message : ocrErr);
      frontOcr = null;
      backOcr = null;
    }

    if (!frontOcr || typeof frontOcr !== 'object' || frontOcr.extracted !== true) {
      return res.json(emptyAadhaarResponse({
        instruction: 'Could not read your Aadhaar front photo clearly. Hold the card steady in bright, even light without glare and retake.'
      }));
    }

    if (frontOcr.isLikelyTampered === true || backOcr?.isLikelyTampered === true) {
      return res.json(emptyAadhaarResponse({
        instruction: 'Photo looks like a screen capture, heavy glare, or edited image. Place your physical Aadhaar card on a flat surface in good light and retake.'
      }));
    }

    if (
      frontOcr.isValidDocument !== true ||
      (frontOcr.documentType && frontOcr.documentType !== 'aadhaar_front') ||
      (typeof frontOcr.confidence === 'number' && frontOcr.confidence < 0.5)
    ) {
      const wrongDoc = frontOcr.documentType && frontOcr.documentType !== 'aadhaar_front' && frontOcr.documentType !== 'unknown';
      return res.json(emptyAadhaarResponse({
        instruction: wrongDoc
          ? 'Front photo does not look like an Aadhaar card front. Please capture the front side of your physical Aadhaar card.'
          : 'Aadhaar front photo is blurry, cut off, or too dark to read. Fit all four corners inside the frame and retake.'
      }));
    }

    if (
      !backOcr ||
      typeof backOcr !== 'object' ||
      backOcr.extracted !== true ||
      backOcr.isValidDocument !== true ||
      (backOcr.documentType && backOcr.documentType !== 'aadhaar_back') ||
      (typeof backOcr.confidence === 'number' && backOcr.confidence < 0.5)
    ) {
      const wrongBack = backOcr?.documentType && backOcr.documentType !== 'aadhaar_back' && backOcr.documentType !== 'unknown';
      return res.json(emptyAadhaarResponse({
        instruction: wrongBack
          ? 'Back photo does not look like an Aadhaar card back. Please capture the address side of your physical Aadhaar card.'
          : 'Aadhaar back photo is blurry, cut off, or unreadable. Fit all four corners inside the frame in bright light and retake.'
      }));
    }

    const last4 = cleanAadhaar.slice(-4);
    const extractedAadhaarMasked = `XXXX-XXXX-${last4}`;
    const ocrDigits = String(frontOcr.documentNumber || '').replace(/\D/g, '');
    const extractedName = String(frontOcr.fullName || '').trim();
    const extractedDob = String(frontOcr.dob || '').trim();
    const extractedGender = String(frontOcr.gender || '').trim();
    const extractedFatherName = String(backOcr.fatherName || frontOcr.fatherName || '').trim();
    const extractedAddress = String(backOcr.address || frontOcr.address || '').trim();
    const maskBoxes = Array.isArray(frontOcr.maskBoxes) ? frontOcr.maskBoxes : [];

    if (ocrDigits.length >= 4 && ocrDigits.slice(-4) !== last4) {
      return res.json(emptyAadhaarResponse({
        readable: true,
        extractedAadhaarMasked: `XXXX-XXXX-${ocrDigits.slice(-4)}`,
        extractedName,
        extractedDob,
        extractedGender,
        extractedAddress,
        instruction: `The Aadhaar number on the card (XXXX-XXXX-${ocrDigits.slice(-4)}) does not match the Aadhaar number you entered.`
      }));
    }

    return res.json({
      success: true,
      readable: true,
      qrSignatureVerified: false,
      extractedAadhaarMasked,
      extractedName,
      extractedDob,
      extractedGender,
      extractedFatherName,
      extractedAddress,
      maskBoxes,
      instruction: 'Aadhaar card photos are clear and match your entered Aadhaar number.'
    });
  } catch (error) {
    console.error('Precheck Aadhaar Error:', error);
    return res.status(500).json(emptyAadhaarResponse({
      instruction: 'Unable to verify Aadhaar details right now. Please retake and try again.',
      error: 'Failed to pre-check Aadhaar.'
    }));
  }
};

module.exports = {
  getProfile,
  updateProfile,
  upgradeProPlan,
  getReferralStats,
  sendPhoneVerificationOtp,
  verifyPhoneOtp,
  sendEmailVerificationOtp,
  verifyEmailOtp,
  changePassword,
  requestPasswordChangeLink,
  verifyPasswordChangeToken,
  confirmPasswordChange,
  sendBankVerificationOtp,
  verifyBankVerificationOtp,
  applyReferralCode,
  exportPersonalData,
  deleteAccount,
  getKycStatus,
  verifyKyc,
  submitFullKyc,
  precheckPan,
  precheckAadhaar
};
