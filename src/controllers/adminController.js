const path = require('path');
const fs = require('fs');
const mongoose = require('mongoose');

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
const Claim = loadMod('models', 'Claim');
const WalletTransaction = loadMod('models', 'WalletTransaction');
const Notification = loadMod('models', 'Notification');
const AuditLog = loadMod('models', 'AuditLog');
const Reward = loadMod('models', 'Reward');
const BulkJob = loadMod('models', 'BulkJob');
const SystemConfig = loadMod('models', 'SystemConfig');
const CarrierJourney = loadMod('models', 'CarrierJourney');
const SupportTicket = loadMod('models', 'SupportTicket');
const { createNotification } = loadMod('services', 'notification');
const { cacheManager } = loadMod('services', 'cacheManager');
const { maskBankDetails } = loadMod('utils', 'maskBankDetails');

/** Enforce admin sub-role RBAC on sensitive admin endpoints. */
const requireAdminSubRole = (req, res, allowedRoles, errorMessage) => {
  const adminRole = req.user?.adminRole;
  const role = req.user?.role;
  if (role === 'super_admin' || adminRole === 'super_admin' || allowedRoles.includes(adminRole)) {
    return true;
  }
  res.status(403).json({
    error: errorMessage || `Access denied: Requires ${allowedRoles.join(' or ')} privilege.`
  });
  return false;
};

/** Escape regex metacharacters and cap length to prevent ReDoS on search queries. */
function buildSafeSearchRegex(rawSearch) {
  const q = String(rawSearch || '').trim().slice(0, 100);
  if (!q) return null;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(escaped, 'i');
}

// Helper to record an audit log entry
const logAudit = async (req, action, targetType, targetId, details) => {
  try {
    const adminEmail = req.user?.email || 'admin@securekaro.in';
    const adminId = req.user?._id || null;
    const { getClientIp } = require('../middleware/ipRateLimiter');
    const ipAddress = getClientIp(req);

    await AuditLog.create({
      adminId,
      adminEmail,
      action,
      targetType,
      targetId: String(targetId || ''),
      details: details || {},
      ipAddress
    });

    const { logSecurityEvent } = require('../utils/securityMonitor');
    logSecurityEvent({
      event: `ADMIN_${action}`,
      severity: ['SUSPEND_USER', 'UPDATE_USER_ROLE', 'DELETE_USER', 'WALLET_ADJUST', 'ADJUST_USER_BALANCE', 'UPDATE_SYSTEM_CONFIG', 'REVOKE_USER_SESSIONS'].includes(action) ? 'high' : 'medium',
      userId: adminId,
      req,
      details: { targetType, targetId: String(targetId || '') }
    });
  } catch (err) {
    console.error('Audit Log Error:', err.message);
  }
};

/**
 * @desc    Get Admin Overview Analytics & Health
 * @route   GET /api/v1/admin/analytics
 * @access  Private (Admin)
 *
 * Implements 45-second safe short-lived caching with stampede protection.
 * Automatically invalidated when shipments are created, funded, dispatched, or refunded.
 */
const getAnalyticsDashboard = async (req, res) => {
  try {
    const cacheKey = cacheManager.generateKey('admin:analytics', { scope: 'overview' });
    const isCached = cacheManager.memoryStore.has(cacheKey);

    const analyticsData = await cacheManager.getOrSet(cacheKey, async () => {
    const [
      userFacetResult,
      totalShipments,
      shipmentStatusCounts,
      financialAggregates,
      openClaimsCount,
      recentShipments,
      recentAuditLogs
    ] = await Promise.all([
      // Single facet aggregation replaces 5 User.countDocuments calls and User wallet aggregate
      User.aggregate([
        {
          $facet: {
            total: [{ $count: 'count' }],
            suppliers: [{ $match: { role: 'Supplier' } }, { $count: 'count' }],
            receivers: [{ $match: { role: { $in: ['Receiver', 'User'] } } }, { $count: 'count' }],
            suspended: [{ $match: { isSuspended: true } }, { $count: 'count' }],
            pro: [{ $match: { isPro: true } }, { $count: 'count' }],
            wallet: [{ $group: { _id: null, totalWallet: { $sum: '$walletBalance' }, totalCashback: { $sum: '$cashbackBalance' } } }]
          }
        }
      ]),
      Shipment.countDocuments({}),
      Shipment.aggregate([
        { $group: { _id: '$status', count: { $sum: 1 }, totalAmount: { $sum: '$amount' } } }
      ]),
      Shipment.aggregate([
        {
          $group: {
            _id: null,
            totalGmv: { $sum: '$amount' },
            totalReleasedPrincipal: { $sum: '$principalDisbursedToSupplier' },
            totalGatewayFees: { $sum: '$gatewayFeeDeducted' },
            escrowHeld: {
              $sum: {
                $cond: [
                  { 
                    $and: [
                      { $in: ['$status', ['Created', 'Funded', 'Dispatched', 'In Transit', 'Reached Destination Hub', 'Out for Delivery', 'Delivered', 'Return Requested', 'Locked']] },
                      { $gte: ['$escrowStage', 2] },
                      { $lt: ['$escrowStage', 6] }
                    ]
                  },
                  '$amount',
                  0
                ]
              }
            }
          }
        }
      ]),
      Claim.countDocuments({ status: 'Under Review' }),
      Shipment.find({})
        .sort({ createdAt: -1 })
        .limit(6)
        .select('shipmentId amount status escrowStage createdAt senderId receiverPhone paymentMode carrierSlug awbCode')
        .populate('senderId', 'fullName email phone')
        .lean(),
      AuditLog.find({})
        .sort({ createdAt: -1 })
        .limit(8)
        .select('adminEmail action targetType targetId details ipAddress createdAt')
        .lean()
    ]);

    // Unpack user facet metrics
    const userFacet = userFacetResult[0] || {};
    const totalUsers = userFacet.total?.[0]?.count || 0;
    const totalSuppliers = userFacet.suppliers?.[0]?.count || 0;
    const totalReceivers = userFacet.receivers?.[0]?.count || 0;
    const suspendedUsers = userFacet.suspended?.[0]?.count || 0;
    const proUsers = userFacet.pro?.[0]?.count || 0;
    const walletLiabilities = userFacet.wallet?.[0] || { totalWallet: 0, totalCashback: 0 };

    // Format status counts map
    const statusMap = {};
    shipmentStatusCounts.forEach(item => {
      statusMap[item._id] = { count: item.count, amount: item.totalAmount };
    });

    const fin = financialAggregates[0] || {
      totalGmv: 0,
      totalReleasedPrincipal: 0,
      totalGatewayFees: 0,
      escrowHeld: 0
    };

    return {
      success: true,
      users: {
        total: totalUsers,
        suppliers: totalSuppliers,
        receivers: totalReceivers,
        suspended: suspendedUsers,
        pro: proUsers
      },
      shipments: {
        total: totalShipments,
        statusBreakdown: statusMap,
        activeEscrows: (statusMap['Funded']?.count || 0) + 
                       (statusMap['Dispatched']?.count || 0) + 
                       (statusMap['In Transit']?.count || 0) + 
                       (statusMap['Delivered']?.count || 0) + 
                       (statusMap['Return Requested']?.count || 0) +
                       (statusMap['Locked']?.count || 0),
        disputedCount: statusMap['Locked']?.count || 0,
        releasedCount: statusMap['Released']?.count || 0,
        refundedCount: statusMap['Refunded']?.count || (statusMap['Cancelled']?.count || 0)
      },
      financials: {
        totalGmv: fin.totalGmv || 0,
        escrowInCustody: fin.escrowHeld || 0,
        totalDisbursedToSellers: fin.totalReleasedPrincipal || 0,
        platformFeeCollected: fin.totalGatewayFees || 0,
        userWalletLiabilities: walletLiabilities.totalWallet || 0,
        userCashbackLiabilities: walletLiabilities.totalCashback || 0
      },
      disputes: {
        openClaimsCount
      },
      system: {
        uptimeSeconds: Math.floor(process.uptime()),
        carrierMockActive: process.env.CARRIER_TRACKING_MOCK === 'true',
        nodeEnv: process.env.NODE_ENV || 'development',
        dbStatus: mongoose.connection.readyState === 1 ? 'connected' : 'disconnected'
      },
      recentShipments,
      recentAuditLogs
    };
    }, 45, { tags: ['admin:analytics', 'admin:dashboard'] });

    res.setHeader('X-Cache', isCached ? 'HIT' : 'MISS');
    res.setHeader('X-Cache-Key', cacheKey);
    res.json(analyticsData);
  } catch (error) {
    console.error('Admin Analytics Error:', error);
    res.status(500).json({ error: 'Failed to retrieve admin analytics' });
  }
};

/**
 * @desc    Get all users with search, role filter, pagination
 * @route   GET /api/v1/admin/users
 * @access  Private (Admin)
 */
const getAllUsers = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const { search, role, isSuspended, isPro } = req.query;
    const filter = {};

    if (search && search.trim()) {
      const regex = buildSafeSearchRegex(search);
      if (regex) {
        filter.$or = [
          { fullName: regex },
          { email: regex },
          { phone: regex },
          { referralCode: regex }
        ];
      }
    }

    if (role && role !== 'all') {
      if (role === 'Admin') {
        filter.$or = [{ role: 'Admin' }, { isAdmin: true }, { role: 'super_admin' }];
      } else {
        filter.role = role;
      }
    }

    if (isSuspended !== undefined && isSuspended !== '') {
      filter.isSuspended = isSuspended === 'true';
    }

    if (isPro !== undefined && isPro !== '') {
      filter.isPro = isPro === 'true';
    }

    const [totalUsers, usersList] = await Promise.all([
      User.countDocuments(filter),
      User.find(filter)
        .select('-passwordHash')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    // Enhance each user with shipment counts
    const userIds = usersList.map(u => u._id);
    const shipmentCounts = await Shipment.aggregate([
      { $match: { senderId: { $in: userIds } } },
      { $group: { _id: '$senderId', total: { $sum: 1 }, gmv: { $sum: '$amount' } } }
    ]);

    const countMap = {};
    shipmentCounts.forEach(c => {
      countMap[c._id.toString()] = { count: c.total, gmv: c.gmv };
    });

    const enrichedUsers = usersList.map(u => ({
      ...u,
      bankDetails: maskBankDetails(u.bankDetails),
      shipmentCount: countMap[u._id.toString()]?.count || 0,
      totalGmv: countMap[u._id.toString()]?.gmv || 0
    }));

    res.json({
      success: true,
      total: totalUsers,
      page,
      limit,
      totalPages: Math.ceil(totalUsers / limit),
      users: enrichedUsers
    });
  } catch (error) {
    console.error('Admin GetAllUsers Error:', error);
    res.status(500).json({ error: 'Failed to retrieve users' });
  }
};

/**
 * @desc    Get detailed user information + activity
 * @route   GET /api/v1/admin/users/:id
 * @access  Private (Admin)
 */
const getUserById = async (req, res) => {
  try {
    const user = await User.findById(req.params.id).select('-passwordHash -totpSecret').lean();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    user.bankDetails = maskBankDetails(user.bankDetails);

    const [sentShipments, claimsFiled, auditHistory] = await Promise.all([
      Shipment.find({ senderId: user._id }).sort({ createdAt: -1 }).limit(20).lean(),
      Claim.find({ filedBy: user._id }).sort({ createdAt: -1 }).limit(50).lean(),
      AuditLog.find({ targetId: user._id.toString() }).sort({ createdAt: -1 }).limit(15).lean()
    ]);

    res.json({
      success: true,
      user,
      activity: {
        sentShipments,
        claimsFiled,
        auditHistory
      }
    });
  } catch (error) {
    console.error('Admin GetUserById Error:', error);
    res.status(500).json({ error: 'Failed to retrieve user details' });
  }
};

/**
 * @desc    Suspend or Ban a User
 * @route   PUT /api/v1/admin/users/:id/suspend
 * @access  Private (Admin)
 */
const suspendUser = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin', 'support_admin'])) return;

    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid ticket ID' });
    }
    const { reason } = req.body;
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user._id.toString() === req.user._id.toString()) {
      return res.status(403).json({ error: 'Cannot suspend your own administrator account' });
    }
    if (user.email === 'kartickdas6289@gmail.com') {
      return res.status(403).json({ error: 'Cannot suspend primary Super Admin account' });
    }
    if (
      (user.role === 'super_admin' || user.adminRole === 'super_admin' || user.isAdmin || user.role === 'Admin') &&
      req.user?.adminRole !== 'super_admin' &&
      req.user?.role !== 'super_admin'
    ) {
      return res.status(403).json({ error: 'Super Admin privilege required to suspend an administrator account' });
    }

    user.isSuspended = true;
    user.suspendedReason = (reason && reason.trim()) || 'Administrative suspension: Terms violation / Suspicious activity';
    user.suspendedAt = new Date();
    user.tokenVersion = (user.tokenVersion || 0) + 1;
    await user.save();

    await logAudit(req, 'SUSPEND_USER', 'User', user._id, {
      userEmail: user.email,
      fullName: user.fullName,
      reason: user.suspendedReason
    });

    // Notify user
    await createNotification(
      user._id,
      'gavel',
      'Account Suspended',
      `Your account has been restricted by platform administration. Reason: ${user.suspendedReason}. Contact support@securekaro.in for assistance.`,
      'alert'
    );

    res.json({
      success: true,
      message: `User ${user.email} suspended successfully`,
      user: {
        id: user._id,
        email: user.email,
        isSuspended: user.isSuspended,
        suspendedReason: user.suspendedReason,
        suspendedAt: user.suspendedAt
      }
    });
  } catch (error) {
    console.error('Admin SuspendUser Error:', error);
    res.status(500).json({ error: 'Failed to suspend user' });
  }
};

/**
 * @desc    Unsuspend / Re-activate User
 * @route   PUT /api/v1/admin/users/:id/unsuspend
 * @access  Private (Admin)
 */
const unsuspendUser = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin', 'support_admin'])) return;

    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid ticket ID' });
    }
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    user.isSuspended = false;
    user.suspendedReason = '';
    user.suspendedAt = null;
    await user.save();

    await logAudit(req, 'UNSUSPEND_USER', 'User', user._id, {
      userEmail: user.email,
      fullName: user.fullName
    });

    // Notify user
    await createNotification(
      user._id,
      'verified',
      'Account Re-activated',
      'Your SecureKaro account privileges have been restored. You may now continue transacting securely.',
      'confirmed'
    );

    res.json({
      success: true,
      message: `User ${user.email} reactivated successfully`,
      user: {
        id: user._id,
        email: user.email,
        isSuspended: user.isSuspended
      }
    });
  } catch (error) {
    console.error('Admin UnsuspendUser Error:', error);
    res.status(500).json({ error: 'Failed to unsuspend user' });
  }
};

/**
 * @desc    Update User Role or Administrative Privileges
 * @route   PUT /api/v1/admin/users/:id/role
 * @access  Private (Super Admin)
 */
const updateUserRole = async (req, res) => {
  try {
    if (req.user?.adminRole !== 'super_admin' && req.user?.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied: Super Admin privilege required to modify user roles.' });
    }
    const { role, isAdmin, adminRole, isPro } = req.body;
    const user = await User.findById(req.params.id);

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    if (user._id.toString() === req.user._id.toString()) {
      return res.status(403).json({ error: 'Administrators cannot modify their own role or privileges' });
    }
    if (user.email === 'kartickdas6289@gmail.com' && req.user.email !== 'kartickdas6289@gmail.com') {
      return res.status(403).json({ error: 'Primary Super Administrator role cannot be modified' });
    }

    const prevRole = { role: user.role, isAdmin: user.isAdmin, adminRole: user.adminRole, isPro: user.isPro };

    if (
      (role && ['Admin', 'super_admin'].includes(role)) ||
      isAdmin === true ||
      Boolean(adminRole)
    ) {
      return res.status(403).json({
        error: 'Admin privileges are strictly restricted to the primary owner (kartickdas6289@gmail.com).'
      });
    }

    if (role && ['User', 'Supplier', 'Receiver'].includes(role)) {
      user.role = role;
    }

    if (isAdmin === false) {
      user.isAdmin = false;
      user.adminRole = undefined;
    }

    if (isPro !== undefined) {
      user.isPro = Boolean(isPro);
      user.proPlan = user.isPro ? 'Pro' : 'Standard';
      if (user.isPro) user.proUpgradedAt = new Date();
    }

    await user.save();

    await logAudit(req, 'UPDATE_USER_ROLE', 'User', user._id, {
      userEmail: user.email,
      previous: prevRole,
      updated: { role: user.role, isAdmin: user.isAdmin, adminRole: user.adminRole, isPro: user.isPro }
    });

    res.json({
      success: true,
      message: `User role/privileges updated for ${user.email}`,
      user: {
        id: user._id,
        email: user.email,
        role: user.role,
        isAdmin: user.isAdmin,
        adminRole: user.adminRole,
        isPro: user.isPro
      }
    });
  } catch (error) {
    console.error('Admin UpdateUserRole Error:', error);
    res.status(500).json({ error: 'Failed to update user role' });
  }
};

