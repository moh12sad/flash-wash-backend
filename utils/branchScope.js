const { AsyncLocalStorage } = require('node:async_hooks');
const mongoose = require('mongoose');
const Branch = require('../models/Branch');
const AppError = require('./appError');

// HTTP requests enter here before the existing routers. Jobs that scan all
// branches explicitly carry the originating record's ownership into new rows.
const storage = new AsyncLocalStorage();
const current = () => storage.getStore();
const run = (branchId, fn) => storage.run({ branchId }, fn);

function scoped(schema) {
    schema.add({ branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', immutable: true } });
    schema.pre(/^(find|count|update|delete|distinct|replace)/, function () {
        const scope = current();
        if (!scope) return;
        const { branchId, session } = scope;
        if (session) this.session(session);
        if (this.model.modelName === 'Worker' && this.getOptions().historicalWorker) {
            delete this.options.historicalWorker;
            this.and([{ $or: [{ branchId }, { formerBranchIds: branchId }] }]);
        } else {
            this.where({ branchId });
        }
    });
    schema.pre('save', function () {
        const scope = current();
        if (!scope) return;
        if (this.isNew) this.branchId = scope.branchId;
        else this.$where = { ...this.$where, branchId: scope.branchId };
        if (scope.session) this.$session(scope.session);
    });
    return schema;
}

// Serialize new records with branch removal. Existing records can still be
// processed while a branch is inactive.
async function lockBranch(branchId, session, booking = false) {
    const filter = { _id: branchId };
    if (booking) filter.isActive = true;
    const result = await Branch.collection.updateOne(filter, { $inc: { writeRevision: 1 } }, { session });
    if (!result.matchedCount) throw new AppError('Branch unavailable', 409);
}

async function insert(Model, fields) {
    const scope = current();
    if (!scope) return Model.create(fields);
    const save = async session => {
        await lockBranch(scope.branchId, session, Model.modelName === 'WashOrder');
        return new Model({ ...fields, branchId: scope.branchId }).save({ session });
    };
    return scope.session ? save(scope.session) : Model.db.transaction(save);
}

module.exports = { current, run, scoped, insert, lockBranch, storage };
