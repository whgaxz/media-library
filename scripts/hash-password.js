// 生成/校验密码哈希，供 AUTH_MODE=builtin 使用
// 用法：
//   node scripts/hash-password.js 我的密码      生成 AUTH_PASSWORD_HASH
//   node scripts/hash-password.js 我的密码 校验  （与当前环境变量比对）

const path = require('path');
const auth = require(path.join(__dirname, '..', 'lib', 'auth.js'));

const password = process.argv[2];
const mode = process.argv[3] || '';

if (!password) {
  console.error('用法：node scripts/hash-password.js <密码> [校验]');
  process.exit(1);
}

if (mode === '校验' || mode === 'verify') {
  const ok = auth.verifyPassword(password);
  console.log(ok ? '密码与 AUTH_PASSWORD_HASH 匹配' : '不匹配（或未配置 AUTH_PASSWORD_HASH）');
  process.exit(ok ? 0 : 1);
}

console.log('');
console.log('把下面这一行写进环境变量（或 deploy/config.example.env 复制出的文件）：');
console.log('');
console.log('AUTH_PASSWORD_HASH=' + auth.makePasswordHash(password));
console.log('');
console.log('同时建议设置：AUTH_MODE=builtin、SESSION_SECRET=<随机长串>、API_TOKEN=<随机长串>');
console.log('');