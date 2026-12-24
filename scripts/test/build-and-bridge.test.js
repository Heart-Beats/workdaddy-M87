'use strict';

// 四产品构建与桥接一致性：运行时清单、包名唯一来源、版本解析、发布脚本参数与原子复制。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const readSource = (...segments) => fs.readFileSync(path.join(root, ...segments), 'utf8')
  .replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const daemonSource = readSource('daemon.js');
const bridgeSource = readSource('renderer-api-bridge.js');
const updateServiceSource = readSource('update-service.js');
const zipScript = readSource('build-win-zip.sh');
const profiles = require('../profiles.js');
const { releaseVersion, compareVersions } = require('../update-service.js');

test('构建清单覆盖 daemon 加载的全部运行时模块', () => {
  const required = new Set([...daemonSource.matchAll(/require\('\.\/([^']+)'\)/g)].map((match) => match[1]));
  const missing = [...required].filter((name) => fs.existsSync(path.join(root, name)) && !profiles.BUILD_RUNTIME_FILES.includes(name));
  assert.deepEqual(missing, []);
  assert.ok(profiles.BUILD_RUNTIME_FILES.includes('credit-usage-store.js'));
});

test('包名映射只有一个来源', () => {
  assert.equal(profiles.packageNameFor('workbuddy-cn'), 'workdaddy-cn');
  assert.equal(profiles.packageNameFor('workbuddy-ai'), 'workdaddy-ai');
  assert.equal(profiles.packageNameFor('codebuddy-cn'), 'codedaddy-cn');
  assert.equal(profiles.packageNameFor('codebuddy-intl'), 'codedaddy-ai');
  assert.equal(profiles.packageNameFor('unknown-profile'), '');
  assert.match(updateServiceSource, /const \{ PACKAGE_NAMES, packageNameFor, assetPrefixFor \} = require\('\.\/profiles\.js'\);/);
  assert.doesNotMatch(updateServiceSource, /'workbuddy-cn': 'workdaddy-cn'/);
  assert.doesNotMatch(daemonSource, /PROFILE\.id === 'workbuddy-ai' \? 'workdaddyai' : 'workdaddy'/);
});

test('ws 依赖锁定版本且与仓库 vendored 版本一致', () => {
  const pinned = zipScript.match(/^WS_VERSION="([^"]+)"$/m);
  assert.ok(pinned, '构建脚本必须声明固定 ws 版本');
  assert.match(zipScript, /npm install "ws@\$\{WS_VERSION\}"/);
  assert.doesNotMatch(zipScript, /npm install ws --no-audit/);
  assert.equal(JSON.parse(readSource('node_modules', 'ws', 'package.json')).version, pinned[1]);
});

test('版本解析复用同一套实现，带产品前缀的 tag 也能解析', () => {
  assert.equal(releaseVersion({ tag_name: 'WorkDaddy-v5.2.0.8' }), '5.2.0.8');
  assert.equal(releaseVersion({ tag_name: 'CodeDaddy-CN-5.2.0.8' }), '5.2.0.8');
  assert.equal(compareVersions('5.2.0.8', 'v5.2.0.7'), 1);
  assert.match(daemonSource, /const latest = releaseVersion\(rel\);/);
});

test('桥接层请求体上限与 daemon 一致，大上传等待放宽并支持取消', () => {
  const bridgeMax = Number((bridgeSource.match(/const MAX_BYTES = (\d+) \* 1024 \* 1024;/) || [])[1]);
  const daemonMax = Number((daemonSource.match(/const MAX_READ_BODY_BYTES = (\d+) \* 1024 \* 1024;/) || [])[1]);
  assert.ok(bridgeMax > 0 && daemonMax > 0);
  assert.equal(bridgeMax, daemonMax);
  const uploadWait = Number((bridgeSource.match(/const UPLOAD_WAIT_MS = (\d+);/) || [])[1]);
  const requestWait = Number((bridgeSource.match(/const REQUEST_TIMEOUT_MS = (\d+);/) || [])[1]);
  assert.ok(uploadWait > requestWait);
  assert.match(bridgeSource, /if \(request\.kind === 'cancel'\) \{/);
  assert.match(bridgeSource, /clearTimeout\(upload\.timer\);\s*upload\.req\.end\(\);/);
});

test('发布脚本给内部函数传参必须与函数声明一致', () => {
  const source = readSource('build-win-release.ps1').replace(/`\n/g, ' ');
  const declared = new Map();
  for (const match of source.matchAll(/function\s+([A-Za-z][\w-]*)\s*\{\s*param\s*\(/g)) {
    const open = source.indexOf('(', match.index + match[0].length - 1);
    let depth = 0;
    let close = -1;
    for (let i = open; i < source.length; i += 1) {
      if (source[i] === '(') depth += 1;
      else if (source[i] === ')' && --depth === 0) { close = i; break; }
    }
    assert.ok(close > open, '无法解析 ' + match[1]);
    declared.set(match[1], new Set([...source.slice(open + 1, close).matchAll(/\$([A-Za-z_]\w*)/g)].map((m) => m[1].toLowerCase())));
  }
  assert.ok(declared.size >= 2);
  const problems = [];
  for (const line of source.split('\n')) {
    const call = line.match(/\b(Invoke-[A-Za-z][\w-]*)\s+(-\S.*)$/);
    const names = call && declared.get(call[1]);
    if (!names) continue;
    for (const arg of call[2].matchAll(/(?:^|\s)-([A-Za-z]\w*)/g)) {
      if (!names.has(arg[1].toLowerCase())) problems.push(call[1] + ' 没有参数 -' + arg[1]);
    }
  }
  assert.deepEqual(problems, []);
});

test('copyTreeSync 拒绝已存在目标，部分失败时清理本次创建目录', (t) => {
  const { copyTreeSync, renameWithRetry } = require('../atomic-file-write.js');
  assert.equal(typeof renameWithRetry, 'function');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-copytree-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const srcDir = path.join(tmp, 'src');
  fs.mkdirSync(path.join(srcDir, 'nested'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'a.txt'), 'A');
  fs.writeFileSync(path.join(srcDir, 'nested', 'b.txt'), 'B');
  let canSymlink = true;
  const existingLink = path.join(tmp, 'existing-link');
  try { fs.symlinkSync(path.join(tmp, 'missing-target'), existingLink, 'file'); } catch (_) { canSymlink = false; }
  if (canSymlink) {
    assert.throws(() => copyTreeSync(srcDir, existingLink), (error) => error && error.code === 'EEXIST');
    const dangling = path.join(tmp, 'dangling');
    fs.symlinkSync(path.join(tmp, 'no-such'), dangling, 'file');
    assert.throws(() => copyTreeSync(dangling, existingLink), (error) => error && error.code === 'EEXIST');
  }
  const targetDir = path.join(tmp, 'target');
  let copies = 0;
  const injected = Object.create(fs);
  injected.copyFileSync = (...args) => {
    copies += 1;
    if (copies === 2) throw new Error('simulated disk failure');
    return fs.copyFileSync(...args);
  };
  assert.throws(() => copyTreeSync(srcDir, targetDir, { fs: injected }), /simulated disk failure/);
  assert.ok(copies >= 2, '必须走注入的 fs');
  assert.equal(fs.existsSync(targetDir), false);
});