/**
 * @desc    Get All Shipments with comprehensive filters & pagination
 * @route   GET /api/v1/admin/shipments
 * @access  Private (Admin)
 */
const getAllShipments = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 20));
    const skip = (page - 1) * limit;

    const { search, status, carrier, isDisputed, minAmount, maxAmount } = req.query;
    const filter = {};

    if (search && search.trim()) {
      const regex = buildSafeSearchRegex(search);
      if (regex) {
        filter.$or = [
          { shipmentId: regex },
          { trackingNumber: regex },
          { receiverName: regex },
          { receiverPhone: regex },
          { receiverCity: regex },
          { itemDescription: regex }
        ];
      }
    }

    if (status && status !== 'all') {
      filter.status = status;
    }

    if (carrier && carrier !== 'all') {
      filter.carrierName = carrier;
    }

    if (isDisputed === 'true') {
      const disputeCond = [{ status: 'Locked' }, { escrowStage: -1 }];
      if (filter.$or) {
        filter.$and = [{ $or: filter.$or }, { $or: disputeCond }];
        delete filter.$or;
      } else {
        filter.$or = disputeCond;
      }
    }

    if (minAmount || maxAmount) {
      filter.amount = {};
      if (minAmount) filter.amount.$gte = Number(minAmount);
      if (maxAmount) filter.amount.$lte = Number(maxAmount);
    }

    const [totalShipments, shipments] = await Promise.all([
      Shipment.countDocuments(filter),
      Shipment.find(filter)
        .select('-parcelPhoto -defectPhoto')
        .populate('senderId', 'fullName email phone isPro')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    res.json({
      success: true,
      total: totalShipments,
      page,
      limit,
      totalPages: Math.ceil(totalShipments / limit),
      shipments
    });
  } catch (error) {
    console.error('Admin GetAllShipments Error:', error);
    res.status(500).json({ error: 'Failed to retrieve shipments' });
  }
};

/**
 * @desc    Admin Shipment Status Manual Override
 * @route   PUT /api/v1/admin/shipments/:id/override-status
 * @access  Private (Admin)
 */
