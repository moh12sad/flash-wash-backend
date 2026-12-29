const mongoose = require('mongoose');

const branchSchema = new mongoose.Schema({
    name: { type: String, required: true, trim: true },
    address: { type: String, trim: true },
    phone: { type: String, trim: true },
    slug: {
        type: String, required: true, immutable: true, unique: true,
        match: /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
    },
    isMain: { type: Boolean, default: false, immutable: true },
    isActive: { type: Boolean, default: true },
    writeRevision: { type: Number, select: false },
}, {
    timestamps: true,
    // Only the maintenance tool provisions the collection and unique indexes.
    autoCreate: false,
    autoIndex: false,
});

branchSchema.index({ isMain: 1 }, {
    unique: true, partialFilterExpression: { isMain: true },
});

// Refuse partial cutovers, including databases with only the Phase 1 backfill.
branchSchema.statics.assertReady = async function () {
    if (!await this.exists({ isMain: true })) throw new Error('Run main branch migration before startup');
    for (const model of Object.values(mongoose.models)) {
        if (!model.schema.path('branchId') || model.modelName === 'WhatsAppMessage') continue;
        if (model.modelName === 'WhatsAppConversation') {
            const indexes = await model.collection.indexes();
            if (indexes.some(i => i.unique && i.key.phone && !i.key.branchId) ||
                !indexes.some(i => i.unique && i.key.branchId && i.key.phone)) {
                throw new Error('WhatsApp branch index migration required');
            }
            continue;
        }
        if (await model.collection.findOne({ branchId: null }, { projection: { _id: 1 } })) {
            throw new Error('Unassigned records in ' + model.collection.name);
        }
        if (model.modelName === 'WashOrder') {
            const indexes = await model.collection.indexes();
            if (!indexes.some(i => i.name === 'unique_active_customer' && i.unique) ||
                await model.collection.findOne({ status: { $in: require('../utils/customerPhone').active },
                    customerKey: null }, { projection: { _id: 1 } })) {
                throw new Error('Customer identity migration required');
            }
        }
        const required = model.schema.indexes().find(([keys, options]) => keys.branchId && options.unique);
        if (!required) continue;
        const indexes = await model.collection.indexes();
        if (!indexes.some(i => i.unique && JSON.stringify(i.key) === JSON.stringify(required[0])) ||
            indexes.some(i => i.name === 'name_1' && i.unique)) {
            throw new Error('Branch index migration required for ' + model.collection.name);
        }
    }
};

module.exports = mongoose.model('Branch', branchSchema);
