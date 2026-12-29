const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');

const workerSchema = new mongoose.Schema(
    {
        transitionRevision: { type: Number, select: false },
        formerBranchIds: { type: [mongoose.Schema.Types.ObjectId], select: false, default: undefined },
        name: {
            type: String,
            required: [true, 'Worker name is required'],
            trim: true,
        },

        phone: {
            type: String,
            required: [true, 'Worker phone is required'],
            unique: true,
            trim: true,
        },

        password: {
            type: String,
            required: [true, 'Worker password is required'],
            minlength: 6,
            select: false,
        },

        // Missing on legacy records until the next password or status change.
        sessionVersion: { type: Number, select: false },

        isActive: {
            type: Boolean,
            default: true,
        },
    },
    {
        timestamps: true,
    }
);

// Hash password before saving
workerSchema.pre('save', async function () {
    if (!this.isModified('password')) return;

    this.password = await bcrypt.hash(this.password, 12);

});

// Compare login password
workerSchema.methods.correctPassword = async function (
    candidatePassword,
    workerPassword
) {
    return await bcrypt.compare(
        candidatePassword,
        workerPassword
    );
};

require('../utils/branchScope').scoped(workerSchema);
workerSchema.index({ branchId: 1, isActive: 1 });

const Worker = mongoose.model('Worker', workerSchema);

module.exports = Worker;
