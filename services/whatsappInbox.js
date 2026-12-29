const mongoose = require('mongoose');
const Conversation = require('../models/WhatsAppConversation');
const Message = require('../models/WhatsAppMessage');
const DAY = 86400000;
const { normalize } = require('../utils/customerPhone');
const Order = require('../models/WashOrder');
const stages = ['sending', 'accepted', 'sent', 'failed', 'delivered', 'read'];

// Update the preview and unread count in the same transaction as the message.
async function saveMessage(fields, name) {
    const { phone, at, metaId, direction, text, branchId = null } = fields;
    const incoming = direction === 'in';
    for (let attempt = 0; ; attempt++) {
        try {
            return await mongoose.connection.transaction(async session => {
                const prior = metaId && await Message.findOne({ metaId }).session(session);
                if (prior?.direction) return prior;
                const message = prior || new Message();
                message.set({ ...fields, status: prior?.status || fields.status, expires: undefined });
                await message.save({ session });
                const chat = await Conversation.findOne({ phone, branchId }).session(session) ||
                    new Conversation({ phone, branchId });
                if (!chat.lastAt || at >= chat.lastAt) {
                    chat.lastAt = at;
                    chat.lastMessage = text;
                }
                if (incoming) {
                    chat.unread++;
                    if (!chat.lastIncoming || at >= chat.lastIncoming) {
                        chat.lastIncoming = at;
                        if (name) chat.name = name;
                    }
                }
                await chat.save({ session });
                return message;
            });
        } catch (error) {
            if (error.code !== 11000 || attempt >= 2) throw error;
        }
    }
}

async function statusUpdate({ id, status }) {
    const rank = stages.indexOf(status);
    if (!id || rank < 2) return;
    try {
        await Message.updateOne({ metaId: id }, {
            $setOnInsert: { status, expires: new Date(Date.now() + 7 * DAY) },
        }, { upsert: true });
    } catch (error) {
        if (error.code !== 11000) throw error;
    }
    await Message.updateOne({ metaId: id, status: { $in: stages.slice(0, rank) } }, { status });
}

async function ownership(phone, context) {
    if (context) {
        if (typeof context.id !== 'string') return {};
        const parent = await Message.findOne({ phone, metaId: context.id, direction: 'out' }).lean();
        if (!parent?.branchId) return {};
        return { branchId: parent.branchId, orderId: parent.orderId };
    }
    // Check the entire order history, never just the latest order or latest chat.
    const branches = await Order.distinct('branchId', { customerKey: phone });
    if (branches.length !== 1 || !branches[0]) return {};
    const branchId = branches[0];
    if (await Conversation.exists({ phone, branchId: { $nin: [null, branchId] } })) return {};
    return { branchId };
}

async function assign(chatId, branchId, staffId) {
    return Conversation.db.transaction(async session => {
        const source = await Conversation.findOne({ _id: chatId, branchId: null }).session(session);
        if (!source) return false;
        await require('../utils/branchScope').lockBranch(branchId, session);
        const { phone } = source;
        const target = await Conversation.findOne({ phone, branchId }).session(session);
        if (!target) {
            source.branchId = branchId;
            await source.save({ session });
        } else {
            if (source.lastAt >= target.lastAt) {
                target.lastAt = source.lastAt;
                target.lastMessage = source.lastMessage;
            }
            if (!target.lastIncoming || source.lastIncoming >= target.lastIncoming) {
                target.lastIncoming = source.lastIncoming;
                target.name = source.name || target.name;
            }
            target.unread += source.unread;
            await target.save({ session });
            await source.deleteOne({ session });
        }
        await Message.updateMany({ phone, branchId: null },
            { $set: { branchId, assignedBy: staffId } }, { session });
        return true;
    });
}

async function ingest(payload) {
    for (const entry of payload.entry || []) {
        for (const { value } of entry.changes || []) {
            if (!process.env.WHATSAPP_PHONE_NUMBER_ID ||
                value?.metadata?.phone_number_id !== process.env.WHATSAPP_PHONE_NUMBER_ID) continue;
            await Promise.all((value.statuses || []).map(statusUpdate));
            for (const item of value.messages || []) {
                const phone = normalize(item.from);
                const at = new Date(Number(item.timestamp) * 1000);
                if (!phone || !item.id || !Number.isFinite(+at)) continue;
                const contact = value.contacts?.find(c => normalize(c.wa_id) === phone);
                await saveMessage({
                    ...await ownership(phone, item.context),
                    phone, at, metaId: item.id, direction: 'in', status: 'received',
                    type: item.type, text: item.text?.body || 'رسالة غير مدعومة',
                }, contact?.profile?.name);
            }
        }
    }
}
module.exports = { assign, ingest, saveMessage, normalize, DAY };
