// Standalone maintenance tool. Never load app.js, config.env or server jobs.
const { createHash } = require('node:crypto');
const mongoose = require('mongoose');
const { MongoClient, BSON } = mongoose.mongo;
const Branch = require('../models/Branch');
const Admin = require('../models/Admin');
const Order = require('../models/WashOrder');
const Expense = require('../models/Expense');
const { Rule } = require('../utils/monthlyExpenses');

const owned = [
    Order, Expense, Rule, mongoose.model('DeletedOccurrence'),
    require('../models/Worker'), require('../models/Helper'),
    require('../models/Attendance'), require('../models/Package'),
    require('../models/BusinessSetting'), require('../models/PaymentSetting'),
    require('../models/WhatsAppConversation'), require('../models/WhatsAppMessage'),
];

function recordTotals(totals, model, row) {
    if (model === Expense) totals.expenses += Number(row.amount) || 0;
    if (model !== Order || row.paymentStatus !== 'paid' ||
        row.status === 'cancelled' || row.paidAt == null) return;
    const extras = Array.isArray(row.addOnSnapshots) ? row.addOnSnapshots : [];
    const extraPrice = extras.reduce((sum, item) => sum + (Number(item?.price) || 0), 0);
    totals.paidOrders++;
    totals.revenue += Number(row.totalPrice) || (Number(row.packagePrice) || 0) + extraPrice;
    totals.packageCosts += Number(row.packageCost) || 0;
    totals.addOnCosts += extras.reduce((sum, item) => sum + (Number(item?.cost) || 0), 0);
    totals.workerCommissions += Number(row.workerCommission) || 0;
    totals.cafeCommissions += Number(row.cafeCommission) || 0;
}

const { normalize, active } = require('../utils/customerPhone');

async function inspect(db, session, branchIds) {
    const counts = {};
    const phones = new Set();
    let missingKeys = 0;
    const pending = {};
    const totals = { paidOrders: 0, revenue: 0, expenses: 0, packageCosts: 0,
        addOnCosts: 0, workerCommissions: 0, cafeCommissions: 0 };
    const digest = createHash('sha256');
    for (const model of [Admin, ...owned]) {
        const name = model.collection.name;
        counts[name] = 0;
        if (model !== Admin) pending[name] = 0;
        digest.update(name);
        const rows = db.collection(name).find({}, { session, promoteValues: false }).sort({ _id: 1 });
        for await (const row of rows) {
            counts[name]++;
            if (model !== Admin) {
                const inbox = model.modelName.startsWith('WhatsApp');
                if (row.branchId == null) {
                    // Explicit null denotes the shared unassigned inbox, not a legacy row.
                    if (!(inbox && Object.hasOwn(row, 'branchId'))) {
                        if (branchIds.size !== 1) throw new Error('Unassigned records in ' + name);
                        pending[name]++;
                    }
                } else if (!(row.branchId instanceof BSON.ObjectId) || !branchIds.has(String(row.branchId))) {
                    throw new Error('Unexpected branch ownership in ' + name);
                }
                delete row.branchId;
                if (model === Order) {
                    const phone = normalize(row.phone);
                    if (active.includes(row.status)) {
                        if (!phone || phones.has(phone)) throw new Error('Resolve invalid or duplicate active customer orders before rollout');
                        phones.add(phone);
                    }
                    if (phone && !row.customerKey) missingKeys++;
                    if (row.customerKey && row.customerKey !== phone) throw new Error('Customer key mismatch');
                    delete row.customerKey;
                }
            }
            // Check all original fields including IDs, timestamps and unpaid snapshots.
            digest.update(BSON.serialize(row));
            recordTotals(totals, model, row);
        }
    }
    totals.netProfit = totals.revenue - totals.expenses - totals.packageCosts -
        totals.addOnCosts - totals.workerCommissions - totals.cafeCommissions;
    return { missingKeys, counts, pending, totals, digest: digest.digest('hex') };
}

