import { execFile, spawn } from 'child_process';
import type { Conversation } from './resolver';

export type AgentStatus = 'idle' | 'working' | 'blocked' | 'monitoring' | 'done' | 'unknown';

export const HARNESS_KINDS = [
  'agy',
  'amp',
  'claude',
  'codex',
  'copilot',
  'cursor',
  'devin',
  'gemini',
  'grok',
  'kimi',
  'kiro',
  'maki',
  'opencode',
  'pi',
  'qwen'
] as const;
export type HarnessKind = (typeof HARNESS_KINDS)[number];

/** The command that starts an agent, where it isn't the agent's own name. */
export const AGENT_COMMANDS: Partial<Record<string, string>> = { cursor: 'cursor-agent', kiro: 'kiro-cli' };

/**
 * The labels that make a terminal one of this plugin's tabs. Herdr's window shows only terminals with
 * its own `herdr.space` / `herdr.tab` labels, so these stay out of it.
 */
export const VAULT_LABEL = 'obsidian.vault';
export const NAME_LABEL = 'obsidian.tab';

/** Frame kinds on a stream channel. */
export const DATA = 0, CREDIT = 1, CLOSE = 2, RESIZE = 3;

export type FrameHandler = (kind: number, payload: Uint8Array) => void;

/** herdr-core's own way to reach itself: it may not be on the PATH Obsidian was started with. */
const CONNECT = 'p=$(command -v herdr-core) || p=$HOME/.local/bin/herdr-core; '
  + '[ -x "$p" ] || { echo "herdr-core is not installed" >&2; exit 127; }; exec "$p" connect';

interface HcTerminal {
  address: string;
  state?: string;
  created_ms?: number;
  title?: string;
  cwd?: string;
  pid?: number;
  foreground?: { name?: string; pid?: number } | null;
  status?: { app?: string; state?: string; msg?: string } | null;
  records?: Record<string, { state?: string }>;
  labels?: Record<string, string>;
  turn?: number;
}

/**
 * A terminal's status as Herdr shows it: `error` needs you, an unseen turn is `done`, and background work
 * keeps it `monitoring`: a record still working (Claude Code's background shells), or [busy] (see [busyTerminals]).
 */
export function statusOf(t: HcTerminal, busy = false): AgentStatus {
  const state = t.status?.state;
  const records = Object.values(t.records ?? {});
  if ((state === 'idle' || state === 'done') && (busy || records.some((r) => r?.state === 'working'))) {
    return 'monitoring';
  }
  if (state === 'working' && (t.status?.msg ?? '').toLowerCase().includes('still running')) {
    return 'monitoring';
  }
  if ((state === 'idle' || state === 'done') && typeof t.turn === 'number') {
    const seenRaw = t.labels?.['herdr.seen'];
    const seen = seenRaw !== undefined ? Number(seenRaw) : 0;
    if (!Number.isNaN(seen)) return t.turn > seen ? 'done' : 'idle';
  }
  if (!state) return 'unknown';
  return state === 'error' ? 'blocked' : (state as AgentStatus);
}

/**
 * A terminal's title worth naming its tab by, as herdr-app's tabs pick it: without a leading status glyph
 * (spinner, ✳, `[ ! ]`) or agent prefix/suffix, and empty when it only says where the shell is (a path,
 * `user@host`), repeats the folder or agent, or is a generic placeholder.
 */
export function cleanTitle(raw?: string, cwd?: string, agent?: string | null): string {
  const trimmed = (raw ?? '').trim();
  // Keeps a leading bracket or quote, which belongs to the title.
  const title = trimmed.replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}"']+/u, '').replace(/^\[ [!.] \] /, '')
    .replace(/^OC \| /, '').replace(/ - grok$/, '').trim();
  // The glyph strip above would eat a path's leading ~ or /: test the title with only its status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test(trimmed.replace(/^[^\p{L}\p{N}~/]+/u, ''));
  const folder = cwd ? cwd.replace(/\/+$/, '').split('/').pop() ?? '' : '';
  if (!title || path || title.includes('@') || title === 'Claude Code' || title === folder
    || (agent && title.toLowerCase() === agent.toLowerCase())) return '';
  return title;
}

