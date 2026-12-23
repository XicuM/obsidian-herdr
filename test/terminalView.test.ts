// @vitest-environment jsdom
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Menu, TFile, TFolder, notices } from 'obsidian';
import { HerdrTerminalView } from '../src/terminalView';

let plugin: any;
let view: any; // private methods are exercised directly

beforeEach(() => {
  notices.length = 0;
  plugin = {
    settings: { sendToAgentMenu: true },
    getVaultFolderPath: () => '/home/u/vault',
    getConversations: () => [{ tab_id: 't1', agent: 'claude' }],
    app: {
      workspace: { openLinkText: vi.fn() },
      metadataCache: { getFirstLinkpathDest: vi.fn(() => null) }
    }
  };
  view = new HerdrTerminalView({} as any, plugin);
  view.currentTabId = 't1';
});

const drop = (data: { text?: string; files?: string[] } = {}) =>
  ({
    dataTransfer: {
      files: (data.files || []).map((p) => ({ path: p })),
      getData: () => data.text || ''
    }
  }) as any;

describe('openTerminalLink', () => {
  const open = () => plugin.app.workspace.openLinkText;

  it('opens vault-relative paths with line numbers', () => {
    view.openTerminalLink('`src/main.ts:42:7`,', false);
    expect(open()).toHaveBeenCalledWith('src/main.ts', '', false, { eState: { line: 41 } });
  });

  it('strips the vault prefix from file:// URLs', () => {
    view.openTerminalLink('file:///home/u/vault/My%20Note.md', 'tab');
    expect(open()).toHaveBeenCalledWith('My Note.md', '', 'tab', undefined);
  });

  it('takes the line from the shown text of a file:// link', () => {
    view.openTerminalLink('file:///home/u/vault/a/b.md', false, 'a/b.md:101');
    expect(open()).toHaveBeenCalledWith('a/b.md', '', false, { eState: { line: 100 } });
  });

  it('sends http(s) links to the browser', () => {
    const winOpen = vi.spyOn(window, 'open').mockImplementation(() => null);
    view.openTerminalLink('https://example.com/a', false);
    expect(winOpen).toHaveBeenCalledWith('https://example.com/a');
    expect(open()).not.toHaveBeenCalled();
  });
});

describe('resolveDropPayload', () => {
  it('drops files from the file explorer with the agent @ prefix, quoting spaces', () => {
    plugin.app.dragManager = { draggable: { type: 'files', files: [{ path: 'a.md' }, { path: 'my note.md' }] } };
    expect(view.resolveDropPayload(drop())).toBe('@a.md @"my note.md" ');
  });

  it('drops folders with trailing slashes from the file explorer', () => {
    plugin.app.dragManager = { draggable: { type: 'folder', folder: { path: 'docs' } } };
    expect(view.resolveDropPayload(drop())).toBe('@docs/ ');

    plugin.app.dragManager = { draggable: { type: 'folder', file: { path: 'notes/my folder' } } };
    expect(view.resolveDropPayload(drop())).toBe('@"notes/my folder/" ');

    plugin.app.dragManager = { draggable: { type: 'folders', folders: [{ path: 'docs' }, { path: 'notes/' }] } };
    expect(view.resolveDropPayload(drop())).toBe('@docs/ @notes/ ');

    plugin.app.dragManager = { draggable: { type: 'files', files: [{ path: 'a.md' }, new TFolder('docs')] } };
    expect(view.resolveDropPayload(drop())).toBe('@a.md @docs/ ');
  });

  it.each([
    ['codex', '"my note.md" '],
    ['opencode', '@my note.md '],
    ['pi', '@"my note.md" ']
  ])('uses the %s @-mention style', (agent, expected) => {
    plugin.getConversations = () => [{ tab_id: 't1', agent }];
    plugin.app.dragManager = { draggable: { type: 'file', file: { path: 'my note.md' } } };
    expect(view.resolveDropPayload(drop())).toBe(expected);
  });

  it('drops bare paths in shell tabs', () => {
    plugin.app.dragManager = { draggable: { type: 'file', file: { path: 'a.md' } } };
    plugin.getConversations = () => [{ tab_id: 't1', agent: null }];
    expect(view.resolveDropPayload(drop())).toBe('a.md ');
  });

  it('ignores files dropped from the OS: their path is only an Electron extra, gone since Electron 32', () => {
    expect(view.resolveDropPayload(drop({ files: ['/home/u/vault/x/y.md'] }))).toBeNull();
  });

  it('resolves dragged wikilinks, keeping the heading', () => {
    const f = new TFile('notes/Target.md', 0);
    plugin.app.metadataCache.getFirstLinkpathDest = vi.fn(() => f);
    expect(view.resolveDropPayload(drop({ text: '[[Target#Intro|alias]]' }))).toBe('@notes/Target.md#Intro ');
    const folder = new TFolder('notes/sub');
    plugin.app.metadataCache.getFirstLinkpathDest = vi.fn(() => folder);
    expect(view.resolveDropPayload(drop({ text: '[[sub]]' }))).toBe('@notes/sub/ ');
    plugin.app.metadataCache.getFirstLinkpathDest = vi.fn(() => null);
    expect(view.resolveDropPayload(drop({ text: '[[Missing]]' }))).toBe('@Missing.md ');
  });

  it('bracket-pastes multi-line text and passes single lines through', () => {
    expect(view.resolveDropPayload(drop({ text: 'a\nb' }))).toBe('\x1b[200~a\nb\x1b[201~');
    expect(view.resolveDropPayload(drop({ text: 'hello' }))).toBe('hello');
    expect(view.resolveDropPayload(drop())).toBeNull();
  });
});

