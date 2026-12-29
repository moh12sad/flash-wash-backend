const Branch = require('../models/Branch');
const catchAsync = require('./catchAsync');
const AppError = require('./appError');
const { run } = require('./branchScope');

function summary(branch, financial, quality) {
    const { totalRevenue, totalExpenses, totalOrderCosts, netProfit, profitMargin, completedOrders } = financial;
    const { averageRating, ratedOrders } = quality;
    return { id: branch.id, name: branch.name, totalRevenue, totalExpenses, totalOrderCosts,
        netProfit, profitMargin, completedOrders, averageRating, ratedOrders };
}

// Only mounted behind the existing admin-only financial and quality routes.
// Reuse the original calculations on combined records for weighted ratios.
exports.report = kind => catchAsync(async (req, res) => {
    const { period, from, to, scope = 'branch' } = req.query;
    if (period === 'custom' && (!from || !to || !Number.isFinite(Date.parse(from)) ||
        !Number.isFinite(Date.parse(to)) || from > to)) throw new AppError('Invalid report dates', 400);
    if (!['branch', 'all', 'compare'].includes(scope)) throw new AppError('Invalid report scope', 400);
    const financial = require('../controllers/financialController').calculate;
    const quality = require('../controllers/qualityController').calculate;
    const calculate = kind === 'financial' ? financial : quality;
    let data;
    if (scope === 'branch') {
        data = await calculate(req.query);
        data.branchName = req.branch?.name;
    } else {
        if (req.user?.role !== 'admin') throw new AppError('Admin access required', 403);
        const branches = await Branch.find().select('name').sort({ isMain: -1, name: 1 });
        const all = { $in: branches.map(b => b._id) };
        data = await run(all, () => calculate(req.query));
        data.branchName = 'All branches';
        if (scope === 'compare') {
            data.comparison = [];
            for (const branch of branches) {
                const row = await run(branch._id, async () => summary(branch,
                    await financial(req.query), await quality(req.query)));
                data.comparison.push(row);
            }
        }
    }
    res.status(200).json({ status: 'success', data: { ...data, scope } });
});
