// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { notices, FileSystemAdapter } from 'obsidian';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readlinkSync, existsSync, symlinkSync, readdirSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import HerdrPlugin from '../src/main';
import { HerdrClient } from '../src/herdrClient';
import { TerminalStream } from '../src/terminalStream';

const conv = (n: number, status = 'idle') => ({
  tab_id: `t${n}`, pane_id: `t${n}`, agent: null, status, label: `tab${n}`, running: true
}) as any;

let plugin: any; // private members are exercised directly
let client: any;
let leaves: any[];

beforeEach(async () => {
  notices.length = 0;
  leaves = [];
  const app = {
    vault: { adapter: {}, getName: () => 'vault', getFiles: () => [], getFileByPath: () => null },
    workspace: {
      onLayoutReady: (cb: () => void) => cb(),
      getLeavesOfType: () => leaves,
      getRightLeaf: () => ({ setViewState: vi.fn() }),
      revealLeaf: vi.fn()
    }
  };
  plugin = new HerdrPlugin(app as any, {} as any);
  await plugin.loadSettings();
  client = {
    tabs: vi.fn(),
    createTab: vi.fn(),
    typeLine: vi.fn(),
    closeTab: vi.fn(),
    close: vi.fn()
  };
  plugin.client = client;
  plugin.saveSettings = vi.fn();
});

describe('settings', () => {
  it('loads defaults merged with saved data', async () => {
    plugin.loadData = async () => ({ fontSize: 18 });
    await plugin.loadSettings();
    expect(plugin.settings).toEqual({ fontSize: 18, themeMode: 'auto', sendToAgentMenu: true, completionSound: true, tabSwitchKeybind: 'alt-arrows', tabOrder: [], agentSkillOffered: false });
  });

  it('controls the "Send to agent" context menu item via sendToAgentMenu setting', () => {
    const menu = { addItem: vi.fn().mockReturnThis() } as any;
    plugin.settings.sendToAgentMenu = true;
    plugin.addSendItem(menu, { path: 'note.md' });
    expect(menu.addItem).toHaveBeenCalledTimes(1);

    menu.addItem.mockClear();
    plugin.settings.sendToAgentMenu = false;
    plugin.addSendItem(menu, { path: 'note.md' });
    expect(menu.addItem).not.toHaveBeenCalled();
  });

  it("streams terminals through the plugin's herdr-core client", () => {
    expect(plugin.createTerminalStream('t1', {})).toBeInstanceOf(TerminalStream);
  });
});

describe('tab ordering', () => {
  beforeEach(() => {
    plugin.convByTab = new Map([1, 2, 3].map((n) => [`t${n}`, conv(n)]));
  });
  const ids = () => plugin.getConversations().map((c: any) => c.tab_id);

  it('applies the saved tab order, unknown tabs last', () => {
    plugin.settings.tabOrder = ['t3', 't1'];
    expect(ids()).toEqual(['t3', 't1', 't2']);
  });

  it('reorders before or after a target and persists the order', async () => {
    await plugin.reorderTab('t3', 't1', true);
    expect(ids()).toEqual(['t3', 't1', 't2']);
    await plugin.reorderTab('t3', 't2', false);
    expect(ids()).toEqual(['t1', 't2', 't3']);
    expect(plugin.saveSettings).toHaveBeenCalledTimes(2);
  });

  it('no-ops when reordering a tab onto itself', async () => {
    await plugin.reorderTab('t1', 't1', true);
    expect(ids()).toEqual(['t1', 't2', 't3']);
    expect(plugin.saveSettings).not.toHaveBeenCalled();
  });

  it('next/prev cycle through tabs', async () => {
    plugin.activateConversation = vi.fn();
    plugin.currentActiveTabId = 't3';
    plugin.switchNext();
    expect(plugin.activateConversation).toHaveBeenLastCalledWith(conv(1));
    plugin.currentActiveTabId = 't1';
    plugin.switchPrev();
    expect(plugin.activateConversation).toHaveBeenLastCalledWith(conv(3));
  });
});

const tabs = (...labels: string[]) => labels.map((l, i) => ({ ...conv(i + 1), label: l }));

