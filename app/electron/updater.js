'use strict';

// 版本号比较只处理数字段；标签、文件名里的前缀统一由调用方先过滤。
function normalizeVersion(value) {
  const raw = String(value == null ? '' : value).trim();
  const match = raw.match(/(\d+(?:\.\d+){0,3})/);
  return match ? match[1] : '';
}

function compareVersions(left, right) {
  const a = normalizeVersion(left).split('.').map(part => Number(part) || 0);
  const b = normalizeVersion(right).split('.').map(part => Number(part) || 0);
  const length = Math.max(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const x = a[index] || 0;
    const y = b[index] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

module.exports = {
  normalizeVersion,
  compareVersions
};
