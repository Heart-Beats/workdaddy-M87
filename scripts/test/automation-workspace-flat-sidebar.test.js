'use strict';

// WorkBuddy 5.13.1 扁平侧栏工作区探测：
// 新版侧栏分组使用 FlatSpaceHeader / FlatSpaceSectionView（v3Ui）结构，
// React fiber 的 memoizedProps 不再直接暴露 cwd，而是放在 row.subfolder.spaceMeta
// （primaryFolderPath / createFolderPath / folderPaths）或分组内会话的 cwd 上。
// 这里把真实 DOM/fiber 结构锁进测试，避免升级 WorkBuddy 后工作区选择再次静默失效。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const daemonSource = fs.readFileSync(path.join(__dirname, '..', 'daemon.js'), 'utf8').replace(/\r\n/g, '\n');

function extract(startMarker, endMarker) {
  const start = daemonSource.indexOf(startMarker);
  assert.ok(start > 0, '找不到起点: ' + startMarker);
  const end = daemonSource.indexOf(endMarker, start + startMarker.length);
  assert.ok(end > start, '找不到终点: ' + endMarker);
  return daemonSource.slice(start, end);
}

function surfaceExpression(focusComposer = false) {
  const source = extract('function automationAgentSurfaceExpression', 'async function readAutomationAgentSurface');
  const factory = new Function(source + '\nreturn automationAgentSurfaceExpression;')();
  return factory(focusComposer);
}

function rect(x, y, width, height) {
  return { left: x, top: y, width, height, right: x + width, bottom: y + height };
}

function el(options = {}) {
  const attributes = { ...(options.attrs || {}) };
  const node = {
    tagName: options.tagName || 'DIV',
    className: options.className || '',
    innerText: options.text || '',
    textContent: options.text || '',
    children: options.children || [],
    getAttribute(name) { return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null; },
    getBoundingClientRect() { return options.rect || rect(10, 10, 100, 30); },
    closest(selector) {
      if (options.closest && Object.prototype.hasOwnProperty.call(options.closest, selector)) return options.closest[selector];
      return null;
    },
    querySelector(selector) {
      if (options.querySelector && Object.prototype.hasOwnProperty.call(options.querySelector, selector)) return options.querySelector[selector];
      return null;
    },
    querySelectorAll(selector) {
      if (options.querySelectorAll && Object.prototype.hasOwnProperty.call(options.querySelectorAll, selector)) return options.querySelectorAll[selector];
      return [];
    },
    focus() { this.focused = true; },
  };
  if (options.fiber) node.__reactFiber$ = options.fiber;
  return node;
}

function style(overrides = {}) {
  return Object.assign({ display: 'block', visibility: 'visible' }, overrides);
}

function sidebarDocument(options = {}) {
  const sections = (options.sections || []).map((spec, index) => {
    const header = el({ className: 'collapsible-section-header', rect: rect(12, 605.5 + index * 36, 322, 33) });
    const btn = el({
      className: 'workspace-new-task-button',
      rect: rect(255, 610.5 + index * 36, 23, 23),
      attrs: { 'aria-label': '新建任务' },
    });
    const section = el({
      className: '_collapsibleSection_lbjfv_1 collapsible-section',
      fiber: spec.fiber,
      querySelector: {
        'button.workspace-new-task-button': btn,
        '.collapsible-section-header': header,
      },
    });
    return section;
  });

  const pickerLabel = el({ className: 'cr-input-footer-item__label', text: options.boundLabel || '', attrs: { 'data-text': options.boundLabel || '' } });
  const picker = options.boundLabel
    ? el({ className: 'cr-input-footer-item cr-workspace-picker', querySelector: { '.cr-input-footer-item__label': pickerLabel } })
    : null;

  const composer = options.newTask
    ? el({
      tagName: 'DIV',
      className: '_editable_1cxd2_1',
      rect: rect(200, 600, 600, 80),
      closest: { '.wb-home-composer': {} },
    })
    : null;
  if (composer) {
    composer.cloneNode = () => ({ querySelectorAll: () => [], innerText: '', textContent: '' });
  }
  const newTaskTab = options.newTask
    ? el({ tagName: 'BUTTON', className: 'conversation-list-tab-button conversation-list-tab-button-box active', text: '新建任务', rect: rect(10, 40, 120, 28) })
    : null;

  const selectors = {
    '.collapsible-section': sections,
    '.cr-workspace-picker': picker ? [picker] : [],
    'button.conversation-list-tab-button.active,button.conversation-list-tab-button.conversation-list-tab-button-box': newTaskTab ? [newTaskTab] : [],
    '[contenteditable="true"],textarea': composer ? [composer] : [],
    'button.workspace-new-task-button,button.conversation-list-tab-button.conversation-list-tab-button-box,button.conversation-list-tab-button,button[aria-label="新建任务"],button[aria-label="New Task"]': newTaskTab ? [newTaskTab] : [],
  };
  const documentValue = {
    querySelector(selector) {
      if (selector === '.cr-workspace-picker') return picker;
      return null;
    },
    querySelectorAll(selector) { return selectors[selector] || []; },
    elementFromPoint() {
      if (options.elementAtPoint === 'button' && sections.length) {
        return sections[0].querySelector('button.workspace-new-task-button');
      }
      return null;
    },
  };
  return { documentValue, composer, sections };
}