describe('refreshState', () => {
  it("lists the vault's tabs from herdr-core", async () => {
    plugin.app.vault.adapter = new FileSystemAdapter('/home/u/vault');
    client.tabs.mockResolvedValue(tabs('a', 'b'));
    await plugin.refreshState();
    expect(client.tabs).toHaveBeenCalledWith('/home/u/vault');
    expect(plugin.getConversations().map((c: any) => c.label)).toEqual(['a', 'b']);
  });

  it('keeps the old conversations when herdr-core is unreachable', async () => {
    plugin.convByTab = new Map([['t1', conv(1)]]);
    client.tabs.mockRejectedValue(new Error('down'));
    await plugin.refreshState();
    expect(plugin.getConversations()).toHaveLength(1);
  });

  it('only re-renders the tab bar when the conversations changed', () => {
    const view = { renderTabs: vi.fn() };
    plugin.getTerminalViews = () => [view];
    plugin.applyTabs(tabs('a'));
    plugin.applyTabs(tabs('a'));
    expect(view.renderTabs).toHaveBeenCalledTimes(1);
    plugin.applyTabs(tabs('a', 'b'));
    expect(view.renderTabs).toHaveBeenCalledTimes(2);
  });
});

describe('live updates', () => {
  it("refreshes on every change to the vault's terminals; disconnect stops them and closes the client", () => {
    plugin.app.vault.adapter = new FileSystemAdapter('/home/u/vault');
    const unsub = vi.fn();
    let onChange!: () => void;
    const close = vi.fn();
    const subscribe = vi.spyOn(HerdrClient.prototype, 'subscribe').mockImplementation((_vault, cb) => ((onChange = cb), unsub));
    vi.spyOn(HerdrClient.prototype, 'close').mockImplementation(close);
    plugin.refreshState = vi.fn();
    plugin.connect();
    expect(subscribe).toHaveBeenCalledWith('/home/u/vault', expect.any(Function));
    onChange();
    expect(plugin.refreshState).toHaveBeenCalledOnce();
    plugin.disconnect();
    expect(unsub).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });
});

describe('new tabs', () => {
  beforeEach(() => {
    plugin.app.vault.adapter = new FileSystemAdapter('/home/u/vault');
    client.createTab.mockResolvedValue('t9');
    plugin.revealTab = vi.fn();
  });

  it('opens a shell in the vault folder with the terminal colors, shows it, then types the agent command', async () => {
    plugin.settings.themeMode = 'light';
    await plugin.startAgentConversation('claude');
    await plugin.startAgentConversation('cursor');
    expect(client.createTab).toHaveBeenCalledWith('/home/u/vault', 'claude', '/home/u/vault', { bg: '#ffffff', fg: '#1f2328' });
    expect(plugin.revealTab).toHaveBeenCalledWith('t9');
    expect(client.typeLine.mock.calls).toEqual([['t9', 'claude'], ['t9', 'cursor-agent']]);
  });

  it('opens a shell tab', async () => {
    await plugin.newShellTab();
    expect(client.createTab).toHaveBeenCalledWith('/home/u/vault', 'shell', '/home/u/vault', expect.any(Object));
    expect(client.typeLine).not.toHaveBeenCalled();
  });

  it('reports failures', async () => {
    client.createTab.mockRejectedValue(new Error('herdr-core is not installed'));
    await plugin.startAgentConversation('claude');
    expect(notices).toEqual(['Error starting agent: herdr-core is not installed']);
  });
});

describe('closeConversationTab', () => {
  beforeEach(() => {
    plugin.refreshState = vi.fn();
  });

  it("ends the tab's terminal", async () => {
    await plugin.closeConversationTab(conv(1));
    expect(client.closeTab).toHaveBeenCalledWith('t1');
    expect(plugin.refreshState).toHaveBeenCalled();
  });

  it('reports failures', async () => {
    client.closeTab.mockRejectedValue(new Error('down'));
    await plugin.closeConversationTab(conv(1));
    expect(notices).toEqual(['Failed to close tab: down']);
  });
});

