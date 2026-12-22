'use strict';

// 更新清单（update-manifest.json）守卫：发布端生成清单，客户端优先按清单解析
// 安装包，不再依赖写死的资产名正则；历史 Release 没有清单时回退到前缀白名单。
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

const {
  MANIFEST_ASSET,
  MANIFEST_SCHEMA,
  PRODUCT_IDS,
  manifestSlots,
  expectedAssetNames,
  buildUpdateManifest,
  generateManifestFromDir,
  sha256File,
  main,
} = require('../update-manifest.js');
const {
  parseUpdateManifest,
  selectManifestEntry,
  resolveReleaseAsset,
  releaseAssetPrefixesFor,
} = require('../update-service.js');
const { BUILD_PRODUCTS } = require('../profiles.js');

const ROOT = path.join(__dirname, '..', '..');
const VERSION = '5.2.0.16';
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function readSource(...segments) {
  return fs.readFileSync(path.join(ROOT, ...segments), 'utf8')
    .replace(/^\uFEFF/, '')
    .replace(/\r\n/g, '\n');
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdaddy-manifest-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function sampleFiles() {
  return expectedAssetNames(VERSION).map((name, index) => ({
    name,
    size: 100 + index,
    sha256: crypto.createHash('sha256').update(name).digest('hex'),
  }));
}

function sampleManifest(overrides = {}) {
  return {
    schema: MANIFEST_SCHEMA,
    version: VERSION,
    products: {
      'workbuddy-cn': {
        windows: {
          setup: { asset: 'WorkDaddy-CN-Setup-5.2.0.16.exe', size: 11, sha256: HASH_A },
          portable: { asset: 'WorkDaddy-CN-Portable-5.2.0.16.zip', size: 12, sha256: HASH_B },
        },
        linux: {
          amd64: { asset: 'WorkDaddy-CN_5.2.0.16_amd64.deb', size: 13, sha256: HASH_A },
          arm64: { asset: 'WorkDaddy-CN_5.2.0.16_arm64.deb', size: 14, sha256: HASH_B },
        },
        macos: {
          dmg: { asset: 'workdaddy-cn-5.2.0.16.dmg', size: 15, sha256: HASH_A },
        },
      },
    },
    ...overrides,
  };
}

test('清单槽位覆盖 4 产品 × 三平台 20 个统一命名资产且不含别名副本', () => {
  const slots = manifestSlots(VERSION);
  assert.equal(slots.length, 20);
  const names = expectedAssetNames(VERSION);
  assert.equal(new Set(names).size, 20);
  assert.ok(!names.some((name) => /WorkDaddy-Code|CodeDaddy-Code/.test(name)), '不能出现品牌别名副本');
  for (const id of PRODUCT_IDS) {
    const product = BUILD_PRODUCTS[id];
    assert.ok(product, '产品必须存在于 BUILD_PRODUCTS: ' + id);
    assert.ok(names.includes(`${product.assetPrefix}-Setup-${VERSION}.exe`));
    assert.ok(names.includes(`${product.assetPrefix}-Portable-${VERSION}.zip`));
    assert.ok(names.includes(`${product.assetPrefix}_${VERSION}_amd64.deb`));
    assert.ok(names.includes(`${product.assetPrefix}_${VERSION}_arm64.deb`));
    assert.ok(names.includes(`${product.packageName}-${VERSION}.dmg`));
  }
  assert.deepEqual(names, sampleFiles().map((file) => file.name));
});

test('buildUpdateManifest 按产品/平台/槽位生成清单并忽略无关文件与非法摘要', () => {
  const files = sampleFiles().concat([
    { name: 'unrelated.txt', size: 1, sha256: HASH_A },
    { name: 'WorkDaddy-CN-Setup-5.2.0.16.exe', size: 9, sha256: 'not-a-hash' },
  ]);
  const manifest = buildUpdateManifest({ version: VERSION, files });
  assert.equal(manifest.schema, MANIFEST_SCHEMA);
  assert.equal(manifest.version, VERSION);
  assert.deepEqual(Object.keys(manifest.products).sort(), PRODUCT_IDS.slice().sort());
  const cn = manifest.products['workbuddy-cn'];
  assert.equal(cn.windows.setup.asset, `WorkDaddy-CN-Setup-${VERSION}.exe`);
  assert.equal(cn.windows.portable.asset, `WorkDaddy-CN-Portable-${VERSION}.zip`);
  assert.equal(cn.linux.amd64.asset, `WorkDaddy-CN_${VERSION}_amd64.deb`);
  assert.equal(cn.linux.arm64.asset, `WorkDaddy-CN_${VERSION}_arm64.deb`);
  assert.equal(cn.macos.dmg.asset, `workdaddy-cn-${VERSION}.dmg`);
  const expected = sampleFiles().find((file) => file.name === `WorkDaddy-CN-Setup-${VERSION}.exe`);
  assert.equal(cn.windows.setup.sha256, expected.sha256, '必须使用实际文件摘要，非法摘要不能覆盖');
  assert.equal(cn.windows.setup.size, expected.size);

  assert.throws(() => buildUpdateManifest({ version: 'bad', files }), /版本号无效/);
  assert.throws(() => buildUpdateManifest({ version: VERSION, files: [{ name: 'other.bin', size: 1, sha256: HASH_A }] }), /没有找到与版本/);
  // 只提供部分资产时清单只包含已提供的槽位，不编造缺失条目。
  const partial = buildUpdateManifest({
    version: VERSION,
    files: [{ name: `WorkDaddy-AI-Setup-${VERSION}.exe`, size: 5, sha256: HASH_A }],
  });
  assert.deepEqual(Object.keys(partial.products), ['workbuddy-ai']);
  assert.ok(partial.products['workbuddy-ai'].windows.setup);
  assert.equal(partial.products['workbuddy-ai'].windows.portable, undefined);
});

test('generateManifestFromDir 跨目录收集资产并写出可直接发布的清单', async (t) => {
  const dir = tempDir(t);
  const winDir = path.join(dir, 'windows');
  const linuxDir = path.join(dir, 'linux');
  const macDir = path.join(dir, 'macos');
  for (const sub of [winDir, linuxDir, macDir]) fs.mkdirSync(sub);
  const expected = new Map();
  const all = sampleFiles();
  for (const file of all) {
    const payload = Buffer.from('payload:' + file.name);
    const targetDir = file.name.endsWith('.exe') || file.name.endsWith('.zip')
      ? winDir
      : file.name.endsWith('.deb') ? linuxDir : macDir;
    fs.writeFileSync(path.join(targetDir, file.name), payload);
    expected.set(file.name, crypto.createHash('sha256').update(payload).digest('hex'));
  }
  fs.writeFileSync(path.join(winDir, 'unrelated.txt'), 'ignore me');
  fs.writeFileSync(path.join(winDir, `WorkDaddy-Code-CN-Setup-${VERSION}.exe`), 'alias');

  const outFile = path.join(dir, 'out', MANIFEST_ASSET);
  const result = generateManifestFromDir({
    version: VERSION,
    dirs: [winDir, linuxDir, macDir],
    outFile,
  });
  assert.equal(result.count, 20);
  assert.equal(result.path, outFile);
  const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(written.version, VERSION);
  assert.equal(written.schema, MANIFEST_SCHEMA);
  assert.equal(written.products['workbuddy-cn'].windows.setup.sha256, expected.get(`WorkDaddy-CN-Setup-${VERSION}.exe`));
  assert.equal(written.products['codebuddy-intl'].macos.dmg.asset, `codedaddy-ai-${VERSION}.dmg`);
  assert.equal(written.products['codebuddy-intl'].macos.dmg.sha256, expected.get(`codedaddy-ai-${VERSION}.dmg`));

  // CLI 入口与 CI 调用参数保持一致。
  const cliOut = path.join(dir, 'cli-manifest.json');
  const cli = spawnSync(process.execPath, [
    'scripts/update-manifest.js',
    '--version', VERSION,
    '--dir', winDir,
    '--dir', linuxDir,
    '--dir', macDir,
    '--out', cliOut,
  ], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.match(cli.stdout, /20 个资产/);
  assert.equal(JSON.parse(fs.readFileSync(cliOut, 'utf8')).version, VERSION);

  assert.equal(await sha256File(path.join(winDir, all[0].name)), expected.get(all[0].name));
  assert.equal(main(['--version', VERSION]), 2, '缺少 --dir 时返回用法错误');
});

test('parseUpdateManifest 严格校验清单内容，异常一律按无清单处理', () => {
  const valid = sampleManifest();
  assert.deepEqual(parseUpdateManifest(JSON.stringify(valid)), valid);
  assert.deepEqual(parseUpdateManifest(valid), valid);
  assert.equal(parseUpdateManifest('{bad json'), null);
  assert.equal(parseUpdateManifest(null), null);
  assert.equal(parseUpdateManifest(sampleManifest({ schema: 2 })), null);
  assert.equal(parseUpdateManifest(sampleManifest({ version: 'v5.2.0.16' })), null);
  assert.equal(parseUpdateManifest(sampleManifest({ products: {} })), null);
  assert.equal(parseUpdateManifest(sampleManifest({ products: { 'workbuddy-cn': {} } })), null);

  const badAsset = sampleManifest();
  badAsset.products['workbuddy-cn'].windows.setup.asset = '../evil.exe';
  assert.equal(parseUpdateManifest(badAsset), null, '资产名不能带路径');
  const manifestAsAsset = sampleManifest();
  manifestAsAsset.products['workbuddy-cn'].windows.setup.asset = MANIFEST_ASSET;
  assert.equal(parseUpdateManifest(manifestAsAsset), null, '清单不能指向自身');
  const badSha = sampleManifest();
  badSha.products['workbuddy-cn'].windows.setup.sha256 = 'xyz';
  assert.equal(parseUpdateManifest(badSha), null, '摘要必须是 64 位十六进制');

  // 任一槽位不合法都整份拒绝，避免半份清单静默挡住某个平台的更新。
  const partialBad = sampleManifest();
  partialBad.products['workbuddy-cn'].windows.setup.sha256 = 'xyz';
  assert.equal(parseUpdateManifest(partialBad), null);
  const badStructure = sampleManifest();
  badStructure.products['workbuddy-cn'].windows = 'oops';
  assert.equal(parseUpdateManifest(badStructure), null);
  // 清单未包含的平台或槽位是合法的「该源没有此包」，不视为损坏。
  const onlyWindows = parseUpdateManifest({
    schema: MANIFEST_SCHEMA,
    version: VERSION,
    products: {
      'workbuddy-cn': {
        windows: { setup: { asset: 'WorkDaddy-CN-Setup-5.2.0.16.exe', size: 1, sha256: HASH_A } },
      },
    },
  });
  assert.ok(onlyWindows);
  assert.equal(onlyWindows.products['workbuddy-cn'].linux, undefined);
  assert.equal(selectManifestEntry(onlyWindows, { profileId: 'workbuddy-cn', deb: true, arch: 'x64' }), null);
});

test('selectManifestEntry 按 profile、平台、打包方式与架构取对应条目', () => {
  const manifest = parseUpdateManifest(sampleManifest());
  assert.equal(selectManifestEntry(manifest, { profileId: 'workbuddy-cn' }).asset, 'WorkDaddy-CN-Setup-5.2.0.16.exe');
  assert.equal(selectManifestEntry(manifest, { profileId: 'workbuddy-cn', portable: true }).asset, 'WorkDaddy-CN-Portable-5.2.0.16.zip');
  assert.equal(selectManifestEntry(manifest, { profileId: 'workbuddy-cn', deb: true, arch: 'x64' }).asset, 'WorkDaddy-CN_5.2.0.16_amd64.deb');
  assert.equal(selectManifestEntry(manifest, { profileId: 'workbuddy-cn', deb: true, arch: 'arm64' }).asset, 'WorkDaddy-CN_5.2.0.16_arm64.deb');
  assert.equal(selectManifestEntry(manifest, { profileId: 'workbuddy-cn', dmg: true }).asset, 'workdaddy-cn-5.2.0.16.dmg');
  assert.equal(selectManifestEntry(manifest, { profileId: 'workbuddy-ai' }), null, '清单没有该产品时不能借用别的产品');
  assert.equal(selectManifestEntry(manifest, { profileId: 'workbuddy-cn', deb: true, arch: 'mips' }), null);
  assert.equal(selectManifestEntry(manifest, { profileId: '' }), null);
  assert.equal(selectManifestEntry(null, { profileId: 'workbuddy-cn' }), null);
});

test('resolveReleaseAsset 清单优先：资产改名后仍能命中，且不再用旧正则猜包', () => {
  const release = {
    tag_name: 'v' + VERSION,
    assets: [
      {
        name: 'Renamed-Installer-CN.exe',
        size: 999,
        browser_download_url: `https://github.com/org/repo/releases/download/v${VERSION}/Renamed-Installer-CN.exe`,
      },
      {
        name: `WorkDaddy-CN-Setup-${VERSION}.exe`,
        size: 100,
        browser_download_url: `https://github.com/org/repo/releases/download/v${VERSION}/WorkDaddy-CN-Setup-${VERSION}.exe`,
      },
    ],
  };
  const manifest = parseUpdateManifest(sampleManifest({
    products: {
      'workbuddy-cn': {
        windows: {
          setup: { asset: 'Renamed-Installer-CN.exe', size: 999, sha256: HASH_A },
        },
      },
    },
  }));
  const resolved = resolveReleaseAsset(release, { profileId: 'workbuddy-cn', manifest });
  assert.equal(resolved.asset.name, 'Renamed-Installer-CN.exe', '清单指向的资产即使不匹配任何写死正则也必须选中');
  assert.equal(resolved.sha256, HASH_A);
  assert.equal(resolved.size, 999);
  assert.equal(resolved.fromManifest, true);

  // 清单存在且版本一致，但没有当前产品/平台条目 → 返回 null，不回退旧正则。
  const missingProfile = resolveReleaseAsset(release, { profileId: 'workbuddy-ai', manifest });
  assert.equal(missingProfile, null, '清单明确没有该产品时不能回退旧正则猜包');
  const missingSlot = resolveReleaseAsset(release, { profileId: 'workbuddy-cn', portable: true, manifest });
  assert.equal(missingSlot, null);

  // 清单指向的资产不在 Release 里 → null，不能擅自换成别的文件。
  const absent = parseUpdateManifest(sampleManifest({
    products: {
      'workbuddy-cn': {
        windows: {
          setup: { asset: 'NotUploaded.exe', size: 1, sha256: HASH_A },
        },
      },
    },
  }));
  assert.equal(resolveReleaseAsset(release, { profileId: 'workbuddy-cn', manifest: absent }), null);
});

test('resolveReleaseAsset 清单缺失、损坏或版本不符时回退历史前缀白名单', () => {
  const release = {
    tag_name: 'v' + VERSION,
    assets: [{
      name: `WorkDaddy-CN-Setup-${VERSION}.exe`,
      size: 100,
      browser_download_url: `https://github.com/org/repo/releases/download/v${VERSION}/WorkDaddy-CN-Setup-${VERSION}.exe`,
    }],
  };
  const fallback = resolveReleaseAsset(release, { profileId: 'workbuddy-cn' });
  assert.equal(fallback.asset.name, `WorkDaddy-CN-Setup-${VERSION}.exe`);
  assert.equal(fallback.fromManifest, false);
  assert.equal(fallback.sha256, null);

  const staleManifest = sampleManifest({ version: '5.2.0.15' });
  const stale = resolveReleaseAsset(release, { profileId: 'workbuddy-cn', manifest: staleManifest });
  assert.equal(stale.asset.name, `WorkDaddy-CN-Setup-${VERSION}.exe`);
  assert.equal(stale.fromManifest, false, '清单版本与 Release 不一致时回退前缀白名单');

  // 5.2.0.7–5.2.0.15 的历史资产名仍然能被新客户端识别。
  assert.ok(releaseAssetPrefixesFor('workbuddy-cn').includes('WorkDaddy'));
  const historical = {
    tag_name: 'v5.2.0.10',
    assets: [{
      name: 'workdaddy-Setup-5.2.0.10.exe',
      size: 50,
      browser_download_url: 'https://github.com/org/repo/releases/download/v5.2.0.10/workdaddy-Setup-5.2.0.10.exe',
    }],
  };
  const old = resolveReleaseAsset(historical, { profileId: 'workbuddy-cn' });
  assert.equal(old.asset.name, 'workdaddy-Setup-5.2.0.10.exe');
  assert.equal(old.fromManifest, false);
});

test('daemon 更新链路接入清单：先读清单，失败回退前缀匹配，并接受清单归属校验', () => {
  const daemon = readSource('scripts/daemon.js');
  assert.match(daemon, /UPDATE_MANIFEST_ASSET,/);
  assert.match(daemon, /fetchUpdateManifest\(source, rel\)/, '检查更新必须尝试读取清单');
  assert.match(daemon, /applyManifestCandidate\(source, release, makeUpdateCandidate\(source, release, orderIndex\)\)/);
  assert.match(daemon, /parseUpdateManifest\(body\)/);
  assert.match(daemon, /assetFromManifest: updateState\.assetFromManifest === true/);
  assert.match(daemon, /assetProfileId: updateState\.assetProfileId \|\| null/);
  assert.match(daemon, /const manifestMatch = updateState\.assetFromManifest === true && updateState\.assetProfileId === PROFILE\.id/);
  assert.match(daemon, /httpsGetFollow\(manifestAsset\.browser_download_url/, '清单下载也要逐跳校验地址白名单');
  // 历史 Release 没有清单时不能丢掉旧的前缀匹配路径。
  assert.match(daemon, /const asset = selectUpdateAsset\(source, rel\)/);
});

test('任意版本号递增都会触发更新检查与提示，不是只认大版本', () => {
  const { compareVersions } = require('../update-service.js');
  assert.equal(compareVersions('5.2.0.17', '5.2.0.16'), 1, '第四位补丁号递增也要触发');
  assert.equal(compareVersions('5.2.1', '5.2.0.16'), 1);
  assert.equal(compareVersions('5.3.0', '5.2.0.16'), 1);
  assert.equal(compareVersions('5.2.0.16.1', '5.2.0.16'), 1);
  assert.equal(compareVersions('5.2.0.16', '5.2.0.16'), 0, '同版本不按版本号触发');
  const daemon = readSource('scripts/daemon.js');
  assert.match(daemon, /updateState\.hasUpdate = semverCompare\(latest, DAEMON_VERSION\) > 0/);
  assert.match(daemon, /updateState\.hasUpdate = semverCompare\(latestCandidate\.latest, DAEMON_VERSION\) > 0/);
  assert.match(daemon, /setTimeout\(\(\) => \{ checkUpdate\(false\)\.catch\(\(\) => \{\}\); \}, 8000\)/);
  assert.match(daemon, /setInterval\(\(\) => \{ checkUpdate\(false\)\.catch\(\(\) => \{\}\); \}, UPDATE_CHECK_INTERVAL\)/);
});

test('发布端接入清单：CI 生成并上传，Gitee 按实际文件重建并作为受管附件', () => {
  const workflow = readSource('.github/workflows/release-windows.yml');
  assert.match(workflow, /Generate update-manifest\.json/);
  assert.match(workflow, /node scripts\/update-manifest\.js --version \$version/);
  assert.match(workflow, /release\/windows\/update-manifest\.json/);
  assert.match(workflow, /update-manifest\.json 应覆盖 20 个安装包条目/);

  const local = readSource('scripts/gitee-publish-local.js');
  assert.match(local, /buildUpdateManifest\(/);
  assert.match(local, /MANIFEST_ASSET/);
  const sync = readSource('scripts/gitee-release-sync.js');
  assert.match(sync, /name === CHECKSUM_ASSET \|\| name === MANIFEST_ASSET/);
  assert.match(sync, /update-manifest\.json/);
});
