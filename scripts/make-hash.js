#!/usr/bin/env node
/**
 * 生成 AUTH_PASSWORD_HASH（scrypt 盐:哈希）。
 * 从标准输入读密码，不进 ps、不进 shell 历史。
 *   Windows:  node scripts\make-hash.js  （然后粘贴密码回车）
 *   Linux:    node scripts/make-hash.js
 */
'use strict';
const readline = require('readline');
const auth = require('../lib/auth.js');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: false });
process.stdout.write('输入密码后回车（不显示、不进历史）：');
rl.once('line', function (line) {
  const pw = line.trim();
  if (!pw) {
    console.log('\n密码为空，已取消');
    process.exit(1);
  }
  console.log('\nAUTH_PASSWORD_HASH=' + auth.makePasswordHash(pw));
  rl.close();
});