function probe(documentValue) {
  const expression = surfaceExpression(false);
  const fn = new Function('document', 'getComputedStyle', 'window', 'return ' + expression);
  return fn(documentValue, (node) => (node && node.__style) || style(), {});
}

test('扁平侧栏（WorkBuddy 5.13.1）：从 FlatSpaceHeader 的 row.subfolder.spaceMeta 取工作区', () => {
  const fiber = {
    memoizedProps: { className: '_collapsibleSection_lbjfv_1 collapsible-section' },
    return: {
      memoizedProps: { title: 'redmiK40', collapsible: true },
      return: {
        type: { name: 'FlatSpaceHeader' },
        memoizedProps: {
          v3Ui: true,
          row: {
            type: 'subfolder-header',
            label: 'redmiK40',
            groupValue: '3d0a6cc9-0000-4000-8000-000000000001',
            section: 'space',
            subfolder: {
              kind: 'space',
              label: 'redmiK40',
              spaceMeta: {
                spaceId: 'space-1',
                primaryFolderPath: 'D:\\Coding\\Project\\other\\redmiK40',
                createFolderPath: 'D:\\Coding\\Project\\other\\redmiK40',
                folderPaths: ['D:\\Coding\\Project\\other\\redmiK40'],
              },
              conversations: [{ cwd: 'D:/Coding/Project/other/redmiK40' }],
            },
          },
        },
      },
    },
  };
  const { documentValue } = sidebarDocument({ sections: [{ fiber }], elementAtPoint: 'button' });
  const result = probe(documentValue);
  assert.equal(result.workspaces.length, 1);
  assert.equal(result.workspaces[0].cwd, 'D:\\Coding\\Project\\other\\redmiK40');
  assert.equal(result.workspaces[0].displayName, 'redmiK40');
  assert.equal(result.workspaces[0].groupKey, '3d0a6cc9-0000-4000-8000-000000000001');
  assert.deepEqual(result.workspaces[0].button, { x: 266.5, y: 622 });
  assert.equal(result.workspaces[0].clickable, true);
});

test('扁平侧栏：没有 spaceMeta 的共享项目分组退回到第一条会话的 cwd', () => {
  const fiber = {
    memoizedProps: {},
    return: {
      memoizedProps: {},
      return: {
        type: { name: 'FlatSpaceHeader' },
        memoizedProps: {
          row: {
            type: 'subfolder-header',
            label: 'Hello World',
            groupValue: 'p_86ddd57dffdc4354a9f7d674ed5ef2ae',
            section: 'space',
            subfolder: {
              conversations: [
                { cwd: 'D:/Coding/Project/WorkBuddy/2026-11-02-16-12-57' },
                { cwd: 'D:/Coding/Project/WorkBuddy/2026-11-02-15-36-57' },
              ],
            },
          },
        },
      },
    },
  };
  const { documentValue } = sidebarDocument({ sections: [{ fiber }] });
  const result = probe(documentValue);
  assert.equal(result.workspaces.length, 1);
  assert.equal(result.workspaces[0].displayName, 'Hello World');
  assert.equal(result.workspaces[0].cwd, 'D:/Coding/Project/WorkBuddy/2026-11-02-16-12-57');
});

test('旧版侧栏：祖先 fiber 上直接带 props.cwd 的结构继续可用', () => {
  const legacyFiber = {
    memoizedProps: { cwd: 'D:\\Legacy\\Workspace', displayName: 'Legacy', groupKey: 'legacy-group' },
    return: null,
  };
  const { documentValue } = sidebarDocument({ sections: [{ fiber: legacyFiber }] });
  const result = probe(documentValue);
  assert.equal(result.workspaces.length, 1);
  assert.equal(result.workspaces[0].cwd, 'D:\\Legacy\\Workspace');
  assert.equal(result.workspaces[0].displayName, 'Legacy');
  assert.equal(result.workspaces[0].groupKey, 'legacy-group');
});

test('扁平侧栏：缺少 cwd/displayName 的残坏分组被忽略，不影响其它分组', () => {
  const brokenFiber = {
    memoizedProps: {},
    return: {
      memoizedProps: {},
      return: { type: { name: 'FlatSpaceHeader' }, memoizedProps: { row: { type: 'subfolder-header', label: 'Broken', subfolder: {} } } },
    },
  };
  const goodFiber = {
    memoizedProps: {},
    return: {
      memoizedProps: {},
      return: {
        type: { name: 'FlatSpaceHeader' },
        memoizedProps: {
          row: {
            type: 'subfolder-header',
            label: 'other',
            groupValue: 'g-other',
            subfolder: { spaceMeta: { primaryFolderPath: 'D:\\Coding\\Project\\other' } },
          },
        },
      },
    },
  };
  const { documentValue } = sidebarDocument({ sections: [{ fiber: brokenFiber }, { fiber: goodFiber }] });
  const result = probe(documentValue);
  assert.equal(result.workspaces.length, 1);
  assert.equal(result.workspaces[0].displayName, 'other');
});

test('新建任务页：工作区选择器仍读取当前绑定的显示名', () => {
  const { documentValue } = sidebarDocument({ newTask: true, boundLabel: 'redmiK40' });
  const result = probe(documentValue);
  assert.equal(result.newTaskReady, true);
  assert.equal(result.boundWorkspace, 'redmiK40');
  assert.equal(result.boundWorkspaceFull, 'redmiK40');
});