const overrideShipmentStatus = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { newStatus, notes } = req.body;
    const shipment = await Shipment.findOne({
      $or: [
        { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null },
        { shipmentId: req.params.id.toUpperCase() }
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    const ALLOWED_OVERRIDE_STATUSES = [
      'Awaiting Payment',
      'Pending Pickup',
      'In Transit',
      'Out for Delivery',
      'Delivered',
      'Undelivered',
      'Return Requested',
      'Cancelled',
      'Refunded',
      'Released'
    ];
    if (!ALLOWED_OVERRIDE_STATUSES.includes(newStatus)) {
      return res.status(400).json({ error: `Invalid shipment status: ${newStatus}` });
    }
    const TERMINAL_STATUSES = ['Released', 'Refunded', 'Returned & Refunded', 'Cancelled'];
    if (TERMINAL_STATUSES.includes(shipment.status)) {
      return res.status(409).json({ error: `Cannot override a terminal shipment in '${shipment.status}' status.` });
    }

    const oldStatus = shipment.status;
    shipment.status = newStatus;

    if (newStatus === 'Delivered') {
      shipment.deliveryDate = new Date();
      shipment.deliveredAt = new Date();
      shipment.escrowStage = Math.max(shipment.escrowStage, 4);
      // Auto-set confirmation window (24h)
      if (!shipment.confirmationWindowExpiresAt) {
        shipment.confirmationWindowExpiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
      }
    } else if (newStatus === 'In Transit') {
      shipment.escrowStage = Math.max(shipment.escrowStage, 3);
    } else if (newStatus === 'Released') {
      return res.status(400).json({ error: 'Use Force Release Escrow endpoint to release funds so wallet & ledger stay in sync.' });
    } else if (newStatus === 'Refunded' || newStatus === 'Cancelled') {
      shipment.escrowStage = -2;
    }

    await shipment.save();

    await logAudit(req, 'STATUS_OVERRIDE', 'Shipment', shipment.shipmentId, {
      oldStatus,
      newStatus,
      notes: notes || 'Admin manual status override'
    });

    // Notify parties
    const notifyMsg = `Administrative status update for order #${shipment.shipmentId}: changed from "${oldStatus}" to "${newStatus}". Notes: ${notes || 'Updated by Operations Team'}`;
    await createNotification(shipment.senderId, 'sync', `Status Override: ${shipment.shipmentId}`, notifyMsg, 'shipping', shipment.shipmentId);

    // If receiver user exists, notify receiver as well
    const receiver = await User.findOne({ phone: shipment.receiverPhone });
    if (receiver) {
      await createNotification(receiver._id, 'sync', `Status Override: ${shipment.shipmentId}`, notifyMsg, 'shipping', shipment.shipmentId);
    }

    res.json({
      success: true,
      message: `Shipment #${shipment.shipmentId} status updated to ${newStatus}`,
      shipment
    });
  } catch (error) {
    console.error('Admin OverrideShipmentStatus Error:', error);
    res.status(500).json({ error: 'Failed to override status' });
  }
};

/**
 * @desc    Force Release Escrow Principal to Supplier (Master Admin Key)
 * @route   POST /api/v1/admin/shipments/:id/force-release
 * @access  Private (Admin)
 */
const forceReleaseEscrow = async (req, res) => {
  try {
    if (!['super_admin', 'finance_admin', 'operations_admin'].includes(req.user?.adminRole) && req.user?.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied: Finance or Operations Admin privilege required.' });
    }
    const { reason } = req.body;
    const shipment = await Shipment.findOne({
      $or: [
        { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null },
        { shipmentId: req.params.id.toUpperCase() }
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    if (shipment.escrowStage === 6 && shipment.status === 'Released') {
      return res.status(400).json({ error: 'Order payment has already been disbursed' });
    }
    if (['Refunded', 'Returned & Refunded', 'Cancelled'].includes(shipment.status) || shipment.escrowStage === -2) {
      return res.status(400).json({ error: `Cannot release escrow for shipment in '${shipment.status}' status.` });
    }

    // Guard against force-releasing paid_offline / unpaid prepaid orders BEFORE mutating shipment state
    const modeLower = String(shipment.paymentMode || '').toLowerCase();
    const isDirectOffline = modeLower === 'paid_offline';
    const hasOnlinePayment = Boolean(shipment.receiverPaymentDone || shipment.cashfreePaymentId || shipment.cashfreeOrderId);
    if (isDirectOffline || (modeLower !== 'cod' && !hasOnlinePayment)) {
      return res.status(400).json({
        error: 'Cannot force-release escrow for a direct offline or unfunded online shipment.'
      });
    }

    const principal = Number(shipment.amount) || 0;
    const previousStatus = shipment.status;
    const now = new Date();

    // Atomic transition: guard against concurrent release/refund
    const updatedShipment = await Shipment.findOneAndUpdate(
      {
        _id: shipment._id,
        status: { $nin: ['Released', 'Refunded', 'Returned & Refunded', 'Cancelled'] },
        escrowStage: { $nin: [6, -2] }
      },
      {
        $set: {
          status: 'Released',
          escrowStage: 6,
          principalDisbursedToSupplier: principal,
          // NOTE: Do NOT zero gatewayFeeDeducted / gatewayFeeRate here.
          confirmationWindowClosed: true,
          withdrawableAt: now
        }
      },
      { new: true }
    );
    if (!updatedShipment) {
      return res.status(409).json({ error: 'Escrow state changed or already settled.' });
    }

    // Credit supplier wallet balance atomically if seller exists
    const supplier = shipment.senderId
      ? await User.findOneAndUpdate(
          { _id: shipment.senderId },
          { $inc: { walletBalance: principal } },
          { new: true }
        )
      : null;
    if (supplier) {
      const balAfter = Number(supplier.walletBalance) || 0;
      const balBefore = parseFloat((balAfter - principal).toFixed(2));
      try {
        await WalletTransaction.create({
          userId: supplier._id,
          sellerId: supplier._id,
          type: 'credit',
          amount: principal,
          source: 'escrow_settlement',
          idempotencyKey: `ADMIN_FORCE_RELEASE_${shipment.shipmentId}`,
          description: `Admin force-release escrow for #${shipment.shipmentId}`,
          balanceBefore: balBefore,
          balanceAfter: balAfter,
          status: 'success',
          metadata: { shipmentId: shipment.shipmentId, reason }
        });
      } catch (nonFatalErr) {
  console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
}
    }

    // If there were any active claims for this shipment, mark them resolved
    await Claim.updateMany(
      { shipmentId: shipment.shipmentId, status: 'Under Review' },
      { 
        status: 'Rejected',
        arbitratorNotes: `Force released by Admin: ${reason || 'Decision in favor of merchant. Payment disbursed.'}` 
      }
    );

    await logAudit(req, 'FORCE_RELEASE_ESCROW', 'Shipment', shipment.shipmentId, {
      principal,
      previousStatus,
      reason: reason || 'Admin executive force release override',
      supplierEmail: supplier?.email
    });

    const formattedAmount = `₹${new Intl.NumberFormat('en-IN').format(principal)}`;

    // Create notifications
    if (supplier) {
      await createNotification(
        supplier._id,
        'payments',
        `Admin Force-Release Cleared: ${shipment.shipmentId}`,
        `Administrative resolution: Funds of ${formattedAmount} for order #${shipment.shipmentId} have been disbursed to your wallet. Reason: ${reason || 'Executive release approved'}.`,
        'payment',
        shipment.shipmentId
      );
    }

    const receiver = await User.findOne({ phone: shipment.receiverPhone });
    if (receiver) {
      await createNotification(
        receiver._id,
        'info',
        `Order Settled: ${shipment.shipmentId}`,
        `Order #${shipment.shipmentId} funds (${formattedAmount}) were finalized and disbursed to the merchant after administrative review. Reason: ${reason || 'Resolution complete'}.`,
        'confirmed',
        shipment.shipmentId
      );
    }

    res.json({
      success: true,
      message: `Payment for #${shipment.shipmentId} successfully force-released (${formattedAmount})`,
      shipment
    });
  } catch (error) {
    console.error('Admin ForceReleaseEscrow Error:', error);
    res.status(500).json({ error: 'Failed to force release payment' });
  }
};

/**
 * @desc    Force Refund Escrow Principal to Buyer (Master Admin Key)
 * @route   POST /api/v1/admin/shipments/:id/force-refund
 * @access  Private (Admin)
 */
const forceRefundEscrow = async (req, res) => {
  try {
    if (!['super_admin', 'finance_admin', 'operations_admin'].includes(req.user?.adminRole) && req.user?.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied: Finance or Operations Admin privilege required.' });
    }
    const { reason } = req.body;
    const shipment = await Shipment.findOne({
      $or: [
        { _id: mongoose.isValidObjectId(req.params.id) ? req.params.id : null },
        { shipmentId: req.params.id.toUpperCase() }
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    if (shipment.status === 'Refunded' || shipment.escrowStage === -2) {
      return res.status(400).json({ error: 'Shipment has already been refunded' });
    }
    if (shipment.status === 'Released' || shipment.escrowStage === 6) {
      return res.status(400).json({ error: 'Cannot refund a shipment whose escrow has already been released.' });
    }

    const principal = Number(shipment.amount) || 0;
    const previousStatus = shipment.status;
    const isOnlineEscrow = !['cod', 'paid_offline'].includes(shipment.paymentMode);

    // Atomic refund transition
    const updatedShipment = await Shipment.findOneAndUpdate(
      {
        _id: shipment._id,
        status: { $nin: ['Refunded', 'Released'] },
        escrowStage: { $nin: [-2, 6] }
      },
      {
        $set: {
          status: 'Refunded',
          escrowStage: -2,
          ...(isOnlineEscrow ? { principalRefundedToReceiver: principal } : {})
        }
      },
      { new: true }
    );
    if (!updatedShipment) {
      return res.status(409).json({ error: 'Escrow state changed or already settled.' });
    }

    // Credit receiver wallet atomically only for funded online escrow orders (never COD / paid_offline)
    let receiver = await User.findOne({ phone: shipment.receiverPhone });
    if (!receiver && shipment.receiverPhone) {
      const sanitized = shipment.receiverPhone.replace(/\D/g, '').slice(-10);
      receiver = await User.findOne({
        $or: [{ phone: sanitized }, { phone: `+91${sanitized}` }]
      });
    }

    if (isOnlineEscrow && receiver && principal > 0) {
      try {
        const { recordDirectBuyerRefundPayout } = loadMod('services', 'escrow');
        await recordDirectBuyerRefundPayout({
          shipment,
          receiver,
          amount: principal,
          idempotencyKey: `ADMIN_FORCE_REFUND_${shipment.shipmentId}`,
          description: `Admin force-refund escrow for #${shipment.shipmentId}`,
          metadata: { shipmentId: shipment.shipmentId, reason }
        });
      } catch (nonFatalErr) {
        console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
      }
    }

    // Mark active claims as Approved for buyer
    await Claim.updateMany(
      { shipmentId: shipment.shipmentId, status: 'Under Review' },
      { 
        status: 'Approved',
        arbitratorNotes: `Force refunded to buyer by Admin: ${reason || 'Claim upheld. 100% refund credited.'}` 
      }
    );

    await logAudit(req, 'FORCE_REFUND_ESCROW', 'Shipment', shipment.shipmentId, {
      principal,
      previousStatus,
      reason: reason || 'Admin executive force refund override',
      receiverPhone: shipment.receiverPhone,
      receiverCredited: !!receiver
    });

    const formattedAmount = `₹${new Intl.NumberFormat('en-IN').format(principal)}`;

    // Notify Receiver
    if (receiver) {
      await createNotification(
        receiver._id,
        'verified',
        `Admin Force-Refund Cleared: ${shipment.shipmentId}`,
        `Administrative resolution: Full refund of ${formattedAmount} for order #${shipment.shipmentId} has been credited to your wallet balance. Reason: ${reason || 'Claim approved'}.`,
        'payment',
        shipment.shipmentId
      );
    }

    // Notify Supplier
    await createNotification(
      shipment.senderId,
      'alert',
      `Order Refunded: ${shipment.shipmentId}`,
      `Order #${shipment.shipmentId} payment (${formattedAmount}) was refunded to the buyer following administrative intervention. Reason: ${reason || 'Claim upheld'}.`,
      'alert',
      shipment.shipmentId
    );

    res.json({
      success: true,
      message: `Payment for #${shipment.shipmentId} successfully refunded (${formattedAmount})`,
      shipment,
      refundedAmount: principal,
      creditedToWallet: !!receiver
    });
  } catch (error) {
    console.error('Admin ForceRefundEscrow Error:', error);
    res.status(500).json({ error: 'Failed to force refund payment' });
  }
};

/**
 * @desc    Get All Dispute Claims & Locked Escrows
 * @route   GET /api/v1/admin/disputes
 * @access  Private (Admin)
 */
const getAllDisputes = async (req, res) => {
  try {
    const { status } = req.query;
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const skip = (page - 1) * limit;

    const filter = {};
    if (status && status !== 'all') {
      filter.status = status;
    }

    const claims = await Claim.find(filter)
      .populate('filedBy', 'fullName email phone role')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    // Map shipment details for each claim
    const shipmentIds = claims.map(c => c.shipmentId);
    const shipments = await Shipment.find({ shipmentId: { $in: shipmentIds } })
      .populate('senderId', 'fullName email phone')
      .lean();

    const shipmentMap = {};
    shipments.forEach(s => {
      shipmentMap[s.shipmentId] = s;
    });

    const enrichedClaims = claims.map(c => ({
      ...c,
      shipment: shipmentMap[c.shipmentId] || null
    }));

    // Also find any shipments locked without an explicit claim (bounded)
    const lockedShipments = await Shipment.find({
      $or: [{ status: 'Locked' }, { escrowStage: -1 }],
      shipmentId: { $nin: shipmentIds }
    })
      .populate('senderId', 'fullName email phone')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    res.json({
      success: true,
      totalClaims: enrichedClaims.length,
      claims: enrichedClaims,
      unclaimedLockedShipments: lockedShipments
    });
  } catch (error) {
    console.error('Admin GetAllDisputes Error:', error);
    res.status(500).json({ error: 'Failed to retrieve disputes' });
  }
};

/**
 * @desc    Resolve Dispute / Arbitration
 * @route   POST /api/v1/admin/disputes/:id/resolve
 * @access  Private (Admin)
 */
const resolveDispute = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'finance_admin', 'operations_admin'], 'Access denied: Finance or Operations Admin privilege required.')) return;
    const { decision, arbitratorNotes, splitSupplierAmount, splitReceiverAmount } = req.body;
    const notes = arbitratorNotes || `Arbitration resolved in favor of ${decision}`;

    if (!['favor_seller', 'favor_buyer', 'split'].includes(decision)) {
      return res.status(400).json({ error: 'Invalid decision type. Choose: favor_seller, favor_buyer, or split' });
    }

    const sellerAmt = Number(splitSupplierAmount) || 0;
    const buyerAmt = Number(splitReceiverAmount) || 0;
    if (decision === 'split' && (sellerAmt < 0 || buyerAmt < 0 || !Number.isFinite(sellerAmt) || !Number.isFinite(buyerAmt))) {
      return res.status(400).json({ error: 'Split amounts must be non-negative.' });
    }

    const existingClaim = await Claim.findOne({ _id: req.params.id, status: 'Under Review' });
    if (!existingClaim) {
      return res.status(409).json({ error: 'Dispute claim not found or already resolved.' });
    }

    const shipment = await Shipment.findOne({ shipmentId: existingClaim.shipmentId.toUpperCase() });
    if (!shipment) {
      return res.status(404).json({ error: 'Associated shipment not found' });
    }

    const principal = Number(shipment.amount) || 0;
    if (decision === 'split' && sellerAmt + buyerAmt > principal) {
      return res.status(400).json({ error: `Invalid split amounts (seller: ₹${sellerAmt}, buyer: ₹${buyerAmt}, principal: ₹${principal})` });
    }

    const claimNotes = decision === 'split'
      ? `Split Settlement: ₹${sellerAmt} to Seller, ₹${buyerAmt} to Buyer. ${notes}`
      : notes;

    const claim = await Claim.findOneAndUpdate(
      { _id: req.params.id, status: 'Under Review' },
      {
        $set: {
          status: decision === 'favor_seller' ? 'Rejected' : 'Approved',
          arbitratorNotes: claimNotes
        }
      },
      { new: true }
    );

    if (!claim) {
      return res.status(409).json({ error: 'Dispute claim not found or already resolved.' });
    }

    const findReceiver = async () => {
      let r = await User.findOne({ phone: shipment.receiverPhone });
      if (!r && shipment.receiverPhone) {
        const sanitized = shipment.receiverPhone.replace(/\D/g, '').slice(-10);
        r = await User.findOne({ $or: [{ phone: sanitized }, { phone: `+91${sanitized}` }] });
      }
      return r;
    };

    const escrowGuard = {
      _id: shipment._id,
      status: { $nin: ['Released', 'Refunded', 'Returned & Refunded', 'Cancelled'] },
      escrowStage: { $nin: [6, -2] }
    };

    let updatedShipment = shipment;

    if (decision === 'favor_seller') {
      updatedShipment = await Shipment.findOneAndUpdate(
        escrowGuard,
        {
          $set: {
            status: 'Released',
            escrowStage: 6,
            principalDisbursedToSupplier: principal,
            confirmationWindowClosed: true
          }
        },
        { new: true }
      );
      if (!updatedShipment) {
        return res.status(409).json({ error: 'Escrow state changed or already settled.' });
      }

      const supplier = shipment.senderId
        ? await User.findOneAndUpdate({ _id: shipment.senderId }, { $inc: { walletBalance: principal } }, { new: true })
        : null;
      if (supplier && principal > 0) {
        const balAfter = Number(supplier.walletBalance) || 0;
        try {
          await WalletTransaction.create({
            userId: supplier._id,
            sellerId: supplier._id,
            type: 'credit',
            amount: principal,
            source: 'escrow_settlement',
            idempotencyKey: `DISPUTE_SELLER_${claim._id}_${shipment.shipmentId}`,
            description: `Dispute resolved in favor of seller for #${shipment.shipmentId}`,
            balanceBefore: parseFloat((balAfter - principal).toFixed(2)),
            balanceAfter: balAfter,
            status: 'success',
            metadata: { shipmentId: shipment.shipmentId, claimId: claim.claimId }
          });
        } catch (nonFatalErr) {
  console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
}
      }

      await logAudit(req, 'RESOLVE_DISPUTE', 'Claim', claim.claimId, {
        decision: 'favor_seller',
        shipmentId: shipment.shipmentId,
        amount: principal,
        notes
      });

      await createNotification(
        shipment.senderId,
        'gavel',
        `Dispute Resolved in Your Favor: ${shipment.shipmentId}`,
        `Platform arbitrator ruled in your favor for #${shipment.shipmentId}. Payment of ₹${principal} released to your wallet. Notes: ${notes}`,
        'payment',
        shipment.shipmentId
      );

      const receiver = await findReceiver();
      if (receiver) {
        await createNotification(
          receiver._id,
          'gavel',
          `Dispute Decision: ${shipment.shipmentId}`,
          `Your claim for #${shipment.shipmentId} was reviewed and closed by the arbitration team. Arbitrator Notes: ${notes}`,
          'alert',
          shipment.shipmentId
        );
      }
    } else if (decision === 'favor_buyer') {
      updatedShipment = await Shipment.findOneAndUpdate(
        escrowGuard,
        {
          $set: {
            status: 'Refunded',
            escrowStage: -2,
            principalRefundedToReceiver: principal
          }
        },
        { new: true }
      );
      if (!updatedShipment) {
        return res.status(409).json({ error: 'Escrow state changed or already settled.' });
      }

      const receiver = await findReceiver();
      if (receiver && principal > 0) {
        try {
          const { recordDirectBuyerRefundPayout } = loadMod('services', 'escrow');
          await recordDirectBuyerRefundPayout({
            shipment,
            receiver,
            amount: principal,
            idempotencyKey: `DISPUTE_BUYER_${claim._id}_${shipment.shipmentId}`,
            description: `Dispute refund for #${shipment.shipmentId}`,
            metadata: { shipmentId: shipment.shipmentId, claimId: claim.claimId }
          });
        } catch (nonFatalErr) {
          console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
        }
      }

      await logAudit(req, 'RESOLVE_DISPUTE', 'Claim', claim.claimId, {
        decision: 'favor_buyer',
        shipmentId: shipment.shipmentId,
        amount: principal,
        notes
      });

      if (receiver) {
        await createNotification(
          receiver._id,
          'gavel',
          `Dispute Upheld — Refund Issued: ${shipment.shipmentId}`,
          `Platform arbitrator ruled in your favor for claim #${claim.claimId}. Full refund of ₹${principal} credited to your wallet. Notes: ${notes}`,
          'payment',
          shipment.shipmentId
        );
      }

      await createNotification(
        shipment.senderId,
        'gavel',
        `Dispute Decision: ${shipment.shipmentId}`,
        `Claim #${claim.claimId} on parcel #${shipment.shipmentId} was upheld in favor of the buyer. Order funds refunded. Notes: ${notes}`,
        'alert',
        shipment.shipmentId
      );
    } else if (decision === 'split') {
      updatedShipment = await Shipment.findOneAndUpdate(
        escrowGuard,
        {
          $set: {
            status: 'Released',
            escrowStage: 6,
            principalDisbursedToSupplier: sellerAmt,
            principalRefundedToReceiver: buyerAmt,
            confirmationWindowClosed: true
          }
        },
        { new: true }
      );
      if (!updatedShipment) {
        return res.status(409).json({ error: 'Escrow state changed or already settled.' });
      }

      const supplier = (shipment.senderId && sellerAmt > 0)
        ? await User.findOneAndUpdate({ _id: shipment.senderId }, { $inc: { walletBalance: sellerAmt } }, { new: true })
        : (shipment.senderId ? await User.findById(shipment.senderId) : null);
      if (supplier && sellerAmt > 0) {
        const balAfter = Number(supplier.walletBalance) || 0;
        try {
          await WalletTransaction.create({
            userId: supplier._id,
            sellerId: supplier._id,
            type: 'credit',
            amount: sellerAmt,
            source: 'escrow_settlement',
            idempotencyKey: `DISPUTE_SPLIT_SELLER_${claim._id}_${shipment.shipmentId}`,
            description: `Dispute split settlement (seller) for #${shipment.shipmentId}`,
            balanceBefore: parseFloat((balAfter - sellerAmt).toFixed(2)),
            balanceAfter: balAfter,
            status: 'success',
            metadata: { shipmentId: shipment.shipmentId, claimId: claim.claimId }
          });
        } catch (nonFatalErr) {
  console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
}
      }

      const receiver = await findReceiver();
      if (receiver && buyerAmt > 0) {
        try {
          const { recordDirectBuyerRefundPayout } = loadMod('services', 'escrow');
          await recordDirectBuyerRefundPayout({
            shipment,
            receiver,
            amount: buyerAmt,
            idempotencyKey: `DISPUTE_SPLIT_BUYER_${claim._id}_${shipment.shipmentId}`,
            description: `Dispute split settlement (buyer) for #${shipment.shipmentId}`,
            metadata: { shipmentId: shipment.shipmentId, claimId: claim.claimId }
          });
        } catch (nonFatalErr) {
          console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
        }
      }

      await logAudit(req, 'RESOLVE_DISPUTE', 'Claim', claim.claimId, {
        decision: 'split',
        shipmentId: shipment.shipmentId,
        splitSupplierAmount: sellerAmt,
        splitReceiverAmount: buyerAmt,
        notes
      });

      if (supplier) {
        await createNotification(
          supplier._id,
          'gavel',
          `Dispute Split Settlement: ${shipment.shipmentId}`,
          `Arbitration reached a split settlement for #${shipment.shipmentId}. You received ₹${sellerAmt}. Notes: ${notes}`,
          'payment',
          shipment.shipmentId
        );
      }

      if (receiver) {
        await createNotification(
          receiver._id,
          'gavel',
          `Dispute Split Settlement: ${shipment.shipmentId}`,
          `Arbitration reached a split settlement for #${shipment.shipmentId}. You were refunded ₹${buyerAmt}. Notes: ${notes}`,
          'payment',
          shipment.shipmentId
        );
      }
    }

    res.json({
      success: true,
      message: `Dispute claim #${claim.claimId} resolved (${decision})`,
      claim,
      shipment: updatedShipment
    });
  } catch (error) {
    console.error('Admin ResolveDispute Error:', error);
    res.status(500).json({ error: 'Failed to resolve dispute' });
  }
};

/**
 * @desc    Get Detailed Financial Ledger & Monthly Volumes
 * @route   GET /api/v1/admin/finance/summary
 * @access  Private (Admin)
 */
const getFinancialSummary = async (req, res) => {
  try {
    const cacheKey = cacheManager.generateKey('admin:finance', { view: 'summary' });
    const isCached = cacheManager.memoryStore.has(cacheKey);

    const finPayload = await cacheManager.getOrSet(cacheKey, async () => {
      const [monthlyAggregates, topSuppliers, totalWalletHoldings] = await Promise.all([
        Shipment.aggregate([
          {
            $group: {
              _id: {
                year: { $year: '$createdAt' },
                month: { $month: '$createdAt' }
              },
              gmv: { $sum: '$amount' },
              count: { $sum: 1 },
              released: { $sum: '$principalDisbursedToSupplier' },
              fees: { $sum: '$gatewayFeeDeducted' }
            }
          },
          { $sort: { '_id.year': -1, '_id.month': -1 } },
          { $limit: 12 }
        ]),
        Shipment.aggregate([
          { $group: { _id: '$senderId', gmv: { $sum: '$amount' }, ordersCount: { $sum: 1 } } },
          { $sort: { gmv: -1 } },
          { $limit: 8 },
          {
            $lookup: {
              from: 'users',
              localField: '_id',
              foreignField: '_id',
              as: 'supplierInfo'
            }
          },
          { $unwind: { path: '$supplierInfo', preserveNullAndEmptyArrays: true } }
        ]),
        User.aggregate([
          {
            $group: {
              _id: null,
              totalWalletBalance: { $sum: '$walletBalance' },
              totalCashbackBalance: { $sum: '$cashbackBalance' },
              totalReferralCredits: { $sum: '$referralCredits' }
            }
          }
        ])
      ]);

      return {
        success: true,
        monthlyBreakdown: monthlyAggregates,
        topSuppliers: topSuppliers.map(s => ({
          supplierId: s._id,
          fullName: s.supplierInfo?.fullName || 'Unknown Merchant',
          email: s.supplierInfo?.email || '',
          phone: s.supplierInfo?.phone || '',
          isPro: s.supplierInfo?.isPro || false,
          gmv: s.gmv,
          ordersCount: s.ordersCount
        })),
        walletHoldings: totalWalletHoldings[0] || {
          totalWalletBalance: 0,
          totalCashbackBalance: 0,
          totalReferralCredits: 0
        }
      };
    }, 60, { tags: ['admin:finance'] });

    res.setHeader('X-Cache', isCached ? 'HIT' : 'MISS');
    res.setHeader('X-Cache-Key', cacheKey);
    res.json(finPayload);
  } catch (error) {
    console.error('Admin FinancialSummary Error:', error);
    res.status(500).json({ error: 'Failed to retrieve financial summary' });
  }
};



/**
 * @desc    Adjust User Wallet Balance (Credit or Debit with Audit Trail)
 * @route   POST /api/v1/admin/wallet/adjust
 * @access  Private (Admin)
 */
const adjustWalletBalance = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'finance_admin'], 'Access denied: Finance Admin or Super Admin privilege required.')) return;
    const { userId, type, amount, reason } = req.body;
    const numAmount = Number(amount);

    if (!userId || !['credit', 'debit'].includes(type) || !Number.isFinite(numAmount) || numAmount <= 0 || numAmount > 10000000) {
      return res.status(400).json({ error: 'Valid userId, type (credit|debit), and finite positive amount (<= 1,00,00,000) required' });
    }

    const delta = type === 'credit' ? numAmount : -numAmount;
    const filter = type === 'debit'
      ? { _id: userId, walletBalance: { $gte: numAmount } }
      : { _id: userId };

    const updatedUser = await User.findOneAndUpdate(
      filter,
      { $inc: { walletBalance: delta } },
      { new: true }
    );

    if (!updatedUser) {
      const existingUser = await User.findById(userId).select('walletBalance').lean();
      if (!existingUser) {
        return res.status(404).json({ error: 'User not found' });
      }
      return res.status(400).json({ error: `Cannot debit ₹${numAmount}. User wallet balance is only ₹${existingUser.walletBalance || 0}.` });
    }

    const newBalance = Number(updatedUser.walletBalance) || 0;
    const prevBalance = parseFloat((newBalance - delta).toFixed(2));

    try {
      await WalletTransaction.create({
        userId: updatedUser._id,
        sellerId: updatedUser._id,
        type,
        amount: numAmount,
        source: 'admin_adjustment',
        paymentGateway: 'admin',
        idempotencyKey: `ADMIN_WALLET_${updatedUser._id}_${Date.now()}`,
        description: reason || 'Administrative balance adjustment',
        balanceBefore: prevBalance,
        balanceAfter: newBalance,
        status: 'success'
      });
    } catch (nonFatalErr) {
  console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
}

    await logAudit(req, 'WALLET_ADJUST', 'Wallet', updatedUser._id, {
      userEmail: updatedUser.email,
      fullName: updatedUser.fullName,
      adjustmentType: type,
      amount: numAmount,
      prevBalance,
      newBalance,
      reason: reason || 'Administrative balance adjustment'
    });

    // Notify user
    const fmtAmt = `₹${new Intl.NumberFormat('en-IN').format(numAmount)}`;
    const fmtBal = `₹${new Intl.NumberFormat('en-IN').format(newBalance)}`;
    await createNotification(
      updatedUser._id,
      'wallet',
      `Wallet Balance ${type === 'credit' ? 'Credited' : 'Debited'}: ${fmtAmt}`,
      `Your SecureKaro wallet has been ${type === 'credit' ? 'credited with' : 'debited by'} ${fmtAmt}. Current balance: ${fmtBal}. Reason: ${reason || 'Administrative adjustment'}.`,
      'payment'
    );

    res.json({
      success: true,
      message: `Successfully ${type === 'credit' ? 'credited' : 'debited'} ${fmtAmt} for ${updatedUser.email}`,
      user: {
        id: updatedUser._id,
        email: updatedUser.email,
        walletBalance: updatedUser.walletBalance
      }
    });
  } catch (error) {
    console.error('Admin AdjustWallet Error:', error);
    res.status(500).json({ error: 'Failed to adjust wallet balance' });
  }
};

