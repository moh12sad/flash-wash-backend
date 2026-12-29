const mongoose = require('mongoose');
const schema = new mongoose.Schema({
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', default: null },
    orderId: { type: mongoose.Schema.Types.ObjectId, ref: 'WashOrder' },
    assignedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'Admin' },
    phone: String,
    metaId: { type: String, unique: true, sparse: true },
    clientId: { type: String, unique: true, sparse: true },
    staff: String,
    role: String,
    direction: String,
    type: String,
    text: String,
    at: Date,
    status: String,
    // Status-only records expire if no matching send is ever recorded.
    expires: { type: Date, expires: 0 },
});
schema.index({ branchId: 1, phone: 1, at: -1, _id: -1 });
module.exports = mongoose.model('WhatsAppMessage', schema);
