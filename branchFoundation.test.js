const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const mongoose = require('mongoose');
const { migrate, owned } = require('./scripts/mainBranch');
const branchContext = require('./middleware/branchContext');
const Branch = require('./models/Branch');

async function isolatedDatabase(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wash-branches-'));
    const listener = require('node:net').createServer();
    await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve));
    const port = listener.address().port;
    await new Promise(resolve => listener.close(resolve));
    const host = '127.0.0.1:' + port;
    const db = spawn(process.env.MONGOD_BINARY || 'C:/Program Files/MongoDB/Server/9.0/bin/mongod.exe',
        ['--dbpath', dir, '--bind_ip', '127.0.0.1', '--port', String(port), '--replSet', 'branches'],
        { windowsHide: true, stdio: 'ignore' });
    t.after(async () => {
        await mongoose.disconnect();
        if (db.exitCode === null) {
            const closed = once(db, 'exit');
            db.kill();
            await closed;
        }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
    });
    const uri = 'mongodb://' + host + '/isolated';
    const client = await mongoose.mongo.MongoClient.connect(uri + '?directConnection=true');
    try {
        await client.db('admin').command({ replSetInitiate: { _id: 'branches', members: [{ _id: 0, host }] } });
    } finally {
        await client.close();
    }
    await mongoose.connect(uri + '?replicaSet=branches', { autoCreate: false, autoIndex: false });
    return mongoose.connection.getClient();
}

function context(user, header) {
    const req = { user, get: () => header };
    return new Promise((resolve, reject) => {
        branchContext(req, {}, err => err ? reject(err) : resolve(req.branchId));
    });
}

