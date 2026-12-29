const active = ['pending', 'waiting', 'washing'];

function normalize(value) {
    if (typeof value !== 'string' && typeof value !== 'number') return '';
    return String(value).replace(/[\u0660-\u0669\u06f0-\u06f9]/g, digit => digit.charCodeAt(0) & 15)
        .replace(/\D/g, '').replace(/^00/, '').replace(/^0?(1[0125]\d{8})$/, '20$1');
}

module.exports = { active, normalize };