/** A vault's tabs from its terminals: live ones, oldest first, named by custom label, terminal title, or agent. */
export function conversationsOf(terminals: HcTerminal[], busy: ReadonlySet<string> = new Set()): Conversation[] {
  return terminals
    .filter((t) => t.state !== 'finished')
    .sort((a, b) => (a.created_ms ?? 0) - (b.created_ms ?? 0))
    .map((t) => {
      const app = t.status ? t.status.app || t.foreground?.name || '' : '';
      const agent = app.split('-')[0] || null;
      const rawName = t.labels?.[NAME_LABEL];
      const customLabel = rawName && rawName !== 'shell' && rawName !== agent ? rawName : '';
      const label = customLabel || cleanTitle(t.title, t.cwd, agent) || agent || 'shell';
      const seenRaw = t.labels?.['herdr.seen'];
      const seen = seenRaw !== undefined ? Number(seenRaw) : NaN;
      return {
        tab_id: t.address,
        pane_id: t.address,
        agent,
        status: statusOf(t, busy.has(t.address)),
        label,
        running: true,
        ...(typeof t.turn === 'number' ? { turn: t.turn } : {}),
        ...(!Number.isNaN(seen) ? { seen } : {})
      };
    });
}

/**
 * The idle or done agents with a command of theirs still running, as herdr-agents-plus finds them. OpenCode
 * ends its turn, saying idle, while a command it started runs on in a service every OpenCode shares, outside
 * the terminal's process tree; but herdr-core gives each process started from a terminal its HC_TERMINAL_ID.
 * A terminal is busy while a process with its id runs that isn't its shell, its agent, a helper named after
 * the agent (opencode-pty), a shell, an MCP or language server or a JS runtime. Claude Code reports its own
 * background work. Linux only: it reads /proc.
 */
export async function busyTerminals(terminals: HcTerminal[]): Promise<Set<string>> {
  const busy = new Set<string>();
  const quiet = terminals.filter((t) => (t.status?.state === 'idle' || t.status?.state === 'done')
    && t.status.app && !t.status.app.startsWith('claude'));
  if (!quiet.length || process.platform !== 'linux') return busy;
  const out = await new Promise<string>((resolve) => execFile('sh', ['-c',
    "grep -a -o -z '^HC_TERMINAL_ID=[^[:space:]]*' /proc/[0-9]*/environ 2>/dev/null | tr '\\0' '\\n'; ps -eo pid=,stat=,args="],
  (_err, stdout) => resolve(stdout ?? '')));
  const procs = new Map<number, { stat: string; args: string }>();
  for (const m of out.matchAll(/^\s*(\d+)\s+(\S+)\s+(.*)$/gm)) procs.set(+m[1], { stat: m[2], args: m[3] });
  for (const m of out.matchAll(/^\/proc\/(\d+)\/environ:HC_TERMINAL_ID=(\S+)$/gm)) {
    const t = quiet.find((q) => q.address === m[2]);
    const pid = +m[1];
    const p = procs.get(pid);
    if (!t || !p || pid === t.pid || pid === t.foreground?.pid || p.stat.startsWith('Z')) continue;
    const base = (p.args.split(' ')[0].split('/').pop() ?? '').toLowerCase();
    const stem = (t.foreground?.name ?? '').toLowerCase();
    const helper = (stem && base.startsWith(stem)) || /mcp/i.test(p.args)
      || /^(node|npm|npx|bun|deno|bash|zsh|sh|fish|clangd|gopls|rust-analyzer|pylsp|jdtls|zls)$/.test(base)
      || /-(language-server|langserver|lsp|ls)$/.test(base);
    if (!helper) busy.add(t.address);
  }
  return busy;
}

/**
 * herdr-core on this machine, through `herdr-core connect` in framed mode: JSON-RPC on channel 0, and
 * each terminal stream or event subscription on a channel of its own. Every frame is
 * `[channel u32 LE][kind u8][len u32 LE][payload]`. Connects on first use and after a drop.
 */
export class HerdrClient {
  private proc: ReturnType<typeof spawn> | null = null;
  private ready: Promise<void> | null = null;
  private calls = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private streams = new Map<number, FrameHandler>();
  /** Frames for a channel nobody listens to yet: they can come with the reply that opens it. */
  private early = new Map<number, [number, Uint8Array][]>();
  private gone = new Set<number>();
  private nextId = 0;
  private buf = new Uint8Array(0);
  private framed = false;
  private closed = false;