describe('handleDrop', () => {
  it('needs a running stream', () => {
    view.handleDrop(drop({ text: 'x' }));
    expect(notices).toEqual(['No active herdr terminal tab to drop into.']);
  });

  it('types the payload into the stream', () => {
    view.stream = { isRunning: true, sendInput: vi.fn() };
    view.handleDrop(drop({ text: 'hello' }));
    expect(view.stream.sendInput).toHaveBeenCalledWith('hello');
  });

  it.each([
    ['claude', 'n.md', 3, 5, '@n.md#L3-5 '],
    ['claude', 'my n.md', 3, 3, '@"my n.md#L3" '],
    ['opencode', 'n.md', 3, 5, '@n.md#L3-5 '],
    ['copilot', 'n.md', 3, 5, '@n.md:3-5 '],
    ['codex', 'my n.md', 3, 5, '"my n.md":3-5 '],
    ['pi', 'my n.md', 3, 5, '@"my n.md":3-5 ']
  ])('references a %s selection in its own syntax', (agent, path, start, end, expected) => {
    plugin.getConversations = () => [{ tab_id: 't1', agent }];
    view.stream = { isRunning: true, sendInput: vi.fn() };
    view.sendReference(path, start, end);
    expect(view.stream.sendInput).toHaveBeenCalledWith(expected);
  });
});

describe('handleCustomKeyEvent', () => {
  it('sends newline on Shift+Enter when stream is running', () => {
    view.stream = { isRunning: true, sendInput: vi.fn() };
    const event = {
      type: 'keydown',
      key: 'Enter',
      shiftKey: true,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      preventDefault: vi.fn()
    } as unknown as KeyboardEvent;

    const result = view.handleCustomKeyEvent(event);
    expect(result).toBe(false);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(view.stream.sendInput).toHaveBeenCalledWith('\n');
  });

  it('does not intercept Enter without Shift', () => {
    view.stream = { isRunning: true, sendInput: vi.fn() };
    const event = {
      type: 'keydown',
      key: 'Enter',
      shiftKey: false,
      ctrlKey: false,
      altKey: false,
      metaKey: false,
      preventDefault: vi.fn()
    } as unknown as KeyboardEvent;

    const result = view.handleCustomKeyEvent(event);
    expect(result).toBe(true);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(view.stream.sendInput).not.toHaveBeenCalled();
  });

  it("leaves Shift+PageUp to xterm's own scrollback", () => {
    view.stream = { isRunning: true, sendInput: vi.fn() };
    const event = { type: 'keydown', key: 'PageUp', shiftKey: true, ctrlKey: false, altKey: false, metaKey: false, preventDefault: vi.fn() } as unknown as KeyboardEvent;
    expect(view.handleCustomKeyEvent(event)).toBe(true);
    expect(view.stream.sendInput).not.toHaveBeenCalled();
  });

  describe('tabSwitchKeybind', () => {
    const keyEvent = (overrides: Partial<KeyboardEvent> = {}) =>
      ({
        type: 'keydown',
        key: 'ArrowRight',
        shiftKey: false,
        ctrlKey: false,
        altKey: false,
        metaKey: false,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
        ...overrides,
      }) as unknown as KeyboardEvent;

    beforeEach(() => {
      const convs = [
        { tab_id: 't1', pane_id: 'p1', agent: 'claude' },
        { tab_id: 't2', pane_id: 'p2', agent: 'codex' },
        { tab_id: 't3', pane_id: 'p3', agent: null },
      ];
      plugin.getConversations = () => convs;
      view.switchToTab = vi.fn((c: any) => { view.currentTabId = c.tab_id; });
      view.currentTabId = 't1';
    });

    it('cycles forward and backward with Alt+Left/Right by default, wrapping around', () => {
      const right = keyEvent({ key: 'ArrowRight', altKey: true });
      expect(view.handleCustomKeyEvent(right)).toBe(false);
      expect(right.preventDefault).toHaveBeenCalled();
      expect(right.stopPropagation).toHaveBeenCalled();
      expect(view.switchToTab).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: 't2' }));

      const left = keyEvent({ key: 'ArrowLeft', altKey: true });
      expect(view.handleCustomKeyEvent(left)).toBe(false);
      expect(view.switchToTab).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: 't1' }));

      // Wrap from t1 backward to t3
      expect(view.handleCustomKeyEvent(keyEvent({ key: 'ArrowLeft', altKey: true }))).toBe(false);
      expect(view.switchToTab).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: 't3' }));

      // Wrap from t3 forward to t1
      expect(view.handleCustomKeyEvent(keyEvent({ key: 'ArrowRight', altKey: true }))).toBe(false);
      expect(view.switchToTab).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: 't1' }));
    });

    it('ignores keyup events for the tab switch shortcut', () => {
      const up = keyEvent({ type: 'keyup', key: 'ArrowRight', altKey: true });
      expect(view.handleCustomKeyEvent(up)).toBe(true);
      expect(view.switchToTab).not.toHaveBeenCalled();
      expect(up.preventDefault).not.toHaveBeenCalled();
    });

    it.each([
      ['ctrl-shift-arrows', { key: 'ArrowRight', ctrlKey: true, shiftKey: true }, { key: 'ArrowLeft', ctrlKey: true, shiftKey: true }],
      ['ctrl-alt-arrows', { key: 'ArrowRight', ctrlKey: true, altKey: true }, { key: 'ArrowLeft', ctrlKey: true, altKey: true }],
      ['ctrl-page', { key: 'PageDown', ctrlKey: true }, { key: 'PageUp', ctrlKey: true }],
    ] as const)('supports %s preset and ignores Alt+ArrowRight', (preset, nextEv, prevEv) => {
      plugin.settings.tabSwitchKeybind = preset;

      const altRight = keyEvent({ key: 'ArrowRight', altKey: true });
      expect(view.handleCustomKeyEvent(altRight)).toBe(true);
      expect(view.switchToTab).not.toHaveBeenCalled();

      expect(view.handleCustomKeyEvent(keyEvent(nextEv))).toBe(false);
      expect(view.switchToTab).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: 't2' }));

      expect(view.handleCustomKeyEvent(keyEvent(prevEv))).toBe(false);
      expect(view.switchToTab).toHaveBeenLastCalledWith(expect.objectContaining({ tab_id: 't1' }));
    });

    it('passes Alt+ArrowRight through to xterm when disabled', () => {
      plugin.settings.tabSwitchKeybind = 'off';
      const ev = keyEvent({ key: 'ArrowRight', altKey: true });
      expect(view.handleCustomKeyEvent(ev)).toBe(true);
      expect(ev.preventDefault).not.toHaveBeenCalled();
      expect(view.switchToTab).not.toHaveBeenCalled();
    });
  });
});

