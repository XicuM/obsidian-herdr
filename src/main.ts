import { App, Editor, MarkdownPreviewView, MarkdownView, Menu, TFile, TFolder, Plugin, PluginSettingTab, SettingDefinitionItem, Notice, FileSystemAdapter, WorkspaceLeaf } from 'obsidian';
import { constants as fsConstants, promises as fs } from 'fs';
import { delimiter } from 'path';
import { AGENT_COMMANDS, HARNESS_KINDS, HerdrClient } from './herdrClient';
import { Display, TerminalStream, TerminalStreamCallbacks } from './terminalStream';
import { Conversation } from './resolver';
import { getTerminalTheme, hexColor } from './terminalTheme';
import { HerdrSwitcherModal, HarnessPickerModal, ActionItem } from './switcherModal';
import { HerdrTerminalView, HERDR_VIEW_TYPE, getDraggingTabId, clearDraggingTabId } from './terminalView';
import { RenameTabModal } from './renameModal';
import { criticMarkupEditor, renderCriticMarkup, resolveAll, changeAt } from './criticMarkup';

export type TabSwitchKeybind = 'alt-arrows' | 'ctrl-shift-arrows' | 'ctrl-alt-arrows' | 'ctrl-page' | 'off';

export interface HerdrSettings {
  themeMode: 'auto' | 'dark' | 'light';
  fontSize: number;
  sendToAgentMenu: boolean;
  completionSound: boolean;
  tabSwitchKeybind: TabSwitchKeybind;
  tabOrder?: string[];
  agentSkillOffered: boolean;
}

const DEFAULT_SETTINGS: HerdrSettings = {
  themeMode: 'auto', // Follow Obsidian theme
  fontSize: 16,
  sendToAgentMenu: true,
  completionSound: true,
  tabSwitchKeybind: 'alt-arrows',
  tabOrder: [],
  agentSkillOffered: false
};

/** Where agents look for project skills; Claude Code only reads .claude/skills, so that one links here. */
const AGENT_SKILL_DIR = '.agents/skills/herdr-obsidian';
const CLAUDE_SKILL_LINK = '.claude/skills/herdr-obsidian';
/** The skill's name before 0.5; installing removes both of its paths. */
const LEGACY_SKILL_PATHS = ['.agents/skills/herdr-open', '.claude/skills/herdr-open'];
const AGENT_SKILL = `---
name: herdr-obsidian
description: Show a note to the user in their Obsidian window, or suggest edits to their notes. Use when pointing at a note instead of pasting it, or when proposing changes to text.
---

To open a note, open \`obsidian://open?path=<absolute path, URL-encoded>\`:
- Linux: \`xdg-open "<url>"\`
- macOS: \`open "<url>"\`
- Windows: \`powershell -NoProfile -Command "Start-Process '<url>'"\`

Use it to show what you found or changed. Never use \`mv\` to rename notes: it breaks wikilinks.

To suggest a change to the user's text instead of editing it, write CriticMarkup in the note: \`{++added++}\`, \`{--deleted--}\`, \`{~~old~>new~~}\`, \`{==highlighted==}\`, \`{>>comment<<}\`.
The user accepts or rejects each one in Obsidian. Leave the surrounding text untouched.

This file is written by the Herdr Obsidian plugin and replaced when the plugin updates; edits to it are lost.
`;

export default class HerdrPlugin extends Plugin {
  settings: HerdrSettings = DEFAULT_SETTINGS;
  private client!: HerdrClient;
  private unsubscribeEvents: (() => void) | null = null;
  private refreshRunning: Promise<void> = Promise.resolve();
  private refreshQueued: Promise<void> | null = null;
  /** The conversations last rendered, to skip re-rendering when a snapshot changed nothing shown. */
  private renderedKey = '';
  private convByTab = new Map<string, Conversation>();
  private currentActiveTabId?: string;
  private lastFocusedView: HerdrTerminalView | null = null;
  private obsidianDropOverlay: HTMLElement | null = null;
  private audioCtx: AudioContext | null = null;
  private installedAgents: string[] = [];

  public createTerminalStream(paneId: string, callbacks: TerminalStreamCallbacks, display?: Display) {
    return new TerminalStream(this.client, paneId, callbacks, display);
  }

