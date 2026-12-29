const AppError = require('./appError');

// Keep the final order assignment and checkout mutually exclusive in this
// API process. Photo uploads run outside the guard and may outlast a shift.
const busy = new Set();

module.exports = async function workerTransition(workerId, write) {
    const key = String(workerId);
    if (busy.has(key)) {
        throw new AppError('Worker status is changing. Please try again.', 409);
    }
    busy.add(key);
    try {
        const { current, storage } = require('./branchScope');
        const scope = current();
        if (!scope) return await write();
        const Worker = require('../models/Worker');
        // A common write serializes transfers, check-in/out and final wash
        // assignment across API processes, including after slow uploads.
        return await Worker.db.transaction(async session => {
            const locked = await Worker.collection.updateOne({
                _id: new Worker.base.Types.ObjectId(workerId), branchId: scope.branchId,
            }, { $inc: { transitionRevision: 1 } }, { session });
            if (!locked.matchedCount) throw new AppError('Worker unavailable', 409);
            return storage.run({ ...scope, session }, () => write(session));
        });
    } finally {
        busy.delete(key);
    }
};