/**
 * @desc    Broadcast Notification to Platform Users
 * @route   POST /api/v1/admin/broadcast
 * @access  Private (Admin)
 */
const broadcastNotification = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { title, message, targetRole, icon, type } = req.body;

    if (!title || !message) {
      return res.status(400).json({ error: 'Title and message are required for broadcast' });
    }

    const filter = {};
    if (targetRole && targetRole !== 'all') {
      filter.role = targetRole;
    }

    const targetUsers = await User.find(filter, '_id');
    const userIds = targetUsers.map(u => u._id);

    const notificationDocs = userIds.map(uid => ({
      userId: uid,
      icon: icon || 'campaign',
      title: title.trim(),
      message: message.trim(),
      type: type || 'alert',
      read: false,
      createdAt: new Date()
    }));

    if (notificationDocs.length > 0) {
      await Notification.insertMany(notificationDocs);
    }

    await logAudit(req, 'BROADCAST_NOTIFICATION', 'Broadcast', targetRole || 'all', {
      title,
      message,
      targetRole: targetRole || 'all',
      recipientsCount: notificationDocs.length
    });

    res.json({
      success: true,
      message: `Broadcast message sent to ${notificationDocs.length} users successfully`,
      recipientsCount: notificationDocs.length
    });
  } catch (error) {
    console.error('Admin BroadcastNotification Error:', error);
    res.status(500).json({ error: 'Failed to broadcast notification' });
  }
};

/**
 * @desc    Get Compliance & Administrative Audit Logs
 * @route   GET /api/v1/admin/audit-logs
 * @access  Private (Admin)
 */
const getAuditLogs = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 25));
    const skip = (page - 1) * limit;

    const { action, targetType, search } = req.query;
    const filter = {};

    if (action && action !== 'all') {
      filter.action = action.toUpperCase();
    }

    if (targetType && targetType !== 'all') {
      filter.targetType = targetType;
    }

    if (search && search.trim()) {
      const regex = buildSafeSearchRegex(search);
      if (regex) {
        filter.$or = [
          { adminEmail: regex },
          { targetId: regex }
        ];
      }
    }

    const [totalLogs, logs] = await Promise.all([
      AuditLog.countDocuments(filter),
      AuditLog.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean()
    ]);

    res.json({
      success: true,
      total: totalLogs,
      page,
      limit,
      totalPages: Math.ceil(totalLogs / limit),
      logs
    });
  } catch (error) {
    console.error('Admin GetAuditLogs Error:', error);
    res.status(500).json({ error: 'Failed to retrieve audit logs' });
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
      if (val instanceof Date) val = val.toISOString();
      if (typeof val === 'object') val = JSON.stringify(val);
      let strVal = String(val);
      if (/^\s*[=+\-@]|[\t\r\n]/.test(strVal)) {
        strVal = `'${strVal}`;
      }
      val = strVal.replace(/"/g, '""');
      return `"${val}"`;
    }).join(',');
  });
  return [header, ...rows].join('\r\n');
};

/**
 * @desc    Get Detailed Single Shipment (Escrow, Ledger, Claims & Tracking)
 * @route   GET /api/v1/admin/shipments/:id
 * @access  Private (Admin)
 */
const getSingleShipment = async (req, res) => {
  try {
    const { id } = req.params;
    let shipment = null;

    if (mongoose.Types.ObjectId.isValid(id)) {
      shipment = await Shipment.findById(id).populate('senderId', 'fullName email phone address city state pincode bankDetails walletBalance').lean();
    }
    if (!shipment) {
      shipment = await Shipment.findOne({ shipmentId: id.toUpperCase() }).populate('senderId', 'fullName email phone address city state pincode bankDetails walletBalance').lean();
    }

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    if (shipment.senderId && shipment.senderId.bankDetails) {
      shipment.senderId.bankDetails = maskBankDetails(shipment.senderId.bankDetails);
    }
    if (shipment.receiverBankDetails) {
      shipment.receiverBankDetails = maskBankDetails(shipment.receiverBankDetails);
    }

    const [claims, journeys] = await Promise.all([
      Claim.find({ shipmentId: shipment.shipmentId }).populate('filedBy', 'fullName email phone').sort({ createdAt: -1 }).lean(),
      CarrierJourney ? CarrierJourney.find({ awbCode: shipment.awbCode }).sort({ timestamp: -1 }).lean() : []
    ]);

    res.json({
      success: true,
      shipment,
      claims,
      carrierJourneys: journeys || []
    });
  } catch (error) {
    console.error('Admin getSingleShipment error:', error);
    res.status(500).json({ error: 'Failed to retrieve shipment details' });
  }
};

/**
 * @desc    Admin Force Cancel Shipment (and refund buyer if funded)
 * @route   PUT /api/v1/admin/shipments/:id/cancel
 * @access  Private (Admin)
 */
const cancelShipmentAdmin = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { id } = req.params;
    const { reason } = req.body;

    const existing = await Shipment.findOne({
      $or: [
        { shipmentId: id.toUpperCase() },
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
      ]
    });

    if (!existing) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    if (existing.status === 'Cancelled') {
      return res.status(400).json({ error: 'Shipment is already cancelled' });
    }

    const previousStatus = existing.status;
    const wasEscrowHeld = existing.escrowStage >= 2 && existing.escrowStage < 6 && !['cod', 'paid_offline'].includes(existing.paymentMode);
    const refundAmount = (wasEscrowHeld && existing.amount > 0) ? Number(existing.amount) : 0;

    const shipment = await Shipment.findOneAndUpdate(
      { _id: existing._id, status: { $ne: 'Cancelled' } },
      {
        $set: {
          status: 'Cancelled',
          escrowStage: -1
        },
        ...(refundAmount > 0 ? { $inc: { principalRefundedToReceiver: refundAmount } } : {})
      },
      { new: true }
    );

    if (!shipment) {
      return res.status(409).json({ error: 'Shipment is already cancelled' });
    }

    // If escrow was held, refund receiver atomically
    if (refundAmount > 0) {
      const receiverDoc = await User.findOne({
        $or: [
          { phone: shipment.receiverPhone },
          { email: shipment.receiverEmail || '' }
        ]
      });

      if (receiverDoc) {
        try {
          const { recordDirectBuyerRefundPayout } = loadMod('services', 'escrow');
          await recordDirectBuyerRefundPayout({
            shipment,
            receiver: receiverDoc,
            amount: refundAmount,
            idempotencyKey: `ADMIN_CANCEL_REFUND_${shipment.shipmentId}`,
            description: `Admin cancelled order refund for shipment ${shipment.shipmentId}`,
            metadata: { shipmentId: shipment.shipmentId, reason }
          });
        } catch (nonFatalErr) {
          console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
        }
      }
    }

    await logAudit(req, 'CANCEL_SHIPMENT', 'Shipment', shipment.shipmentId, {
      previousStatus,
      reason: reason || 'Cancelled by Admin',
      refundedAmount: wasEscrowHeld ? shipment.amount : 0
    });

    if (shipment.senderId) {
      await createNotification(
        shipment.senderId,
        'Shipment Cancelled by Admin',
        `Shipment ${shipment.shipmentId} was cancelled by administrator. Reason: ${reason || 'Administrative action'}`,
        'alert'
      );
    }

    res.json({
      success: true,
      message: `Shipment ${shipment.shipmentId} cancelled successfully.`,
      shipment
    });
  } catch (error) {
    console.error('Admin cancelShipment error:', error);
    res.status(500).json({ error: 'Failed to cancel shipment' });
  }
};

/**
 * @desc    Admin Manually Mark Delivery Confirmed
 * @route   PUT /api/v1/admin/shipments/:id/confirm-delivery
 * @access  Private (Admin)
 */