  async onload() {
    await this.loadSettings();
    void this.refreshAgentSkill();

    // Register Terminal View in Obsidian UI
    this.registerView(
      HERDR_VIEW_TYPE,
      (leaf) => new HerdrTerminalView(leaf, this)
    );

    this.addRibbonIcon('bot', 'Open agent terminal', () => void this.activateTerminalView());

    // Commands
    this.addCommand({
      id: 'open-view',
      name: 'Open terminal view',
      callback: () => void this.activateTerminalView()
    });

    this.addCommand({
      id: 'split-view',
      name: 'Split terminal view (new sidebar pane)',
      callback: () => void this.splitTerminalView()
    });

    this.addCommand({
      id: 'split-right',
      name: 'Split terminal right',
      callback: async () => {
        await this.activateTerminalView();
        this.getTerminalView()?.split('horizontal');
      }
    });

    this.addCommand({
      id: 'split-down',
      name: 'Split terminal down',
      callback: async () => {
        await this.activateTerminalView();
        this.getTerminalView()?.split('vertical');
      }
    });

    this.addCommand({
      id: 'close-split',
      name: 'Close terminal split',
      callback: () => this.getTerminalView()?.closeActiveSplit()
    });

    this.addCommand({
      id: 'return-to-sidebar',
      name: 'Return tab to Herdr sidebar',
      callback: () => {
        const active = this.app.workspace.getActiveViewOfType(HerdrTerminalView) ?? this.lastFocusedView;
        if (active?.isPinned()) {
          void this.returnTabToSidebar(active);
        } else {
          new Notice('Active tab is not a popped-out Herdr tab.');
        }
      }
    });

    this.addCommand({
      id: 'switch-conversation',
      name: 'Switch terminal tab',
      callback: () => this.pickConversation('switch')
    });

    this.addCommand({
      id: 'switch-next',
      name: 'Next terminal tab',
      callback: () => this.switchNext()
    });

    this.addCommand({
      id: 'switch-prev',
      name: 'Previous terminal tab',
      callback: () => this.switchPrev()
    });

    this.addCommand({
      id: 'new-conversation',
      name: 'New agent conversation',
      callback: () => this.promptNewConversation()
    });

    this.addCommand({
      id: 'new-shell-tab',
      name: 'New terminal tab',
      callback: () => void this.newShellTab()
    });

    this.addCommand({
      id: 'rename-current-tab',
      name: 'Rename active tab',
      callback: () => {
        const convs = this.getConversations();
        const activeId = this.getTerminalView()?.getActiveTabId() ?? this.currentActiveTabId;
        const active = convs.find((c) => c.tab_id === activeId) || convs[0];
        if (active) {
          this.promptRename(active);
        } else {
          new Notice('No active tab to rename.');
        }
      }
    });

    this.addCommand({
      id: 'close-conversation',
      name: 'Close conversation',
      callback: () => this.pickConversation('close')
    });

    this.addCommand({
      id: 'diagnose-connection',
      name: 'Diagnose connection',
      callback: () => void this.diagnoseConnection()
    });

    this.addCommand({
      id: 'refresh-status',
      name: 'Refresh status',
      callback: () => void this.refreshState()
    });

    this.addCommand({
      id: 'install-agent-skill',
      name: 'Install agent skill (let agents open notes)',
      callback: () => void this.installAgentSkill()
    });

    // CriticMarkup suggestions: rendered in Live Preview and Reading view, resolved from the editor.
    this.registerEditorExtension(criticMarkupEditor);
    this.registerMarkdownPostProcessor(renderCriticMarkup);
    for (const accept of [true, false]) {
      this.addCommand({
        id: accept ? 'accept-suggestion' : 'reject-suggestion',
        name: accept ? 'Accept suggestion (selection or at cursor)' : 'Reject suggestion (selection or at cursor)',
        editorCallback: (editor) => {
          if (editor.somethingSelected()) {
            editor.replaceSelection(resolveAll(editor.getSelection(), accept));
            return;
          }
          const change = changeAt(editor.getValue(), editor.posToOffset(editor.getCursor()));
          if (!change) new Notice('No suggestion here.');
          else editor.replaceRange(change.replacement(accept), editor.offsetToPos(change.from), editor.offsetToPos(change.to));
        }
      });
    }

    // Point the active agent tab at the selected lines, so it knows where the text lives.
    this.addCommand({
      id: 'send-selection',
      name: 'Send selection to agent',
      checkCallback: (checking) => {
        const active = this.app.workspace.activeEditor;
        const ref = this.readingSelectionRef() || (active?.editor && active.file ? editorRef(active.editor, active.file) : null);
        if (!ref) return false;
        if (!checking) this.sendReference(ref);
        return true;
      }
    });
    this.registerEvent(this.app.workspace.on('editor-menu', (menu, editor, info) => {
      const ref = info.file ? editorRef(editor, info.file) : null;
      if (ref) this.addSendItem(menu, ref);
    }));
    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      const isFolder = file instanceof TFolder;
      const p = isFolder && !file.path.endsWith('/') ? `${file.path}/` : file.path;
      this.addSendItem(menu, { path: p });
    }));
    // Reading view leaves selections to Electron's native Copy menu; replace it with ours.
    this.registerDomEvent(document, 'contextmenu', (e) => {
      if (!this.settings.sendToAgentMenu) return;
      const ref = this.readingSelectionRef();
      const ev = e as MouseEvent & { __readingMenu?: Menu };
      if (!ref || (e.defaultPrevented && !ev.__readingMenu)) return;
      const menu = ev.__readingMenu ?? new Menu();
      if (!ev.__readingMenu) {
        e.preventDefault();
        ev.__readingMenu = menu;
        const text = window.getSelection()?.toString() ?? '';
        menu.addItem((item) => item
          .setTitle('Copy')
          .setIcon('lucide-copy')
          .setSection('clipboard')
          .onClick(() => void navigator.clipboard.writeText(text)));
        queueMicrotask(() => menu.showAtMouseEvent(e));
      }
      this.addSendItem(menu, ref);
    });

    // Drag a Herdr agent tab onto a normal Obsidian editor pane/tab bar to open it as a native tab.
    this.registerDomEvent(document, 'dragover', (e) => {
      if (!getDraggingTabId()) {
        this.hideObsidianDropOverlay();
        return;
      }
      const target = e.target as HTMLElement | null;
      if (target?.closest('.herdr-view-container')) {
        this.hideObsidianDropOverlay();
        return;
      }
      const dropTarget = target?.closest<HTMLElement>('.workspace-leaf, .workspace-tabs');
      if (!dropTarget) {
        this.hideObsidianDropOverlay();
        return;
      }
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
      this.showObsidianDropOverlay(dropTarget);
    });
    this.registerDomEvent(document, 'dragend', () => {
      this.hideObsidianDropOverlay();
    });
    this.registerDomEvent(document, 'drop', (e) => {
      this.hideObsidianDropOverlay();
      if (!getDraggingTabId()) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('.herdr-view-container')) return;
      if (!target?.closest('.workspace-leaf, .workspace-tabs')) return;
      e.preventDefault();
      const tabId = e.dataTransfer?.getData('application/x-herdr-tab') || getDraggingTabId();
      clearDraggingTabId();
      if (!tabId) return;
      let matchedLeaf: WorkspaceLeaf | undefined;
      this.app.workspace.iterateAllLeaves((leaf) => {
        if (matchedLeaf || leaf.view instanceof HerdrTerminalView) return;
        const leafWithEls = leaf as unknown as { containerEl?: HTMLElement; parent?: { containerEl?: HTMLElement } };
        if (leafWithEls.containerEl?.contains(target) || leafWithEls.parent?.containerEl?.contains(target)) {
          matchedLeaf = leaf;
        }
      });
      void this.openTabInObsidianLeaf(tabId, matchedLeaf);
    });

    // Drag a popped-out Obsidian agent tab back onto the Herdr sidebar to re-dock it.
    this.registerDomEvent(window, 'mouseup', (e) => {
      const draggable = (this.app as App & {
        dragManager?: { draggable?: { type?: string; source?: WorkspaceLeaf; leaf?: WorkspaceLeaf } };
      }).dragManager?.draggable;
      const draggedLeaf = draggable?.source ?? draggable?.leaf;
      if (!(draggedLeaf?.view instanceof HerdrTerminalView) || !draggedLeaf.view.isPinned()) return;
      const pinnedView = draggedLeaf.view;
      const matchedSidebar = this.getTerminalViews().find((v) => {
        if (v.isPinned() || !v.contentEl) return false;
        const rect = v.contentEl.getBoundingClientRect();
        return e.clientX >= rect.left && e.clientX <= rect.right && e.clientY >= rect.top && e.clientY <= rect.bottom;
      });
      if (matchedSidebar) {
        window.setTimeout(() => void this.returnTabToSidebar(pinnedView, matchedSidebar), 0);
      }
    }, true);

    // If a popped-out tab is dropped onto the sidebar's own tab header group, absorb it back.
    this.registerEvent(this.app.workspace.on('layout-change', () => {
      const views = this.getTerminalViews();
      const sidebars = views.filter((v) => !v.isPinned());
      if (sidebars.length === 0) return;
      for (const v of views) {
        if (!v.isPinned()) continue;
        const pinnedParent = (v.leaf as WorkspaceLeaf & { parent?: unknown }).parent;
        if (!pinnedParent) continue;
        const sameGroupSidebar = sidebars.find((s) => (s.leaf as WorkspaceLeaf & { parent?: unknown }).parent === pinnedParent);
        if (sameGroupSidebar) {
          void this.returnTabToSidebar(v, sameGroupSidebar);
        }
      }
    }));

    this.addSettingTab(new HerdrSettingTab(this.app, this));

    this.connect();
    void this.detectInstalledAgents();

    // A command an agent left running ends without an event from herdr-core: while an agent other than
    // Claude Code (which reports its own) is quiet or monitoring, look again every 5 s (busyTerminals).
    this.registerInterval(window.setInterval(() => {
      const quiet = [...this.convByTab.values()].some((c) => c.agent && c.agent !== 'claude'
        && (c.status === 'idle' || c.status === 'done' || c.status === 'monitoring'));
      if (quiet && !document.hidden) void this.refreshState();
    }, 5000));
  }

  onunload() {
    this.obsidianDropOverlay?.remove();
    this.obsidianDropOverlay = null;
    this.disconnect();
    void this.audioCtx?.close();
    this.audioCtx = null;
  }

  private showObsidianDropOverlay(el: HTMLElement): void {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    if (!this.obsidianDropOverlay) {
      this.obsidianDropOverlay = document.body.createDiv({ cls: 'herdr-obsidian-drop-overlay' });
    }
    this.obsidianDropOverlay.style.setProperty('--herdr-drop-top', `${rect.top + 4}px`);
    this.obsidianDropOverlay.style.setProperty('--herdr-drop-left', `${rect.left + 4}px`);
    this.obsidianDropOverlay.style.setProperty('--herdr-drop-width', `${Math.max(0, rect.width - 8)}px`);
    this.obsidianDropOverlay.style.setProperty('--herdr-drop-height', `${Math.max(0, rect.height - 8)}px`);
    this.obsidianDropOverlay.classList.add('is-visible');
  }

  private hideObsidianDropOverlay(): void {
    this.obsidianDropOverlay?.classList.remove('is-visible');
  }

  /** Connects to herdr-core: the vault's tabs again on every change it reports. */
  private connect() {
    this.disconnect();
    this.client = new HerdrClient();
    this.unsubscribeEvents = this.client.subscribe(this.getVaultFolderPath(), () => void this.refreshState());
  }

  private disconnect() {
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = null;
    this.client?.close();
  }

  public getVaultFolderPath(): string {
    const adapter = this.app.vault.adapter;
    if (adapter instanceof FileSystemAdapter) {
      return adapter.getBasePath();
    }
    return this.app.vault.getName();
  }

  public getConversations(): Conversation[] {
    const list = [...this.convByTab.values()];
    const order = this.settings.tabOrder;
    if (order && order.length > 0) {
      const orderMap = new Map(order.map((id, idx) => [id, idx]));
      list.sort((a, b) => {
        const orderA = orderMap.get(a.tab_id) ?? 9999;
        const orderB = orderMap.get(b.tab_id) ?? 9999;
        return orderA - orderB;
      });
    }
    return list;
  }

  public async reorderTab(fromTabId: string, targetTabId: string, insertBefore: boolean): Promise<void> {
    if (fromTabId === targetTabId) return;
    const currentList = this.getConversations().map((c) => c.tab_id);
    const fromIdx = currentList.indexOf(fromTabId);
    if (fromIdx === -1) return;
    currentList.splice(fromIdx, 1);

    let targetIdx = currentList.indexOf(targetTabId);
    if (targetIdx === -1) {
      currentList.push(fromTabId);
    } else {
      if (!insertBefore) {
        targetIdx += 1;
      }
      currentList.splice(targetIdx, 0, fromTabId);
    }

    this.settings.tabOrder = currentList;
    await this.saveSettings();
    for (const v of this.getTerminalViews()) v.renderTabs();
  }

  public async activateTerminalView(): Promise<void> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = null;
    const leaves = workspace.getLeavesOfType(HERDR_VIEW_TYPE);
    const sidebarLeaf = leaves.find((l) => l.view instanceof HerdrTerminalView && !l.view.isPinned()) ?? leaves[0];

    if (sidebarLeaf) {
      leaf = sidebarLeaf;
    } else {
      leaf = workspace.getRightLeaf(false);
      if (leaf) {
        await leaf.setViewState({
          type: HERDR_VIEW_TYPE,
          active: true
        });
      }
    }

    if (leaf) {
      await workspace.revealLeaf(leaf);
    }
  }

  public async openTabInObsidianLeaf(tabId: string, targetLeaf?: WorkspaceLeaf): Promise<void> {
    const existing = this.app.workspace.getLeavesOfType(HERDR_VIEW_TYPE)
      .find((l) => l.view instanceof HerdrTerminalView && l.view.getPinnedTabId() === tabId);
    if (existing) {
      await this.app.workspace.revealLeaf(existing);
      return;
    }
    if (targetLeaf) {
      this.app.workspace.setActiveLeaf(targetLeaf, { focus: true });
    }
    const leaf = this.app.workspace.getLeaf('tab');
    await leaf.setViewState({
      type: HERDR_VIEW_TYPE,
      active: true,
      state: { pinnedTabId: tabId }
    });
    await this.app.workspace.revealLeaf(leaf);
    this.renderAllViews();
  }

  public getPoppedOutTabIds(): Set<string> {
    const ids = new Set<string>();
    for (const v of this.getTerminalViews()) {
      const id = v.getPinnedTabId();
      if (id) ids.add(id);
    }
    return ids;
  }

  public getSidebarTerminalView(): HerdrTerminalView | null {
    const sidebars = this.getTerminalViews().filter((v) => !v.isPinned());
    if (this.lastFocusedView && sidebars.includes(this.lastFocusedView)) {
      return this.lastFocusedView;
    }
    return sidebars[0] ?? null;
  }

  public async returnTabToSidebar(view: HerdrTerminalView, targetSidebar?: HerdrTerminalView): Promise<void> {
    const tabId = view.getPinnedTabId();
    if (!tabId) return;
    view.clearPinnedTabId();
    view.leaf?.detach?.();
    this.renderAllViews();
    const sidebar = targetSidebar ?? this.getSidebarTerminalView();
    if (sidebar) {
      const conv = this.convByTab.get(tabId);
      if (conv) sidebar.switchToTab(conv);
      await this.app.workspace.revealLeaf(sidebar.leaf);
    }
  }

  public renderAllViews(): void {
    for (const v of this.getTerminalViews()) v.renderTabs();
  }

  public async splitTerminalView(tabId?: string): Promise<void> {
    const { workspace } = this.app;
    const prevTabId = this.getTerminalView()?.getActiveTabId() ?? this.currentActiveTabId;
    const leaf = workspace.getRightLeaf(true);
    if (!leaf) return;
    await leaf.setViewState({
      type: HERDR_VIEW_TYPE,
      active: true
    });
    await workspace.revealLeaf(leaf);
    if (leaf.view instanceof HerdrTerminalView) {
      this.setActiveView(leaf.view);
      const requested = tabId ? this.convByTab.get(tabId) : undefined;
      if (requested) {
        leaf.view.switchToTab(requested);
      } else {
        const other = this.getConversations().find((c) => c.tab_id !== prevTabId);
        if (other) leaf.view.switchToTab(other);
      }
    }
  }

  private addSendItem(menu: Menu, ref: LineRef) {
    if (!this.settings.sendToAgentMenu) return;
    menu.addItem((item) => item
      .setTitle('Send to agent')
      .setIcon('terminal')
      .setSection('clipboard')
      .onClick(() => this.sendReference(ref)));
  }

  private sendReference(ref: LineRef) {
    const view = this.getTerminalView();
    if (view) view.sendReference(ref.path, ref.start, ref.end);
    else new Notice('Open the herdr terminal view first.');
  }

  /** The source lines behind a Reading view selection, via the blocks it spans. */
  private readingSelectionRef(): LineRef | null {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.toString().trim()) return null;
    const range = sel.getRangeAt(0);
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view as MarkdownView;
      if (view.getMode() !== 'preview' || !view.file || !view.previewMode.containerEl.contains(range.startContainer)) continue;
      // Obsidian internals: the renderer maps a rendered block back to its source lines.
      const renderer = (view.previewMode as MarkdownPreviewView & {
        renderer?: { getSectionInfo(el: HTMLElement): { lineStart: number; lineEnd: number } | null };
      }).renderer;
      const section = (node: Node) => {
        for (let el = node.instanceOf(HTMLElement) ? node : node.parentElement; el; el = el.parentElement) {
          const info = renderer?.getSectionInfo(el);
          if (info) return info;
        }
        return null;
      };
      // Take the blocks of the text actually selected: a range often ends at the very start of the
      // next block (triple-click, or a drag past a line's end), which selects nothing of it.
      const root = range.commonAncestorContainer;
      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let first = null, last = null;
      for (let n: Node | null = root.nodeType === Node.TEXT_NODE ? root : walker.nextNode(); n; n = walker.nextNode()) {
        if (!range.intersectsNode(n) || !n.textContent?.trim()) continue;
        if (n === range.endContainer && range.endOffset === 0) continue;
        if (n === range.startContainer && range.startOffset >= (n.textContent?.length ?? 0)) continue;
        const info = section(n);
        if (!info) continue;
        first ??= info;
        last = info;
      }
      return first && last ? { path: view.file.path, start: first.lineStart + 1, end: last.lineEnd + 1 } : null;
    }
    return null;
  }

  public setActiveView(view: HerdrTerminalView): void {
    this.lastFocusedView = view;
    const activeTabId = view.getActiveTabId();
    if (activeTabId) this.currentActiveTabId = activeTabId;
  }

  public getTerminalViews(): HerdrTerminalView[] {
    return this.app.workspace.getLeavesOfType(HERDR_VIEW_TYPE)
      .map((l) => l.view)
      .filter((v): v is HerdrTerminalView => v instanceof HerdrTerminalView);
  }

  public getTerminalView(): HerdrTerminalView | null {
    const views = this.getTerminalViews();
    if (this.lastFocusedView && views.includes(this.lastFocusedView)) {
      return this.lastFocusedView;
    }
    return views[0] ?? null;
  }

  /**
   * Writes the agent skill into the vault, with a link for Claude Code. Both paths are named after
   * this plugin's skill, so whatever is there is replaced. On Windows the link is a junction, which
   * needs no admin rights; Node makes its target absolute.
   */
  public async installAgentSkill() {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return;
    const base = adapter.getBasePath();
    for (const p of LEGACY_SKILL_PATHS) await fs.rm(`${base}/${p}`, { recursive: true, force: true });
    await adapter.mkdir(AGENT_SKILL_DIR);
    await adapter.write(`${AGENT_SKILL_DIR}/SKILL.md`, AGENT_SKILL);
    const link = `${base}/${CLAUDE_SKILL_LINK}`;
    await fs.mkdir(link.replace(/\/[^/]+$/, ''), { recursive: true });
    await fs.rm(link, { recursive: true, force: true });
    await fs.symlink(`../../${AGENT_SKILL_DIR}`, link, 'junction');
    new Notice('Herdr: agent skill installed. Agents can now open notes here.');
  }

  /** On every load, so a plugin update rewrites a skill this vault already has, old name included. */
  private async refreshAgentSkill() {
    const adapter = this.app.vault.adapter;
    if (!(adapter instanceof FileSystemAdapter)) return;
    const current: string | null = await adapter.read(`${AGENT_SKILL_DIR}/SKILL.md`).catch((): null => null);
    const stale = current === null
      ? await adapter.exists(`${LEGACY_SKILL_PATHS[0]}/SKILL.md`)
      : current !== AGENT_SKILL || !(await adapter.exists(`${CLAUDE_SKILL_LINK}/SKILL.md`));
    if (stale) await this.installAgentSkill();
  }

  /** Once per vault, the terminal view asks in a tab of its own before writing into the vault. */
  public wantsSkillOffer(): boolean {
    return !this.settings.agentSkillOffered;
  }

  public async answerSkillOffer(install: boolean) {
    this.settings.agentSkillOffered = true;
    await this.saveSettings();
    if (install) await this.installAgentSkill();
    for (const v of this.getTerminalViews()) v.renderTabs();
  }

  /**
   * One snapshot request at a time, so a slow link can't stack them; calls made meanwhile share a
   * single follow-up, so none misses a change.
   */
  refreshState(): Promise<void> {
    if (this.refreshQueued === null) {
      this.refreshQueued = this.refreshRunning.then(() => {
        this.refreshQueued = null;
        return (this.refreshRunning = this.fetchTabs());
      });
    }
    return this.refreshQueued;
  }

  private async fetchTabs() {
    let convs: Conversation[];
    try {
      convs = await this.client.tabs(this.getVaultFolderPath());
    } catch {
      // herdr-core is unreachable: its next event, after reconnecting, refreshes.
      return;
    }
    this.applyTabs(convs);
  }

  private applyTabs(convs: Conversation[]) {
    const finished = convs.some((c) => {
      const prev = this.convByTab.get(c.tab_id);
      if (!prev || prev.status === c.status) return false;
      if (prev.status === 'working') return c.status === 'done' || c.status === 'idle' || c.status === 'blocked';
      return c.status === 'done' || c.status === 'blocked';
    });
    this.convByTab = new Map(convs.map((c) => [c.tab_id, c]));
    if (finished) this.playCompletionSound();

    // Re-rendering unchanged tabs would cost battery, and break a drag or double-click in progress.
    const key = JSON.stringify(convs);
    if (key !== this.renderedKey) {
      this.renderedKey = key;
      for (const v of this.getTerminalViews()) v.renderTabs();
    }
  }

  private playCompletionSound() {
    if (!this.settings.completionSound || typeof AudioContext === 'undefined') return;
    try {
      const ctx = (this.audioCtx ??= new AudioContext());
      if (ctx.state === 'suspended') void ctx.resume();
      const now = ctx.currentTime;
      const notes: [number, number, number][] = [
        [659.25, now, 0.18],
        [880, now + 0.09, 0.26]
      ];
      for (const [freq, start, decay] of notes) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, start);
        gain.gain.setValueAtTime(0.001, start);
        gain.gain.linearRampToValueAtTime(0.15, start + 0.01);
        gain.gain.exponentialRampToValueAtTime(0.001, start + decay);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(start);
        osc.stop(start + decay + 0.01);
      }
    } catch {
      /* audio unavailable */
    }
  }

  private pickConversation(mode: 'switch' | 'close') {
    const convs = [...this.convByTab.values()];
    const modal = new HerdrSwitcherModal(
      this.app,
      convs,
      (item: ActionItem) => {
        if (item.type === 'conversation' && item.conv) {
          void this.activateConversation(item.conv);
        } else if (item.type === 'close_conversation' && item.conv) {
          void this.closeConversationTab(item.conv);
        }
      },
      mode
    );
    modal.open();
  }

  /** Open the plugin's own page in Obsidian's settings dialog. */
  public openSettings() {
    // App.setting is undocumented but stable since v1.0; the typings omit it.
    const setting = (this.app as unknown as { setting: { open(): void; openTabById(id: string): void } }).setting;
    setting.open();
    setting.openTabById(this.manifest.id);
  }

  public getInstalledAgents(): string[] {
    return this.installedAgents;
  }

  private async detectInstalledAgents(): Promise<void> {
    const dirs = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
    if (dirs.length === 0) return;
    const found: string[] = [];
    for (const kind of HARNESS_KINDS) {
      const cmd = AGENT_COMMANDS[kind] ?? kind;
      for (const dir of dirs) {
        try {
          await fs.access(`${dir}/${cmd}`, fsConstants.X_OK);
          found.push(kind);
          break;
        } catch {
          // Not in this PATH entry
        }
      }
    }
    this.installedAgents = found;
  }

  public markTabSeen(conv: Conversation): boolean {
    if (typeof conv.turn !== 'number' || conv.seen === conv.turn) return false;
    const stored = this.convByTab.get(conv.tab_id);
    if (stored) {
      stored.seen = conv.turn;
      if (stored.status === 'done') stored.status = 'idle';
    }
    void this.client.markSeen(conv.tab_id, conv.turn).catch(() => {});
    return true;
  }

  public async activateConversation(conv: Conversation) {
    this.currentActiveTabId = conv.tab_id;
    await this.activateTerminalView();
    const view = this.getTerminalView();
    if (view) {
      view.switchToTab(conv);
    }
  }

  public async renameConversationTab(conv: Conversation, newName: string) {
    try {
      await this.client.renameTab(conv.tab_id, newName);
      await this.refreshState();
    } catch (e) {
      new Notice(`Failed to rename tab: ${(e as Error).message}`);
    }
  }

  public promptRename(conv: Conversation) {
    new RenameTabModal(this.app, conv.label, (newName) => void this.renameConversationTab(conv, newName)).open();
  }

  public async closeConversationTab(conv: Conversation) {
    try {
      await this.client.closeTab(conv.tab_id);
      void this.refreshState();
    } catch (e) {
      new Notice(`Failed to close tab: ${(e as Error).message}`);
    }
  }

  public promptNewConversation() {
    new HarnessPickerModal(this.app, (kind) => void this.startAgentConversation(kind)).open();
  }

  /** A new shell tab in the vault folder, shown in the view; returns its terminal's address. */
  private async createVaultTab(name: string): Promise<string> {
    const theme = getTerminalTheme(this.settings.themeMode);
    const folder = this.getVaultFolderPath();
    const id = await this.client.createTab(folder, name, folder, { bg: hexColor(theme.background), fg: hexColor(theme.foreground) });
    this.currentActiveTabId = id;
    await this.revealTab(id);
    return id;
  }


  private async revealTab(tabId: string) {
    await this.refreshState();
    await this.activateTerminalView();
    const view = this.getTerminalView();
    const conv = this.convByTab.get(tabId);
    if (view && conv) {
      view.switchToTab(conv);
    }
  }

  public async startAgentConversation(kind: string) {
    try {
      // Typed into the shell, so the agent gets its setup and leaves a prompt behind.
      const id = await this.createVaultTab(kind);
      await this.client.typeLine(id, AGENT_COMMANDS[kind] ?? kind);
    } catch (e) {
      new Notice(`Error starting agent: ${(e as Error).message}`);
    }
  }

  public async newShellTab() {
    try {
      await this.createVaultTab('shell');
    } catch (e) {
      new Notice(`Failed to create shell tab: ${(e as Error).message}`);
    }
  }

  public async diagnoseConnection() {
    const folder = this.getVaultFolderPath();
    let detail = `Vault folder: ${folder}`;
    try {
      const convs = await this.client.tabs(folder);
      detail += `\nherdr-core: connected\nTabs in vault: ${convs.length}`;
      for (const c of convs.slice(0, 10)) {
        detail += `\n- ${c.label}: ${c.status}`;
      }
      if (convs.length > 10) detail += `\n... and ${convs.length - 10} more`;
    } catch (e) {
      detail += `\nherdr-core unreachable: ${(e as Error).message}`;
    }
    new Notice(detail, 12000);
  }

  private switchNext() {
    const convs = this.getConversations();
    if (convs.length === 0) return;
    const activeId = this.getTerminalView()?.getActiveTabId() ?? this.currentActiveTabId;
    const currIdx = convs.findIndex((c) => c.tab_id === activeId);
    const nextIdx = currIdx === -1 ? 0 : (currIdx + 1) % convs.length;
    void this.activateConversation(convs[nextIdx]);
  }

  private switchPrev() {
    const convs = this.getConversations();
    if (convs.length === 0) return;
    const activeId = this.getTerminalView()?.getActiveTabId() ?? this.currentActiveTabId;
    const currIdx = convs.findIndex((c) => c.tab_id === activeId);
    const prevIdx = currIdx === -1 ? 0 : (currIdx - 1 + convs.length) % convs.length;
    void this.activateConversation(convs[prevIdx]);
  }

  async loadSettings() {
    this.settings = { ...DEFAULT_SETTINGS, ...((await this.loadData()) as Partial<HerdrSettings> | null) };
  }

  async saveSettings() {
    await this.saveData(this.settings);
  }
}