describe('attachToPane', () => {
  it("streams the pane with this view's colors as #rrggbb, for herdr-core to answer color queries", () => {
    const stream = { start: vi.fn(), close: vi.fn() };
    plugin.createTerminalStream = vi.fn(() => stream);
    view.terminal = { cols: 100, rows: 30, reset: vi.fn(), write: vi.fn() };
    view.handleResize = vi.fn();
    view.baseTheme = { background: 'rgb(30, 30, 30)', foreground: '#ccc' };
    view.attachToPane('t7');
    expect(plugin.createTerminalStream).toHaveBeenCalledWith('t7', expect.any(Object), { bg: '#1e1e1e', fg: '#cccccc' });
    expect(stream.start).toHaveBeenCalledWith(100, 30);
    view.baseTheme = { background: 'var(--x)', foreground: '#AbCdEf' };
    view.attachToPane('t8');
    expect(plugin.createTerminalStream).toHaveBeenLastCalledWith('t8', expect.any(Object), { bg: undefined, fg: '#abcdef' });
  });
});

describe('paletteIndexToHex', () => {
  it.each([
    [16, '#000000'],
    [21, '#0000ff'],
    [196, '#ff0000'],
    [231, '#ffffff'],
    [232, '#080808'],
    [255, '#eeeeee'],
    [7, null],
    [256, null]
  ])('maps xterm index %i to %s', (idx, hex) => {
    expect(view.paletteIndexToHex(idx)).toBe(hex);
  });
});


function createMockEl(): any {
  const enhance = (target: any) => {
    target.empty = () => { target.innerHTML = ''; };
    target.scrollIntoView = () => {};
    target.createDiv = (opts?: { cls?: string; text?: string }) => {
      const child = document.createElement('div');
      if (opts?.cls) child.className = opts.cls;
      if (opts?.text) child.textContent = opts.text;
      enhance(child);
      target.appendChild(child);
      return child;
    };
    target.createSpan = (opts?: { cls?: string; text?: string }) => {
      const child = document.createElement('span');
      if (opts?.cls) child.className = opts.cls;
      if (opts?.text) child.textContent = opts.text;
      enhance(child);
      target.appendChild(child);
      return child;
    };
    target.createEl = (tag: string, opts?: { cls?: string; text?: string }) => {
      const child = document.createElement(tag);
      if (opts?.cls) child.className = opts.cls;
      if (opts?.text) child.textContent = opts.text;
      enhance(child);
      target.appendChild(child);
      return child;
    };
    target.toggle = (show: boolean) => {
      target.style.display = show ? '' : 'none';
    };
    target.toggleClass = (cls: string, value: boolean) => {
      target.classList.toggle(cls, value);
    };
    return target;
  };
  return enhance(document.createElement('div'));
}