describe('refresh coalescing', () => {
  it('runs one tab listing at a time, and calls made meanwhile share one follow-up', async () => {
    let release!: () => void;
    client.tabs.mockImplementation(() => new Promise((r) => (release = () => r([]))));
    const first = plugin.refreshState();
    await Promise.resolve();
    await Promise.resolve();
    const second = plugin.refreshState();
    const third = plugin.refreshState();
    expect(second).toBe(third);
    expect(client.tabs).toHaveBeenCalledTimes(1);
    release();
    await first;
    await vi.waitFor(() => expect(client.tabs).toHaveBeenCalledTimes(2));
    release();
    await second;
    expect(client.tabs).toHaveBeenCalledTimes(2);
  });
});

describe('agent skill', () => {
  it('offers the skill once, and a no writes nothing', async () => {
    plugin.installAgentSkill = vi.fn();
    expect(plugin.wantsSkillOffer()).toBe(true);
    await plugin.answerSkillOffer(false);
    expect(plugin.wantsSkillOffer()).toBe(false);
    expect(plugin.installAgentSkill).not.toHaveBeenCalled();
  });

  const fsVault = () => {
    const vault = mkdtempSync(join(tmpdir(), 'vault-'));
    plugin.app.vault.adapter = Object.assign(new FileSystemAdapter(vault), {
      mkdir: async (p: string) => void mkdirSync(join(vault, p), { recursive: true }),
      write: async (p: string, data: string) => writeFileSync(join(vault, p), data),
      read: async (p: string) => readFileSync(join(vault, p), 'utf8'),
      exists: async (p: string) => existsSync(join(vault, p))
    });
    return vault;
  };

  it('installs the skill in .agents, linked from .claude, replacing the old herdr-open copy', async () => {
    const vault = fsVault();
    mkdirSync(join(vault, '.claude/skills/herdr-obsidian'), { recursive: true });
    mkdirSync(join(vault, '.agents/skills/herdr-open'), { recursive: true });
    symlinkSync('../../.agents/skills/herdr-open', join(vault, '.claude/skills/herdr-open'));
    await plugin.installAgentSkill();
    expect(readlinkSync(join(vault, '.claude/skills/herdr-obsidian'))).toBe('../../.agents/skills/herdr-obsidian');
    const skill = readFileSync(join(vault, '.claude/skills/herdr-obsidian/SKILL.md'), 'utf8');
    expect(skill).toContain('name: herdr-obsidian');
    expect(skill).toContain('Start-Process');
    expect(existsSync(join(vault, '.agents/skills/herdr-open'))).toBe(false);
    expect(readdirSync(join(vault, '.claude/skills'))).toEqual(['herdr-obsidian']);
  });

  it('on load, rewrites a stale or old-named skill and leaves vaults without one alone', async () => {
    const install = vi.spyOn(plugin, 'installAgentSkill');
    const vault = fsVault();
    await plugin.refreshAgentSkill();
    expect(install).not.toHaveBeenCalled();

    mkdirSync(join(vault, '.agents/skills/herdr-open'), { recursive: true });
    writeFileSync(join(vault, '.agents/skills/herdr-open/SKILL.md'), 'old');
    await plugin.refreshAgentSkill();
    expect(install).toHaveBeenCalledTimes(1);

    await plugin.refreshAgentSkill();
    expect(install).toHaveBeenCalledTimes(1);

    writeFileSync(join(vault, '.agents/skills/herdr-obsidian/SKILL.md'), 'edited');
    await plugin.refreshAgentSkill();
    expect(install).toHaveBeenCalledTimes(2);
    expect(readFileSync(join(vault, '.agents/skills/herdr-obsidian/SKILL.md'), 'utf8')).toContain('name: herdr-obsidian');
  });
});

