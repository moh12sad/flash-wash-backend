const mongoose = require('mongoose');
const schema = new mongoose.Schema({
    branchId: { type: mongoose.Schema.Types.ObjectId, ref: 'Branch', default: null },
    phone: { type: String, required: true },
    name: String,
    lastMessage: String,
    lastAt: Date,
    lastIncoming: Date,
    unread: { type: Number, default: 0 },
});
schema.index({ branchId: 1, phone: 1 }, { unique: true });
schema.index({ lastAt: -1, _id: -1 });
module.exports = mongoose.model('WhatsAppConversation', schema);