describe('renderTabs', () => {
  it('plus button opens a new terminal tab without prompt', () => {
    plugin.newShellTab = vi.fn();
    plugin.promptNewConversation = vi.fn();
    plugin.wantsSkillOffer = vi.fn(() => false);
    view.tabBarEl = createMockEl();
    view.renderTabs();
    const plusBtn = view.tabBarEl.querySelector('.herdr-tab-actions .herdr-action-btn') as HTMLElement;
    expect(plusBtn).toBeTruthy();
    plusBtn.click();
    expect(plugin.newShellTab).toHaveBeenCalledTimes(1);
    expect(plugin.promptNewConversation).not.toHaveBeenCalled();
  });

  it('hides tab bar and shows empty state when conversations list is empty', () => {
    plugin.getConversations = () => [];
    plugin.wantsSkillOffer = vi.fn(() => false);
    view.tabBarEl = createMockEl();
    view.emptyStateEl = createMockEl();
    view.terminalContainerEl = createMockEl();
    view.renderTabs();
    expect(view.tabBarEl.style.display).toBe('none');
    expect(view.emptyStateEl.style.display).toBe('');
    expect(view.terminalContainerEl.classList.contains('is-empty')).toBe(true);
  });

  it('does not make tab draggable when only one tab exists', () => {
    plugin.getConversations = () => [{ tab_id: 't1', label: 'shell', status: 'idle' }];
    plugin.wantsSkillOffer = vi.fn(() => false);
    view.tabBarEl = createMockEl();
    view.renderTabs();
    const tabEl = view.tabBarEl.querySelector('.herdr-tab-item');
    expect(tabEl).toBeTruthy();
    expect(tabEl.getAttribute('draggable')).toBeNull();
  });

  it('makes tabs draggable and sets up reordering when multiple tabs exist', () => {
    plugin.getConversations = () => [
      { tab_id: 't1', label: 'shell', status: 'idle' },
      { tab_id: 't2', label: 'agent', status: 'working' }
    ];
    plugin.wantsSkillOffer = vi.fn(() => false);
    view.tabBarEl = createMockEl();
    view.renderTabs();
    const tabs = view.tabBarEl.querySelectorAll('.herdr-tab-item');
    expect(tabs.length).toBe(2);
    expect(tabs[0].getAttribute('draggable')).toBe('true');
    expect(tabs[1].getAttribute('draggable')).toBe('true');
  });

  it('does not apply drop target indicators when dragging over itself', () => {
    plugin.getConversations = () => [
      { tab_id: 't1', label: 'shell', status: 'idle' },
      { tab_id: 't2', label: 'agent', status: 'working' }
    ];
    plugin.wantsSkillOffer = vi.fn(() => false);
    view.tabBarEl = createMockEl();
    view.renderTabs();
    const tabEl = view.tabBarEl.querySelector('.herdr-tab-item') as HTMLElement;
    tabEl.classList.add('is-dragging');

    const dragOverEvt = new Event('dragover', { cancelable: true });
    tabEl.dispatchEvent(dragOverEvt);

    expect(tabEl.classList.contains('drop-target-left')).toBe(false);
    expect(tabEl.classList.contains('drop-target-right')).toBe(false);
  });

  it('renders icon + spinner for working and corner badges for done, blocked, and monitoring, with hover title', () => {
    plugin.getConversations = () => [
      { tab_id: 't1', pane_id: 't1', label: 'Fix auth bug', agent: 'claude', status: 'working' },
      { tab_id: 't2', pane_id: 't2', label: 'Done task', agent: 'codex', status: 'done' },
      { tab_id: 't3', pane_id: 't3', label: 'Needs input', agent: null, status: 'blocked' },
      { tab_id: 't4', pane_id: 't4', label: 'Watching server', agent: 'gemini', status: 'monitoring' },
      { tab_id: 't5', pane_id: 't5', label: 'Idle shell', agent: null, status: 'idle' }
    ];
    plugin.wantsSkillOffer = vi.fn(() => false);
    view.tabBarEl = createMockEl();
    view.renderTabs();

    const tabs = view.tabBarEl.querySelectorAll('.herdr-tab-item');
    expect(tabs[0].getAttribute('title')).toBe('Fix auth bug');
    expect(tabs[0].querySelector('.herdr-tab-icon svg')).toBeTruthy();
    expect(tabs[0].querySelector('.herdr-status-spinner')).toBeTruthy();
    expect(tabs[0].querySelector('.herdr-status-badge')).toBeNull();

    expect(tabs[1].querySelector('.herdr-status-badge.status-done')).toBeTruthy();
    expect(tabs[2].querySelector('.herdr-status-badge.status-blocked')).toBeTruthy();
    expect(tabs[3].querySelector('.herdr-status-ring.status-monitoring')).toBeTruthy();
    expect(tabs[3].querySelector('.herdr-status-badge')).toBeNull();
    expect(tabs[4].querySelector('.herdr-status-spinner')).toBeNull();
    expect(tabs[4].querySelector('.herdr-status-ring')).toBeNull();
    expect(tabs[4].querySelector('.herdr-status-badge')).toBeNull();
  });

  it('marks tabs seen when switching to them and re-renders if already active', () => {
    const conv = { tab_id: 't2', pane_id: 't2', label: 'Done task', agent: 'claude', status: 'done', turn: 3, seen: 2 };
    plugin.markTabSeen = vi.fn(() => true);
    view.renderTabs = vi.fn();
    view.panes[0].updateDetectedBackground = vi.fn();
    view.panes[0].attachToPane = vi.fn();

    view.switchToTab(conv);
    expect(plugin.markTabSeen).toHaveBeenCalledWith(conv);
    expect(view.renderTabs).toHaveBeenCalledTimes(1);

    view.currentTabId = 't2';
    view.currentPaneId = 't2';
    view.stream = { isRunning: true };
    view.streamErrored = false;
    view.renderTabs.mockClear();

    view.switchToTab(conv);
    expect(plugin.markTabSeen).toHaveBeenCalledTimes(2);
    expect(view.renderTabs).toHaveBeenCalledTimes(1);
    expect(view.panes[0].attachToPane).toHaveBeenCalledTimes(1);
  });

  it('marks active tab seen and re-renders when interacting with the terminal', () => {
    const conv = { tab_id: 't1', pane_id: 't1', label: 'claude', agent: 'claude', status: 'done', turn: 2, seen: 1 };
    plugin.getConversations = () => [conv];
    plugin.markTabSeen = vi.fn(() => true);
    view.currentTabId = 't1';
    view.renderTabs = vi.fn();

    view.markActiveTabSeen();
    expect(plugin.markTabSeen).toHaveBeenCalledWith(conv);
    expect(view.renderTabs).toHaveBeenCalledTimes(1);
  });

  it('plus button opens a menu with Terminal and installed agents when available', () => {
    Menu.last = null;
    plugin.newShellTab = vi.fn();
    plugin.startAgentConversation = vi.fn();
    plugin.getInstalledAgents = () => ['claude', 'codex'];
    plugin.wantsSkillOffer = vi.fn(() => false);
    view.tabBarEl = createMockEl();
    view.renderTabs();

    const plusBtn = view.tabBarEl.querySelector('.herdr-tab-actions .herdr-action-btn') as HTMLElement;
    plusBtn.click();

    expect(plugin.newShellTab).not.toHaveBeenCalled();
    expect(Menu.last?.items.map((i) => (i.separator ? '---' : i.title))).toEqual([
      'Terminal',
      '---',
      'claude',
      'codex'
    ]);
    Menu.last?.items[0].click?.();
    expect(plugin.newShellTab).toHaveBeenCalledTimes(1);
    Menu.last?.items[2].click?.();
    expect(plugin.startAgentConversation).toHaveBeenCalledWith('claude');
  });

  it('shows each agent with its logo in the plus menu, and a generic icon for an agent without one', () => {
    Menu.last = null;
    plugin.getInstalledAgents = () => ['claude', 'mystery'];
    plugin.wantsSkillOffer = vi.fn(() => false);
    view.tabBarEl = createMockEl();
    view.renderTabs();
    (view.tabBarEl.querySelector('.herdr-tab-actions .herdr-action-btn') as HTMLElement).click();
    expect(Menu.last?.items.slice(2).map((i) => i.icon)).toEqual(['herdr-agent-claude', 'bot']);
  });

  it('empty state renders direct 1-click actions for installed agents and Terminal', () => {
    Menu.last = null;
    plugin.newShellTab = vi.fn();
    plugin.startAgentConversation = vi.fn();
    plugin.getInstalledAgents = () => ['claude', 'codex'];
    plugin.getConversations = () => [];
    plugin.wantsSkillOffer = vi.fn(() => false);
    view.tabBarEl = createMockEl();
    view.emptyStateEl = createMockEl();
    view.terminalContainerEl = createMockEl();
    view.renderTabs();

    expect(view.emptyStateEl.querySelector('.herdr-empty-title')?.textContent).toBe('No tabs');
    const buttons = Array.from(view.emptyStateEl.querySelectorAll('.herdr-empty-action')) as HTMLElement[];
    expect(buttons.map((b) => b.querySelector('.herdr-empty-action-label')?.textContent)).toEqual([
      'Terminal',
      'claude',
      'codex'
    ]);

    buttons[0].click();
    expect(Menu.last).toBeNull();
    expect(plugin.newShellTab).toHaveBeenCalledTimes(1);

    buttons[1].click();
    expect(Menu.last).toBeNull();
    expect(plugin.startAgentConversation).toHaveBeenCalledWith('claude');

    plugin.getInstalledAgents = () => [];
    view.renderTabs();
    const fallbackButtons = Array.from(view.emptyStateEl.querySelectorAll('.herdr-empty-action')) as HTMLElement[];
    expect(fallbackButtons.map((b) => b.querySelector('.herdr-empty-action-label')?.textContent)).toEqual([
      'Terminal'
    ]);
  });

  it('switches one tab per wheel notch, and one per stretch of a touchpad swipe', () => {
    const convs = ['t1', 't2', 't3'].map((id) => ({ tab_id: id, pane_id: id, label: id, status: 'idle' }));
    plugin.getConversations = () => convs;
    view.currentTabId = 't1';
    view.switchToTab = vi.fn((c: any) => { view.currentTabId = c.tab_id; });
    const wheel = (deltaY: number, deltaMode = 0) => {
      const e = new WheelEvent('wheel', { deltaY, deltaMode, cancelable: true });
      view.wheelTabs(e);
      return e.defaultPrevented;
    };

    expect(wheel(3, WheelEvent.DOM_DELTA_LINE)).toBe(true);
    expect(view.currentTabId).toBe('t2');
    wheel(-3, WheelEvent.DOM_DELTA_LINE);
    expect(view.currentTabId).toBe('t1');
    wheel(-3, WheelEvent.DOM_DELTA_LINE); // nothing before the first tab
    expect(view.currentTabId).toBe('t1');

    wheel(10);
    expect(view.currentTabId).toBe('t1');
    wheel(15); // 25px: past the first step
    expect(view.currentTabId).toBe('t2');
    expect(view.switchToTab).toHaveBeenCalledTimes(3);
  });

  it('adds Move left and Move right items to tab context menu when applicable', () => {
    Menu.last = null;
    plugin.getConversations = () => [
      { tab_id: 't1', pane_id: 't1', label: 'first', status: 'idle' },
      { tab_id: 't2', pane_id: 't2', label: 'second', status: 'idle' }
    ];
    plugin.reorderTab = vi.fn();
    plugin.wantsSkillOffer = vi.fn(() => false);
    view.tabBarEl = createMockEl();
    view.renderTabs();

    const tabs = view.tabBarEl.querySelectorAll('.herdr-tab-item') as NodeListOf<HTMLElement>;
    tabs[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(Menu.last?.items.map((i) => i.title)).toEqual([
      'Rename tab',
      'Move right',
      'Open in new tab',
      'Open in split right',
      'Open in split down',
      'Open in new sidebar pane',
      'Close tab'
    ]);
    Menu.last?.items[1].click?.();
    expect(plugin.reorderTab).toHaveBeenCalledWith('t1', 't2', false);

    tabs[1].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    expect(Menu.last?.items.map((i) => i.title)).toEqual([
      'Rename tab',
      'Move left',
      'Open in new tab',
      'Open in split right',
      'Open in split down',
      'Open in new sidebar pane',
      'Close tab'
    ]);
    Menu.last?.items[1].click?.();
    expect(plugin.reorderTab).toHaveBeenCalledWith('t2', 't1', true);
  });
});

describe('getStatusBarOverlap', () => {
  let statusBar: HTMLElement;

  beforeEach(() => {
    view.terminalContainerEl = document.createElement('div');
    document.body.appendChild(view.terminalContainerEl);
    statusBar = document.createElement('div');
    statusBar.className = 'status-bar';
    document.body.appendChild(statusBar);
  });

  afterEach(() => {
    view.terminalContainerEl?.remove();
    statusBar?.remove();
  });

  it('returns 0 when status bar has zero dimensions', () => {
    expect(view.getStatusBarOverlap()).toBe(0);
  });

  it('calculates overlap when status bar sits at bottom-right of terminal', () => {
    vi.spyOn(statusBar, 'getBoundingClientRect').mockReturnValue({
      top: 770,
      bottom: 800,
      left: 800,
      right: 1200,
      width: 400,
      height: 30
    } as any);
    vi.spyOn(view.terminalContainerEl, 'getBoundingClientRect').mockReturnValue({
      top: 40,
      bottom: 800,
      left: 800,
      right: 1200,
      width: 400,
      height: 760
    } as any);

    expect(view.getStatusBarOverlap()).toBe(30);
  });

  it('returns 0 when terminal is horizontally non-overlapping (e.g. left side)', () => {
    vi.spyOn(statusBar, 'getBoundingClientRect').mockReturnValue({
      top: 770,
      bottom: 800,
      left: 800,
      right: 1200,
      width: 400,
      height: 30
    } as any);
    vi.spyOn(view.terminalContainerEl, 'getBoundingClientRect').mockReturnValue({
      top: 40,
      bottom: 800,
      left: 0,
      right: 300,
      width: 300,
      height: 760
    } as any);

    expect(view.getStatusBarOverlap()).toBe(0);
  });
});

describe('handleResize with status bar and padding', () => {
  it('applies paddingBottom and calculates cols and rows accounting for padding', () => {
    const container = document.createElement('div');
    container.style.paddingLeft = '8px';
    container.style.paddingRight = '8px';
    document.body.appendChild(container);

    Object.defineProperty(container, 'clientWidth', { value: 416, configurable: true });
    Object.defineProperty(container, 'clientHeight', { value: 800, configurable: true });

    view.terminalContainerEl = container;
    view.panes[0].getStatusBarOverlap = vi.fn(() => 30);

    const resizeMock = vi.fn();
    const clearMock = vi.fn();
    view.terminal = {
      cols: 0,
      rows: 0,
      resize: resizeMock,
      _core: {
        _renderService: {
          dimensions: {
            css: { cell: { width: 8, height: 16 } }
          },
          clear: clearMock
        }
      }
    };

    view.handleResize();

    // overlap (30) + 2 buffer = 32px paddingBottom
    expect(container.style.paddingBottom).toBe('32px');
    // available width: 416 - (8 + 8) = 400 => 400 / 8 = 50 cols
    // available height: 800 - 32 = 768 => 768 / 16 = 48 rows
    expect(resizeMock).toHaveBeenCalledWith(50, 48);
    // Symmetrical padding: 416 - (50 * 8) = 16px slack => 8px left, 8px right
    expect(container.style.paddingLeft).toBe('8px');
    expect(container.style.paddingRight).toBe('8px');

    container.remove();
  });

  it('balances extra horizontal slack equally between left and right', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);

    // 422 total width: 422 - 16 = 406 available => 50 cols (400px), 22px remaining slack => 11px left, 11px right
    Object.defineProperty(container, 'clientWidth', { value: 422, configurable: true });
    Object.defineProperty(container, 'clientHeight', { value: 800, configurable: true });

    view.terminalContainerEl = container;
    view.getStatusBarOverlap = vi.fn(() => 0);

    const resizeMock = vi.fn();
    view.terminal = {
      cols: 0,
      rows: 0,
      resize: resizeMock,
      _core: {
        _renderService: {
          dimensions: {
            css: { cell: { width: 8, height: 16 } }
          },
          clear: vi.fn()
        }
      }
    };

    view.handleResize();

    expect(resizeMock).toHaveBeenCalledWith(50, 50);
    expect(container.style.paddingLeft).toBe('11px');
    expect(container.style.paddingRight).toBe('11px');

    container.remove();
  });

  it('clears paddingBottom when status bar does not overlap', () => {
    const container = document.createElement('div');
    container.style.paddingBottom = '32px';
    document.body.appendChild(container);

    Object.defineProperty(container, 'clientWidth', { value: 400, configurable: true });
    Object.defineProperty(container, 'clientHeight', { value: 800, configurable: true });

    view.terminalContainerEl = container;
    view.terminal = { cols: 80, rows: 24, resize: vi.fn() };
    view.getStatusBarOverlap = vi.fn(() => 0);

    view.handleResize();

    expect(container.style.paddingBottom).toBe('');
    container.remove();
  });
});

