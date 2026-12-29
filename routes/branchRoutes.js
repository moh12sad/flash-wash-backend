const router = require('express').Router();
const { protect } = require('../middleware/protect');
const { restrictTo } = require('../middleware/restrictTo');
const branches = require('../controllers/branchController');

router.use(protect);
router.get('/current', (req, res) => res.json({ status: 'success', data: { branch: req.branch } }));
router.get('/', restrictTo('admin', 'operational_manager'), branches.list);
router.use(restrictTo('admin'));
router.post('/', branches.create);
router.patch('/:id', branches.edit);
router.delete('/:id', branches.remove);
module.exports = router;