describe('completion sound', () => {
  it('plays when an agent finishes or becomes blocked, but not on initial load or non-completion transitions', () => {
    const play = vi.spyOn(plugin, 'playCompletionSound').mockImplementation(() => {});

    // Initial load: should not play even if already done or blocked
    plugin.applyTabs([conv(1, 'done'), conv(2, 'blocked')]);
    expect(play).not.toHaveBeenCalled();

    // done -> idle, unchanged, idle -> working: should not play
    plugin.applyTabs([conv(1, 'idle'), conv(2, 'blocked')]);
    plugin.applyTabs([conv(1, 'working'), conv(2, 'idle')]);
    expect(play).not.toHaveBeenCalled();

    // working -> done
    plugin.applyTabs([conv(1, 'done'), conv(2, 'idle')]);
    expect(play).toHaveBeenCalledTimes(1);

    // working -> idle
    plugin.applyTabs([conv(1, 'working'), conv(2, 'idle')]);
    plugin.applyTabs([conv(1, 'idle'), conv(2, 'idle')]);
    expect(play).toHaveBeenCalledTimes(2);

    // working -> blocked
    plugin.applyTabs([conv(1, 'working'), conv(2, 'idle')]);
    plugin.applyTabs([conv(1, 'blocked'), conv(2, 'idle')]);
    expect(play).toHaveBeenCalledTimes(3);

    // idle -> done
    plugin.applyTabs([conv(1, 'idle'), conv(2, 'done')]);
    expect(play).toHaveBeenCalledTimes(4);

    // Two tabs finishing in the same update only play once
    plugin.applyTabs([conv(1, 'working'), conv(2, 'working')]);
    plugin.applyTabs([conv(1, 'done'), conv(2, 'blocked')]);
    expect(play).toHaveBeenCalledTimes(5);
  });

  it('respects the completionSound setting', () => {
    const orig = (globalThis as { AudioContext?: unknown }).AudioContext;
    const osc = { type: '', frequency: { setValueAtTime: vi.fn() }, connect: vi.fn(), start: vi.fn(), stop: vi.fn() };
    const gain = { gain: { setValueAtTime: vi.fn(), linearRampToValueAtTime: vi.fn(), exponentialRampToValueAtTime: vi.fn() }, connect: vi.fn() };
    const ctx = {
      state: 'suspended',
      currentTime: 0,
      destination: {},
      resume: vi.fn(async () => {}),
      close: vi.fn(async () => {}),
      createOscillator: vi.fn(() => osc),
      createGain: vi.fn(() => gain)
    };
    const AudioContextMock = vi.fn(() => ctx);
    (globalThis as { AudioContext?: unknown }).AudioContext = AudioContextMock;
    try {
      plugin.settings.completionSound = false;
      plugin.playCompletionSound();
      expect(AudioContextMock).not.toHaveBeenCalled();

      plugin.settings.completionSound = true;
      plugin.playCompletionSound();
      expect(AudioContextMock).toHaveBeenCalledTimes(1);
      expect(ctx.resume).toHaveBeenCalledTimes(1);
      expect(ctx.createOscillator).toHaveBeenCalledTimes(2);
    } finally {
      (globalThis as { AudioContext?: unknown }).AudioContext = orig;
    }
  });
});