describe('split panes', () => {
  const origResizeObserver = globalThis.ResizeObserver;
  const origMatchMedia = window.matchMedia;

  beforeEach(() => {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    window.matchMedia = vi.fn(() => ({
      matches: false,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn()
    })) as unknown as typeof window.matchMedia;
    plugin.getConversations = () => [
      { tab_id: 't1', pane_id: 'p1', label: 'first', status: 'idle', agent: 'claude' },
      { tab_id: 't2', pane_id: 'p2', label: 'second', status: 'idle', agent: 'codex' }
    ];
    plugin.wantsSkillOffer = vi.fn(() => false);
    plugin.closeConversationTab = vi.fn();
    plugin.splitTerminalView = vi.fn();
    plugin.setActiveView = vi.fn();
    plugin.createTerminalStream = vi.fn(() => ({
      isRunning: true,
      start: vi.fn(),
      resize: vi.fn(),
      sendInput: vi.fn(),
      close: vi.fn()
    }));
    view.contentEl = createMockEl();
    view.panes[0].paneEl = createMockEl();
    view.panes[0].tabBarEl = createMockEl();
    view.panes[0].terminalContainerEl = createMockEl();
    view.currentTabId = 't1';
    view.currentPaneId = 'p1';
  });

  afterEach(() => {
    globalThis.ResizeObserver = origResizeObserver;
    window.matchMedia = origMatchMedia;
  });

  it('splits horizontally and vertically, creating a divider and auto-selecting a different tab', () => {
    expect(view.isSplit()).toBe(false);

    view.split('horizontal');
    expect(view.isSplit()).toBe(true);
    expect(view.contentEl.classList.contains('is-split')).toBe(true);
    expect(view.contentEl.classList.contains('is-split-horizontal')).toBe(true);
    expect(view.contentEl.querySelector('.herdr-split-divider')).not.toBeNull();
    expect(view.getActiveTabId()).toBe('t2');

    // Switching split direction reuses the existing second pane.
    view.split('vertical');
    expect(view.panes).toHaveLength(2);
    expect(view.contentEl.classList.contains('is-split-vertical')).toBe(true);
    expect(view.contentEl.classList.contains('is-split-horizontal')).toBe(false);
  });

  it('closes a split pane without closing any herdr conversation tab', () => {
    view.split('horizontal');
    expect(view.panes).toHaveLength(2);

    const secondPane = view.panes[1];
    view.closePane(secondPane);

    expect(view.isSplit()).toBe(false);
    expect(view.panes).toHaveLength(1);
    expect(view.contentEl.classList.contains('is-split')).toBe(false);
    expect(view.contentEl.querySelector('.herdr-split-divider')).toBeNull();
    expect(view.getActiveTabId()).toBe('t1');
    expect(plugin.closeConversationTab).not.toHaveBeenCalled();
  });

  it('routes getActiveTabId and sendReference to the focused pane', () => {
    view.split('horizontal');
    const p1Send = vi.fn();
    const p2Send = vi.fn();
    view.panes[0].stream = { isRunning: true, sendInput: p1Send, close: vi.fn(), resize: vi.fn() };
    view.panes[1].stream = { isRunning: true, sendInput: p2Send, close: vi.fn(), resize: vi.fn() };

    // Second pane is focused right after split().
    expect(view.getActiveTabId()).toBe('t2');
    view.sendReference('note.md');
    expect(p2Send).toHaveBeenCalledTimes(1);
    expect(p1Send).not.toHaveBeenCalled();

    // Focus first pane.
    view.setActivePane(view.panes[0]);
    expect(view.getActiveTabId()).toBe('t1');
    view.sendReference('note.md');
    expect(p1Send).toHaveBeenCalledTimes(1);
  });

  it('does not render a split button in tab actions, only + and close-split when split', () => {
    view.renderTabs();
    expect(view.tabBarEl.querySelector('.herdr-split-btn')).toBeNull();
    expect(view.tabBarEl.querySelector('.herdr-close-split-btn')).toBeNull();
    expect(view.tabBarEl.querySelectorAll('.herdr-tab-actions .herdr-action-btn')).toHaveLength(1);

    view.split('horizontal');
    expect(view.tabBarEl.querySelector('.herdr-split-btn')).toBeNull();
    expect(view.tabBarEl.querySelector('.herdr-close-split-btn')).not.toBeNull();
    expect(view.tabBarEl.querySelectorAll('.herdr-tab-actions .herdr-action-btn')).toHaveLength(2);
  });

  it('splits on dragging a tab onto the edge drop zone without sending text to the stream', () => {
    const mockSend = vi.fn();
    view.panes[0].dispose();
    view.panes[0].mount(view.contentEl, { tab_id: 't1', pane_id: 'p1', label: 'first', status: 'idle', agent: 'claude' });
    view.panes[0].stream = { isRunning: true, sendInput: mockSend, close: vi.fn(), resize: vi.fn() };
    const termEl = view.panes[0].terminalContainerEl;
    termEl.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });

    const dataTransfer = {
      types: ['application/x-herdr-tab'],
      dropEffect: '',
      getData: (type: string) => (type === 'application/x-herdr-tab' ? 't2' : '')
    };

    const dragOver = (clientX: number, clientY: number) => {
      const ev = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(ev, 'clientX', { value: clientX });
      Object.defineProperty(ev, 'clientY', { value: clientY });
      Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer });
      termEl.dispatchEvent(ev);
    };

    const dropAt = (clientX: number, clientY: number) => {
      const ev = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
      Object.defineProperty(ev, 'clientX', { value: clientX });
      Object.defineProperty(ev, 'clientY', { value: clientY });
      Object.defineProperty(ev, 'dataTransfer', { value: dataTransfer });
      termEl.dispatchEvent(ev);
    };

    // Drag onto right edge -> overlay shows zone-right and drop splits horizontally after
    dragOver(380, 200);
    const overlay = termEl.querySelector('.herdr-split-drop-overlay') as HTMLElement;
    expect(overlay.classList.contains('zone-right')).toBe(true);

    dropAt(380, 200);
    expect(overlay.classList.contains('zone-right')).toBe(false);
    expect(view.isSplit()).toBe(true);
    expect(view.contentEl.classList.contains('is-split-horizontal')).toBe(true);
    expect(view.panes[0].currentTabId).toBe('t1');
    expect(view.panes[1].currentTabId).toBe('t2');
    // Tabs are partitioned, never duplicated across tab bars.
    expect(view.panes[0].tabBarEl.querySelectorAll('.herdr-tab-item')).toHaveLength(1);
    expect(view.panes[0].tabBarEl.querySelector('.herdr-tab-label')?.textContent).toBe('first');
    expect(view.panes[1].tabBarEl.querySelectorAll('.herdr-tab-item')).toHaveLength(1);
    expect(view.panes[1].tabBarEl.querySelector('.herdr-tab-label')?.textContent).toBe('second');
    expect(mockSend).not.toHaveBeenCalled();

    // Close and drag onto left edge -> dragged tab lands in panes[0]
    view.closePane(view.panes[1]);
    expect(view.panes[0].tabBarEl.querySelectorAll('.herdr-tab-item')).toHaveLength(2);
    dragOver(20, 200);
    expect(overlay.classList.contains('zone-left')).toBe(true);
    dropAt(20, 200);
    expect(overlay.classList.contains('zone-left')).toBe(false);
    expect(view.contentEl.classList.contains('is-split-horizontal')).toBe(true);
    expect(view.panes[0].currentTabId).toBe('t2');
    expect(view.panes[1].currentTabId).toBe('t1');

    // Close and drag onto bottom edge -> vertical split after
    view.closePane(view.panes[0]);
    const termEl2 = view.panes[0].terminalContainerEl;
    termEl2.getBoundingClientRect = () => ({ left: 0, top: 0, width: 400, height: 400, right: 400, bottom: 400, x: 0, y: 0, toJSON: () => ({}) });
    const overBottom = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(overBottom, 'clientX', { value: 200 });
    Object.defineProperty(overBottom, 'clientY', { value: 380 });
    Object.defineProperty(overBottom, 'dataTransfer', { value: dataTransfer });
    termEl2.dispatchEvent(overBottom);
    const dropBottom = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropBottom, 'clientX', { value: 200 });
    Object.defineProperty(dropBottom, 'clientY', { value: 380 });
    Object.defineProperty(dropBottom, 'dataTransfer', { value: dataTransfer });
    termEl2.dispatchEvent(dropBottom);
    expect(view.contentEl.classList.contains('is-split-vertical')).toBe(true);
    expect(view.panes[1].currentTabId).toBe('t2');

    // Dropping the last tab from pane 1 onto center of pane 0 collapses the empty split
    const overCenter = new Event('dragover', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(overCenter, 'clientX', { value: 200 });
    Object.defineProperty(overCenter, 'clientY', { value: 200 });
    Object.defineProperty(overCenter, 'dataTransfer', { value: dataTransfer });
    termEl2.dispatchEvent(overCenter);
    expect((termEl2.querySelector('.herdr-split-drop-overlay') as HTMLElement).classList.contains('zone-center')).toBe(true);
    const dropCenter = new Event('drop', { bubbles: true, cancelable: true }) as DragEvent;
    Object.defineProperty(dropCenter, 'clientX', { value: 200 });
    Object.defineProperty(dropCenter, 'clientY', { value: 200 });
    Object.defineProperty(dropCenter, 'dataTransfer', { value: dataTransfer });
    termEl2.dispatchEvent(dropCenter);
    expect(view.isSplit()).toBe(false);
    expect(view.panes[0].currentTabId).toBe('t2');
    expect(view.panes[0].tabBarEl.querySelectorAll('.herdr-tab-item')).toHaveLength(2);
  });

  it('supports pinned single-agent mode for normal Obsidian tabs', async () => {
    const poppedLeaf = { updateHeader: vi.fn() };
    const poppedView = new HerdrTerminalView(poppedLeaf as any, plugin);
    (poppedView as any).panes[0].tabBarEl = createMockEl();
    (poppedView as any).panes[0].terminalContainerEl = createMockEl();
    plugin.renderAllViews = vi.fn();

    await poppedView.setState({ pinnedTabId: 't2' }, {} as any);
    expect(poppedView.isPinned()).toBe(true);
    expect(poppedView.getPinnedTabId()).toBe('t2');
    expect(poppedView.getDisplayText()).toBe('second');
    expect(poppedView.getState()).toEqual({ pinnedTabId: 't2' });
    expect(poppedLeaf.updateHeader).toHaveBeenCalled();
    expect(plugin.renderAllViews).toHaveBeenCalled();

    // Inner tab bar is hidden in pinned mode.
    (poppedView as any).panes[0].tabBarEl.toggle = vi.fn();
    poppedView.renderTabs();
    expect((poppedView as any).panes[0].tabBarEl.toggle).toHaveBeenCalledWith(false);

    // Sidebar view excludes popped-out tab.
    plugin.getPoppedOutTabIds = () => new Set(['t2']);
    expect(view.getConversationsForPane(view.panes[0]).map((c: any) => c.tab_id)).toEqual(['t1']);

    // Closing the pinned tab clears pinnedTabId and refreshes sidebar views.
    plugin.renderAllViews.mockClear();
    await poppedView.onClose();
    expect(poppedView.getPinnedTabId()).toBeNull();
    expect(plugin.renderAllViews).toHaveBeenCalledTimes(1);
  });

  it('adds Return to Herdr sidebar to the pane menu only when pinned', async () => {
    const unpinnedMenu = new Menu();
    view.onPaneMenu(unpinnedMenu, 'tab-header');
    expect(unpinnedMenu.items.map((i) => i.title)).not.toContain('Return to Herdr sidebar');

    const poppedView = new HerdrTerminalView({ updateHeader: vi.fn() } as any, plugin);
    (poppedView as any).panes[0].tabBarEl = createMockEl();
    (poppedView as any).panes[0].terminalContainerEl = createMockEl();
    plugin.returnTabToSidebar = vi.fn();
    await poppedView.setState({ pinnedTabId: 't2' }, {} as any);

    const pinnedMenu = new Menu();
    poppedView.onPaneMenu(pinnedMenu, 'tab-header');
    const item = pinnedMenu.items.find((i) => i.title === 'Return to Herdr sidebar');
    expect(item).toBeDefined();
    item?.click?.();
    expect(plugin.returnTabToSidebar).toHaveBeenCalledWith(poppedView);
  });

  it('moves tabs between panes without duplication and auto-closes empty splits on tab close', () => {
    const convs = [
      { tab_id: 't1', pane_id: 'p1', label: 'first', status: 'idle', agent: 'claude' },
      { tab_id: 't2', pane_id: 'p2', label: 'second', status: 'idle', agent: 'codex' },
      { tab_id: 't3', pane_id: 'p3', label: 'third', status: 'idle', agent: 'agy' }
    ];
    plugin.getConversations = () => convs;

    view.split('vertical', 't3');
    expect(view.panes[0].tabBarEl.querySelectorAll('.herdr-tab-item')).toHaveLength(2);
    expect(view.panes[1].tabBarEl.querySelectorAll('.herdr-tab-item')).toHaveLength(1);

    // Move t2 from pane 0 to pane 1 -> pane 0 has [t1], pane 1 has [t2, t3]
    view.moveTabToPane('t2', view.panes[1]);
    expect(view.isSplit()).toBe(true);
    expect([...view.panes[0].ownedTabIds]).toEqual(['t1']);
    expect([...view.panes[1].ownedTabIds].sort()).toEqual(['t2', 't3']);
    expect(view.panes[0].tabBarEl.querySelectorAll('.herdr-tab-item')).toHaveLength(1);
    expect(view.panes[1].tabBarEl.querySelectorAll('.herdr-tab-item')).toHaveLength(2);

    // Closing t1 (the last tab in pane 0) auto-collapses the split
    convs.shift();
    view.renderTabs();
    expect(view.isSplit()).toBe(false);
    expect(view.panes[0].tabBarEl.querySelectorAll('.herdr-tab-item')).toHaveLength(2);
  });

  it('assigns newly created tabs to the pane where + was clicked', () => {
    const convs = [
      { tab_id: 't1', pane_id: 'p1', label: 'first', status: 'idle', agent: 'claude' },
      { tab_id: 't2', pane_id: 'p2', label: 'second', status: 'idle', agent: 'codex' }
    ];
    plugin.getConversations = () => convs;
    plugin.getInstalledAgents = () => [];
    plugin.newShellTab = vi.fn(() => {
      convs.push({ tab_id: 't3', pane_id: 'p3', label: 'shell', status: 'idle', agent: '' });
      view.renderTabs();
    });

    view.split('horizontal', 't2');
    view.setActivePane(view.panes[0]);
    const plusBtn0 = view.panes[0].tabBarEl.querySelector('.herdr-tab-actions .herdr-action-btn') as HTMLElement;
    plusBtn0.click();

    expect([...view.panes[0].ownedTabIds].sort()).toEqual(['t1', 't3']);
    expect([...view.panes[1].ownedTabIds]).toEqual(['t2']);
  });
});
