'use strict';

// Issue #105：Windows 下客户端以窗口隐藏/屏幕熄灭方式运行时，Chromium 后台节流会让
// 定时任务页面迟迟不就绪；启动参数默认关闭这些节流，四个产品一致，并提供开关可关闭。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
  readClientLaunchSettings,
  setClientLaunchSettings,
  getClientLaunchArgs,
  BACKGROUND_THROTTLING_ARGS,
} = require('../client-launch-settings.js');

const PROFILES = ['workbuddy-cn', 'workbuddy-ai', 'codebuddy-cn', 'codebuddy-intl'];

const EXPECTED_THROTTLING_ARGS = [
  '--disable-features=CalculateNativeWinOcclusion',
  '--disable-background-timer-throttling',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
];

const EXPECTED_SOFTWARE_RENDERING_ARGS = [
  '--disable-gpu',
  '--use-gl=angle',
  '--use-angle=swiftshader-webgl',
  '--enable-unsafe-swiftshader',
];

const DEFAULT_WIN32_AI_SETTINGS = {
  softwareRenderingSupported: true,
  softwareRendering: false,
  backgroundThrottlingSupported: true,
  backgroundThrottling: true,
};

const DEFAULT_WIN32_OTHER_SETTINGS = {
  softwareRenderingSupported: false,
  softwareRendering: false,
  backgroundThrottlingSupported: true,
  backgroundThrottling: true,
};

const UNSUPPORTED_SETTINGS = {
  softwareRenderingSupported: false,
  softwareRendering: false,
  backgroundThrottlingSupported: false,
  backgroundThrottling: false,
};

function withTempDataDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wbs-launch-settings-'));
  try {
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('Windows 下四个产品的启动参数默认都关闭后台节流 读取设置返回默认开启', () => {
  withTempDataDir((dir) => {
    for (const profileId of PROFILES) {
      const args = getClientLaunchArgs(dir, profileId, 'win32');
      assert.deepEqual(args, EXPECTED_THROTTLING_ARGS, profileId + ' 在 Windows 下默认带四项关闭节流参数');
      for (const flag of EXPECTED_THROTTLING_ARGS) assert.ok(args.includes(flag), profileId + ' 缺少 ' + flag);
      assert.deepEqual(
        readClientLaunchSettings(dir, profileId, 'win32'),
        profileId === 'workbuddy-ai' ? DEFAULT_WIN32_AI_SETTINGS : DEFAULT_WIN32_OTHER_SETTINGS,
        profileId + ' 的默认设置与支持能力'
      );
      assert.equal(fs.existsSync(path.join(dir, 'client-launch-settings.json')), false, '缺省不依赖本地设置文件');
    }
    assert.deepEqual(BACKGROUND_THROTTLING_ARGS, EXPECTED_THROTTLING_ARGS, '常量与启动参数保持一致');
  });
});

test('darwin 与 linux 下不追加关闭后台节流的参数 也不支持这些设置', () => {
  withTempDataDir((dir) => {
    for (const platform of ['darwin', 'linux']) {
      for (const profileId of PROFILES) {
        const args = getClientLaunchArgs(dir, profileId, platform);
        assert.deepEqual(args, [], profileId + ' 在 ' + platform + ' 下不追加 Windows 专用参数');
        assert.deepEqual(readClientLaunchSettings(dir, profileId, platform), UNSUPPORTED_SETTINGS);
        for (const flag of EXPECTED_THROTTLING_ARGS) assert.equal(args.includes(flag), false, platform + ' 不应包含 ' + flag);
        assert.throws(() => setClientLaunchSettings(dir, profileId, { backgroundThrottling: false }, platform),
          /当前客户端不支持此兼容设置/);
        assert.throws(() => setClientLaunchSettings(dir, profileId, { softwareRendering: true }, platform),
          /当前客户端不支持此兼容设置/);
      }
    }
  });
});

test('Windows 下四个产品都能关闭后台节流 关闭后启动参数为空 重新开启恢复默认', () => {
  withTempDataDir((dir) => {
    for (const profileId of PROFILES) {
      const expectedBase = profileId === 'workbuddy-ai' ? DEFAULT_WIN32_AI_SETTINGS : DEFAULT_WIN32_OTHER_SETTINGS;
      assert.deepEqual(setClientLaunchSettings(dir, profileId, { backgroundThrottling: false }, 'win32'),
        { ...expectedBase, backgroundThrottling: false }, profileId + ' 关闭后台节流');
      assert.deepEqual(getClientLaunchArgs(dir, profileId, 'win32'), [], profileId + ' 关闭后不再注入节流参数');
      const saved = JSON.parse(fs.readFileSync(path.join(dir, 'client-launch-settings.json'), 'utf8'));
      assert.deepEqual(saved, { softwareRendering: false, backgroundThrottling: false }, '只持久化白名单布尔值');
      assert.deepEqual(setClientLaunchSettings(dir, profileId, { backgroundThrottling: true }, 'win32'),
        expectedBase, profileId + ' 重新开启后台节流');
      assert.deepEqual(getClientLaunchArgs(dir, profileId, 'win32'), EXPECTED_THROTTLING_ARGS);
    }
  });
});

test('workbuddy-ai 在 Windows 开启软件渲染后同时带两组参数 两个开关互相独立', () => {
  withTempDataDir((dir) => {
    assert.deepEqual(readClientLaunchSettings(dir, 'workbuddy-ai', 'win32'), DEFAULT_WIN32_AI_SETTINGS);
    assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), EXPECTED_THROTTLING_ARGS);

    assert.deepEqual(setClientLaunchSettings(dir, 'workbuddy-ai', { softwareRendering: true }, 'win32'),
      { ...DEFAULT_WIN32_AI_SETTINGS, softwareRendering: true });
    assert.deepEqual(readClientLaunchSettings(dir, 'workbuddy-ai', 'win32'),
      { ...DEFAULT_WIN32_AI_SETTINGS, softwareRendering: true });
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'client-launch-settings.json'), 'utf8'));
    assert.deepEqual(saved, { softwareRendering: true, backgroundThrottling: true },
      '只持久化白名单内的布尔值 并保留未修改的开关');

    const enabled = getClientLaunchArgs(dir, 'workbuddy-ai', 'win32');
    assert.deepEqual(enabled, EXPECTED_THROTTLING_ARGS.concat(EXPECTED_SOFTWARE_RENDERING_ARGS), '开启后两组参数同时存在');
    for (const flag of EXPECTED_SOFTWARE_RENDERING_ARGS) assert.ok(enabled.includes(flag), '缺少软件渲染参数 ' + flag);

    assert.deepEqual(setClientLaunchSettings(dir, 'workbuddy-ai', { backgroundThrottling: false }, 'win32'),
      { ...DEFAULT_WIN32_AI_SETTINGS, softwareRendering: true, backgroundThrottling: false });
    assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), EXPECTED_SOFTWARE_RENDERING_ARGS,
      '关闭后台节流后只保留软件渲染参数');
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'client-launch-settings.json'), 'utf8')),
      { softwareRendering: true, backgroundThrottling: false }, '更新一个开关不能冲掉另一个');

    assert.deepEqual(setClientLaunchSettings(dir, 'workbuddy-ai', { softwareRendering: false }, 'win32'),
      { ...DEFAULT_WIN32_AI_SETTINGS, backgroundThrottling: false });
    assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), [], '两个开关都关闭时不带任何附加参数');
    assert.deepEqual(setClientLaunchSettings(dir, 'workbuddy-ai', { backgroundThrottling: true }, 'win32'),
      DEFAULT_WIN32_AI_SETTINGS);
    assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), EXPECTED_THROTTLING_ARGS);
  });
});