test('main branch migration and authorization on isolated replica set', { timeout: 90000 }, async t => {
    const client = await isolatedDatabase(t);
    const db = client.db();
    const admin = { role: 'admin', id: new mongoose.Types.ObjectId() };
    const manager = { role: 'operational_manager', id: new mongoose.Types.ObjectId() };
    const worker = { role: 'worker', id: new mongoose.Types.ObjectId(), sessionVersion: 2 };
    await db.collection('admins').insertMany([admin, manager].map(({ role, id }) => ({ _id: id, role })));
    const samples = {
        whatsappconversations: { phone: '201012345678' },
        workers: { _id: worker.id, isActive: true, sessionVersion: 2 },
        expenses: { amount: 10, occurrence: 'source/2026-01' },
        deletedoccurrences: { _id: 'source/2025-12' },
        washorders: { phone: '01012345678', status: 'waiting', paymentStatus: 'paid', paidAt: new Date(), totalPrice: 100,
            packageCost: 12, workerCommission: 8, cafeCommission: 5,
            addOnSnapshots: [{ cost: 3, workerCommission: 2, cafeCommission: 1 }] },
    };
    for (const model of owned) {
        const name = model.collection.name;
        await db.collection(name).insertOne(samples[name] || { updatedAt: new Date() });
    }
    const orders = db.collection('washorders');
    await orders.insertOne({ paymentStatus: 'paid', status: 'cancelled', paidAt: new Date(), totalPrice: 999 });
    const branches = db.collection('branches');
    const options = { apply: true, database: 'isolated', backup: 'test-only', offline: true };

    await t.test('read-only preview and apply gates', async () => {
        await assert.rejects(Branch.assertReady(), /migration/);
        await db.collection('packages').createIndex({ name: 1 }, { unique: true });
        await db.collection('whatsappconversations').createIndex({ phone: 1 }, { unique: true });
        const preview = await migrate(client);
        assert.equal(preview.pending.washorders, 2);
        assert.equal(preview.totals.netProfit, 62);
        assert.equal(Object.keys(preview.pending).length, 12);
        for (const invalid of [{ backup: '' }, { database: 'wrong' }, { offline: false }]) {
            await assert.rejects(migrate(client, { ...options, ...invalid }), /Apply requires/);
        }
        assert.equal(await db.listCollections({ name: 'branches' }).hasNext(), false);
        assert.equal(await orders.countDocuments({ branchId: { $exists: true } }), 0);
        await assert.rejects(context(admin), { statusCode: 503 });
    });

    await t.test('backfill preserves data and is repeatable', async () => {
        const result = await migrate(client, options);
        await Branch.assertReady();
        assert.deepEqual(result.after.totals, result.totals);
        assert.deepEqual(result.after.counts, result.counts);
        const main = await branches.findOne();
        for (const model of owned) {
            assert.equal(await db.collection(model.collection.name).countDocuments({ branchId: { $ne: main._id } }), 0);
        }
        assert.equal(result.missingKeys, 1);
        assert.deepEqual(await orders.findOne({ _id: samples.washorders._id }),
            { ...samples.washorders, customerKey: '201012345678', branchId: main._id });
        assert.equal(await db.collection('admins').countDocuments({ branchId: { $exists: true } }), 0);
        assert.ok(!(await db.collection('whatsappconversations').indexes()).some(i => i.name === 'phone_1'));
        await db.collection('whatsappconversations').insertOne({ branchId: null, phone: '201012345678' });
        const repeat = await migrate(client, options);
        assert.equal(await db.collection('whatsappconversations').countDocuments({ branchId: null }), 1);
        assert.equal(repeat.createMain, false);
        assert.ok(Object.values(repeat.pending).every(n => n === 0));
        await assert.rejects(branches.insertOne({ slug: 'other', isMain: true }), { code: 11000 });
        await assert.rejects(branches.insertOne({ slug: main.slug }), { code: 11000 });
    });

    await t.test('accounts, assignments, role and session checks', async () => {
        const main = await branches.findOne();
        const other = new mongoose.Types.ObjectId();
        for (const user of [admin, manager, worker]) {
            assert.ok(main._id.equals(await context(user)));
            assert.ok(main._id.equals(await context(user, String(main._id))));
            await assert.rejects(context(user, String(other)), { statusCode: 403 });
        }
        await assert.rejects(context(admin, 'all'), { statusCode: 400 });
        await assert.rejects(context({ ...manager, role: 'admin' }), { statusCode: 403 });
        await assert.rejects(context({ ...worker, sessionVersion: 1 }), { statusCode: 401 });
        await db.collection('workers').updateOne({ _id: worker.id }, { $set: { isActive: false } });
        await assert.rejects(context(worker), { statusCode: 401 });
    });

    await t.test('legacy duplicate active customers block migration without cancelling orders', async () => {
        const main = await branches.findOne();
        const inserted = await orders.insertOne({ branchId: main._id, status: 'pending', phone: '+20 101 234 5678' });
        await assert.rejects(migrate(client), /duplicate active/);
        assert.equal((await orders.findOne({ _id: inserted.insertedId })).status, 'pending');
        await orders.updateOne({ _id: inserted.insertedId }, { $set: { status: 'cancelled' } });
    });
    await t.test('reject foreign ownership and additional branches', async () => {
        await orders.insertOne({ branchId: new mongoose.Types.ObjectId() });
        await db.collection('expenses').insertOne({ amount: 7 });
        await assert.rejects(migrate(client, options), /Unexpected branch ownership/);
        assert.equal(await db.collection('expenses').countDocuments({ branchId: null }), 1);
        await branches.insertOne({ slug: 'other', isMain: false });
        await assert.rejects(Branch.assertReady(), /Unassigned/);
        await assert.rejects(migrate(client, options), /Unexpected branch ownership|Unassigned/);
    });
});