const confirmDeliveryManually = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { id } = req.params;
    const { notes } = req.body;

    const shipment = await Shipment.findOne({
      $or: [
        { shipmentId: id.toUpperCase() },
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    shipment.status = 'Delivered';
    shipment.escrowStage = 4;
    shipment.inboxQrUsed = true;
    shipment.inboxQrConfirmMethod = 'manual';
    shipment.inboxQrConfirmedAt = new Date();

    await shipment.save();

    await logAudit(req, 'ADMIN_CONFIRM_DELIVERY', 'Shipment', shipment.shipmentId, {
      notes: notes || 'Delivery manually verified and confirmed by Admin'
    });

    if (shipment.senderId) {
      await createNotification(
        shipment.senderId,
        'Delivery Confirmed by Admin',
        `Admin confirmed physical delivery for shipment ${shipment.shipmentId}. Inspection/return window is now running.`,
        'info'
      );
    }

    res.json({
      success: true,
      message: `Delivery confirmed for shipment ${shipment.shipmentId}`,
      shipment
    });
  } catch (error) {
    console.error('Admin confirmDeliveryManually error:', error);
    res.status(500).json({ error: 'Failed to confirm delivery' });
  }
};

/**
 * @desc    Toggle Escrow Lock / Freeze
 * @route   PUT /api/v1/admin/shipments/:id/lock
 * @access  Private (Admin)
 */
const toggleShipmentLock = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin', 'finance_admin'])) return;
    const { id } = req.params;
    const { lock, reason } = req.body;

    const shipment = await Shipment.findOne({
      $or: [
        { shipmentId: id.toUpperCase() },
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    if (lock) {
      shipment.status = 'Locked';
      shipment.escrowStage = -5;
    } else {
      shipment.status = 'Delivered';
      shipment.escrowStage = 4;
    }

    await shipment.save();

    await logAudit(req, lock ? 'LOCK_ESCROW' : 'UNLOCK_ESCROW', 'Shipment', shipment.shipmentId, {
      reason: reason || (lock ? 'Order protection locked by admin' : 'Order protection unlocked by admin')
    });

    res.json({
      success: true,
      message: `Protection ${lock ? 'locked' : 'unlocked'} for shipment ${shipment.shipmentId}`,
      shipment
    });
  } catch (error) {
    console.error('Admin toggleShipmentLock error:', error);
    res.status(500).json({ error: 'Failed to toggle protection lock' });
  }
};

/**
 * @desc    Edit Shipment Data Fields (Receiver, Amount, Route)
 * @route   PUT /api/v1/admin/shipments/:id/edit-details
 * @access  Private (Admin)
 */
const editShipmentDetails = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { id } = req.params;
    const { receiverName, receiverPhone, amount, description, city } = req.body;

    const shipment = await Shipment.findOne({
      $or: [
        { shipmentId: id.toUpperCase() },
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    const previousData = {
      receiverName: shipment.receiverName,
      receiverPhone: shipment.receiverPhone,
      amount: shipment.amount,
      description: shipment.description,
      city: shipment.city
    };

    if (receiverName !== undefined) shipment.receiverName = String(receiverName).trim();
    if (receiverPhone !== undefined) shipment.receiverPhone = String(receiverPhone).trim();
    if (amount !== undefined && !isNaN(Number(amount))) shipment.amount = Math.max(0, Number(amount));
    if (description !== undefined) shipment.description = String(description).trim();
    if (city !== undefined) shipment.city = String(city).trim();

    await shipment.save();

    await logAudit(req, 'EDIT_SHIPMENT_DETAILS', 'Shipment', shipment.shipmentId, {
      previousData,
      updatedData: {
        receiverName: shipment.receiverName,
        receiverPhone: shipment.receiverPhone,
        amount: shipment.amount,
        description: shipment.description,
        city: shipment.city
      }
    });

    res.json({
      success: true,
      message: `Shipment ${shipment.shipmentId} details updated successfully`,
      shipment
    });
  } catch (error) {
    console.error('Admin editShipmentDetails error:', error);
    res.status(500).json({ error: 'Failed to edit shipment details' });
  }
};

/**
 * @desc    Manage In-Box Delivery QR Token (Regenerate or Invalidate)
 * @route   PUT /api/v1/admin/shipments/:id/inbox-qr
 * @access  Private (Admin)
 */
const manageInboxQr = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { id } = req.params;
    const { action } = req.body; // 'regenerate' | 'invalidate'

    const shipment = await Shipment.findOne({
      $or: [
        { shipmentId: id.toUpperCase() },
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    if (action === 'regenerate') {
      const crypto = require('crypto');
      const newToken = crypto.randomBytes(20).toString('hex');
      shipment.inboxQrToken = newToken;
      shipment.inboxQrGeneratedAt = new Date();
      shipment.inboxQrUsed = false;
      shipment.inboxQrConfirmedAt = null;
      await shipment.save();

      await logAudit(req, 'REGENERATE_INBOX_QR', 'Shipment', shipment.shipmentId, { newToken });

      return res.json({
        success: true,
        message: 'In-Box QR token regenerated successfully',
        inboxQrToken: newToken,
        shipment
      });
    } else if (action === 'invalidate') {
      shipment.inboxQrToken = '';
      shipment.inboxQrUsed = true;
      await shipment.save();

      await logAudit(req, 'INVALIDATE_INBOX_QR', 'Shipment', shipment.shipmentId, {});

      return res.json({
        success: true,
        message: 'In-Box QR token invalidated',
        shipment
      });
    } else {
      return res.status(400).json({ error: 'Invalid action. Supported: regenerate, invalidate' });
    }
  } catch (error) {
    console.error('Admin manageInboxQr error:', error);
    res.status(500).json({ error: 'Failed to manage In-Box QR' });
  }
};

/**
 * @desc    Get All Return Orders (Admin view)
 * @route   GET /api/v1/admin/returns
 * @access  Private (Admin)
 */
const getAllReturns = async (req, res) => {
  try {
    const { status, page = 1, limit = 20, search } = req.query;
    const filter = {
      $or: [
        { returnStatus: { $ne: 'None' } },
        { status: { $in: ['Return Requested', 'Return In Transit', 'Returned & Refunded'] } }
      ]
    };

    if (status && status !== 'all') {
      filter.returnStatus = status;
    }

    if (search && String(search).trim()) {
      const regex = buildSafeSearchRegex(search);
      if (regex) {
        filter.$and = [
          {
            $or: [
              { shipmentId: regex },
              { receiverName: regex },
              { receiverPhone: regex },
              { returnAwbCode: regex },
              { replacementAwbCode: regex }
            ]
          }
        ];
      }
    }

    const safePage = Math.min(10000, Math.max(1, parseInt(page, 10) || 1));
    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const skip = (safePage - 1) * safeLimit;

    const [totalReturns, returns] = await Promise.all([
      Shipment.countDocuments(filter),
      Shipment.find(filter)
        .select('-parcelPhoto -defectPhoto')
        .populate('senderId', 'fullName email phone')
        .sort({ returnRequestedAt: -1, updatedAt: -1 })
        .skip(skip)
        .limit(safeLimit)
        .lean()
    ]);

    res.json({
      success: true,
      total: totalReturns,
      page: safePage,
      limit: safeLimit,
      totalPages: Math.ceil(totalReturns / safeLimit),
      returns
    });
  } catch (error) {
    console.error('Admin getAllReturns error:', error);
    res.status(500).json({ error: 'Failed to retrieve return orders' });
  }
};

/**
 * @desc    Override Return Status
 * @route   PUT /api/v1/admin/shipments/:id/return-status
 * @access  Private (Admin)
 */
const overrideReturnStatus = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin', 'finance_admin'])) return;
    const { id } = req.params;
    const { returnStatus, notes } = req.body;

    const validStatuses = ['None', 'Requested', 'Approved', 'In Return Transit', 'Returned & Refunded', 'Rejected'];
    if (!validStatuses.includes(returnStatus)) {
      return res.status(400).json({ error: `Invalid returnStatus. Must be one of: ${validStatuses.join(', ')}` });
    }

    const existing = await Shipment.findOne({
      $or: [
        { shipmentId: id.toUpperCase() },
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
      ]
    });

    if (!existing) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    const prevReturnStatus = existing.returnStatus;
    const setFields = { returnStatus };
    let filter = { _id: existing._id };
    const shouldRefund = returnStatus === 'Returned & Refunded' && existing.amount > 0 && !existing.principalRefundedToReceiver;

    if (returnStatus === 'Approved') {
      setFields.returnApprovedAt = existing.returnApprovedAt || new Date();
    } else if (returnStatus === 'In Return Transit') {
      setFields.status = 'Return In Transit';
      setFields.escrowStage = -2;
    } else if (returnStatus === 'Returned & Refunded') {
      filter = { _id: existing._id, returnStatus: { $ne: 'Returned & Refunded' } };
      setFields.status = 'Returned & Refunded';
      setFields.escrowStage = -3;
      if (shouldRefund) {
        setFields.principalRefundedToReceiver = existing.amount;
      }
    } else if (returnStatus === 'Rejected') {
      if (existing.status === 'Return Requested') {
        setFields.status = 'Delivered';
        setFields.escrowStage = 4;
      }
    }

    const shipment = await Shipment.findOneAndUpdate(filter, { $set: setFields }, { new: true });
    if (!shipment) {
      return res.status(409).json({ error: 'Return status has already been updated to Returned & Refunded.' });
    }

    if (shouldRefund) {
      const { findReceiverUser, recordDirectBuyerRefundPayout } = loadMod('services', 'escrow');
      const receiverDoc = await findReceiverUser(shipment);
      if (receiverDoc) {
        const refundAmt = Number(shipment.amount);
        try {
          await recordDirectBuyerRefundPayout({
            shipment,
            receiver: receiverDoc,
            amount: refundAmt,
            idempotencyKey: `ADMIN_RETURN_REFUND_${shipment.shipmentId}`,
            description: `Admin return override refund for #${shipment.shipmentId}`,
            metadata: { shipmentId: shipment.shipmentId, notes }
          });
        } catch (nonFatalErr) {
          console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
        }
      }
    }

    await logAudit(req, 'OVERRIDE_RETURN_STATUS', 'Shipment', shipment.shipmentId, {
      prevReturnStatus,
      newReturnStatus: returnStatus,
      notes: notes || 'Admin override'
    });

    res.json({
      success: true,
      message: `Return status updated to ${returnStatus}`,
      shipment
    });
  } catch (error) {
    console.error('Admin overrideReturnStatus error:', error);
    res.status(500).json({ error: 'Failed to override return status' });
  }
};

/**
 * @desc    Force Approve Return Request
 * @route   POST /api/v1/admin/shipments/:id/return-approve
 * @access  Private (Admin)
 */
const forceApproveReturn = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { id } = req.params;
    const { returnAwbCode, returnCarrierSlug, notes } = req.body;

    const shipment = await Shipment.findOne({
      $or: [
        { shipmentId: id.toUpperCase() },
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    shipment.returnStatus = returnAwbCode ? 'In Return Transit' : 'Approved';
    shipment.returnApprovedAt = new Date();
    if (returnAwbCode) {
      shipment.returnAwbCode = returnAwbCode;
      shipment.returnCarrierSlug = returnCarrierSlug || 'delhivery';
      shipment.status = 'Return In Transit';
      shipment.escrowStage = -2;
    }

    await shipment.save();

    await logAudit(req, 'FORCE_APPROVE_RETURN', 'Shipment', shipment.shipmentId, {
      returnAwbCode,
      returnCarrierSlug,
      notes: notes || 'Admin force approved return'
    });

    if (shipment.senderId) {
      await createNotification(
        shipment.senderId,
        'Return Request Force Approved',
        `Return request for shipment ${shipment.shipmentId} was approved by administrator.`,
        'alert'
      );
    }

    res.json({
      success: true,
      message: `Return request approved for shipment ${shipment.shipmentId}`,
      shipment
    });
  } catch (error) {
    console.error('Admin forceApproveReturn error:', error);
    res.status(500).json({ error: 'Failed to approve return' });
  }
};

/**
 * @desc    Force Reject Return Request
 * @route   POST /api/v1/admin/shipments/:id/return-reject
 * @access  Private (Admin)
 */
const forceRejectReturn = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { id } = req.params;
    const { reason } = req.body;

    const shipment = await Shipment.findOne({
      $or: [
        { shipmentId: id.toUpperCase() },
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    shipment.returnStatus = 'Rejected';
    shipment.status = 'Delivered';
    shipment.escrowStage = 4;

    await shipment.save();

    await logAudit(req, 'FORCE_REJECT_RETURN', 'Shipment', shipment.shipmentId, {
      reason: reason || 'Rejected by Admin arbitration'
    });

    res.json({
      success: true,
      message: `Return request rejected for shipment ${shipment.shipmentId}`,
      shipment
    });
  } catch (error) {
    console.error('Admin forceRejectReturn error:', error);
    res.status(500).json({ error: 'Failed to reject return' });
  }
};

/**
 * @desc    Manually Assign Reverse Logistics AWB Code
 * @route   POST /api/v1/admin/shipments/:id/set-return-awb
 * @access  Private (Admin)
 */
const setReturnAwb = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { id } = req.params;
    const { returnAwbCode, returnCarrierSlug, returnCarrierName } = req.body;

    if (!returnAwbCode) {
      return res.status(400).json({ error: 'returnAwbCode is required' });
    }

    const shipment = await Shipment.findOne({
      $or: [
        { shipmentId: id.toUpperCase() },
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    shipment.returnAwbCode = String(returnAwbCode).trim();
    if (returnCarrierSlug) shipment.returnCarrierSlug = String(returnCarrierSlug).trim();
    if (returnCarrierName) shipment.returnCarrierName = String(returnCarrierName).trim();
    shipment.returnStatus = 'In Return Transit';
    shipment.status = 'Return In Transit';
    shipment.escrowStage = -2;

    await shipment.save();

    await logAudit(req, 'SET_RETURN_AWB', 'Shipment', shipment.shipmentId, {
      returnAwbCode,
      returnCarrierSlug
    });

    res.json({
      success: true,
      message: `Return AWB ${returnAwbCode} registered successfully`,
      shipment
    });
  } catch (error) {
    console.error('Admin setReturnAwb error:', error);
    res.status(500).json({ error: 'Failed to set return AWB' });
  }
};

/**
 * @desc    Manually Assign Replacement Forward AWB Code
 * @route   POST /api/v1/admin/shipments/:id/set-replacement-awb
 * @access  Private (Admin)
 */
const setReplacementAwb = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { id } = req.params;
    const { replacementAwbCode, replacementCarrierSlug, replacementCarrierName } = req.body;

    if (!replacementAwbCode) {
      return res.status(400).json({ error: 'replacementAwbCode is required' });
    }

    const shipment = await Shipment.findOne({
      $or: [
        { shipmentId: id.toUpperCase() },
        ...(mongoose.Types.ObjectId.isValid(id) ? [{ _id: id }] : [])
      ]
    });

    if (!shipment) {
      return res.status(404).json({ error: 'Shipment not found' });
    }

    shipment.replacementAwbCode = String(replacementAwbCode).trim();
    if (replacementCarrierSlug) shipment.replacementCarrierSlug = String(replacementCarrierSlug).trim();
    if (replacementCarrierName) shipment.replacementCarrierName = String(replacementCarrierName).trim();
    shipment.replacementApproved = true;
    shipment.replacementApprovedAt = shipment.replacementApprovedAt || new Date();

    await shipment.save();

    await logAudit(req, 'SET_REPLACEMENT_AWB', 'Shipment', shipment.shipmentId, {
      replacementAwbCode,
      replacementCarrierSlug
    });

    res.json({
      success: true,
      message: `Replacement AWB ${replacementAwbCode} assigned`,
      shipment
    });
  } catch (error) {
    console.error('Admin setReplacementAwb error:', error);
    res.status(500).json({ error: 'Failed to set replacement AWB' });
  }
};

/**
 * @desc    Permanently Delete User Account (Super Admin only, protected)
 * @route   DELETE /api/v1/admin/users/:id
 * @access  Private (Super Admin)
 */
const deleteUser = async (req, res) => {
  try {
    if (req.user?.adminRole !== 'super_admin' && req.user?.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied: Super Admin privilege required to delete users.' });
    }
    const { id } = req.params;

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Safety checks
    if (user._id.toString() === req.user._id.toString()) {
      return res.status(403).json({ error: 'Administrators cannot delete their own account' });
    }
    if (user.email === 'kartickdas6289@gmail.com') {
      return res.status(403).json({ error: 'Primary Super Administrator cannot be deleted' });
    }
    if ((Number(user.walletBalance) || 0) > 0) {
      return res.status(409).json({ error: `Cannot delete user with remaining wallet balance (₹${user.walletBalance}). Settle or adjust balance first.` });
    }
    const activeShipmentCount = await Shipment.countDocuments({
      $or: [{ senderId: user._id }, { receiverId: user._id }],
      status: { $nin: ['Released', 'Completed', 'Cancelled', 'Refunded', 'Returned & Refunded'] }
    });
    if (activeShipmentCount > 0) {
      return res.status(409).json({ error: `Cannot delete user with ${activeShipmentCount} active shipment(s).` });
    }
    if ((user.adminRole === 'super_admin' || user.role === 'super_admin') && req.user.email !== 'kartickdas6289@gmail.com') {
      return res.status(403).json({ error: 'Only Primary Super Admin can delete a Super Admin' });
    }

    const deletedEmail = user.email;
    const deletedRole = user.role;

    await User.findByIdAndDelete(id);

    await logAudit(req, 'DELETE_USER', 'User', id, {
      email: deletedEmail,
      role: deletedRole
    });

    res.json({
      success: true,
      message: `User account ${deletedEmail} has been permanently deleted.`
    });
  } catch (error) {
    console.error('Admin deleteUser error:', error);
    res.status(500).json({ error: 'Failed to delete user' });
  }
};

/**
 * @desc    Toggle Phone / Email Verification Status
 * @route   PUT /api/v1/admin/users/:id/verify
 * @access  Private (Admin)
 */
const toggleUserVerification = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin', 'support_admin'])) return;

    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid ticket ID' });
    }
    const { id } = req.params;
    const { isPhoneVerified, isEmailVerified } = req.body;

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (isPhoneVerified !== undefined) user.isPhoneVerified = Boolean(isPhoneVerified);
    if (isEmailVerified !== undefined) user.isEmailVerified = Boolean(isEmailVerified);

    await user.save();

    await logAudit(req, 'UPDATE_VERIFICATION', 'User', id, {
      isPhoneVerified: user.isPhoneVerified,
      isEmailVerified: user.isEmailVerified
    });

    res.json({
      success: true,
      message: 'Verification status updated',
      user: {
        id: user._id,
        email: user.email,
        isPhoneVerified: user.isPhoneVerified,
        isEmailVerified: user.isEmailVerified
      }
    });
  } catch (error) {
    console.error('Admin toggleUserVerification error:', error);
    res.status(500).json({ error: 'Failed to update verification' });
  }
};

/**
 * @desc    Edit User Profile & Bank/UPI Details
 * @route   PUT /api/v1/admin/users/:id/profile
 * @access  Private (Admin)
 */
const updateUserProfileFields = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { id } = req.params;
    const { fullName, phone, address, city, state, pincode, bankDetails } = req.body;

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (fullName) user.fullName = String(fullName).trim();
    if (phone !== undefined) user.phone = phone ? String(phone).trim() : user.phone;
    if (address !== undefined) user.address = String(address).trim();
    if (city !== undefined) user.city = String(city).trim();
    if (state !== undefined) user.state = String(state).trim();
    if (pincode !== undefined) user.pincode = String(pincode).trim();

    if (bankDetails && typeof bankDetails === 'object') {
      user.bankDetails = {
        accountHolderName: bankDetails.accountHolderName ?? user.bankDetails?.accountHolderName ?? '',
        accountNumber: bankDetails.accountNumber ?? user.bankDetails?.accountNumber ?? '',
        ifscCode: bankDetails.ifscCode ?? user.bankDetails?.ifscCode ?? '',
        bankName: bankDetails.bankName ?? user.bankDetails?.bankName ?? '',
        upiId: bankDetails.upiId ?? user.bankDetails?.upiId ?? ''
      };
    }

    await user.save();

    const maskedBank = maskBankDetails(user.bankDetails);
    await logAudit(req, 'EDIT_USER_PROFILE', 'User', id, {
      updatedFields: { fullName: user.fullName, phone: user.phone, city: user.city, bankDetails: maskedBank }
    });

    const userResponse = user.toObject ? user.toObject() : { ...user };
    delete userResponse.passwordHash;
    if (userResponse.bankDetails) userResponse.bankDetails = maskedBank;

    res.json({
      success: true,
      message: 'User profile updated successfully',
      user: userResponse
    });
  } catch (error) {
    console.error('Admin updateUserProfileFields error:', error);
    res.status(500).json({ error: 'Failed to update profile fields' });
  }
};

/**
 * @desc    Send Direct Notification to Specific User
 * @route   POST /api/v1/admin/users/:id/notify
 * @access  Private (Admin)
 */
const sendDirectNotification = async (req, res) => {
  try {
    const { id } = req.params;
    const { title, message, type = 'info' } = req.body;

    if (!title || !message) {
      return res.status(400).json({ error: 'Title and message are required' });
    }

    const user = await User.findById(id);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    await createNotification(user._id, title, message, type);

    await logAudit(req, 'DIRECT_NOTIFICATION', 'User', id, { title, type });

    res.json({
      success: true,
      message: `Notification dispatched to ${user.email}`
    });
  } catch (error) {
    console.error('Admin sendDirectNotification error:', error);
    res.status(500).json({ error: 'Failed to send notification' });
  }
};

/**
 * @desc    Adjust User Balances (Wallet, Cashback, Referral Credits)
 * @route   POST /api/v1/admin/users/:id/adjust-balance
 * @access  Private (Admin)
 */
const adjustUserBalances = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'finance_admin'], 'Access denied: Finance Admin or Super Admin privilege required.')) return;
    const { id } = req.params;
    const { balanceType = 'wallet', action = 'credit', amount, reason } = req.body;

    if (!['credit', 'debit'].includes(action)) {
      return res.status(400).json({ error: 'Action must be credit or debit' });
    }
    const numAmount = Number(amount);
    if (!Number.isFinite(numAmount) || numAmount <= 0 || numAmount > 10000000) {
      return res.status(400).json({ error: 'Valid finite positive amount (<= 1,00,00,000) is required' });
    }

    const fieldMap = {
      wallet: 'walletBalance',
      cashback: 'cashbackBalance',
      referral: 'referralCredits'
    };

    const targetField = fieldMap[balanceType] || 'walletBalance';
    const delta = action === 'credit' ? numAmount : -numAmount;
    const filter = action === 'debit'
      ? { _id: id, [targetField]: { $gte: numAmount } }
      : { _id: id };

    const user = await User.findOneAndUpdate(
      filter,
      { $inc: { [targetField]: delta } },
      { new: true }
    );

    if (!user) {
      const existingUser = await User.findById(id).select(targetField).lean();
      if (!existingUser) {
        return res.status(404).json({ error: 'User not found' });
      }
      return res.status(400).json({
        error: `Insufficient balance for debit. Current ${balanceType} balance is ₹${existingUser[targetField] || 0}`
      });
    }

    const newBalance = Number(user[targetField]) || 0;
    const previousBalance = parseFloat((newBalance - delta).toFixed(2));

    if (balanceType === 'wallet' || balanceType === 'cashback') {
      try {
        await WalletTransaction.create({
          userId: user._id,
          sellerId: user._id,
          walletType: balanceType === 'cashback' ? 'buyer_cashback' : 'seller',
          type: action,
          amount: numAmount,
          source: 'admin_adjustment',
          paymentGateway: 'admin',
          idempotencyKey: `ADMIN_BAL_${balanceType}_${user._id}_${Date.now()}`,
          description: reason || `Admin ${action} of ₹${numAmount} to ${balanceType}`,
          balanceBefore: previousBalance,
          balanceAfter: newBalance,
          status: 'success'
        });
      } catch (nonFatalErr) {
  console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
}
    }

    // Create Reward ledger entry if wallet or cashback adjusted
    if (Reward && (balanceType === 'wallet' || balanceType === 'cashback')) {
      await Reward.create({
        userId: user._id,
        type: action === 'credit' ? 'CASHBACK_EARNED' : 'WITHDRAWAL',
        category: 'PREPAYMENT_REWARD',
        role: user.role || 'User',
        amount: numAmount,
        status: action === 'credit' ? 'CREDITED' : 'WITHDRAWN',
        description: `Admin ${action} of ₹${numAmount} to ${balanceType}. Reason: ${reason || 'Administrative adjustment'}`
      });
    }

    await logAudit(req, 'ADJUST_USER_BALANCE', 'User', id, {
      balanceType,
      action,
      amount: numAmount,
      previousBalance,
      newBalance,
      reason: reason || 'Admin adjustment'
    });

    res.json({
      success: true,
      message: `${balanceType.toUpperCase()} balance ${action}ed by ₹${numAmount}. New balance: ₹${newBalance}`,
      user: {
        id: user._id,
        walletBalance: user.walletBalance,
        cashbackBalance: user.cashbackBalance,
        referralCredits: user.referralCredits
      }
    });
  } catch (error) {
    console.error('Admin adjustUserBalances error:', error);
    res.status(500).json({ error: 'Failed to adjust balance' });
  }
};