test('软件渲染开关只对 workbuddy-ai 的 Windows 生效 其他产品保持不支持语义', () => {
  withTempDataDir((dir) => {
    const settingsFile = path.join(dir, 'client-launch-settings.json');
    fs.writeFileSync(settingsFile, JSON.stringify({ softwareRendering: true }));

    for (const profileId of PROFILES.filter((id) => id !== 'workbuddy-ai')) {
      assert.deepEqual(readClientLaunchSettings(dir, profileId, 'win32'), DEFAULT_WIN32_OTHER_SETTINGS,
        profileId + ' 不支持软件渲染设置');
      const args = getClientLaunchArgs(dir, profileId, 'win32');
      assert.deepEqual(args, EXPECTED_THROTTLING_ARGS, profileId + ' 不受本地软件渲染设置影响 仍带节流参数');
      for (const flag of EXPECTED_SOFTWARE_RENDERING_ARGS) assert.equal(args.includes(flag), false);
      assert.throws(() => setClientLaunchSettings(dir, profileId, { softwareRendering: true }, 'win32'),
        /当前客户端不支持软件渲染设置/, profileId + ' 拒绝保存软件渲染设置');
    }
  });
});

test('设置值只接受布尔值 校验失败不写坏设置文件', () => {
  withTempDataDir((dir) => {
    for (const body of [null, [], 'x']) {
      assert.throws(() => setClientLaunchSettings(dir, 'workbuddy-ai', body, 'win32'), /设置内容无效/);
    }
    assert.throws(() => setClientLaunchSettings(dir, 'workbuddy-ai', {}, 'win32'), /没有可保存的设置项/);
    for (const body of [{ softwareRendering: 'true' }, { softwareRendering: 1 }, { softwareRendering: null }]) {
      assert.throws(() => setClientLaunchSettings(dir, 'workbuddy-ai', body, 'win32'), /软件渲染开关值必须是布尔值/);
    }
    for (const body of [{ backgroundThrottling: 'false' }, { backgroundThrottling: 0 }, { backgroundThrottling: null }]) {
      assert.throws(() => setClientLaunchSettings(dir, 'workbuddy-cn', body, 'win32'), /后台节流开关值必须是布尔值/);
    }
    assert.throws(() => setClientLaunchSettings(dir, 'workbuddy-cn', { backgroundThrottling: false, softwareRendering: true }, 'win32'),
      /当前客户端不支持软件渲染设置/);
    assert.equal(fs.existsSync(path.join(dir, 'client-launch-settings.json')), false);
    assert.deepEqual(readClientLaunchSettings(dir, 'workbuddy-ai', 'win32'), DEFAULT_WIN32_AI_SETTINGS);
  });
});

test('设置文件损坏时回退官方默认 仍返回后台节流参数', () => {
  withTempDataDir((dir) => {
    fs.writeFileSync(path.join(dir, 'client-launch-settings.json'), '{broken');
    assert.deepEqual(readClientLaunchSettings(dir, 'workbuddy-ai', 'win32'), DEFAULT_WIN32_AI_SETTINGS);
    assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), EXPECTED_THROTTLING_ARGS);
    assert.deepEqual(readClientLaunchSettings(dir, 'workbuddy-cn', 'win32'), DEFAULT_WIN32_OTHER_SETTINGS);
  });
});

test('返回的启动参数是独立数组 外部修改不影响后续启动', () => {
  withTempDataDir((dir) => {
    const first = getClientLaunchArgs(dir, 'workbuddy-ai', 'win32');
    first.push('--injected-flag');
    assert.deepEqual(getClientLaunchArgs(dir, 'workbuddy-ai', 'win32'), EXPECTED_THROTTLING_ARGS);
    assert.deepEqual(BACKGROUND_THROTTLING_ARGS, EXPECTED_THROTTLING_ARGS);
  });
});