test('branch API isolation, transfers and accounting', { timeout: 90000 }, async t => {
    const client = await isolatedDatabase(t);
    const db = client.db();
    for (const name of ['./utils/gemini', './utils/cloudinary']) {
        require.cache[require.resolve(name)] = { loaded: true, exports: {} };
    }
    const upload = async () => ({ secure_url: 'https://local.invalid/photo' });
    require.cache[require.resolve('./utils/cloudinary')].exports = {
        uploadAfterWashImage: upload, uploadBeforeWashImage: upload,
    };
    process.env.JWT_SECRET = require('node:crypto').randomUUID();
    process.env.JWT_EXPIRES_IN = '1h';
    const token = require('./utils/createToken');
    const admin = token((await db.collection('admins').insertOne({ role: 'admin' })).insertedId, 'admin');
    const manager = token((await db.collection('admins').insertOne({ role: 'operational_manager' })).insertedId, 'operational_manager');
    await migrate(client, { apply: true, database: 'isolated', backup: 'local', offline: true });
    const server = require('./app').listen(0, '127.0.0.1');
    t.after(() => server.close());
    await once(server, 'listening');
    const api = async (path, branch, method = 'GET', body, expected = 200, account = admin) => {
        const headers = { 'Content-Type': 'application/json' };
        if (account) headers.Authorization = 'Bearer ' + account;
        if (branch) headers['X-Branch-Id'] = branch;
        if (body instanceof FormData) delete headers['Content-Type'];
        const res = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/' + path,
            { headers, method, body: body instanceof FormData || body == null ? body : JSON.stringify(body) });
        const result = await res.json().catch(() => ({}));
        assert.equal(res.status, expected, method + ' ' + path + ' ' + JSON.stringify(result));
        return result.data;
    };
    const main = (await api('branches/current')).branch._id;
    const details = { name: 'East', address: 'Local', phone: '123' };
    const settings = { workerCommission: 4, cafeCommission: 2, openingTime: '00:00', closingTime: '00:00', weeklyDaysOff: [] };
    await db.collection('businesssettings').insertOne({ ...settings, branchId: new mongoose.Types.ObjectId(main) });
    const pkg = { name: 'Wash', price: 100, cost: 15, duration: 10, type: 'base', workerCommission: 3, cafeCommission: 1 };
    const original = (await api('packages', main, 'POST', pkg, 201)).package;
    await api('payment-settings', main, 'POST', { vodafoneCashNumber: '111', instapayAccount: 'test' }, 201);
    await api('branches', null, 'POST', details, 403, manager);
    const east = (await api('branches', null, 'POST', { ...details, copyFrom: main }, 201)).branch;
    const b = east._id;
    const copy = (await api('packages/admin', b)).packages[0];
    assert.notEqual(copy._id, original._id);
    assert.equal(copy.branchId, b);
    await t.test('scope, settings, role permissions and lifecycle', async () => {
        await api('packages', b, 'GET', null, 401, null);
        assert.equal((await api('branches/current', b, 'GET', null, 200, manager)).branch._id, b);
        await api('financial', b, 'GET', null, 403, manager);
        await api('packages/' + original._id, b, 'PATCH', { price: 1 }, 404);
        await api('packages/' + copy._id, b, 'PATCH', { branchId: main, price: 110 });
        assert.equal((await api('packages', null, 'GET', null, 200, null)).packages[0].price, 100);
        assert.equal((await api('payment-settings', b)).paymentSetting.vodafoneCashNumber, '111');
        await api('payment-settings', b, 'PATCH', { vodafoneCashNumber: '222', instapayAccount: 'east' });
        assert.equal((await api('payment-settings', main)).paymentSetting.vodafoneCashNumber, '111');
        await api('business-settings', b, 'PATCH', { workerCommission: 6 });
        assert.equal((await api('business-settings', main)).settings.workerCommission, 4);
        const updated = await api('branches/' + b, null, 'PATCH', { name: 'Renamed', slug: 'override' });
        assert.equal(updated.branch.slug, east.slug);
        const empty = (await api('branches', null, 'POST', details, 201)).branch._id;
        assert.equal((await api('packages', empty)).packages.length, 0);
        await api('branches/' + empty, null, 'DELETE', null, 204);
        await api('branches/' + main, null, 'DELETE', null, 409);
    });
    const password = require('node:crypto').randomUUID();
    const worker = (await api('workers', b, 'POST', { name: 'Local', phone: '01012345678', password }, 201)).worker;
    const workerId = new mongoose.Types.ObjectId(worker._id);
    const session = token(workerId, 'worker', 0);
    const transfer = 'workers/' + worker._id + '/transfer';
    const target = { targetBranchId: main };
    await t.test('workers, helpers and open shift transfer lock', async () => {
        assert.equal((await api('workers', main)).workers.length, 0);
        await api('workers/' + worker._id, main, 'GET', null, 404);
        await api('helpers', b, 'POST', { name: 'Helper' }, 201);
        assert.equal((await api('helpers/active', main)).helpers.length, 0);
        await api('attendance/me', main, 'GET', null, 403, session);
        assert.equal((await api('business-settings', null, 'GET', null, 200, session)).settings.workerCommission, 6);
        await api('attendance/check-in', null, 'POST', {}, 201, session);
        await api(transfer, b, 'POST', target, 409);
        const loggedIn = await api('workers/login', null, 'POST', {
            phone: '01012345678', password,
        }, 200, null);
        assert.equal(loggedIn.worker.branchId, b);
    });
    const draft = { customerName: 'Test', phone: '123', car: 'Car', plateNumber: 'ABC', package: copy._id };
    await api('Orders', main, 'POST', draft, 404);
    const order = (await api('Orders', b, 'POST', draft, 201)).newOrder;
    const orderId = new mongoose.Types.ObjectId(order._id);
    await t.test('order isolation, closure, transfer and historical worker earnings', async () => {
        assert.equal(order.workerCommission, 9);
        assert.equal(order.cafeCommission, 3);
        await api('Orders/' + order._id, main, 'GET', null, 404);
        await api('branches/' + b, null, 'PATCH', { isActive: false });
        await api('Orders', b, 'POST', draft, 409);
        await api('Orders/' + order._id, b);
        const orders = db.collection('washorders');
        const now = new Date();
        await orders.updateOne({ _id: orderId }, { $set: { status: 'waiting', paymentStatus: 'paid', paidAt: now } });
        const photos = new FormData();
        for (let i = 0; i < 2; i++) photos.append('photos', new Blob(['test'], { type: 'image/png' }), 'local.png');
        await api('Orders/' + order._id + '/start', null, 'POST', photos, 200, session);
        await api('attendance/check-out', null, 'POST', {}, 409, session);
        await api('Orders/' + order._id + '/finish', null, 'POST', photos, 200, session);
        await api('attendance/check-out', null, 'POST', {}, 200, session);
        // Legacy open wash without a current shift still prevents transfer.
        await orders.updateOne({ _id: orderId }, { $set: { status: 'washing' } });
        await api(transfer, b, 'POST', target, 409);
        await orders.updateOne({ _id: orderId }, { $set: { status: 'completed', rating: 5, ratedAt: now } });
        await api(transfer, b, 'POST', target, 204);
        await api('attendance/me', null, 'GET', null, 401, session);
        assert.equal((await api('workers/' + worker._id + '/earnings', main)).total, 9);
        assert.equal((await api('workers', b)).workers.length, 0);
        const history = await api('attendance?month=' + now.toISOString().slice(0, 7), b);
        assert.equal(history.monthlySummary[0].workerCommission, 9);
        assert.equal((await api('quality', b)).ratedOrders, 1);
        assert.equal((await api('quality', main)).ratedOrders, 0);
        await api('branches/' + b, null, 'DELETE', null, 409);
        await api('branches/' + b, null, 'PATCH', { isActive: true });
    });
    await t.test('recurrence stays local and reports reconcile', async () => {
        const monthly = require('./utils/monthlyExpenses');
        const date = monthly.today();
        const first = monthly.scheduled(date, 1);
        const expense = (await api('expenses', b, 'POST', { title: 'Recurring', category: 'rent',
            date: '2020-01-01', amount: 5, recurrence: { first, day: 1 } }, 201)).expense;
        await api('expenses/' + expense._id, main, 'DELETE', null, 404);
        await monthly.processRule(expense._id);
        const local = await api('expenses', b);
        assert.equal(local.expenses.length, 2);
        assert.equal((await api('expenses', main)).rules.length, 0);
        const [eastReport, mainReport] = await Promise.all([api('financial', b), api('financial', main)]);
        assert.equal(mainReport.netProfit, 0);
        assert.equal(eastReport.totalExpenses, 10);
        assert.equal(eastReport.totalOrderCosts, 27);
        assert.equal(eastReport.netProfit, 73);
    });
    const publicCall = async (path, slug, body) => {
        const headers = { 'Content-Type': 'application/json' };
        if (slug) headers['X-Booking-Branch'] = slug;
        const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/v1/' + path,
            { headers, method: body ? 'POST' : 'GET', body: JSON.stringify(body) });
        return { status: response.status, ...await response.json().then(({ data, code }) => ({ data, code })) };
    };
    await t.test('public slug isolation, original QR and legacy rating links', async () => {
        assert.equal((await publicCall('booking')).data.name, 'Main Branch');
        assert.equal((await publicCall('booking', east.slug)).data.name, 'Renamed');
        assert.equal((await publicCall('booking', 'missing')).status, 404);
        assert.equal((await publicCall('packages', east.slug)).data.packages[0].price, 110);
        assert.equal((await publicCall('helpers/active', east.slug)).data.helpers.length, 1);
        assert.equal((await publicCall('payment-settings', east.slug)).data.paymentSetting.vodafoneCashNumber, '222');
        assert.equal((await publicCall('Orders/' + order._id)).status, 404);
        assert.equal((await publicCall('Orders/' + order._id, east.slug)).status, 200);
        assert.equal((await publicCall('Orders/' + order._id + '/rating')).data.washOrder.rating, 5);
        assert.equal((await publicCall('Orders/' + order._id + '/payment', null, { paymentMethod: 'cash' })).status, 404);
        await api('branches/' + b, null, 'PATCH', { isActive: false });
        assert.equal((await publicCall('Orders', east.slug, draft)).code, 'BRANCH_CLOSED');
        await api('branches/' + b, null, 'PATCH', { isActive: true });
    });
    await t.test('concurrent customer bookings and exact checkout replays', async () => {
        const a = { ...draft, package: original._id, phone: '01012345678',
            checkoutKey: '1'.repeat(64), checkoutSecret: '2'.repeat(64), expectedTotal: 100 };
        const other = { ...draft, phone: '+20 101 234 5678',
            checkoutKey: '3'.repeat(64), checkoutSecret: '4'.repeat(64), expectedTotal: 110 };
        const requests = [[null, a], [east.slug, other]];
        const results = await Promise.all(requests.map(params => publicCall('Orders', ...params)));
        assert.deepEqual(results.map(r => r.status).sort(), [201, 409]);
        const winner = results.findIndex(r => r.status === 201);
        assert.equal(results[1 - winner].code, 'ACTIVE_ORDER');
        const replay = await publicCall('Orders', ...requests[winner]);
        assert.equal(replay.data.newOrder._id, results[winner].data.newOrder._id);
        assert.equal(replay.data.cancellationToken, results[winner].data.cancellationToken);
        const path = 'Orders/' + replay.data.newOrder._id + '/payment';
        assert.equal((await publicCall(path, requests[1 - winner][0], { paymentMethod: 'cash' })).status, 404);
        assert.equal((await publicCall(path, requests[winner][0], { paymentMethod: 'cash' })).status, 200);
        await db.collection('washorders').updateOne({ _id: new mongoose.Types.ObjectId(replay.data.newOrder._id) },
            { $set: { status: 'cancelled' } });
        assert.equal((await publicCall('Orders', ...requests[1 - winner])).status, 201);
    });
    await t.test('consolidated financials and quality are weighted and reconcile', async () => {
        for (const rating of [2, 3]) {
            const placed = await publicCall('Orders', null, { ...draft, phone: '0109999999' + rating, package: original._id });
            const now = new Date();
            await db.collection('washorders').updateOne({ _id: new mongoose.Types.ObjectId(placed.data.newOrder._id) },
                { $set: { paymentStatus: 'paid', paidAt: now, status: 'completed', completedAt: now, rating, ratedAt: now } });
            assert.equal((await publicCall('Orders/' + placed.data.newOrder._id + '/rating', east.slug)).status, 404);
        }
        await api('financial?scope=compare', b, 'GET', null, 403, manager);
        const report = await api('financial?scope=compare', b);
        assert.equal(report.totalRevenue, 310);
        assert.equal(report.netProfit, 223);
        assert.equal(report.profitMargin, 223 / 310 * 100);
        assert.deepEqual(report.comparison.map(row => row.completedOrders), [2, 1]);
        for (const key of ['totalRevenue', 'totalExpenses', 'totalOrderCosts', 'netProfit', 'completedOrders']) {
            assert.equal(report[key], report.comparison.reduce((sum, row) => sum + row[key], 0));
        }
        assert.equal((await api('quality?scope=all', main)).averageRating, 10 / 3);
        assert.equal((await api('financial?scope=all', main)).netProfit, 223);
        const check = await migrate(client, { database: 'isolated', apply: true, backup: 'isolated', offline: true });
        assert.equal(check.totals.netProfit, report.netProfit);
        assert.deepEqual(check.totals, check.after.totals);
    });
});