  /** Starts `herdr-core connect` and says hello; shared by every call until the connection drops. */
  private connect(): Promise<void> {
    if (this.ready !== null) return this.ready;
    if (this.closed) return Promise.reject(new Error('closed'));
    return (this.ready = this.start());
  }

  private async start(): Promise<void> {
    const proc = spawn('/bin/sh', ['-c', CONNECT]);
    this.proc = proc;
    this.buf = new Uint8Array(0);
    this.framed = false;
    let stderr = '';
    proc.stderr?.on('data', (d: Uint8Array) => (stderr += text(d)));
    proc.stdout?.on('data', (d: Uint8Array) => this.read(d));
    const drop = (why: string) => {
      if (this.proc !== proc) return;
      this.proc = null;
      this.ready = null;
      this.drop(why || stderr.trim() || 'herdr-core closed the connection');
    };
    proc.on('error', (e) => drop(e.message));
    proc.on('exit', () => drop(''));
    await new Promise<void>((resolve, reject) => {
      this.calls.set(0, { resolve: () => resolve(), reject });
      proc.stdin?.write(JSON.stringify({ jsonrpc: '2.0', id: 0, method: 'hello', params: { generation: 1, framed: true } }) + '\n');
    });
  }

  private read(chunk: Uint8Array) {
    const all = new Uint8Array(this.buf.length + chunk.length);
    all.set(this.buf);
    all.set(chunk, this.buf.length);
    this.buf = all;
    if (!this.framed) {
      const nl = this.buf.indexOf(10);
      if (nl < 0) return;
      this.framed = true;
      this.message(text(this.buf.subarray(0, nl)));
      this.buf = this.buf.subarray(nl + 1);
    }
    while (this.buf.length >= 9) {
      const head = new DataView(this.buf.buffer, this.buf.byteOffset, 9);
      const len = head.getUint32(5, true);
      if (this.buf.length < 9 + len) break;
      const channel = head.getUint32(0, true);
      const kind = this.buf[4];
      const payload = this.buf.subarray(9, 9 + len);
      this.buf = this.buf.subarray(9 + len);
      if (channel === 0) {
        this.message(text(payload));
        continue;
      }
      // Every byte taken lets the core send more.
      if (kind === DATA) this.send(channel, CREDIT, u32(payload.length));
      const on = this.streams.get(channel);
      if (on) on(kind, payload);
      else if (!this.gone.has(channel)) this.early.set(channel, [...(this.early.get(channel) ?? []), [kind, payload]]);
    }
  }

  private message(text: string) {
    let msg: { id?: number; result?: unknown; error?: { message?: string; data?: { kind?: string } } };
    try {
      msg = JSON.parse(text) as typeof msg;
    } catch {
      return;
    }
    const id = msg.id;
    const c = id === undefined ? undefined : this.calls.get(id);
    if (id === undefined || !c) return;
    this.calls.delete(id);
    // The error's `kind` (`not_found`, `unavailable`…) rides along for callers that tell them apart.
    if (msg.error) c.reject(Object.assign(new Error(msg.error.message || 'herdr-core error'), { kind: msg.error.data?.kind }));
    else c.resolve(msg.result);
  }

  private drop(why: string) {
    for (const c of this.calls.values()) c.reject(new Error(why));
    this.calls.clear();
    const streams = [...this.streams.values()];
    this.streams.clear();
    this.early.clear();
    this.gone.clear();
    for (const s of streams) s(CLOSE, new Uint8Array());
  }

  send(channel: number, kind: number, payload: Uint8Array) {
    const frame = new Uint8Array(9 + payload.length);
    const head = new DataView(frame.buffer);
    head.setUint32(0, channel, true);
    head.setUint8(4, kind);
    head.setUint32(5, payload.length, true);
    frame.set(payload, 9);
    this.proc?.stdin?.write(frame);
  }

