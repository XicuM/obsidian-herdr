// Minimal runtime stand-in for the `obsidian` module (aliased in vitest.config.mjs).
import { vi } from 'vitest';

export const Platform = { isDesktop: true, isMobile: false };

export const notices: string[] = [];
export class Notice {
  constructor(message: string) {
    notices.push(message);
  }
}

export const requestUrl = vi.fn();
export const normalizePath = (p: string) => p;

export class TAbstractFile {
  path: string = '';
}

export class TFile extends TAbstractFile {
  stat: { mtime: number; ctime: number; size: number };
  constructor(path: string, mtime: number) {
    super();
    this.path = path;
    this.stat = { mtime, ctime: mtime, size: 0 };
  }
}

export class TFolder extends TAbstractFile {
  children: any[] = [];
  constructor(path: string) {
    super();
    this.path = path;
  }
}

export class FileSystemAdapter {
  constructor(private basePath: string) {}
  getBasePath() {
    return this.basePath;
  }
}

export class Plugin {
  app: any;
  manifest: any;
  constructor(app: any, manifest: any) {
    this.app = app;
    this.manifest = manifest;
  }
  async loadData() {
    return null;
  }
  async saveData(_data: any) {}
  registerInterval(id: number) {
    return id;
  }
}

export class ItemView {
  leaf: any;
  containerEl: any;
  app: any;
  registerEvent(_ref: any) {}
  async setState(_state: any, _result: any) {}
  onPaneMenu(_menu: any, _source: string) {}
  constructor(leaf: any) {
    this.leaf = leaf;
  }
}

export class Modal {
  app: any;
  constructor(app: any) {
    this.app = app;
  }
}
export class FuzzySuggestModal<T> extends Modal {}
export class PluginSettingTab {}
export class Setting {}
export interface MockMenuItem {
  title?: string;
  icon?: string;
  separator?: boolean;
  click?: () => void;
}

export class Menu {
  static last: Menu | null = null;
  items: MockMenuItem[] = [];
  shownAt: unknown = null;

  constructor() {
    Menu.last = this;
  }

  addItem(cb: (item: { setTitle(t: string): any; setIcon(i: string): any; onClick(fn: () => void): any }) => void) {
    const entry: MockMenuItem = {};
    const builder = {
      setTitle(t: string) {
        entry.title = t;
        return builder;
      },
      setIcon(i: string) {
        entry.icon = i;
        return builder;
      },
      onClick(fn: () => void) {
        entry.click = fn;
        return builder;
      }
    };
    cb(builder);
    this.items.push(entry);
    return this;
  }

  addSeparator() {
    this.items.push({ separator: true });
    return this;
  }

  showAtPosition(pos: { x: number; y: number }) {
    this.shownAt = pos;
    return this;
  }

  showAtMouseEvent(evt: MouseEvent) {
    this.shownAt = evt;
    return this;
  }
}
export const setIcon = () => {};
export type App = any;
export type WorkspaceLeaf = any;
export const addIcon = () => {};
