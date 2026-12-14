import { AGENT_LOGOS } from './agentLogos';
import { App, ItemView, WorkspaceLeaf, Menu, Notice, TFile, TFolder, TAbstractFile, addIcon, setIcon } from 'obsidian';
import { IBufferLine, ILink, Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Conversation } from './resolver';
import { TerminalStream } from './terminalStream';
import { getTerminalTheme, hexColor, TerminalThemeColors } from './terminalTheme';
import type HerdrPlugin from './main';

export const HERDR_VIEW_TYPE = 'herdr-obsidian-terminal-view';

// Omarchy's universal copy sends SUPER+C into this window as a synthesized Ctrl+C whose Control
// modifier rides on the event itself: no Control key is down, so no Control keydown precedes it.
// A real Ctrl+C always follows a Control keydown, which is what tells the copy gesture apart from
// an interrupt.
let physicalControlHeld = false;
let physicalModifiersTracked = false;

function trackPhysicalModifiers(): void {
  if (physicalModifiersTracked) return;
  physicalModifiersTracked = true;
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Control') physicalControlHeld = true;
    else if (!event.ctrlKey) physicalControlHeld = false;
  }, true);
  document.addEventListener('keyup', (event) => {
    if (event.key === 'Control') physicalControlHeld = false;
  }, true);
}

/**
 * The Obsidian icon id of an agent's logo, registered on first use so a Menu can show it. addIcon draws
 * into a 100x100 Lucide frame (no fill, stroked): the logo goes in as a nested svg that fills it.
 */
function agentIcon(agent: string): string | null {
  const logo = AGENT_LOGOS.find((l) => l.names.some((n) => agent.toLowerCase().includes(n)));
  if (!logo) return null;
  const id = `herdr-agent-${logo.names[0]}`;
  if (!registeredIcons.has(id)) {
    const svg = new DOMParser().parseFromString(logo.svg, 'image/svg+xml').documentElement;
    svg.setAttribute('width', '100');
    svg.setAttribute('height', '100');
    svg.setAttribute('stroke', 'none');
    if (!svg.hasAttribute('fill')) svg.setAttribute('fill', 'currentColor');
    if (logo.tint) svg.setAttribute('color', logo.tint);
    addIcon(id, svg.outerHTML);
    registeredIcons.add(id);
  }
  return id;
}
const registeredIcons = new Set<string>();

/** Black or white, whichever reads better on a `#rrggbb` background (as herdr-app's tabs pick it). */
export function inkOn(hex: string): string {
  const lin = (v: number) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
  const [r, g, b] = [1, 3, 5].map((i) => lin(parseInt(hex.slice(i, i + 2), 16)));
  const light = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return (light + 0.05) / 0.05 >= 1.05 / (light + 0.05) ? '#000000' : '#ffffff';
}

/** The local tab asking to install the agent skill; herdr knows nothing of it. */
const SKILL_OFFER_TAB = 'herdr-obsidian:skill-offer';

export class HerdrTerminalView extends ItemView {
  private plugin: HerdrPlugin;
  private terminal: Terminal | null = null;
  private fitAddon: FitAddon | null = null;
  private stream: TerminalStream | null = null;
  private streamErrored = false;
  private currentPaneId: string | null = null;
  private currentTabId: string | null = null;

  private tabBarEl!: HTMLElement;
  private terminalContainerEl!: HTMLElement;
  private skillOfferEl!: HTMLElement;
  private emptyStateEl!: HTMLElement;
  private resizeObserver!: ResizeObserver;
  private tabBarObserver!: ResizeObserver;
  /** Wheel gesture state: one tab per notch, or per stretch of a touchpad swipe. */
  private swipe = { acc: 0, steps: 0, at: 0, last: 0 };
  private statusBarObserved = false;
  private themeObserver!: MutationObserver;
  private dragCounter = 0;
  private bgUpdateRaf: number | null = null;
  private currentDetectedBg: string | null = null;
  /** The theme from settings and Obsidian's CSS, cached: resolving it reads computed styles. */
  private baseTheme!: TerminalThemeColors;
  private onDragEnter: ((e: DragEvent) => void) | null = null;
  private onDragOver: ((e: DragEvent) => void) | null = null;
  private onDragLeave: ((e: DragEvent) => void) | null = null;
  private onDrop: ((e: DragEvent) => void) | null = null;

  constructor(leaf: WorkspaceLeaf, plugin: HerdrPlugin) {
    super(leaf);
    this.plugin = plugin;
  }

  getViewType(): string {
    return HERDR_VIEW_TYPE;
  }

  getDisplayText(): string {
    return 'Herdr';
  }

  getIcon(): string {
    return 'bot';
  }

