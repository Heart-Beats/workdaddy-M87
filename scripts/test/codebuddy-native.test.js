'use strict';
// CodeBuddy 适配层守卫：认证服务与会话总线结构、宿主外观镜像、同账号会话更新真实落盘。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const readSource = (...segments) => fs.readFileSync(path.join(root, ...segments), 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
const nativeSource = readSource('codebuddy-native.js');
const injectSource = readSource('inject.js');

test('认证服务发现、会话总线与写入入口的结构守卫', () => {
  const limit = nativeSource.match(/const SCOPE_MEMBER_LIMIT = (\d+);/);
  assert.ok(limit && Number(limit[1]) >= 64, '闭包成员上限不能卡在几十个');
  assert.doesNotMatch(nativeSource, /members\.result\.length > 24/);
  assert.match(nativeSource, /probes >= TOTAL_OBJECT_PROBES/);
  assert.match(nativeSource, /codebuddy:sessionBus:v2:list/);
  assert.match(nativeSource, /codebuddy:getSession/);
  const bus = nativeSource.indexOf('sessionService = await findSessionBusService(');
  const legacy = nativeSource.indexOf('sessionService = await findLegacySessionService(');
  assert.ok(bus > 0 && legacy > bus, '总线优先、老入口兜底');
  assert.match(nativeSource, /await this\.catalog\(\)/);
  assert.match(nativeSource, /catalog\.db\.all\('SELECT \* FROM conversations'\)/);
  assert.match(nativeSource, /updatedAt: row\.last_message_at/);
  assert.doesNotMatch(nativeSource, /DatabaseSync|sqlite3|\.db-wal/);
  assert.match(nativeSource, /this\.upsertFromMain\(\{/);
  assert.match(nativeSource, /this\.deleteFromMain\(\{/);
  assert.match(nativeSource, /async function reassignSessionOwners\(/);
  assert.match(nativeSource, /withImmediateTransaction\(/);
  assert.match(nativeSource, /broadcastCatalogInvalidation\(/);
  assert.ok(nativeSource.indexOf('const moves = new Map();') < nativeSource.indexOf("return call(writeSessionBusChanges,[changes],'sessions',"));
});
test('宿主外观镜像覆盖 workbench 标记，翻转时才接管并登记句柄', () => {
  assert.match(injectSource, /querySelector\('\.monaco-workbench'\)/);
  assert.match(injectSource, /vs-dark/);
  assert.match(injectSource, /setAttribute\('data-theme', next\)/);
  const sync = injectSource.match(/function wbsSyncHostAppearance\(\) \{[\s\S]*?\n  \}\n/);
  assert.ok(sync, 'wbsSyncHostAppearance 必须存在');
  assert.match(sync[0], /!body\.hasAttribute\('data-vscode-theme-name'\)/);
  assert.match(sync[0], /body\.setAttribute\('data-vscode-theme-name',/);
  assert.match(injectSource, /wbsHostMirror\.external = true/);
  assert.match(injectSource, /wbsHostMirror\.hostDark !== info\.dark/);
  assert.match(injectSource, /\n  wbsObserveHostAppearance\(\);/);
  assert.match(injectSource, /if \(!wbsHostWorkbench\(\)\) window\.__wbsHostAppearanceTimer = setTimeout\(wbsObserveHostAppearance, 800\);/);
  assert.match(injectSource, /window\.__wbsHostAppearanceHandles = handles/);
  const theme = injectSource.match(/function readNativeThemeId\(\) \{[\s\S]*?\n    \}/);
  assert.ok(theme);
  for (const call of ['wbsSyncHostAppearance()', 'wbsDetectHostDark()']) assert.ok(theme[0].includes(call), call);
  assert.doesNotMatch(theme[0], /data-vscode-theme-name'\) === 'IDE Night'/);
});
function fakeCatalog(row) {
  const current = { ...row }; const runs = [];
  return {
    current, runs,
    db: {
      all: async (sql) => {
        if (/PRAGMA table_info/.test(sql)) {
          return ['id', 'user_id', 'title', 'custom_title', 'status', 'deleted_at', 'archived_at', 'pinned_at', 'pinned', 'revision', 'updated_by']
            .map((name) => ({ name }));
        }
        if (/SELECT \* FROM conversations WHERE id/.test(sql)) return [{ ...current }];
        return [];
      },
    },
    withImmediateTransaction: async (fn) => fn({
      run: async (sql, params) => {
        runs.push({ sql, params });
        let index = 0;
        for (const set of sql.slice('UPDATE conversations SET '.length, sql.indexOf(' WHERE ')).split(', ')) {
          const assignment = set.match(/^(\w+) = \?$/);
          if (assignment) { current[assignment[1]] = params[index++]; continue; }
          const increment = set.match(/^(\w+) = \1 \+ 1$/);
          if (increment) current[increment[1]] = Number(current[increment[1]] || 0) + 1;
        }
        return { changes: 1 };
      },
    }),
    getVersion: async () => 42,
  };
}
test('同账号会话更新真正落盘：恢复回收站、改名与置顶均提交并广播', async () => {
  const { applySessionBusUpdate } = require('../codebuddy-native.js');
  const catalog = fakeCatalog({ id: 'abc', user_id: 'u1', title: '旧标题', status: 'Pending', deleted_at: 111, pinned: 0, pinned_at: null, revision: 1, updated_by: 'user' });
  const service = { _accountGeneration: 3, invalidations: 0, broadcastCatalogInvalidation() { this.invalidations++; } };
  const base = { conversationId: 'abc', userId: 'u1' };
  const changed = await applySessionBusUpdate.call(service, catalog, 'abc',
    { ...base, title: '旧标题', status: 'Pending', deletedAt: 111, pinned: 0 },
    { ...base, title: '新标题', status: 'Pending', pinned: 1, pinnedAt: 1700000000000 });
  assert.equal(changed, true);
  assert.deepEqual([catalog.current.deleted_at, catalog.current.title, catalog.current.pinned, catalog.current.pinned_at], [null, '新标题', 1, 1700000000000]);
  assert.ok(catalog.runs[0].sql.includes('revision = revision + 1'));
  assert.equal(service.invalidations, 1);
  const unpinned = await applySessionBusUpdate.call(service, catalog, 'abc',
    { ...base, title: '新标题', status: 'Pending', pinned: 1, pinnedAt: 1700000000000 },
    { ...base, title: '新标题', status: 'Pending', pinned: 0 });
  assert.deepEqual([unpinned, catalog.current.pinned, catalog.current.pinned_at, service.invalidations], [true, 0, null, 2]);
  const repeated = await applySessionBusUpdate.call(service, catalog, 'abc',
    { ...base, title: '新标题', status: 'Pending', pinned: 0 },
    { ...base, title: '新标题', status: 'Pending', pinned: 0 });
  assert.deepEqual([repeated, catalog.runs.length], [false, 2]);
});
test('会话存储与总线不能用变更总数冒充成功数', () => {
  const storeSource = readSource('codebuddy-session-store.js');
  assert.match(storeSource, /const handled = Number\(saved\?\.changed \|\| 0\) \+ Number\(saved\?\.skipped \|\| 0\) \+ Number\(saved\?\.moved \|\| 0\)/);
  assert.doesNotMatch(storeSource, /saved\?\.changed!==changes\.length/);
  assert.doesNotMatch(nativeSource, /if \(current === String\(change\.after\.userId\)\) continue;/);
  assert.match(nativeSource, /return \{changed, skipped, moved:migrationRecords\.length, outcomes:migrationOutcomes\};/);
});
