const mongoose = require('mongoose');

const paymentSettingSchema = new mongoose.Schema(
    {
        vodafoneCashNumber: {
            type: String,
            required: true,
            trim: true,
        },

        instapayAccount: {
            type: String,
            required: true,
            trim: true,
        },
    },
    {
        timestamps: true,
    }
);

require('../utils/branchScope').scoped(paymentSettingSchema);
paymentSettingSchema.index({ branchId: 1 }, { unique: true, partialFilterExpression: { branchId: { $type: 'objectId' } } });

const PaymentSetting = mongoose.model(
    'PaymentSetting',
    paymentSettingSchema
);

module.exports = PaymentSetting;