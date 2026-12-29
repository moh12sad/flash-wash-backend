const { randomUUID } = require('node:crypto');
const mongoose = require('mongoose');
const Branch = require('../models/Branch');
const Package = require('../models/Package');
const Business = require('../models/BusinessSetting');
const Payment = require('../models/PaymentSetting');
const Worker = require('../models/Worker');
const Order = require('../models/WashOrder');
const Attendance = require('../models/Attendance');
const { run, lockBranch } = require('../utils/branchScope');
const workerTransition = require('../utils/workerTransition');
const catchAsync = require('../utils/catchAsync');
const AppError = require('../utils/appError');

function id(value) {
    if (!mongoose.isObjectIdOrHexString(value)) throw new AppError('Invalid ID', 400);
    return new mongoose.Types.ObjectId(value);
}

function details(body, creating = false) {
    const fields = {};
    for (const key of ['name', 'address', 'phone']) {
        if (!creating && body[key] === undefined) continue;
        if (typeof body[key] !== 'string' || (!body[key].trim() && (creating || key === 'name'))) {
            throw new AppError('Enter valid branch information', 400);
        }
        fields[key] = body[key].trim();
    }
    if (!creating && body.isActive !== undefined) {
        if (typeof body.isActive !== 'boolean') throw new AppError('Invalid branch status', 400);
        fields.isActive = body.isActive;
    }
    return fields;
}

exports.list = catchAsync(async (req, res) => {
    const branches = await Branch.find().sort({ isMain: -1, name: 1 });
    res.json({ status: 'success', data: { branches, current: req.branchId } });
});

exports.create = catchAsync(async (req, res) => {
    const fields = details(req.body, true);
    const source = req.body.copyFrom ? id(req.body.copyFrom) : null;
    const prefix = fields.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    const slug = (prefix || 'branch') + '-' + randomUUID().slice(0, 12);
    const branch = await Branch.db.transaction(async session => {
        const created = await new Branch({ ...fields, slug }).save({ session });
        if (source) await lockBranch(source, session);
        // Only operational settings are cloned. Do not share Cloudinary deletion
        // handles, geographic settings, credentials or transactional documents.
        const settings = source && await Business.collection.findOne({ branchId: source }, {
            session, projection: { _id: 0, openingTime: 1, closingTime: 1, weeklyDaysOff: 1,
                workerCommission: 1, cafeCommission: 1 },
        });
        await run(created._id, async () => {
            await new Business({ ...settings, branchId: created._id }).save({ session });
            if (!source) return;
            const payment = await Payment.collection.findOne({ branchId: source }, { session });
            if (payment) await new Payment({ branchId: created._id,
                vodafoneCashNumber: payment.vodafoneCashNumber, instapayAccount: payment.instapayAccount,
            }).save({ session });
            const packages = Package.collection.find({ branchId: source }, { session });
            for await (const item of packages) {
                const { name, price, cost, duration, type, isActive, description,
                    workerCommission, cafeCommission } = item;
                await new Package({ branchId: created._id, name, price, cost, duration, type,
                    isActive, description, workerCommission, cafeCommission }).save({ session });
            }
        });
        return created;
    });
    res.status(201).json({ status: 'success', data: { branch } });
});

exports.edit = catchAsync(async (req, res) => {
    const branch = await Branch.findByIdAndUpdate(id(req.params.id), { $set: details(req.body) },
        { returnDocument: 'after', runValidators: true });
    if (!branch) throw new AppError('Branch not found', 404);
    res.json({ status: 'success', data: { branch } });
});

exports.remove = catchAsync(async (req, res) => {
    const branchId = id(req.params.id);
    await Branch.db.transaction(async session => {
        const branch = await Branch.findById(branchId).session(session);
        if (!branch) throw new AppError('Branch not found', 404);
        if (branch.isMain) throw new AppError('The main branch cannot be deleted', 409);
        await lockBranch(branchId, session);
        const protectedModels = [Order, Attendance, require('../models/Expense'),
            require('../utils/monthlyExpenses').Rule, mongoose.model('DeletedOccurrence'),
            require('../models/Helper'), require('../models/WhatsAppMessage'),
            require('../models/WhatsAppConversation')];
        for (const model of [Worker, ...protectedModels]) {
            const filter = model === Worker ? { $or: [{ branchId }, { formerBranchIds: branchId }] } : { branchId };
            if (await model.collection.findOne(filter, { session, projection: { _id: 1 } })) {
                throw new AppError('Branch has staff or history. Deactivate it instead.', 409);
            }
        }
        for (const model of [Package, Business, Payment]) {
            await model.collection.deleteMany({ branchId }, { session });
        }
        await branch.deleteOne({ session });
    });
    res.status(204).end();
});

exports.transfer = catchAsync(async (req, res) => {
    const worker = id(req.params.id);
    const target = id(req.body.targetBranchId);
    if (target.equals(req.branchId)) throw new AppError('Select a different branch', 400);
    await workerTransition(worker, async session => {
        await lockBranch(target, session);
        if (await Order.exists({ worker, status: 'washing' }) ||
            await Attendance.exists({ worker, 'checkIn.time': { $ne: null }, 'checkOut.time': null })) {
            throw new AppError('Finish the wash and check out before transferring', 409);
        }
        const result = await Worker.collection.updateOne({ _id: worker, branchId: req.branchId }, {
            $set: { branchId: target }, $inc: { sessionVersion: 1 },
            $addToSet: { formerBranchIds: req.branchId },
        }, { session });
        if (!result.matchedCount) throw new AppError('Worker not found', 404);
    });
    res.status(204).end();
});

exports.earnings = catchAsync(async (req, res) => {
    const worker = id(req.params.id);
    if (!await Worker.exists({ _id: worker })) throw new AppError('Worker not found', 404);
    // Admin-only exception to branch scope. Group this worker's saved amounts only.
    const rows = await Order.collection.aggregate([
        { $match: { worker, status: 'completed' } },
        { $group: { _id: '$branchId', earnings: { $sum: '$workerCommission' } } },
    ]).toArray();
    const branches = await Branch.find({ _id: { $in: rows.map(row => row._id) } });
    const earnings = rows.map(row => ({
        name: branches.find(branch => branch._id.equals(row._id))?.name,
        amount: row.earnings,
    }));
    res.json({ status: 'success', data: { earnings, total: rows.reduce((s, row) => s + row.earnings, 0) } });
});