async function migrate(client, { apply = false, database, backup, offline } = {}) {
    const db = client.db();
    if (apply && (database !== db.databaseName || !backup?.trim() || offline !== true)) {
        throw new Error('Apply requires matching database, verified backup reference and paused writers');
    }
    const branches = db.collection(Branch.collection.name);
    const session = client.startSession();
    try {
        if (!await db.collection(Admin.collection.name).findOne({ role: 'admin' }, { projection: { _id: 1 } })) {
            throw new Error('No administrator found in target database');
        }
        if (apply) {
            // Index creation cannot run inside the data transaction.
            for (const [keys, options] of Branch.schema.indexes()) {
                await branches.createIndex(keys, options);
            }
            for (const model of owned) {
                for (const [keys, options] of model.schema.indexes()) {
                    if (keys.branchId || keys.customerKey) await db.collection(model.collection.name).createIndex(keys, options);
                }
            }
        }
        const result = await session.withTransaction(async () => {
            const existing = await branches.find({}, { session }).sort({ isMain: -1 }).toArray();
            if (existing.length && (existing.filter(b => b.isMain === true).length !== 1 || existing[0].isMain !== true ||
                !(existing[0]._id instanceof BSON.ObjectId))) {
                throw new Error('Expected exactly one main branch');
            }
            const main = existing[0] ?? new Branch({
                name: 'Main Branch', slug: 'main', isMain: true,
            }).toObject();
            const branchIds = new Set([String(main._id), ...existing.map(b => String(b._id))]);
            const before = await inspect(db, session, branchIds);
            for (const model of ['BusinessSetting', 'PaymentSetting']) {
                if (before.counts[mongoose.model(model).collection.name] > branchIds.size) {
                    throw new Error('Multiple ' + model + ' records. Review before assigning ownership.');
                }
            }
            const report = { database: db.databaseName, apply, createMain: !existing.length,
                missingKeys: before.missingKeys, counts: before.counts, pending: before.pending, totals: before.totals };
            if (!apply) return report;

            if (!existing.length) {
                const now = new Date();
                await branches.insertOne({ ...main, createdAt: now, updatedAt: now }, { session });
            }
            for (const model of owned) {
                const name = model.collection.name;
                if (!before.pending[name]) continue;
                const result = await db.collection(name).updateMany(
                    { branchId: model.modelName.startsWith('WhatsApp') ? { $exists: false } : null }, { $set: { branchId: main._id } }, { session }
                );
                if (result.modifiedCount !== before.pending[name]) throw new Error('Count mismatch in ' + name);
            }
            if (before.missingKeys) {
                const orders = db.collection(Order.collection.name);
                const cursor = orders.find({ customerKey: null }, { session, projection: { phone: 1 } });
                let batch = [];
                for await (const row of cursor) {
                    const customerKey = normalize(row.phone);
                    if (!customerKey) continue;
                    batch.push({ updateOne: { filter: { _id: row._id }, update: { $set: { customerKey } } } });
                    if (batch.length === 500) {
                        await orders.bulkWrite(batch, { session });
                        batch = [];
                    }
                }
                if (batch.length) await orders.bulkWrite(batch, { session });
            }
            const after = await inspect(db, session, branchIds);
            if (after.missingKeys) throw new Error('Incomplete customer identities');
            if (Object.values(after.pending).some(Boolean) || before.digest !== after.digest ||
                JSON.stringify(before.counts) !== JSON.stringify(after.counts) ||
                JSON.stringify(before.totals) !== JSON.stringify(after.totals)) {
                throw new Error('Verification failed. Aborting branch assignment');
            }
            return { ...report, verified: true, after: { counts: after.counts, totals: after.totals } };
        }, { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } });
        if (apply) {
            // Replacement constraints now cover every row. Retire only the legacy
            // package-name index. Leave payment and checkout protections intact.
            const chats = db.collection(mongoose.model('WhatsAppConversation').collection.name);
            for (const index of await chats.indexes()) {
                if (index.name === 'phone_1' && index.unique && index.key.phone === 1 &&
                    Object.keys(index.key).length === 1) await chats.dropIndex(index.name);
            }
            const packages = db.collection(require('../models/Package').collection.name);
            for (const index of await packages.indexes()) {
                if (index.name === 'name_1' && index.unique && index.key.name === 1 &&
                    Object.keys(index.key).length === 1) await packages.dropIndex(index.name);
            }
        }
        return result;
    } finally {
        await session.endSession();
    }
}

async function run() {
    const [mode = '--dry-run', ...extra] = process.argv.slice(2);
    if (!['--dry-run', '--apply'].includes(mode) || extra.length || !process.env.BRANCH_MIGRATION_URI) {
        throw new Error('Set BRANCH_MIGRATION_URI and use --dry-run or --apply');
    }
    const client = new MongoClient(process.env.BRANCH_MIGRATION_URI);
    try {
        await client.connect();
        const result = await migrate(client, {
            apply: mode === '--apply', database: process.env.BRANCH_MIGRATION_DATABASE,
            backup: process.env.BRANCH_VERIFIED_BACKUP, offline: process.env.BRANCH_WRITERS_PAUSED === 'yes',
        });
        console.log(JSON.stringify(result, null, 2));
    } finally {
        await client.close();
    }
}

if (require.main === module) run().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});

module.exports = { migrate, owned };