describe('multi-leaf terminal views', () => {
  it('fans out applyTabs and reorderTab to all open HerdrTerminalView instances', async () => {
    const { HerdrTerminalView } = await import('../src/terminalView');
    const v1 = new HerdrTerminalView({} as any, plugin);
    const v2 = new HerdrTerminalView({} as any, plugin);
    const r1 = vi.spyOn(v1, 'renderTabs');
    const r2 = vi.spyOn(v2, 'renderTabs');
    leaves.push({ view: v1 }, { view: v2 });

    plugin.applyTabs([conv(1), conv(2)]);
    expect(r1).toHaveBeenCalledTimes(1);
    expect(r2).toHaveBeenCalledTimes(1);

    await plugin.reorderTab('t2', 't1', true);
    expect(r1).toHaveBeenCalledTimes(2);
    expect(r2).toHaveBeenCalledTimes(2);
  });

  it('tracks the last focused view and falls back to the first open leaf', async () => {
    const { HerdrTerminalView } = await import('../src/terminalView');
    const v1 = new HerdrTerminalView({} as any, plugin);
    const v2 = new HerdrTerminalView({} as any, plugin);
    (v2 as any).currentTabId = 't2';
    leaves.push({ view: v1 }, { view: v2 });

    expect(plugin.getTerminalView()).toBe(v1);
    plugin.setActiveView(v2);
    expect(plugin.getTerminalView()).toBe(v2);
    expect(plugin.currentActiveTabId).toBe('t2');

    // If the focused leaf is closed, falls back to the remaining leaf.
    leaves.pop();
    expect(plugin.getTerminalView()).toBe(v1);
  });

  it('opens a new right sidebar leaf via splitTerminalView and switches to a different tab', async () => {
    const { HerdrTerminalView } = await import('../src/terminalView');
    const v1 = new HerdrTerminalView({} as any, plugin);
    const v2 = new HerdrTerminalView({} as any, plugin);
    (v1 as any).currentTabId = 't1';
    const switchSpy = vi.spyOn(v2, 'switchToTab').mockImplementation(() => {});
    const newLeaf = { setViewState: vi.fn(async () => {}), view: v2 };
    plugin.app.workspace.getRightLeaf = vi.fn(() => newLeaf);
    plugin.app.workspace.revealLeaf = vi.fn(async () => {});
    leaves.push({ view: v1 });
    plugin.convByTab = new Map([['t1', conv(1)], ['t2', conv(2)]]);

    await plugin.splitTerminalView();
    expect(plugin.app.workspace.getRightLeaf).toHaveBeenCalledWith(true);
    expect(newLeaf.setViewState).toHaveBeenCalledWith({ type: 'herdr-obsidian-terminal-view', active: true });
    expect(plugin.app.workspace.revealLeaf).toHaveBeenCalledWith(newLeaf);
    expect(switchSpy).toHaveBeenCalledWith(conv(2));

    switchSpy.mockClear();
    await plugin.splitTerminalView('t1');
    expect(switchSpy).toHaveBeenCalledWith(conv(1));
  });

  it('opens an agent tab as a normal pinned Obsidian tab leaf via openTabInObsidianLeaf', async () => {
    const newLeaf = { setViewState: vi.fn(async () => {}) };
    const targetLeaf = { id: 'editor' } as any;
    plugin.app.workspace.setActiveLeaf = vi.fn();
    plugin.app.workspace.getLeaf = vi.fn(() => newLeaf);
    plugin.app.workspace.revealLeaf = vi.fn(async () => {});

    await plugin.openTabInObsidianLeaf('t2', targetLeaf);
    expect(plugin.app.workspace.setActiveLeaf).toHaveBeenCalledWith(targetLeaf, { focus: true });
    expect(plugin.app.workspace.getLeaf).toHaveBeenCalledWith('tab');
    expect(newLeaf.setViewState).toHaveBeenCalledWith({
      type: 'herdr-obsidian-terminal-view',
      active: true,
      state: { pinnedTabId: 't2' }
    });
    expect(plugin.app.workspace.revealLeaf).toHaveBeenCalledWith(newLeaf);
  });

  it('returns a popped-out pinned tab back to the sidebar via returnTabToSidebar', async () => {
    const { HerdrTerminalView } = await import('../src/terminalView');
    const sidebarLeaf = { id: 'sidebar' } as any;
    const sidebarView = new HerdrTerminalView(sidebarLeaf, plugin);
    const pinnedLeaf = { id: 'pinned', detach: vi.fn() } as any;
    const pinnedView = new HerdrTerminalView(pinnedLeaf, plugin);
    await pinnedView.setState({ pinnedTabId: 't2' }, {} as any);

    const switchSpy = vi.spyOn(sidebarView, 'switchToTab').mockImplementation(() => {});
    const renderSpy = vi.spyOn(sidebarView, 'renderTabs').mockImplementation(() => {});
    plugin.app.workspace.revealLeaf = vi.fn(async () => {});
    plugin.convByTab = new Map([['t1', conv(1)], ['t2', conv(2)]]);
    leaves.push({ view: sidebarView }, { view: pinnedView });

    await plugin.returnTabToSidebar(pinnedView);
    expect(pinnedView.getPinnedTabId()).toBeNull();
    expect(pinnedLeaf.detach).toHaveBeenCalledTimes(1);
    expect(renderSpy).toHaveBeenCalled();
    expect(switchSpy).toHaveBeenCalledWith(conv(2));
    expect(plugin.app.workspace.revealLeaf).toHaveBeenCalledWith(sidebarLeaf);
  });
});