/**
 * @desc    Get User Wallet & Cashback Ledger Transactions
 * @route   GET /api/v1/admin/wallet/transactions/:userId
 * @access  Private (Admin)
 */
const getUserTransactions = async (req, res) => {
  try {
    const { userId } = req.params;
    const rewards = Reward
      ? await Reward.find({ userId }).sort({ createdAt: -1 }).limit(100).lean()
      : [];

    res.json({
      success: true,
      transactions: rewards
    });
  } catch (error) {
    console.error('Admin getUserTransactions error:', error);
    res.status(500).json({ error: 'Failed to retrieve transactions' });
  }
};

/**
 * @desc    Get Live Escrow Funds in Custody Breakdown
 * @route   GET /api/v1/admin/finance/escrow-live
 * @access  Private (Admin)
 */
const getLiveEscrowBreakdown = async (req, res) => {
  try {
    const activeShipments = await Shipment.find({
      escrowStage: { $gte: 2, $lt: 6 },
      status: { $nin: ['Cancelled', 'Undelivered', 'Returned & Refunded', 'Released'] }
    })
      .select('-parcelPhoto -defectPhoto')
      .populate('senderId', 'fullName email phone')
      .sort({ createdAt: -1 })
      .limit(500)
      .lean();

    const totalEscrow = activeShipments.reduce((acc, s) => acc + (s.amount || 0), 0);

    res.json({
      success: true,
      count: activeShipments.length,
      totalEscrowHeld: totalEscrow,
      shipments: activeShipments
    });
  } catch (error) {
    console.error('Admin getLiveEscrowBreakdown error:', error);
    res.status(500).json({ error: 'Failed to retrieve live escrow breakdown' });
  }
};

/**
 * @desc    Get Pending Payout / Withdrawal Requests
 * @route   GET /api/v1/admin/finance/withdrawals
 * @access  Private (Admin)
 */
const getWithdrawalRequests = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'finance_admin'], 'Access denied: Finance Admin or Super Admin privilege required.')) return;
    if (!Reward) {
      return res.json({ success: true, withdrawals: [] });
    }

    const rawWithdrawals = await Reward.find({
      type: 'WITHDRAWAL'
    })
      .populate('userId', 'fullName email phone bankDetails walletBalance cashbackBalance')
      .sort({ createdAt: -1 })
      .limit(200)
      .lean();

    const withdrawals = rawWithdrawals.map(w => ({
      ...w,
      ...(w.payoutDetails ? { payoutDetails: maskBankDetails(w.payoutDetails) } : {}),
      ...(w.userId && w.userId.bankDetails ? { userId: { ...w.userId, bankDetails: maskBankDetails(w.userId.bankDetails) } } : {})
    }));

    res.json({
      success: true,
      withdrawals
    });
  } catch (error) {
    console.error('Admin getWithdrawalRequests error:', error);
    res.status(500).json({ error: 'Failed to retrieve withdrawals' });
  }
};

/**
 * @desc    Process Payout Request (Approve / Reject)
 * @route   POST /api/v1/admin/finance/withdrawals/:id
 * @access  Private (Admin)
 */
const processWithdrawal = async (req, res) => {
  try {
    if (!['super_admin', 'finance_admin'].includes(req.user?.adminRole) && req.user?.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied: Finance Admin or Super Admin privilege required.' });
    }
    const { id } = req.params;
    const { action, transactionRef, reason } = req.body; // 'approve' | 'reject'

    if (!Reward) {
      return res.status(500).json({ error: 'Reward service unavailable' });
    }

    if (action === 'approve') {
      const reward = await Reward.findOneAndUpdate(
        { _id: id, type: 'WITHDRAWAL', status: 'PENDING' },
        {
          $set: {
            status: 'WITHDRAWN',
            description: transactionRef ? `Payout completed (Ref: ${transactionRef})` : 'Payout approved by Admin'
          }
        },
        { new: true }
      ).populate('userId');

      if (!reward) {
        return res.status(409).json({ error: 'Withdrawal record not found or already processed.' });
      }

      await logAudit(req, 'APPROVE_PAYOUT', 'Wallet', id, {
        userId: reward.userId?._id,
        amount: reward.amount,
        transactionRef
      });

      if (reward.userId) {
        await createNotification(
          reward.userId._id,
          'Payout Completed',
          `Your withdrawal of ₹${reward.amount} has been processed successfully. Reference: ${transactionRef || 'Direct Transfer'}`,
          'info'
        );
      }

      return res.json({
        success: true,
        message: `Payout of ₹${reward.amount} marked as completed.`,
        reward
      });
    } else if (action === 'reject') {
      const reward = await Reward.findOneAndUpdate(
        { _id: id, type: 'WITHDRAWAL', status: 'PENDING' },
        {
          $set: {
            status: 'FAILED',
            description: `Payout rejected: ${reason || 'Bank details invalid'}`
          }
        },
        { new: true }
      ).populate('userId');

      if (!reward) {
        return res.status(409).json({ error: 'Withdrawal record not found or already processed.' });
      }

      // Closed Wallet compliance: do NOT credit walletBalance on legacy withdrawal reject
      if (reward.userId) {
        await createNotification(
          reward.userId._id,
          'Payout Request Rejected',
          `Your withdrawal request of ₹${reward.amount} was rejected. Funds returned to your wallet. Reason: ${reason || 'Details could not be verified'}`,
          'alert'
        );
      }

      await logAudit(req, 'REJECT_PAYOUT', 'Wallet', id, {
        userId: reward.userId?._id,
        amount: reward.amount,
        reason
      });

      return res.json({
        success: true,
        message: `Payout rejected and ₹${reward.amount} refunded to user wallet.`,
        reward
      });
    } else {
      return res.status(400).json({ error: 'Invalid action. Supported: approve, reject' });
    }
  } catch (error) {
    console.error('Admin processWithdrawal error:', error);
    res.status(500).json({ error: 'Failed to process withdrawal' });
  }
};

/**
 * @desc    Get Platform Configuration & System Health
 * @route   GET /api/v1/admin/system/config
 * @access  Private (Admin)
 */
const getSystemConfig = async (req, res) => {
  try {
    const cacheKey = cacheManager.generateKey('admin:system', { config: 'global' });
    const isCached = cacheManager.memoryStore.has(cacheKey);

    const config = await cacheManager.getOrSet(cacheKey, async () => {
      if (SystemConfig) {
        let conf = await SystemConfig.findOne({ configKey: 'GLOBAL_CONFIG' }).lean();
        if (!conf) {
          conf = await SystemConfig.create({ configKey: 'GLOBAL_CONFIG' });
        }
        return conf;
      }
      return {
        gatewayFeeRate: 0,
        returnWindowHours: 24,
        confirmationWindowHours: 24,
        photoReviewFee: 2,
        undeliveredPenaltyReceiver: 40,
        undeliveredReliefSupplier: 20,
        mockCarrierEnabled: true
      };
    }, 300, { tags: ['admin:config'] });

    const health = {
      uptimeSeconds: process.uptime(),
      memoryUsageMB: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
      nodeVersion: process.version,
      databaseStatus: mongoose.connection.readyState === 1 ? 'Connected' : 'Disconnected',
      timestamp: new Date()
    };

    res.setHeader('X-Cache', isCached ? 'HIT' : 'MISS');
    res.setHeader('X-Cache-Key', cacheKey);
    res.json({
      success: true,
      config,
      health
    });
  } catch (error) {
    console.error('Admin getSystemConfig error:', error);
    res.status(500).json({ error: 'Failed to retrieve system configuration' });
  }
};

/**
 * @desc    Update Platform Configuration
 * @route   PUT /api/v1/admin/system/config
 * @access  Private (Super Admin / Operations Admin)
 */
const updateSystemConfig = async (req, res) => {
  try {
    if (!['super_admin', 'operations_admin'].includes(req.user?.adminRole) && req.user?.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied: Operations Admin or Super Admin privilege required.' });
    }
    const {
      gatewayFeeRate,
      returnWindowHours,
      confirmationWindowHours,
      photoReviewFee,
      undeliveredPenaltyReceiver,
      undeliveredReliefSupplier,
      mockCarrierEnabled,
      maintenanceMode,
      cashbackEnabled,
      sellerCashbackMin,
      sellerCashbackMax,
      buyerCashbackRate,
      buyerCashbackMaxCap
    } = req.body;

    let config = await SystemConfig.findOne({ configKey: 'GLOBAL_CONFIG' });
    if (!config) {
      config = new SystemConfig({ configKey: 'GLOBAL_CONFIG' });
    }

    if (gatewayFeeRate !== undefined) config.gatewayFeeRate = Number(gatewayFeeRate);
    if (returnWindowHours !== undefined) config.returnWindowHours = Number(returnWindowHours);
    if (confirmationWindowHours !== undefined) config.confirmationWindowHours = Number(confirmationWindowHours);
    if (photoReviewFee !== undefined) config.photoReviewFee = Number(photoReviewFee);
    if (undeliveredPenaltyReceiver !== undefined) config.undeliveredPenaltyReceiver = Number(undeliveredPenaltyReceiver);
    if (undeliveredReliefSupplier !== undefined) config.undeliveredReliefSupplier = Number(undeliveredReliefSupplier);
    if (mockCarrierEnabled !== undefined) config.mockCarrierEnabled = Boolean(mockCarrierEnabled);
    if (maintenanceMode !== undefined) config.maintenanceMode = Boolean(maintenanceMode);
    if (cashbackEnabled !== undefined) config.cashbackEnabled = Boolean(cashbackEnabled);
    if (sellerCashbackMin !== undefined) config.sellerCashbackMin = Number(sellerCashbackMin);
    if (sellerCashbackMax !== undefined) config.sellerCashbackMax = Number(sellerCashbackMax);
    if (buyerCashbackRate !== undefined) config.buyerCashbackRate = Number(buyerCashbackRate);
    if (buyerCashbackMaxCap !== undefined) config.buyerCashbackMaxCap = Number(buyerCashbackMaxCap);

    config.updatedBy = req.user?.email || 'admin';
    config.updatedAt = new Date();

    await config.save();

    // Invalidate affected cache entries immediately
    await cacheManager.invalidateTag('admin:config');
    await cacheManager.invalidatePattern('admin:system*');
    await cacheManager.invalidateTag('admin:analytics');

    await logAudit(req, 'UPDATE_SYSTEM_CONFIG', 'System', 'GLOBAL_CONFIG', {
      gatewayFeeRate: config.gatewayFeeRate,
      returnWindowHours: config.returnWindowHours,
      confirmationWindowHours: config.confirmationWindowHours,
      mockCarrierEnabled: config.mockCarrierEnabled
    });

    res.json({
      success: true,
      message: 'System configuration updated successfully and cache invalidated',
      config
    });
  } catch (error) {
    console.error('Admin updateSystemConfig error:', error);
    res.status(500).json({ error: 'Failed to update system configuration' });
  }
};

/**
 * @desc    Get Live Cache Hit/Miss Metrics and Telemetry
 * @route   GET /api/v1/admin/cache/metrics
 * @access  Private (Admin)
 */
const getCacheMetricsHandler = async (req, res) => {
  try {
    const metrics = cacheManager.getMetrics();
    res.json({
      success: true,
      metrics
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to retrieve cache metrics', details: err.message });
  }
};

/**
 * @desc    Administratively Purge System Cache (by tag, pattern, or full flush)
 * @route   POST /api/v1/admin/cache/clear
 * @access  Private (Admin)
 */
const clearCacheHandler = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { pattern, tag } = req.body || {};
    let purgedCount = 0;

    if (tag) {
      purgedCount = await cacheManager.invalidateTag(tag);
    } else if (pattern) {
      purgedCount = await cacheManager.invalidatePattern(pattern);
    } else {
      purgedCount = await cacheManager.clear();
    }

    await logAudit(req, 'PURGE_CACHE', 'SystemCache', tag || pattern || 'ALL', { purgedCount });

    res.json({
      success: true,
      message: `Cache successfully purged (${purgedCount} entries removed)`,
      purgedCount,
      target: tag ? `tag:${tag}` : (pattern ? `pattern:${pattern}` : 'all')
    });
  } catch (err) {
    res.status(500).json({ error: 'Failed to clear cache', details: err.message });
  }
};

/**
 * @desc    Get Bulk Excel Booking Jobs Queue
 * @route   GET /api/v1/admin/system/bulk-jobs
 * @access  Private (Admin)
 */
const getBulkJobs = async (req, res) => {
  try {
    if (!BulkJob) {
      return res.json({ success: true, jobs: [] });
    }

    const jobs = await BulkJob.find({})
      .populate('userId', 'fullName email phone')
      .sort({ createdAt: -1 })
      .limit(50)
      .lean();

    res.json({
      success: true,
      count: jobs.length,
      jobs
    });
  } catch (error) {
    console.error('Admin getBulkJobs error:', error);
    res.status(500).json({ error: 'Failed to retrieve bulk jobs' });
  }
};

/**
 * @desc    Export Platform Data (Shipments, Users, Disputes, Returns, Finance) in JSON or CSV
 * @route   GET /api/v1/admin/export/:type
 * @access  Private (Admin)
 */