export class HerdrSettingTab extends PluginSettingTab {
  plugin: HerdrPlugin;

  constructor(app: App, plugin: HerdrPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  override async setControlValue(key: string, value: unknown): Promise<void> {
    const val = typeof value === 'string' ? value.trim() : value;
    (this.plugin.settings as unknown as Record<string, unknown>)[key] = val;
    await this.plugin.saveSettings();
    if (key === 'themeMode' || key === 'fontSize') {
      for (const v of this.plugin.getTerminalViews()) v.updateSettings();
    }
  }

  override getSettingDefinitions(): SettingDefinitionItem[] {
    return [
      {
        name: 'Theme mode',
        desc: "Follow Obsidian's theme, or force dark or light terminal colors.",
        control: {
          key: 'themeMode',
          type: 'dropdown',
          options: {
            auto: 'Follow Obsidian',
            dark: 'Dark',
            light: 'Light',
          },
        },
      },
      {
        name: 'Font size',
        desc: 'Terminal font size in pixels.',
        control: {
          key: 'fontSize',
          type: 'slider',
          min: 8,
          max: 32,
          step: 1,
        },
      },
      {
        name: "'Send to agent' menu option",
        desc: "Add 'Send to agent' to editor and file context menus to insert references into the terminal.",
        control: {
          key: 'sendToAgentMenu',
          type: 'toggle',
        },
      },
      {
        name: 'Completion sound',
        desc: 'Play a chime when an agent finishes or needs attention.',
        control: {
          key: 'completionSound',
          type: 'toggle',
        },
      },
      {
        name: 'Tab switch shortcut',
        desc: 'Keyboard shortcut to cycle between tabs while the terminal is focused.',
        control: {
          key: 'tabSwitchKeybind',
          type: 'dropdown',
          options: {
            'alt-arrows': 'Alt + Left / Right',
            'ctrl-shift-arrows': 'Ctrl + Shift + Left / Right',
            'ctrl-alt-arrows': 'Ctrl + Alt + Left / Right',
            'ctrl-page': 'Ctrl + PageUp / PageDown',
            off: 'Disabled',
          },
        },
      },
    ];
  }
}

interface LineRef {
  path: string;
  start?: number;
  end?: number;
}

/** The lines an editor selection covers; a selection ending at a line's start doesn't take that line. */
function editorRef(editor: Editor, file: TFile): LineRef | null {
  if (!editor.somethingSelected()) return null;
  const from = editor.getCursor('from');
  const to = editor.getCursor('to');
  const end = to.ch === 0 && to.line > from.line ? to.line - 1 : to.line;
  return { path: file.path, start: from.line + 1, end: end + 1 };
}
