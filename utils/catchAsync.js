module.exports = fn => {
    return (req, res, next) => {
        const invoke = () => fn(req, res, next).catch(next);
        // Multipart callbacks can resume outside the original async context.
        if (req.branchId) return require('./branchScope').run(req.branchId, invoke);
        return invoke();
    }
}