  async onOpen() {
    this.containerEl?.addClass('is-herdr-leaf');
    this.containerEl?.closest('.workspace-leaf')?.classList.add('is-herdr-leaf');
    const container = this.contentEl;
    container.empty();
    container.addClass('herdr-view-container');

    this.tabBarEl = container.createDiv({ cls: 'herdr-tab-bar' });
    this.tabBarEl.addEventListener('wheel', (e) => this.wheelTabs(e), { passive: false });
    this.tabBarObserver = new ResizeObserver(() => this.fitTabs());
    this.tabBarObserver.observe(this.tabBarEl);
    this.terminalContainerEl = container.createDiv({ cls: 'herdr-terminal-container' });

    // The terminal scrolls its own history: keep Obsidian from scrolling the view as well.
    this.terminalContainerEl.addEventListener('wheel', (e) => {
      if (this.stream?.isRunning) {
        e.preventDefault();
      }
    }, { passive: false });

    // Drag-and-drop support: drag files or paragraphs directly into the terminal
    this.onDragEnter = (e: DragEvent) => {
      e.preventDefault();
      this.dragCounter++;
      if (this.dragCounter === 1) {
        this.terminalContainerEl.addClass('herdr-drop-active');
      }
    };

    this.onDragOver = (e: DragEvent) => {
      e.preventDefault();
      if (e.dataTransfer) {
        e.dataTransfer.dropEffect = 'copy';
      }
    };

    this.onDragLeave = () => {
      this.dragCounter--;
      if (this.dragCounter <= 0) {
        this.dragCounter = 0;
        this.terminalContainerEl.removeClass('herdr-drop-active');
      }
    };

    this.onDrop = (e: DragEvent) => {
      e.preventDefault();
      this.dragCounter = 0;
      this.terminalContainerEl.removeClass('herdr-drop-active');
      this.handleDrop(e);
    };

    this.terminalContainerEl.addEventListener('dragenter', this.onDragEnter);
    this.terminalContainerEl.addEventListener('dragover', this.onDragOver);
    this.terminalContainerEl.addEventListener('dragleave', this.onDragLeave);
    this.terminalContainerEl.addEventListener('drop', this.onDrop);

    this.initTerminal();

    this.resizeObserver = new ResizeObserver(() => {
      this.handleResize();
    });
    this.resizeObserver.observe(this.terminalContainerEl);

    if (typeof this.registerEvent === 'function' && this.plugin?.app?.workspace?.on) {
      this.registerEvent(this.plugin.app.workspace.on('resize', () => {
        this.handleResize();
      }));
      this.registerEvent(this.plugin.app.workspace.on('layout-change', () => {
        this.handleResize();
      }));
    }

    // Watch Obsidian theme changes (light/dark toggle + CSS variable updates)
    this.themeObserver = new MutationObserver(() => {
      this.applyTheme();
    });
    this.themeObserver.observe(document.body, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });
    this.themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ['class', 'data-theme', 'style'] });

    this.skillOfferEl = this.terminalContainerEl.createDiv({ cls: 'herdr-skill-offer' });
    this.skillOfferEl.createEl('h3', { text: 'Let agents open notes?' });
    this.skillOfferEl.createEl('p', {
      text: 'Writes an agent skill into this vault, so agents can show you notes and suggest edits in Obsidian.'
    });
    const answers = this.skillOfferEl.createDiv({ cls: 'herdr-skill-offer-buttons' });
    answers.createEl('button', { cls: 'mod-cta', text: 'Yes' }).addEventListener('click', () => void this.plugin.answerSkillOffer(true));
    answers.createEl('button', { text: 'No' }).addEventListener('click', () => void this.plugin.answerSkillOffer(false));
    if (this.plugin.wantsSkillOffer()) this.currentTabId = SKILL_OFFER_TAB;

    this.emptyStateEl = this.terminalContainerEl.createDiv({ cls: 'herdr-empty-state' });
    this.emptyStateEl.createDiv({ cls: 'herdr-empty-title', text: 'No terminal tabs' });
    const emptyNewBtn = this.emptyStateEl.createEl('button', { cls: 'herdr-empty-action', text: 'New terminal tab' });
    emptyNewBtn.addEventListener('click', () => void this.plugin.newShellTab());

    this.renderTabs();
  }

  async onClose() {
    this.containerEl?.removeClass('is-herdr-leaf');
    this.containerEl?.closest('.workspace-leaf')?.classList.remove('is-herdr-leaf');
    if (this.onDragEnter) {
      this.terminalContainerEl.removeEventListener('dragenter', this.onDragEnter);
      this.terminalContainerEl.removeEventListener('dragover', this.onDragOver);
      this.terminalContainerEl.removeEventListener('dragleave', this.onDragLeave);
      this.terminalContainerEl.removeEventListener('drop', this.onDrop);
    }
    this.tabBarObserver?.disconnect();
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.statusBarObserved = false;
    }
    if (this.themeObserver) {
      this.themeObserver.disconnect();
    }
    if (this.bgUpdateRaf !== null) {
      window.cancelAnimationFrame(this.bgUpdateRaf);
      this.bgUpdateRaf = null;
    }
    this.detachStream();
    if (this.terminal) {
      this.terminal.dispose();
      this.terminal = null;
    }
  }

  public applyTheme() {
    if (!this.terminal) return;
    this.baseTheme = getTerminalTheme(this.plugin.settings.themeMode);
    this.terminal.options.theme = this.baseTheme;
    this.updateDetectedBackground();
  }

  public updateDetectedBackground() {
    if (!this.terminal) return;
    const detected = this.detectTerminalBackground();
    const baseTheme = this.baseTheme;
    const fallback = baseTheme.background || 'var(--background-primary)';
    const effectiveBg = detected || fallback;
    if (effectiveBg !== this.currentDetectedBg) {
      this.currentDetectedBg = effectiveBg;
      this.contentEl.style.setProperty('--herdr-tab-bg', effectiveBg);
      // A program painting its own background takes the active tab with it: its text follows.
      if (detected && /^#[0-9a-f]{6}$/i.test(detected)) this.contentEl.style.setProperty('--herdr-tab-ink', inkOn(detected));
      else this.contentEl.style.removeProperty('--herdr-tab-ink');
      if (this.terminal.options.theme?.background !== effectiveBg) {
        this.terminal.options.theme = {
          ...baseTheme,
          background: effectiveBg
        };
      }
    }
  }

  private paletteIndexToHex(idx: number): string | null {
    if (idx < 0 || idx > 255) return null;
    if (idx >= 16 && idx <= 231) {
      const i = idx - 16;
      const r = Math.floor(i / 36) ? Math.floor(i / 36) * 40 + 55 : 0;
      const g = Math.floor((i % 36) / 6) ? Math.floor((i % 36) / 6) * 40 + 55 : 0;
      const b = (i % 6) ? (i % 6) * 40 + 55 : 0;
      return '#' + ((1 << 24) + (r << 16) + (g << 8) + b).toString(16).slice(1);
    }
    if (idx >= 232 && idx <= 255) {
      const gray = (idx - 232) * 10 + 8;
      return '#' + ((1 << 24) + (gray << 16) + (gray << 8) + gray).toString(16).slice(1);
    }
    return null;
  }

  /**
   * The colour most of the screen's edge cells are painted: the top and bottom rows and the outer
   * columns, which meet the tab strip and the message bar. Default-background cells vote too (for the
   * theme), so a few painted cells in the middle of the screen, or a diff, don't sway it.
   */
  private detectTerminalBackground(): string | null {
    if (!this.terminal) return null;
    const buffer = this.terminal.buffer.active;
    const nullCell = buffer.getNullCell();
    const counts = new Map<string | null, number>();
    const t = this.baseTheme;
    const ansi = [t.black, t.red, t.green, t.yellow, t.blue, t.magenta, t.cyan, t.white,
      t.brightBlack, t.brightRed, t.brightGreen, t.brightYellow, t.brightBlue, t.brightMagenta, t.brightCyan, t.brightWhite];

    const first = buffer.baseY;
    const lastRow = Math.min(buffer.length - 1, buffer.baseY + this.terminal.rows - 1);

    for (let y = first; y <= lastRow; y++) {
      const line = buffer.getLine(y);
      if (!line) continue;
      const edgeRow = y === first || y === lastRow;
      const lastCol = line.length - 1;

      for (let x = 0; x <= lastCol; x = edgeRow || x === lastCol ? x + 1 : lastCol) {
        line.getCell(x, nullCell);
        let hex: string | null = null;
        if (nullCell.isBgRGB()) hex = '#' + nullCell.getBgColor().toString(16).padStart(6, '0');
        else if (nullCell.isBgPalette()) {
          const idx = nullCell.getBgColor();
          hex = idx < 16 ? ansi[idx] : this.paletteIndexToHex(idx);
        }
        counts.set(hex, (counts.get(hex) || 0) + 1);
      }
    }

    let topColor: string | null = null;
    let maxCount = 0;
    for (const [color, count] of counts) {
      if (count > maxCount) {
        maxCount = count;
        topColor = color;
      }
    }
    return topColor;
  }

  public updateSettings() {
    if (!this.terminal) return;
    this.terminal.options.fontSize = this.plugin.settings.fontSize || 16;
    this.terminal.options.lineHeight = 1.1;
    this.applyTheme();
    this.handleResize();
  }

  private initTerminal() {
    const theme = getTerminalTheme(this.plugin.settings.themeMode);
    this.baseTheme = theme;

    this.terminal = new Terminal({
      cursorBlink: true,
      cursorStyle: 'block',
      fontFamily: "ui-monospace, 'Cascadia Code', Menlo, Consolas, 'DejaVu Sans Mono', monospace",
      fontSize: this.plugin.settings.fontSize || 16,
      lineHeight: 1.1,
      scrollback: 1000,
      theme,
      allowProposedApi: true,
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (e: MouseEvent, text: string, range) => {
          // An OSC 8 link's URI drops the `:line` its visible text shows (`path.md:101`): read it off the screen.
          const buffer = this.terminal?.buffer.active;
          let shown = '';
          for (let y = range.start.y; buffer && y <= range.end.y; y++) {
            shown += buffer.getLine(y - 1)?.translateToString(true, y === range.start.y ? range.start.x - 1 : 0, y === range.end.y ? range.end.x : undefined) ?? '';
          }
          this.openTerminalLink(text, (e.ctrlKey || e.metaKey) ? 'tab' : false, shown);
        }
      }
    });

    this.fitAddon = new FitAddon();
    this.terminal.loadAddon(this.fitAddon);

    // Detect plain text and markdown file paths in terminal buffer (supporting soft-wrapped lines)
    const FILE_LINK_REGEX = /(?:https?:\/\/[^\s)]+|(?:[a-zA-Z0-9_.-]+\/)*[a-zA-Z0-9_.-]+\.(?:md|canvas|png|jpg|jpeg|gif|svg|pdf|json|ts|js|py|ya?ml|txt|csv)(?::\d+(?::\d+)?)?)/gi;

    this.terminal.registerLinkProvider({
      provideLinks: (bufferLineNumber, callback) => {
        const activeBuffer = this.terminal?.buffer.active;
        if (!activeBuffer) return callback(undefined);

        const currentLineIdx = bufferLineNumber - 1; // 0-based
        const currentLine = activeBuffer.getLine(currentLineIdx);
        if (!currentLine) return callback(undefined);

        // Find contiguous logical line bounds (accounting for soft-wrapped lines)
        let startY = currentLineIdx;
        while (startY > 0 && activeBuffer.getLine(startY)?.isWrapped) {
          startY--;
        }

        let endY = currentLineIdx;
        while (endY + 1 < activeBuffer.length && activeBuffer.getLine(endY + 1)?.isWrapped) {
          endY++;
        }

        // Map characters across all wrapped lines back to their 1-based buffer coordinates
        interface CharCoord { x: number; y: number }
        const charCoords: CharCoord[] = [];
        let logicalText = '';

        for (let y = startY; y <= endY; y++) {
          const lineObj = activeBuffer.getLine(y);
          if (!lineObj) continue;

          const outColumns: number[] = [];
          // xterm's translateToString also maps each character to its column (an undocumented 4th argument).
          const lineStr = (lineObj as IBufferLine & {
            translateToString(trimRight: boolean, start: number, end: number | undefined, outColumns: number[]): string;
          }).translateToString(true, 0, undefined, outColumns);

          for (let i = 0; i < lineStr.length; i++) {
            const col = outColumns[i] !== undefined ? outColumns[i] : i;
            charCoords.push({ x: col + 1, y: y + 1 });
          }
          logicalText += lineStr;
        }

        if (!logicalText) return callback(undefined);

        const links: ILink[] = [];
        let match: RegExpExecArray | null;
        FILE_LINK_REGEX.lastIndex = 0;

        while ((match = FILE_LINK_REGEX.exec(logicalText)) !== null) {
          const matchText = match[0];
          const startIdx = match.index;
          const endIdx = startIdx + matchText.length - 1;

          const startCoord = charCoords[startIdx];
          const endCoord = charCoords[endIdx];

          if (!startCoord || !endCoord) continue;

          // Only return links intersecting the requested bufferLineNumber
          if (startCoord.y <= bufferLineNumber && bufferLineNumber <= endCoord.y) {
            links.push({
              text: matchText,
              range: {
                start: { x: startCoord.x, y: startCoord.y },
                end: { x: endCoord.x, y: endCoord.y }
              },
              activate: (e: MouseEvent, targetText: string) => {
                this.openTerminalLink(targetText, (e.ctrlKey || e.metaKey) ? 'tab' : false);
              }
            });
          }
        }
        callback(links);
      }
    });

    this.terminal.open(this.terminalContainerEl);

    this.terminalContainerEl.addEventListener('click', (e) => {
      if (e.target === this.terminalContainerEl) {
        this.terminal?.focus();
      }
    });

    this.terminalContainerEl.addEventListener('mousedown', () => {
      this.markActiveTabSeen();
    });

    trackPhysicalModifiers();

    this.terminal.attachCustomKeyEventHandler((event: KeyboardEvent) => this.handleCustomKeyEvent(event));

    this.terminal.onData((data) => {
      this.markActiveTabSeen();
      this.stream?.sendInput(data);
    });

    this.terminal.onBinary((data) => {
      this.stream?.sendInput(data);
    });

    this.terminal.onWriteParsed(() => {
      if (this.bgUpdateRaf === null) {
        this.bgUpdateRaf = window.requestAnimationFrame(() => {
          this.bgUpdateRaf = null;
          this.updateDetectedBackground();
        });
      }
    });

    this.updateDetectedBackground();

    window.setTimeout(() => {
      this.handleResize();
    }, 50);
  }

  public handleCustomKeyEvent(event: KeyboardEvent): boolean {
    // Ctrl+C copies a selection, as in VS Code's terminal. Omarchy's SUPER+C arrives as a
    // synthesized Ctrl+C, so without this a copy gesture would interrupt the remote pane.
    const isCopyChord = (event.key === 'c' || event.key === 'C' || event.code === 'KeyC') &&
      (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;
    if (event.type === 'keydown' && isCopyChord) {
      if (this.terminal?.hasSelection()) {
        void navigator.clipboard.writeText(this.terminal.getSelection());
        event.preventDefault();
        return false;
      }
      // Nothing selected: SUPER+C is still a copy gesture, so it must not interrupt. Only a
      // real Ctrl+C, with the Control key physically down, is allowed through as SIGINT.
      if (!physicalControlHeld) {
        event.preventDefault();
        return false;
      }
    }

    // Omarchy's SUPER+V arrives the same way, and left alone it lands in the pane as a literal
    // ^V. Paste the clipboard instead, the way SUPER+V does everywhere else.
    const isPasteChord = (event.key === 'v' || event.key === 'V' || event.code === 'KeyV') &&
      (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;
    if (event.type === 'keydown' && isPasteChord && !physicalControlHeld) {
      event.preventDefault();
      void navigator.clipboard.readText().then((text) => {
        if (text) this.terminal?.paste(text);
      });
      return false;
    }

    // Shift+Enter sends \n (LF) so interactive agents accept multiline prompts
    // without submitting immediately, matching herdr-mobile.
    if (event.type === 'keydown' && this.stream?.isRunning && event.key === 'Enter'
      && event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey) {
      this.stream.sendInput('\n');
      event.preventDefault();
      return false;
    }

    if (event.type === 'keydown') {
      const step = this.matchTabSwitchKey(event);
      if (step !== 0) {
        event.preventDefault();
        event.stopPropagation?.();
        this.stepTab(step);
        return false;
      }
    }
    return true;
  }

  private matchTabSwitchKey(event: KeyboardEvent): 1 | -1 | 0 {
    const keybind = this.plugin.settings?.tabSwitchKeybind ?? 'alt-arrows';
    if (keybind === 'off' || event.metaKey) return 0;

    if (keybind === 'ctrl-page') {
      if (event.ctrlKey && !event.shiftKey && !event.altKey) {
        if (event.key === 'PageUp') return -1;
        if (event.key === 'PageDown') return 1;
      }
      return 0;
    }

    const dir = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (dir === 0) return 0;

    const matchesMods =
      keybind === 'alt-arrows' ? event.altKey && !event.ctrlKey && !event.shiftKey
      : keybind === 'ctrl-shift-arrows' ? event.ctrlKey && event.shiftKey && !event.altKey
      : event.ctrlKey && event.altKey && !event.shiftKey; // 'ctrl-alt-arrows'

    return matchesMods ? dir : 0;
  }

  private stepTab(step: 1 | -1) {
    const convs = this.plugin.getConversations();
    if (convs.length === 0) return;
    const idx = convs.findIndex((c) => c.tab_id === this.currentTabId);
    const nextIdx = idx === -1 ? (step > 0 ? 0 : convs.length - 1) : (idx + step + convs.length) % convs.length;
    this.switchToTab(convs[nextIdx]);
  }

  private getStatusBarOverlap(): number {
    const statusBar = document.querySelector('.status-bar');
    if (!statusBar) return 0;
    const sbRect = statusBar.getBoundingClientRect();
    if (sbRect.height === 0 || sbRect.width === 0) return 0;

    const termRect = this.terminalContainerEl?.getBoundingClientRect();
    if (!termRect || termRect.height === 0 || termRect.width === 0) return 0;

    // Check if the terminal container overlaps the status bar horizontally and vertically
    const overlapsX = termRect.right > sbRect.left && termRect.left < sbRect.right;
    const overlapsY = termRect.bottom > sbRect.top && termRect.top < sbRect.bottom;

    if (overlapsX && overlapsY) {
      return Math.max(0, Math.ceil(termRect.bottom - sbRect.top));
    }
    return 0;
  }

  private handleResize() {
    if (!this.terminal || !this.terminalContainerEl) return;
    try {
      const statusBar = document.querySelector('.status-bar');
      if (statusBar && !this.statusBarObserved) {
        this.statusBarObserved = true;
        this.resizeObserver?.observe(statusBar);
      }

      const overlap = this.getStatusBarOverlap();
      const currentPb = parseFloat(this.terminalContainerEl.style.paddingBottom) || 0;
      const targetPb = overlap > 0 ? overlap + 2 : 0;
      if (Math.abs(targetPb - currentPb) >= 1) {
        this.terminalContainerEl.style.paddingBottom = targetPb > 0 ? `${targetPb}px` : '';
      }

      // xterm internals: the cell size its renderer measured, to fit the pane exactly.
      const core = (this.terminal as Terminal & {
        _core?: { _renderService?: { dimensions?: { css: { cell: { width: number; height: number } } }; clear?: () => void } };
      })._core;
      const dims = core?._renderService?.dimensions;
      if (dims && dims.css.cell.width > 0 && dims.css.cell.height > 0) {
        const basePaddingX = 16;
        const availableWidth = Math.max(0, this.terminalContainerEl.clientWidth - basePaddingX);
        const style = window.getComputedStyle(this.terminalContainerEl);
        const paddingY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
        const availableHeight = Math.max(0, this.terminalContainerEl.clientHeight - paddingY);
        const cols = Math.max(10, Math.floor(availableWidth / dims.css.cell.width));
        const rows = Math.max(5, Math.floor(availableHeight / dims.css.cell.height));

        // Center the terminal canvas symmetrically by balancing remaining horizontal space
        if (this.terminalContainerEl.clientWidth > 0) {
          const usedWidth = cols * dims.css.cell.width;
          const totalPadX = Math.max(basePaddingX, this.terminalContainerEl.clientWidth - usedWidth);
          const padLeft = Math.floor(totalPadX / 2);
          const padRight = totalPadX - padLeft;
          const currentPl = parseFloat(this.terminalContainerEl.style.paddingLeft) || 0;
          const currentPr = parseFloat(this.terminalContainerEl.style.paddingRight) || 0;
          if (Math.abs(padLeft - currentPl) >= 1) {
            this.terminalContainerEl.style.paddingLeft = `${padLeft}px`;
          }
          if (Math.abs(padRight - currentPr) >= 1) {
            this.terminalContainerEl.style.paddingRight = `${padRight}px`;
          }
        }

        if (this.terminal.cols !== cols || this.terminal.rows !== rows) {
          core._renderService?.clear?.();
          this.terminal.resize(cols, rows);
        }
      } else if (this.fitAddon) {
        this.fitAddon.fit();
      }
      if (this.stream) {
        this.stream.resize(this.terminal.cols, this.terminal.rows);
      }
    } catch {
      // Not rendered yet (hidden view): the next resize fits it.
    }
  }

  private openTerminalLink(raw: string, newLeaf: boolean | 'tab', shown = '') {
    let target = raw.trim();
    if (target.startsWith('file://')) {
      try {
        target = decodeURIComponent(new URL(target).pathname);
      } catch {
        target = target.replace(/^file:\/\//, '');
      }
      target += shown.trim().match(/:\d+(?=(?::\d+)?$)/)?.[0] ?? '';
      const vaultPath = this.plugin.getVaultFolderPath();
      if (vaultPath && target.startsWith(vaultPath)) {
        target = target.slice(vaultPath.length).replace(/^[/\\]+/, '');
      }
    } else if (/^https?:\/\//i.test(target)) {
      window.open(target);
      return;
    }

    let clean = target.replace(/^[*_`"'(<[]+|[*_`"')>:,\]]+$/g, '');
    let lineNumber: number | undefined;
    const lineMatch = clean.match(/^(.+?):(\d+)(?::\d+)?$/);
    if (lineMatch) {
      clean = lineMatch[1];
      lineNumber = parseInt(lineMatch[2], 10);
    }

    if (clean) {
      const openState = lineNumber !== undefined ? { eState: { line: Math.max(0, lineNumber - 1) } } : undefined;
      void this.plugin.app.workspace.openLinkText(clean, '', newLeaf, openState);
    }
  }

  public renderTabs() {
    if (!this.tabBarEl) return;
    this.tabBarEl.empty();

    const convs = this.plugin.getConversations();
    const offering = this.plugin.wantsSkillOffer();
    if (this.currentTabId === SKILL_OFFER_TAB && !offering) this.currentTabId = null;
    this.skillOfferEl?.toggle(this.currentTabId === SKILL_OFFER_TAB);

    const isEmpty = convs.length === 0 && !offering;
    this.tabBarEl.toggle(!isEmpty);
    this.emptyStateEl?.toggle(isEmpty);
    this.terminalContainerEl?.toggleClass('is-empty', isEmpty);
    if (isEmpty) return;

    if (offering) {
      const isActive = this.currentTabId === SKILL_OFFER_TAB;
      const tabEl = this.tabBarEl.createDiv({ cls: `herdr-tab-item ${isActive ? 'is-active' : ''}` });
      tabEl.createDiv({ cls: 'herdr-tab-inner' }).createDiv({ cls: 'herdr-tab-label', text: 'Agent skill' });
      tabEl.setAttribute('role', 'tab');
      tabEl.setAttribute('aria-selected', isActive ? 'true' : 'false');
      tabEl.addEventListener('click', () => {
        this.currentTabId = SKILL_OFFER_TAB;
        this.renderTabs();
      });
    }

    // Auto-select first tab if none active
    if (this.currentTabId !== SKILL_OFFER_TAB && convs.length > 0 && (!this.currentTabId || !convs.some((c) => c.tab_id === this.currentTabId))) {
      this.currentTabId = convs[0].tab_id;
      this.currentPaneId = convs[0].pane_id;
      this.plugin.markTabSeen?.(convs[0]);
      this.attachToPane(convs[0].pane_id);
    }

    if (convs.length > 0) {
      const listEl = this.tabBarEl.createDiv({ cls: 'herdr-tab-list' });

      for (let idx = 0; idx < convs.length; idx++) {
      const c = convs[idx];
      const isActive = c.tab_id === this.currentTabId;
      const tabEl = listEl.createDiv({
        cls: `herdr-tab-item ${isActive ? 'is-active' : ''}`
      });

      const innerEl = tabEl.createDiv({ cls: 'herdr-tab-inner' });

      // Agent logo (or terminal icon for shells): a spinner while working, a slow sky one while monitoring, a corner badge when done/blocked.
      const agent = (c.agent || '').toLowerCase();
      const logo = AGENT_LOGOS.find((l) => l.names.some((n) => agent.includes(n)));
      const statusEl = innerEl.createDiv({ cls: `herdr-tab-status status-${c.status}` });
      statusEl.setAttribute('role', 'img');
      statusEl.setAttribute('aria-label', `Status: ${c.status}`);
      const iconEl = statusEl.createSpan({ cls: 'herdr-tab-icon' });
      if (logo) {
        iconEl.appendChild(new DOMParser().parseFromString(logo.svg, 'image/svg+xml').documentElement);
        if (logo.tint) iconEl.style.color = logo.tint;
      } else {
        setIcon(iconEl, 'terminal');
      }
      if (c.status === 'working') {
        statusEl.createSpan({ cls: 'herdr-status-spinner' }).setAttribute('aria-hidden', 'true');
      } else if (c.status === 'monitoring') {
        statusEl.createSpan({ cls: 'herdr-status-ring status-monitoring' }).setAttribute('aria-hidden', 'true');
      } else if (c.status === 'done' || c.status === 'blocked') {
        statusEl.createSpan({ cls: `herdr-status-badge status-${c.status}` }).setAttribute('aria-hidden', 'true');
      }

      // Tab label
      innerEl.createDiv({ cls: 'herdr-tab-label', text: c.label });

      // Close button (x) — native clickable-icon styling with Lucide 'x'
      const closeBtn = innerEl.createDiv({ cls: 'herdr-tab-close clickable-icon' });
      closeBtn.setAttribute('role', 'button');
      closeBtn.setAttribute('aria-label', `Close ${c.label}`);
      setIcon(closeBtn, 'x');

      closeBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void this.plugin.closeConversationTab(c);
      });

      tabEl.setAttribute('role', 'tab');
      tabEl.setAttribute('aria-selected', isActive ? 'true' : 'false');
      tabEl.setAttribute('aria-label', `${c.label}, ${c.status}${isActive ? ', active' : ''}`);
      tabEl.setAttribute('title', c.label);
      tabEl.setAttribute('tabindex', '0');

      // Keyboard activation (Enter/Space) and Arrow navigation for a11y
      tabEl.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          this.switchToTab(c);
        } else if (e.key === 'ArrowRight') {
          const next = tabEl.nextElementSibling as HTMLElement | null;
          if (next && next.classList.contains('herdr-tab-item')) {
            e.preventDefault();
            next.focus();
          }
        } else if (e.key === 'ArrowLeft') {
          const prev = tabEl.previousElementSibling as HTMLElement | null;
          if (prev && prev.classList.contains('herdr-tab-item')) {
            e.preventDefault();
            prev.focus();
          }
        }
      });

      // Tab selection
      tabEl.addEventListener('click', (e) => {
        if (closeBtn.contains(e.target as Node)) return;
        this.switchToTab(c);
      });

      // Drag-and-drop tab reordering (only when multiple tabs exist)
      const canReorder = convs.length > 1;
      if (canReorder) {
        tabEl.setAttribute('draggable', 'true');

        tabEl.addEventListener('dragstart', (e) => {
          if (e.dataTransfer) {
            e.dataTransfer.setData('application/x-herdr-tab', c.tab_id);
            e.dataTransfer.setData('text/plain', c.tab_id);
            e.dataTransfer.effectAllowed = 'move';
          }
          tabEl.addClass('is-dragging');
        });

        tabEl.addEventListener('dragend', () => {
          tabEl.removeClass('is-dragging');
          listEl.querySelectorAll('.herdr-tab-item').forEach((el) => {
            el.removeClass('drop-target-left');
            el.removeClass('drop-target-right');
          });
        });

        tabEl.addEventListener('dragover', (e) => {
          if (tabEl.classList.contains('is-dragging')) return;
          e.preventDefault();
          if (e.dataTransfer) {
            e.dataTransfer.dropEffect = 'move';
          }
          const rect = tabEl.getBoundingClientRect();
          const midX = rect.left + rect.width / 2;
          if (e.clientX < midX) {
            tabEl.addClass('drop-target-left');
            tabEl.removeClass('drop-target-right');
          } else {
            tabEl.addClass('drop-target-right');
            tabEl.removeClass('drop-target-left');
          }
        });

        tabEl.addEventListener('dragleave', () => {
          tabEl.removeClass('drop-target-left');
          tabEl.removeClass('drop-target-right');
        });

        tabEl.addEventListener('drop', (e) => {
          e.preventDefault();
          const fromTabId = e.dataTransfer?.getData('application/x-herdr-tab')
            || e.dataTransfer?.getData('text/plain');
          tabEl.removeClass('drop-target-left');
          tabEl.removeClass('drop-target-right');
          if (!fromTabId || fromTabId === c.tab_id) return;

          const rect = tabEl.getBoundingClientRect();
          const isBefore = e.clientX < rect.left + rect.width / 2;
          void this.plugin.reorderTab(fromTabId, c.tab_id, isBefore);
        });
      }

      // Middle click to close tab (matches Obsidian tab behavior)
      tabEl.addEventListener('auxclick', (e) => {
        if (e.button === 1) {
          e.preventDefault();
          void this.plugin.closeConversationTab(c);
        }
      });

      // Tab context menu (Rename, Close)
      tabEl.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const menu = new Menu();
        menu.addItem((item) => {
          item.setTitle('Rename tab')
            .setIcon('pencil')
            .onClick(() => {
              this.plugin.promptRename(c);
            });
        });
        if (idx > 0) {
          menu.addItem((item) => {
            item.setTitle('Move left')
              .setIcon('arrow-left')
              .onClick(() => {
                void this.plugin.reorderTab(c.tab_id, convs[idx - 1].tab_id, true);
              });
          });
        }
        if (idx < convs.length - 1) {
          menu.addItem((item) => {
            item.setTitle('Move right')
              .setIcon('arrow-right')
              .onClick(() => {
                void this.plugin.reorderTab(c.tab_id, convs[idx + 1].tab_id, false);
              });
          });
        }
        menu.addItem((item) => {
          item.setTitle('Close tab')
            .setIcon('trash')
            .onClick(() => {
              void this.plugin.closeConversationTab(c);
            });
        });
        menu.showAtMouseEvent(e);
      });

      // Double-click to rename
      innerEl.addEventListener('dblclick', (e) => {
        if (closeBtn.contains(e.target as Node)) return;
        e.stopPropagation();
        this.plugin.promptRename(c);
      });

    }
  }

    // Tab action on the right: native new-tab button with Lucide 'plus'
    const actionsEl = this.tabBarEl.createDiv({ cls: 'herdr-tab-actions' });
    const addTabBtn = actionsEl.createDiv({ cls: 'herdr-action-btn clickable-icon' });
    addTabBtn.setAttribute('role', 'button');
    addTabBtn.setAttribute('aria-label', 'New terminal tab');
    setIcon(addTabBtn, 'plus');
    addTabBtn.addEventListener('click', (e) => {
      const agents = this.plugin.getInstalledAgents?.() ?? [];
      if (agents.length === 0) {
        void this.plugin.newShellTab();
        return;
      }
      const menu = new Menu();
      menu.addItem((item) => {
        item.setTitle('Terminal')
          .setIcon('terminal')
          .onClick(() => {
            void this.plugin.newShellTab();
          });
      });
      menu.addSeparator();
      for (const kind of agents) {
        menu.addItem((item) => {
          item.setTitle(kind)
            .setIcon(agentIcon(kind) ?? 'bot')
            .onClick(() => {
              void this.plugin.startAgentConversation(kind);
            });
        });
      }
      const rect = addTabBtn.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) {
        menu.showAtPosition({ x: rect.left, y: rect.bottom });
      } else {
        menu.showAtMouseEvent(e);
      }
    });
    this.fitTabs();
  }

  /**
   * Squeezes the tabs when each would get under 100px (close buttons go, inactive tabs show only their
   * icon, which still carries the status), then brings the active tab into view. Judged from the bar's
   * width and the tab count, not the tabs' own widths, which squeezing changes.
   */
  private fitTabs() {
    const listEl = this.tabBarEl?.querySelector<HTMLElement>('.herdr-tab-list');
    if (!listEl) return;
    const actions = this.tabBarEl.querySelector<HTMLElement>('.herdr-tab-actions');
    const room = this.tabBarEl.clientWidth - (actions?.offsetWidth ?? 0);
    const count = listEl.childElementCount;
    this.tabBarEl.toggleClass('is-compact', room > 0 && count > 0 && room / count < 100);
    listEl.querySelector<HTMLElement>('.herdr-tab-item.is-active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }

  /**
   * The wheel over the tab bar switches tabs, as in herdr-app: one per notch. A touchpad or smooth-scrolling
   * mouse sends many small events per gesture: the first 20px switch one tab, then one per further 60px,
   * at most one every 100ms so each shows. A pause or a turn starts a new gesture.
   */
  private wheelTabs(e: WheelEvent) {
    const delta = Math.abs(e.deltaY) >= Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
    if (delta === 0) return;
    e.preventDefault();
    const step = Math.sign(delta);
    if (e.deltaMode === WheelEvent.DOM_DELTA_PIXEL) {
      const s = this.swipe, now = Date.now();
      if (now - s.at > 250 || delta * s.acc < 0) Object.assign(s, { acc: 0, steps: 0 });
      s.at = now;
      s.acc += delta;
      const need = s.steps ? 60 : 20;
      if (Math.abs(s.acc) < need || now - s.last < 100) return;
      s.acc -= Math.sign(s.acc) * need;
      s.steps++;
      s.last = now;
    }
    const convs = this.plugin.getConversations();
    const target = convs[convs.findIndex((c) => c.tab_id === this.currentTabId) + step];
    if (target) this.switchToTab(target);
  }

  private markActiveTabSeen() {
    if (!this.currentTabId) return;
    const conv = this.plugin.getConversations().find((c) => c.tab_id === this.currentTabId);
    if (conv && this.plugin.markTabSeen?.(conv)) {
      this.renderTabs();
    }
  }

  public switchToTab(conv: Conversation) {
    const marked = this.plugin.markTabSeen?.(conv) ?? false;
    const streamAlive = !!this.stream?.isRunning && !this.streamErrored;
    const isSameTab = this.currentTabId === conv.tab_id && this.currentPaneId === conv.pane_id;
    if (isSameTab && streamAlive) {
      if (marked) this.renderTabs();
      return;
    }
    // Same tab but stream dead/errored: force re-attach.
    this.currentTabId = conv.tab_id;
    this.currentPaneId = conv.pane_id;
    this.currentDetectedBg = null;
    this.renderTabs();
    this.updateDetectedBackground();
    this.attachToPane(conv.pane_id, true);
  }

  public focusPane(paneId: string) {
    const convs = this.plugin.getConversations();
    const target = convs.find((c) => c.pane_id === paneId);
    if (target) {
      this.switchToTab(target);
    } else {
      this.attachToPane(paneId);
    }
  }

  private detachStream() {
    if (this.stream) {
      this.stream.close();
      this.stream = null;
    }
  }

  private attachToPane(paneId: string, force = true) {
    if (!force && this.currentPaneId === paneId && this.stream?.isRunning) {
      return;
    }
    this.currentPaneId = paneId;
    this.streamErrored = false;
    this.detachStream();

    if (!this.terminal) return;

    this.terminal.reset();
    this.handleResize();
    const cols = this.terminal.cols || 80;
    const rows = this.terminal.rows || 24;

    this.stream = this.plugin.createTerminalStream(paneId, {
      onData: (data) => {
        this.terminal?.write(data);
      },
      onExit: (code) => {
        this.streamErrored = true;
        this.terminal?.write(`\r\n[Herdr stream closed (code ${code}) — click the tab to reconnect]\r\n`);
      },
      onError: (err) => {
        this.streamErrored = true;
        this.terminal?.write(`\r\n\x1b[31m[Herdr Error: ${err}]\x1b[0m\r\n`);
      }
    }, { bg: hexColor(this.baseTheme.background), fg: hexColor(this.baseTheme.foreground) });

    this.stream.start(cols, rows);
  }

  private handleDrop(e: DragEvent) {
    this.send(() => this.resolveDropPayload(e));
  }

  /** Points the active tab's agent at lines `start`-`end` (1-based) of a vault file, or a file/folder path. */
  public sendReference(path: string, start?: number, end?: number) {
    this.send(() => this.formatPath(path, start, end));
  }

  private send(resolve: () => string | null) {
    if (!this.stream?.isRunning) {
      new Notice('No active herdr terminal tab to drop into.');
      return;
    }

    const payload = resolve();
    if (!payload) return;

    this.stream.sendInput(payload);
    this.terminal?.focus();
  }

  /** A file mention in the active agent's own syntax, optionally pointing at lines `start`-`end` (1-based). */
  private formatPath(p: string, start?: number, end?: number): string {
    const agent = this.plugin.getConversations().find((c) => c.tab_id === this.currentTabId)?.agent ?? null;
    const lines = start === undefined ? '' : start === end ? `${start}` : `${start}-${end}`;
    const colon = lines && `:${lines}`;
    const hashL = lines && `#L${lines}`;
    const quote = (s: string) => (p.includes(' ') ? `"${s}"` : s);
    if (!agent) return `${quote(p)}${colon} `;

    switch (agent) {
      // Codex's @ menu inserts a bare path; the @ is only the trigger character. No range syntax: path:line is its convention.
      case 'codex':
        return `${quote(p)}${colon} `;
      // Copilot and grok attach @path:10-20; agy has no range syntax and reads it as text.
      case 'agy':
      case 'copilot':
      case 'grok':
        return `@${p}${colon} `;
      // opencode's own VS Code extension sends @path#L10-20.
      case 'opencode':
        return `@${p}${hashL} `;
      // pi quotes paths with spaces and has no range syntax.
      case 'pi':
        return `@${quote(p)}${colon} `;
      // Claude (and unknown harnesses) parse @path#L10-20, with the range inside the quotes.
      default:
        return `@${quote(p + hashL)} `;
    }
  }


  private resolveDropPayload(e: DragEvent): string | null {

    // 1. Check Obsidian's internal DragManager (dragging from File Explorer)
    // Obsidian internals: what its file explorer is dragging.
    const draggable = (this.plugin.app as App & {
      dragManager?: {
        draggable?: {
          type: string;
          file?: { path: string };
          files?: { path: string }[];
          folder?: { path: string };
          folders?: { path: string }[];
        };
      };
    }).dragManager?.draggable;
    if (draggable) {
      if (draggable.type === 'file' && draggable.file?.path) {
        return this.formatPath(draggable.file.path);
      }
      if (draggable.type === 'folder') {
        const folder = draggable.folder ?? draggable.file;
        if (folder?.path) {
          const p = folder.path.endsWith('/') ? folder.path : `${folder.path}/`;
          return this.formatPath(p);
        }
      }
      if (draggable.type === 'files' && Array.isArray(draggable.files)) {
        const paths = draggable.files.filter((f) => f?.path).map((f) => {
          const isFolder = f instanceof TFolder || 'children' in f;
          const p = isFolder && !f.path.endsWith('/') ? `${f.path}/` : f.path;
          return this.formatPath(p);
        });
        if (paths.length > 0) return paths.join('');
      }
      if (draggable.type === 'folders' && Array.isArray(draggable.folders)) {
        const paths = draggable.folders.filter((f) => f?.path).map((f) => {
          const p = f.path.endsWith('/') ? f.path : `${f.path}/`;
          return this.formatPath(p);
        });
        if (paths.length > 0) return paths.join('');
      }
    }

    // 2. Check plain text (dragged selection from editor or reading view)
    const text = e.dataTransfer?.getData('text/plain');
    return text ? this.resolveTextPayload(text) : null;
  }

  private resolveTextPayload(text: string): string {
    // Check if it's an internal Obsidian wikilink: [[Target]] or [[Target#Heading]] or [[Target|Alias]]
    const linkMatch = text.match(/^\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|[^\]]+)?\]\]$/);
    if (linkMatch) {
      const linkTarget = linkMatch[1];
      const subpath = linkMatch[2];
      const dest: TAbstractFile | null = this.plugin.app.metadataCache.getFirstLinkpathDest(linkTarget, '')
        ?? this.plugin.app.vault?.getFolderByPath?.(linkTarget)
        ?? this.plugin.app.vault?.getAbstractFileByPath?.(linkTarget)
        ?? null;
      if (dest instanceof TFile) {
        const fileRef = subpath ? `${dest.path}#${subpath}` : dest.path;
        return this.formatPath(fileRef);
      }
      if (dest instanceof TFolder) {
        const folderPath = dest.path.endsWith('/') ? dest.path : `${dest.path}/`;
        return this.formatPath(folderPath);
      }
      const fallback = linkTarget.endsWith('.md') ? linkTarget : `${linkTarget}.md`;
      const fileRef = subpath ? `${fallback}#${subpath}` : fallback;
      return this.formatPath(fileRef);
    }

    // Raw text / paragraph: wrap in bracketed paste if multiline to avoid premature execution
    if (text.includes('\n') || text.includes('\r')) {
      return `\x1b[200~${text}\x1b[201~`;
    }
    return text;
  }
}