const exportData = async (req, res) => {
  try {
    if (!['super_admin', 'finance_admin', 'operations_admin'].includes(req.user?.adminRole) && req.user?.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied: Finance, Operations, or Super Admin privilege required for exports.' });
    }
    const MAX_EXPORT_ROWS = 5000;
    const { type } = req.params;
    const { format } = req.query; // 'csv' or 'json'

    if (type === 'shipments') {
      const shipments = await Shipment.find({})
        .populate('senderId', 'fullName email phone')
        .sort({ createdAt: -1 })
        .limit(MAX_EXPORT_ROWS)
        .lean();

      if (format === 'csv') {
        const fields = [
          { label: 'Shipment ID', key: 'shipmentId' },
          { label: 'Created At', key: 'createdAt' },
          { label: 'Status', key: 'status' },
          { label: 'Amount (INR)', key: 'amount' },
          { label: 'Payment Mode', key: 'paymentMode' },
          { label: 'Fulfillment Stage', key: 'escrowStage' },
          { label: 'Carrier', key: 'carrierSlug' },
          { label: 'AWB', key: 'awbCode' },
          { label: 'Sender Name', getter: s => s.senderId?.fullName || '' },
          { label: 'Sender Email', getter: s => s.senderId?.email || '' },
          { label: 'Sender Phone', getter: s => s.senderId?.phone || '' },
          { label: 'Receiver Name', key: 'receiverName' },
          { label: 'Receiver Phone', key: 'receiverPhone' },
          { label: 'Route City', key: 'city' },
          { label: 'Return Status', key: 'returnStatus' },
          { label: 'Return AWB', key: 'returnAwbCode' }
        ];

        const csv = convertToCSV(shipments, fields);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="shipments_export_${Date.now()}.csv"`);
        return res.send(csv);
      }

      return res.json({
        success: true,
        type: 'shipments',
        exportedAt: new Date(),
        count: shipments.length,
        data: shipments
      });
    } else if (type === 'users') {
      const rawUsers = await User.find({})
        .select('-passwordHash -totpSecret')
        .sort({ createdAt: -1 })
        .limit(MAX_EXPORT_ROWS)
        .lean();
      const users = rawUsers.map(u => ({
        ...u,
        bankDetails: maskBankDetails(u.bankDetails)
      }));

      if (format === 'csv') {
        const fields = [
          { label: 'User ID', getter: u => String(u._id) },
          { label: 'Full Name', key: 'fullName' },
          { label: 'Email', key: 'email' },
          { label: 'Phone', key: 'phone' },
          { label: 'Role', key: 'role' },
          { label: 'Admin Role', key: 'adminRole' },
          { label: 'Suspended', getter: u => u.isSuspended ? 'Yes' : 'No' },
          { label: 'Pro Plan', getter: u => u.isPro ? 'Pro' : 'Standard' },
          { label: 'Wallet Balance (INR)', key: 'walletBalance' },
          { label: 'Cashback Balance (INR)', key: 'cashbackBalance' },
          { label: 'Referral Credits', key: 'referralCredits' },
          { label: 'Referral Code', key: 'referralCode' },
          { label: 'City', key: 'city' },
          { label: 'Created At', key: 'createdAt' }
        ];

        const csv = convertToCSV(users, fields);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="users_export_${Date.now()}.csv"`);
        return res.send(csv);
      }

      return res.json({
        success: true,
        type: 'users',
        exportedAt: new Date(),
        count: users.length,
        data: users
      });
    } else if (type === 'disputes') {
      const claims = await Claim.find({})
        .populate('filedBy', 'fullName email phone')
        .sort({ createdAt: -1 })
        .limit(MAX_EXPORT_ROWS)
        .lean();

      if (format === 'csv') {
        const fields = [
          { label: 'Claim ID', getter: c => String(c._id) },
          { label: 'Shipment ID', key: 'shipmentId' },
          { label: 'Filed By', getter: c => c.filedBy?.fullName || '' },
          { label: 'Email', getter: c => c.filedBy?.email || '' },
          { label: 'Status', key: 'status' },
          { label: 'Reason', key: 'reason' },
          { label: 'Description', key: 'description' },
          { label: 'Created At', key: 'createdAt' }
        ];

        const csv = convertToCSV(claims, fields);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="disputes_export_${Date.now()}.csv"`);
        return res.send(csv);
      }

      return res.json({
        success: true,
        type: 'disputes',
        exportedAt: new Date(),
        count: claims.length,
        data: claims
      });
    } else if (type === 'returns') {
      const returns = await Shipment.find({
        $or: [
          { returnStatus: { $ne: 'None' } },
          { status: { $in: ['Return Requested', 'Return In Transit', 'Returned & Refunded'] } }
        ]
      })
        .populate('senderId', 'fullName email phone')
        .sort({ returnRequestedAt: -1 })
        .limit(MAX_EXPORT_ROWS)
        .lean();

      if (format === 'csv') {
        const fields = [
          { label: 'Shipment ID', key: 'shipmentId' },
          { label: 'Return Status', key: 'returnStatus' },
          { label: 'Return Type', key: 'returnType' },
          { label: 'Return AWB', key: 'returnAwbCode' },
          { label: 'Return Carrier', key: 'returnCarrierSlug' },
          { label: 'Replacement AWB', key: 'replacementAwbCode' },
          { label: 'Return Reason', key: 'returnReason' },
          { label: 'Amount (INR)', key: 'amount' },
          { label: 'Supplier Name', getter: s => s.senderId?.fullName || '' },
          { label: 'Receiver Name', key: 'receiverName' },
          { label: 'Receiver Phone', key: 'receiverPhone' }
        ];

        const csv = convertToCSV(returns, fields);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="returns_export_${Date.now()}.csv"`);
        return res.send(csv);
      }

      return res.json({
        success: true,
        type: 'returns',
        exportedAt: new Date(),
        count: returns.length,
        data: returns
      });
    } else if (type === 'finance') {
      const rawRewards = Reward
        ? await Reward.find({}).populate('userId', 'fullName email phone').sort({ createdAt: -1 }).limit(MAX_EXPORT_ROWS).lean()
        : [];
      const rewards = rawRewards.map(r => (
        r.payoutDetails ? { ...r, payoutDetails: maskBankDetails(r.payoutDetails) } : r
      ));

      if (format === 'csv') {
        const fields = [
          { label: 'Transaction ID', getter: r => String(r._id) },
          { label: 'Date', key: 'createdAt' },
          { label: 'User Name', getter: r => r.userId?.fullName || '' },
          { label: 'User Email', getter: r => r.userId?.email || '' },
          { label: 'Type', key: 'type' },
          { label: 'Category', key: 'category' },
          { label: 'Amount (INR)', key: 'amount' },
          { label: 'Status', key: 'status' },
          { label: 'Description', key: 'description' }
        ];

        const csv = convertToCSV(rewards, fields);
        res.setHeader('Content-Type', 'text/csv');
        res.setHeader('Content-Disposition', `attachment; filename="finance_export_${Date.now()}.csv"`);
        return res.send(csv);
      }

      return res.json({
        success: true,
        type: 'finance',
        exportedAt: new Date(),
        count: rewards.length,
        data: rewards
      });
    } else {
      res.status(400).json({ error: 'Invalid export type. Supported: shipments, users, disputes, returns, finance' });
    }
  } catch (error) {
    console.error('Admin Export Error:', error);
    res.status(500).json({ error: 'Failed to export data' });
  }
};

/**
 * @desc    On-demand double-entry wallet ledger reconciliation audit
 * @route   GET /api/v1/admin/wallet/reconcile
 * @access  Private (Admin)
 */
const reconcileLedger = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'finance_admin'], 'Access denied: Finance Admin or Super Admin privilege required.')) return;
    const { userId } = req.query;
    const { reconcileUserWallet, reconcileAllWallets } = require('../services/reconciliationService');
    if (userId) {
      const result = await reconcileUserWallet(userId);
      await logAudit(req, 'WALLET_RECONCILE_USER', 'User', userId, result);
      return res.json({ success: true, result });
    }
    const report = await reconcileAllWallets();
    await logAudit(req, 'WALLET_RECONCILE_PLATFORM', 'System', 'ALL', {
      totalAudited: report.totalAccountsAudited,
      healthy: report.healthyAccounts,
      discrepancies: report.discrepancyCount,
      variance: report.netPlatformVariance
    });
    res.json({ success: true, report });
  } catch (error) {
    console.error('Admin Reconcile Error:', error);
    res.status(500).json({ error: 'Failed to run ledger reconciliation' });
  }
};

/**
 * @desc    On-demand Cloudflare R2 media storage cleanup
 * @route   POST /api/v1/admin/media/cleanup
 * @access  Private (Admin)
 */
const triggerMediaCleanup = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const retentionDays = parseInt(req.body?.retentionDays) || 7;
    const { cleanupCompletedShipmentPhotos } = require('../services/mediaCleanupService');
    const result = await cleanupCompletedShipmentPhotos(retentionDays);
    await logAudit(req, 'R2_MEDIA_CLEANUP', 'Storage', 'Cloudflare_R2', result);
    res.json({ success: true, result });
  } catch (error) {
    console.error('Admin Media Cleanup Error:', error);
    res.status(500).json({ error: 'Failed to run media cleanup' });
  }
};

/**
 * @desc    Force-revoke all active JWT/cookie sessions for a user by incrementing tokenVersion
 * @route   POST /api/v1/sk-ops-console-9x/users/:id/revoke-sessions
 * @access  Private (Super Admin / Operations Admin)
 */
const revokeUserSessions = async (req, res) => {
  try {
    if (!['super_admin', 'operations_admin'].includes(req.user?.adminRole) && req.user?.role !== 'super_admin') {
      return res.status(403).json({ error: 'Access denied: Super Admin or Operations Admin privilege required.' });
    }
    const { id } = req.params;
    if (!mongoose.isValidObjectId(id)) {
      return res.status(400).json({ error: 'Invalid user ID' });
    }
    const updatedUser = await User.findByIdAndUpdate(
      id,
      { $inc: { tokenVersion: 1 } },
      { new: true }
    ).select('_id email role tokenVersion');

    if (!updatedUser) {
      return res.status(404).json({ error: 'User not found' });
    }

    await logAudit(req, 'REVOKE_USER_SESSIONS', 'User', updatedUser._id, {
      newTokenVersion: updatedUser.tokenVersion
    });

    return res.json({
      success: true,
      message: 'All active sessions revoked for user.',
      userId: updatedUser._id,
      tokenVersion: updatedUser.tokenVersion
    });
  } catch (error) {
    console.error('Revoke User Sessions Error:', error);
    return res.status(500).json({ error: 'Failed to revoke user sessions' });
  }
};

/**
 * @desc    List users with pending Full KYC review (safe masked info + R2 doc keys)
 * @route   GET /api/v1/admin/kyc/pending
 * @access  Private (Admin)
 */
const getPendingFullKyc = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const users = await User.find({
      $or: [
        { kycFullStatus: 'pending_review' },
        { kycStatus: 'pending_review' },
        { kycInstantAuditStatus: 'pending_review' }
      ],
      isDeleted: { $ne: true }
    })
      .select(
        'fullName email phone kycStatus kycTier kycFullStatus kycInstantAuditStatus kycInstantAuditSubmittedAt kycInstantAuditDocs kycReviewReason kycFullSubmittedAt kycVerifiedName kycPanMasked kycAadhaarLast4 kycQrSignatureVerified kycFullDocs pickupAddress city state pincode createdAt'
      )
      .sort({ kycFullSubmittedAt: 1, kycInstantAuditSubmittedAt: 1, createdAt: 1 })
      .limit(100)
      .lean();

    const maskPhone = (raw) => {
      const s = String(raw || '').replace(/\D/g, '');
      if (s.length <= 4) return s ? '******' : '';
      return `${'*'.repeat(Math.max(6, s.length - 4))}${s.slice(-4)}`;
    };

    const pendingReviews = users.map((u) => ({
      _id: u._id,
      fullName: u.fullName || '',
      email: u.email || '',
      phoneMasked: maskPhone(u.phone),
      kycStatus: u.kycStatus || 'unverified',
      kycTier: u.kycTier || 'none',
      kycFullStatus: u.kycFullStatus || 'none',
      kycInstantAuditStatus: u.kycInstantAuditStatus || 'none',
      kycInstantAuditSubmittedAt: u.kycInstantAuditSubmittedAt || null,
      kycReviewReason: u.kycReviewReason || '',
      kycFullSubmittedAt: u.kycFullSubmittedAt || u.kycInstantAuditSubmittedAt || null,
      kycVerifiedName: u.kycVerifiedName || '',
      kycPanMasked: u.kycPanMasked || '',
      kycAadhaarLast4: u.kycAadhaarLast4 || '',
      kycQrSignatureVerified: Boolean(u.kycQrSignatureVerified),
      businessDocType: u.kycFullDocs?.businessDocType || '',
      kycFullDocs: {
        panDocKey: u.kycFullDocs?.panDocKey || u.kycInstantAuditDocs?.panDocKey || '',
        businessDocKey: u.kycFullDocs?.businessDocKey || '',
        businessDocType: u.kycFullDocs?.businessDocType || '',
        bankDocKey: u.kycFullDocs?.bankDocKey || '',
        selfieDocKey: u.kycFullDocs?.selfieDocKey || u.kycInstantAuditDocs?.selfieDocKey || '',
        maskedAadhaarDocKey: u.kycFullDocs?.maskedAadhaarDocKey || u.kycInstantAuditDocs?.maskedAadhaarDocKey || ''
      },
      pickupAddress: u.pickupAddress || null,
      city: u.city || '',
      state: u.state || '',
      pincode: u.pincode || '',
      createdAt: u.createdAt || null
    }));

    return res.json({
      success: true,
      count: pendingReviews.length,
      pendingReviews
    });
  } catch (error) {
    console.error('Admin getPendingFullKyc error:', error);
    return res.status(500).json({ error: 'Failed to retrieve pending Full KYC reviews' });
  }
};

/**
 * @desc    Stream private R2 KYC document image for an Admin reviewer
 * @route   GET /api/v1/admin/kyc/doc/:userId/:docField
 * @access  Private (Admin)
 */
const getFullKycDocument = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { userId, docField } = req.params;
    if (!mongoose.isValidObjectId(userId)) {
      return res.status(400).json({ error: 'Invalid user ID' });
    }

    const ALLOWED_DOC_FIELDS = ['panDocKey', 'businessDocKey', 'bankDocKey', 'selfieDocKey', 'maskedAadhaarDocKey'];
    if (!ALLOWED_DOC_FIELDS.includes(docField)) {
      return res.status(400).json({ error: 'Invalid document field. Must be panDocKey, businessDocKey, bankDocKey, selfieDocKey, or maskedAadhaarDocKey.' });
    }

    const user = await User.findById(userId).select('kycFullDocs kycFullStatus kycInstantAuditDocs kycInstantAuditStatus').lean();
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const key = user.kycFullDocs?.[docField] || user.kycInstantAuditDocs?.[docField];
    if (!key || typeof key !== 'string' || !key.trim()) {
      return res.status(404).json({ error: 'Document not found or already deleted after review.' });
    }

    const safeKey = key.trim();
    if (safeKey.includes('..') || safeKey.startsWith('/')) {
      return res.status(400).json({ error: 'Invalid document key.' });
    }

    const { getObjectFromR2 } = require('../services/r2Service');
    const s3Object = await getObjectFromR2(safeKey);
    if (!s3Object || !s3Object.Body) {
      return res.status(404).json({ error: 'Document file not found in R2.' });
    }

    const headers = {
      'Content-Type': s3Object.ContentType || 'image/jpeg',
      'Cache-Control': 'no-store, no-cache, must-revalidate, private',
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Content-Security-Policy': "default-src 'none'; sandbox;"
    };
    if (s3Object.ContentLength !== undefined) {
      headers['Content-Length'] = s3Object.ContentLength;
    }
    if (s3Object.ETag) {
      headers.ETag = s3Object.ETag;
    }
    res.set(headers);

    if (typeof s3Object.Body.pipe === 'function') {
      return s3Object.Body.pipe(res);
    }
    return res.send(Buffer.isBuffer(s3Object.Body) ? s3Object.Body : Buffer.from(s3Object.Body));
  } catch (error) {
    if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) {
      return res.status(404).json({ error: 'Document file not found in R2.' });
    }
    console.error('Admin getFullKycDocument error:', error);
    return res.status(500).json({ error: 'Failed to retrieve KYC document' });
  }
};

/**
 * @desc    Approve or Reject Full KYC submission and delete temporary R2 review files
 * @route   POST /api/v1/admin/kyc/:userId/review
 * @access  Private (Admin)
 */
