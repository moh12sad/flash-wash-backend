const { run, storage } = require('../utils/branchScope');
const mongoose = require('mongoose');
const Admin = require('../models/Admin');
const Worker = require('../models/Worker');
const Branch = require('../models/Branch');
const AppError = require('../utils/appError');
const catchAsync = require('../utils/catchAsync');

// Run after protect. Never accept identity or membership from a request body.
module.exports = catchAsync(async (req, res, next) => {
    const { id, role, sessionVersion } = req.user;
    const requested = req.get('X-Branch-Id');
    if (requested !== undefined && !mongoose.isObjectIdOrHexString(requested)) {
        throw new AppError('Invalid branch ID', 400);
    }

    let assigned;
    if (role === 'worker') {
        const worker = await storage.exit(async () => Worker.findById(id).select('isActive +sessionVersion branchId'));
        if (!worker?.isActive || (worker.sessionVersion ?? 0) !== sessionVersion) {
            throw new AppError('Worker session no longer valid', 401);
        }
        assigned = worker.branchId;
        if (!assigned || (requested && !assigned.equals(requested))) {
            throw new AppError('Branch access denied', 403);
        }
    } else if (role === 'admin' || role === 'operational_manager') {
        if (!await Admin.exists({ _id: id, role })) {
            throw new AppError('Account no longer authorized', 403);
        }
    } else {
        throw new AppError('Branch access denied', 403);
    }

    const selected = assigned ?? requested;
    const branch = await Branch.findOne(selected ? { _id: selected } : { isMain: true }).lean();
    if (!branch && selected) throw new AppError('Branch unavailable', 403);
    if (!branch) throw new AppError('Main branch is not initialized', 503);
    req.branch = branch;
    req.branchId = branch._id;
    req.branchAuthorized = true;
    run(req.branchId, next);
});