  /** One herdr-core API call (`rpc.discover` lists them). */
  async call<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.connect();
    // Dropped between connecting and now: nothing would ever answer.
    if (!this.proc) throw new Error('herdr-core closed the connection');
    const id = ++this.nextId;
    return new Promise<T>((resolve, reject) => {
      this.calls.set(id, { resolve: (v) => resolve(v as T), reject });
      this.send(0, DATA, new TextEncoder().encode(JSON.stringify({ jsonrpc: '2.0', id, method, params })));
    });
  }

  /** Takes [channel]'s frames until it closes; a CLOSE frame also comes when the connection drops. */
  listen(channel: number, onFrame: FrameHandler) {
    this.streams.set(channel, onFrame);
    for (const [kind, payload] of this.early.get(channel) ?? []) onFrame(kind, payload);
    this.early.delete(channel);
  }

  /** Lets go of [channel], telling the core unless it already closed. */
  forget(channel: number, tell = true) {
    if (tell) this.send(channel, CLOSE, new Uint8Array());
    this.streams.delete(channel);
    this.early.delete(channel);
    this.gone.add(channel);
  }

  /** [vault]'s tabs: the terminals labelled with it. */
  async tabs(vault: string): Promise<Conversation[]> {
    const list = await this.call<{ terminals: HcTerminal[] }>('terminal.list', { labels: { [VAULT_LABEL]: vault } });
    return conversationsOf(list.terminals, await busyTerminals(list.terminals));
  }

  /**
   * A new tab for [vault]: a shell in [folder], kept by herdr-core when Obsidian closes, gone once it
   * exits. Returns the terminal's address.
   */
  async createTab(vault: string, name: string, folder: string, display: Record<string, string | undefined>): Promise<string> {
    const t = await this.call<{ address: string }>('terminal.run', {
      cwd: folder,
      labels: { [VAULT_LABEL]: vault, [NAME_LABEL]: name, 'herdr.seen': '0' },
      keep: true,
      rm: true,
      no_parent: true,
      display
    });
    return t.address;
  }

  /** Types [line] and Enter into a tab once it is quiet, as a person would. */
  async typeLine(tabId: string, line: string): Promise<void> {
    await this.call('terminal.send', { terminal: tabId, text: line });
  }

  async renameTab(tabId: string, name: string): Promise<void> {
    await this.call('terminal.label', { terminal: tabId, labels: { [NAME_LABEL]: name } });
  }

  async markSeen(tabId: string, turn: number): Promise<void> {
    await this.call('terminal.label', { terminal: tabId, labels: { 'herdr.seen': String(turn) } });
  }

  /** Ends the tab's program; herdr-core then removes the terminal, sometimes before answering. */
  async closeTab(tabId: string): Promise<void> {
    try {
      await this.call('terminal.kill', { terminal: tabId });
    } catch (e) {
      if ((e as { kind?: string }).kind !== 'not_found') throw e;
    }
  }

  /**
   * Calls [onChange] on every change to [vault]'s terminals; resubscribes after a drop, backing off up
   * to a minute. Returns the unsubscribe.
   */
  subscribe(vault: string, onChange: () => void): () => void {
    let stopped = false;
    let channel: number | null = null;
    let timer = 0;
    let delay = 1000;
    const retry = () => {
      channel = null;
      if (stopped) return;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void start(), delay);
      delay = Math.min(delay * 2, 60000);
    };
    const start = async () => {
      try {
        const res = await this.call<{ channel: number }>('events.subscribe', { labels: { [VAULT_LABEL]: vault } });
        if (stopped) return this.forget(res.channel);
        channel = res.channel;
        delay = 1000;
        let partial = '';
        const decoder = new TextDecoder();
        this.listen(res.channel, (kind, payload) => {
          if (kind === CLOSE) return retry();
          if (kind !== DATA) return;
          const lines = (partial + decoder.decode(payload, { stream: true })).split('\n');
          partial = lines.pop() ?? '';
          if (lines.some((l) => l && (JSON.parse(l) as { method?: string }).method !== 'heartbeat')) onChange();
        });
        onChange();
      } catch {
        retry();
      }
    };
    void start();
    return () => {
      stopped = true;
      window.clearTimeout(timer);
      if (channel !== null) this.forget(channel);
    };
  }

  /** Ends the connection for good: nothing reconnects after this. */
  close() {
    this.closed = true;
    const proc = this.proc;
    this.proc = null;
    this.ready = null;
    this.drop('closed');
    proc?.kill();
  }
}

export function u32(n: number): Uint8Array {
  const b = new Uint8Array(4);
  new DataView(b.buffer).setUint32(0, n, true);
  return b;
}

function text(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}