const reviewFullKyc = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;
    const { userId } = req.params;
    if (!mongoose.isValidObjectId(userId)) {
      return res.status(400).json({ error: 'Invalid user ID' });
    }

    const decision = String(req.body?.decision || '').trim().toLowerCase();
    if (!['approve', 'reject'].includes(decision)) {
      return res.status(400).json({ error: "Invalid decision. Must be 'approve' or 'reject'." });
    }

    const cleanReason = String(req.body?.reason || '').trim().slice(0, 500);
    if (decision === 'reject' && !cleanReason) {
      return res.status(400).json({ error: 'A rejection reason is required when rejecting Full KYC.' });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const hasPendingFull = user.kycFullStatus === 'pending_review';
    const hasPendingInstant = user.kycStatus === 'pending_review';
    const hasPendingInstantAudit = user.kycInstantAuditStatus === 'pending_review';
    if (!hasPendingFull && !hasPendingInstant && !hasPendingInstantAudit) {
      return res.status(400).json({ error: 'User does not have a pending KYC review.' });
    }

    const docsToDelete = [
      user.kycFullDocs?.panDocKey,
      user.kycFullDocs?.businessDocKey,
      user.kycFullDocs?.bankDocKey,
      user.kycFullDocs?.selfieDocKey,
      user.kycFullDocs?.maskedAadhaarDocKey,
      user.kycInstantAuditDocs?.panDocKey,
      user.kycInstantAuditDocs?.selfieDocKey,
      user.kycInstantAuditDocs?.maskedAadhaarDocKey
    ].filter((k) => typeof k === 'string' && k.trim().length > 0);

    user.kycFullReviewedAt = new Date();
    user.kycFullReviewedBy = req.user?._id || null;

    const isSilentInstantAuditOnly = !hasPendingFull && !hasPendingInstant && hasPendingInstantAudit;

    if (decision === 'approve') {
      if (hasPendingFull) {
        user.kycTier = 'full';
        user.kycFullStatus = 'approved';
        user.kycFullReviewReason = '';
        if (user.kycStatus !== 'verified') {
          user.kycStatus = 'verified';
        }
        // Automatically save verified Full KYC bank details to user.bankDetails for COD settlements
        const pendingBank = user.kycFullDocs?.pendingBankDetails;
        if (pendingBank && pendingBank.accountNumber && pendingBank.ifscCode) {
          user.bankDetails = {
            ...(user.bankDetails || {}),
            accountHolderName: pendingBank.accountHolderName || user.kycVerifiedName || user.fullName || '',
            accountNumber: pendingBank.accountNumber,
            ifscCode: pendingBank.ifscCode,
            bankName: pendingBank.bankName || user.bankDetails?.bankName || '',
            upiId: user.bankDetails?.upiId || ''
          };
          user.kycFullDocs.pendingBankDetails = {
            accountHolderName: '',
            accountNumber: '',
            ifscCode: '',
            bankName: ''
          };
        }
      } else if (hasPendingInstant) {
        user.kycStatus = 'verified';
        if (user.kycTier !== 'full') user.kycTier = 'instant';
        user.kycVerifiedAt = user.kycVerifiedAt || new Date();
        user.kycFullReviewReason = '';
      }
      if (hasPendingInstantAudit) {
        user.kycInstantAuditStatus = 'approved';
      }
    } else {
      if (hasPendingFull) {
        user.kycFullStatus = 'rejected';
        user.kycFullReviewReason = cleanReason;
        if (user.kycStatus === 'verified' && user.kycTier !== 'instant') {
          user.kycTier = 'instant';
        } else if (user.kycStatus !== 'verified') {
          user.kycTier = 'none';
        }
      } else {
        user.kycStatus = 'rejected';
        user.kycTier = 'none';
        user.kycVerifiedAt = undefined;
        user.kycPanHash = undefined;
        user.kycAadhaarHash = undefined;
        user.kycReviewReason = cleanReason;
        user.kycFullReviewReason = cleanReason;
      }
      if (hasPendingInstantAudit) {
        user.kycInstantAuditStatus = 'rejected';
      }
    }

    user.kycFullDocs = {
      panDocKey: '',
      businessDocKey: '',
      businessDocType: user.kycFullDocs?.businessDocType || '',
      bankDocKey: '',
      selfieDocKey: '',
      maskedAadhaarDocKey: ''
    };
    user.kycInstantAuditDocs = {
      panDocKey: '',
      selfieDocKey: '',
      maskedAadhaarDocKey: ''
    };

    await user.save();

    const { deleteFromR2 } = require('../services/r2Service');
    const r2Cleanup = { attempted: docsToDelete.length, deleted: 0, failedKeys: [] };
    for (const key of docsToDelete) {
      try {
        await deleteFromR2(key);
        r2Cleanup.deleted += 1;
      } catch (r2Err) {
        console.error(`[ADMIN KYC REVIEW] Failed to delete R2 key ${key}:`, r2Err.message);
        r2Cleanup.failedKeys.push(key);
      }
    }

    await logAudit(
      req,
      isSilentInstantAuditOnly
        ? decision === 'approve'
          ? 'APPROVE_INSTANT_KYC_AUDIT'
          : 'REJECT_INSTANT_KYC_AUDIT'
        : decision === 'approve'
        ? 'APPROVE_FULL_KYC'
        : 'REJECT_FULL_KYC',
      'User',
      user._id,
      {
        decision,
        reason: cleanReason || undefined,
        r2KeysDeleted: r2Cleanup.deleted,
        r2FailedKeys: r2Cleanup.failedKeys
      }
    );

    // Silent Instant KYC audit does not notify the user; Normal/Pending KYC sends status notification
    if (!isSilentInstantAuditOnly) {
      try {
        await createNotification(
          user._id,
          decision === 'approve' ? '✅' : '⚠️',
          decision === 'approve' ? 'Full KYC Approved — COD Unlocked' : 'Full KYC Rejected',
          decision === 'approve'
            ? 'Your business & bank documents have been verified. Cash on Delivery (COD) shipments are now unlocked on your account.'
            : `Your Full KYC submission was rejected: ${cleanReason}. You may still book Prepaid shipments and resubmit clear documents.`,
          decision === 'approve' ? 'confirmed' : 'alert'
        );
      } catch (nonFatalErr) {
        console.error('[ADMIN] Non-fatal operation failed:', nonFatalErr.message);
      }
    }

    return res.json({
      success: true,
      message:
        decision === 'approve'
          ? 'Full KYC approved. COD is now unlocked and temporary review documents have been deleted.'
          : 'Full KYC rejected and temporary review documents have been deleted.',
      user: {
        _id: user._id,
        kycTier: user.kycTier,
        kycFullStatus: user.kycFullStatus,
        kycFullReviewedAt: user.kycFullReviewedAt,
        kycFullReviewedBy: user.kycFullReviewedBy,
        kycFullReviewReason: user.kycFullReviewReason
      },
      r2Cleanup
    });
  } catch (error) {
    console.error('Admin reviewFullKyc error:', error);
    return res.status(500).json({ error: 'Failed to process Full KYC review' });
  }
};

/**
 * @desc    Revoke a user's completed/active KYC and trigger Re-KYC
 * @route   POST /api/v1/<admin-prefix>/kyc/:userId/revoke
 * @access  Admin (super_admin, operations_admin)
 */
const revokeUserKyc = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin'])) return;

    const { userId } = req.params;
    if (!mongoose.isValidObjectId(userId)) {
      return res.status(400).json({ error: 'Invalid user ID' });
    }

    const cleanReason = String(req.body?.reason || '').trim().slice(0, 500);
    if (cleanReason.length < 3) {
      return res.status(400).json({ error: 'A clear Re-KYC reason is required (at least 3 characters).' });
    }

    const user = await User.findById(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const hasActiveKyc =
      user.kycStatus === 'verified' ||
      user.kycStatus === 'pending_review' ||
      user.kycTier === 'instant' ||
      user.kycTier === 'full' ||
      user.kycFullStatus === 'approved' ||
      user.kycFullStatus === 'pending_review';

    if (!hasActiveKyc) {
      return res.status(400).json({ error: 'User does not have an active or verified KYC to revoke.' });
    }

    const previousState = {
      kycStatus: user.kycStatus,
      kycTier: user.kycTier,
      kycFullStatus: user.kycFullStatus
    };

    const docsToDelete = [
      user.kycFullDocs?.panDocKey,
      user.kycFullDocs?.businessDocKey,
      user.kycFullDocs?.bankDocKey,
      user.kycFullDocs?.selfieDocKey,
      user.kycFullDocs?.maskedAadhaarDocKey,
      user.kycInstantAuditDocs?.panDocKey,
      user.kycInstantAuditDocs?.selfieDocKey,
      user.kycInstantAuditDocs?.maskedAadhaarDocKey
    ].filter(Boolean);

    user.kycStatus = 'rejected';
    user.kycTier = 'none';
    user.kycVerifiedAt = undefined;
    user.kycReviewReason = cleanReason;
    user.kycPanHash = undefined;
    user.kycAadhaarHash = undefined;

    if (user.kycFullStatus && user.kycFullStatus !== 'none') {
      user.kycFullStatus = 'rejected';
    }
    user.kycFullReviewReason = cleanReason;
    user.kycFullReviewedAt = new Date();
    user.kycFullReviewedBy = req.user?._id || null;
    user.kycFullDocs = {
      panDocKey: '',
      businessDocKey: '',
      businessDocType: user.kycFullDocs?.businessDocType || '',
      bankDocKey: '',
      selfieDocKey: '',
      maskedAadhaarDocKey: ''
    };
    user.kycInstantAuditStatus = 'none';
    user.kycInstantAuditDocs = {
      panDocKey: '',
      selfieDocKey: '',
      maskedAadhaarDocKey: ''
    };

    await user.save();

    const { deleteFromR2 } = require('../services/r2Service');
    const r2Cleanup = { attempted: docsToDelete.length, deleted: 0, failedKeys: [] };
    for (const key of docsToDelete) {
      try {
        await deleteFromR2(key);
        r2Cleanup.deleted += 1;
      } catch (r2Err) {
        console.error(`[ADMIN KYC REVOKE] Failed to delete R2 key ${key}:`, r2Err.message);
        r2Cleanup.failedKeys.push(key);
      }
    }

    await logAudit(req, 'REVOKE_USER_KYC', 'User', user._id, {
      reason: cleanReason,
      previousState,
      r2KeysDeleted: r2Cleanup.deleted,
      r2FailedKeys: r2Cleanup.failedKeys
    });

    try {
      await createNotification(
        user._id,
        '⚠️',
        'KYC Revoked — Re-KYC Required',
        `Your KYC verification was revoked by the compliance team: ${cleanReason}. Please complete Re-KYC from your dashboard to continue booking shipments.`,
        'alert'
      );
    } catch (nonFatalErr) {
      console.error('[ADMIN] Non-fatal notification failed:', nonFatalErr.message);
    }

    return res.json({
      success: true,
      message: 'User KYC revoked. Re-KYC has been triggered for this account.',
      user: {
        _id: user._id,
        kycStatus: user.kycStatus,
        kycTier: user.kycTier,
        kycFullStatus: user.kycFullStatus,
        kycReviewReason: user.kycReviewReason,
        kycFullReviewReason: user.kycFullReviewReason
      },
      r2Cleanup
    });
  } catch (error) {
    console.error('Admin revokeUserKyc error:', error);
    return res.status(500).json({ error: 'Failed to revoke user KYC' });
  }
};

/**
 * @desc    Get Support Tickets for Admin Operations / Support
 * @route   GET /api/v1/<admin-prefix>/support-tickets
 * @access  Admin (super_admin, operations_admin, support_admin)
 */
const getSupportTickets = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin', 'support_admin'])) return;

    const { status } = req.query;
    const filter = {};
    if (status && status !== 'all' && ['Open', 'In Progress', 'Resolved', 'Closed'].includes(status)) {
      filter.status = status;
    }

    const [tickets, openCount] = await Promise.all([
      SupportTicket.find(filter)
        .populate('userId', 'fullName email phone role')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean(),
      SupportTicket.countDocuments({ status: { $in: ['Open', 'In Progress'] } })
    ]);

    return res.json({ success: true, tickets, openCount });
  } catch (error) {
    console.error('Admin getSupportTickets error:', error);
    return res.status(500).json({ error: 'Failed to load support tickets' });
  }
};

/**
 * @desc    Reply to / update status of a Support Ticket
 * @route   PUT /api/v1/<admin-prefix>/support-tickets/:id
 * @access  Admin (super_admin, operations_admin, support_admin)
 */
const updateSupportTicket = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'operations_admin', 'support_admin'])) return;

    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(400).json({ error: 'Invalid ticket ID' });
    }

    const { status, adminReply } = req.body || {};
    const allowedStatuses = ['Open', 'In Progress', 'Resolved', 'Closed'];
    if (status !== undefined && !allowedStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status. Allowed: Open, In Progress, Resolved, Closed' });
    }
    if (adminReply !== undefined && (typeof adminReply !== 'string' || adminReply.trim().length > 3000)) {
      return res.status(400).json({ error: 'Admin reply must be a string under 3000 characters' });
    }

    const ticket = await SupportTicket.findById(req.params.id);
    if (!ticket) {
      return res.status(404).json({ error: 'Support ticket not found' });
    }

    const previousStatus = ticket.status;
    if (status) {
      ticket.status = status;
      if (status === 'Resolved' || status === 'Closed') {
        ticket.resolvedAt = new Date();
      }
    }
    const cleanReply = typeof adminReply === 'string' ? adminReply.trim() : '';
    if (cleanReply) {
      ticket.adminReply = cleanReply;
      ticket.repliedBy = req.user._id;
      ticket.repliedAt = new Date();
    }

    await ticket.save();

    await logAudit(req, 'UPDATE_SUPPORT_TICKET', 'SupportTicket', ticket.ticketId, {
      previousStatus,
      newStatus: ticket.status,
      hasReply: Boolean(cleanReply)
    });

    if (cleanReply || (status && status !== previousStatus)) {
      await createNotification(
        ticket.userId,
        'help',
        `Support Ticket ${ticket.ticketId} — ${ticket.status}`,
        cleanReply
          ? `Support response on "${ticket.subject}": ${cleanReply.slice(0, 220)}`
          : `Your support ticket "${ticket.subject}" status changed to ${ticket.status}.`,
        ticket.status === 'Resolved' ? 'confirmed' : 'info'
      );
    }

    return res.json({ success: true, ticket });
  } catch (error) {
    console.error('Admin updateSupportTicket error:', error);
    return res.status(500).json({ error: 'Failed to update support ticket' });
  }
};

const getBankRefundPayouts = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'finance_admin'])) return;
    const statusFilter = req.query.status || 'all';
    const query = { walletType: 'bank_refund_payout' };
    if (statusFilter !== 'all') query.status = statusFilter;
    const rawPayouts = await WalletTransaction.find(query)
      .populate('userId', 'fullName phone bankDetails')
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();
    const payouts = rawPayouts.map((p) => (
      p.userId?.bankDetails
        ? { ...p, userId: { ...p.userId, bankDetails: maskBankDetails(p.userId.bankDetails) } }
        : p
    ));
    res.json({ payouts });
  } catch (err) {
    console.error('[Admin getBankRefundPayouts]:', err);
    res.status(500).json({ error: 'Failed to load buyer bank refund payouts.' });
  }
};

const processBankRefundPayout = async (req, res) => {
  try {
    if (!requireAdminSubRole(req, res, ['super_admin', 'finance_admin'])) return;
    const { id } = req.params;
    const { action, utrNumber, notes } = req.body || {};
    if (!['approve', 'fail'].includes(action)) {
      return res.status(400).json({ error: 'Invalid action. Use approve or fail.' });
    }
    const newStatus = action === 'approve' ? 'success' : 'failed';
    const tx = await WalletTransaction.findOneAndUpdate(
      { _id: id, walletType: 'bank_refund_payout', status: 'pending' },
      {
        $set: {
          status: newStatus,
          'metadata.settledBy': req.user?._id,
          'metadata.settledAt': new Date().toISOString(),
          ...(utrNumber ? { 'metadata.utrNumber': String(utrNumber).trim() } : {}),
          ...(notes ? { 'metadata.adminNotes': String(notes).trim() } : {})
        }
      },
      { new: true }
    );
    if (!tx) {
      return res.status(409).json({ error: 'Refund payout not found or already processed.' });
    }
    if (tx.userId) {
      await createNotification(
        tx.userId,
        'payments',
        action === 'approve' ? 'Bank/UPI Refund Sent' : 'Bank/UPI Refund Failed',
        action === 'approve'
          ? `Your refund of ₹${tx.amount} has been transferred to ${tx.metadata?.payoutDestination || 'your Bank/UPI'}${utrNumber ? ` (UTR: ${utrNumber})` : ''}.`
          : `Your refund payout of ₹${tx.amount} could not be processed${notes ? `: ${notes}` : ''}. Please update your Bank/UPI details and contact support.`,
        'payment'
      );
    }
    await logAudit(req, 'PROCESS_BANK_REFUND', 'WalletTransaction', id, { action, utrNumber, notes, amount: tx.amount });
    res.json({ success: true, payout: tx });
  } catch (err) {
    console.error('[Admin processBankRefundPayout]:', err);
    res.status(500).json({ error: 'Failed to process bank refund payout.' });
  }
};

module.exports = {
  getAnalyticsDashboard,
  reconcileLedger,
  triggerMediaCleanup,
  getAllUsers,
  getUserById,
  suspendUser,
  unsuspendUser,
  updateUserRole,
  deleteUser,
  toggleUserVerification,
  updateUserProfileFields,
  sendDirectNotification,
  adjustUserBalances,
  getUserTransactions,
  getAllShipments,
  getSingleShipment,
  cancelShipmentAdmin,
  confirmDeliveryManually,
  toggleShipmentLock,
  editShipmentDetails,
  manageInboxQr,
  getAllReturns,
  overrideReturnStatus,
  forceApproveReturn,
  forceRejectReturn,
  setReturnAwb,
  setReplacementAwb,
  overrideShipmentStatus,
  forceReleaseEscrow,
  forceRefundEscrow,
  getAllDisputes,
  resolveDispute,
  getFinancialSummary,
  getLiveEscrowBreakdown,
  getWithdrawalRequests,
  processWithdrawal,
  getBankRefundPayouts,
  processBankRefundPayout,
  adjustWalletBalance,
  getSystemConfig,
  updateSystemConfig,
  getBulkJobs,
  broadcastNotification,
  getAuditLogs,
  exportData,
  getCacheMetricsHandler,
  clearCacheHandler,
  revokeUserSessions,
  getPendingFullKyc,
  getFullKycDocument,
  reviewFullKyc,
  revokeUserKyc,
  getSupportTickets,
  updateSupportTicket
};

