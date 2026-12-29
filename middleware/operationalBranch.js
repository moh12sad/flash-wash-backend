const Branch = require('../models/Branch');
const { protect } = require('./protect');
const { run } = require('../utils/branchScope');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');

// Existing public endpoints stay on the original branch. Only a verified
// account can select another branch, even for otherwise public settings.
module.exports = catchAsync(async (req, res, next) => {
    req.resolveBranch = true;
    if (req.get('X-Branch-Id') !== undefined ||
        (req.get('authorization') && /^\/business-settings\/?$/i.test(req.path))) {
        return protect(req, res, next);
    }
    const slug = req.get('X-Booking-Branch');
    let filter = { isMain: true };
    if (slug !== undefined) {
        if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) throw new AppError('Invalid branch', 404);
        filter = { slug, isMain: false };
    } else {
        // Existing external rating URLs carry only the order ID. Resolve ownership
        // exclusively for that public projection, never for tracking or payments.
        const rating = req.path.match(/^\/Orders\/([a-f0-9]{24})\/rating\/?$/i);
        if (rating) {
            const Order = require('../models/WashOrder');
            const row = await Order.collection.findOne({ _id: new Order.base.Types.ObjectId(rating[1]) },
                { projection: { branchId: 1 } });
            if (!row?.branchId) throw new AppError('Order not found', 404);
            filter = { _id: row.branchId };
        }
    }
    const branch = await Branch.findOne(filter).lean();
    if (!branch && slug) throw new AppError('Branch not found', 404);
    if (!branch) throw new AppError('Main branch migration required', 503);
    req.branch = branch;
    req.branchId = branch._id;
    run(req.branchId, next);
});
