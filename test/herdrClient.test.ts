// @vitest-environment jsdom
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import { conversationsOf, statusOf, HerdrClient, CLOSE, CREDIT, DATA } from '../src/herdrClient';

/** A stand-in for `herdr-core connect`: records what the client writes, and replies on request. */
class FakeCore extends EventEmitter {
  stdout = new EventEmitter();
  stderr = new EventEmitter();
  written: Uint8Array[] = [];
  killed = false;
  stdin = { write: (b: Uint8Array | string) => this.written.push(typeof b === 'string' ? new TextEncoder().encode(b) : b) };
  kill() {
    this.killed = true;
    this.emit('exit');
  }
  out(bytes: Uint8Array | string) {
    this.stdout.emit('data', typeof bytes === 'string' ? new TextEncoder().encode(bytes) : bytes);
  }
  /** The frames written after hello, decoded. */
  frames() {
    return this.written.slice(1).map((f) => {
      const v = new DataView(f.buffer, f.byteOffset);
      return { channel: v.getUint32(0, true), kind: f[4], payload: f.subarray(9) };
    });
  }
  calls() {
    return this.frames().filter((f) => f.channel === 0).map((f) => JSON.parse(new TextDecoder().decode(f.payload)) as { id: number; method: string; params: Record<string, unknown> });
  }
}

let cores: FakeCore[] = [];
vi.mock('child_process', () => {
  const spawn = () => {
    const c = new FakeCore();
    cores.push(c);
    return c;
  };
  return { spawn, default: { spawn } };
});

function frame(channel: number, kind: number, payload: Uint8Array | string): Uint8Array {
  const p = typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  const f = new Uint8Array(9 + p.length);
  const v = new DataView(f.buffer);
  v.setUint32(0, channel, true);
  v.setUint8(4, kind);
  v.setUint32(5, p.length, true);
  f.set(p, 9);
  return f;
}
const reply = (id: number, result: unknown) => frame(0, DATA, JSON.stringify({ jsonrpc: '2.0', id, result }));
const tick = () => new Promise((r) => setTimeout(r, 0));

/** A client past hello, with its fake core. */
async function connected() {
  const client = new HerdrClient();
  const before = cores.length;
  const pending = client.call('server.status');
  await vi.waitFor(() => expect(cores.length).toBe(before + 1));
  const core = cores.at(-1)!;
  core.out('{"jsonrpc":"2.0","id":0,"result":{"framed":true}}\n');
  await tick();
  core.out(reply(1, { ok: true }));
  await pending;
  return { client, core };
}

beforeEach(() => {
  cores = [];
});

describe('statusOf', () => {
  it("is herdr-core's state, with error as blocked, background work as monitoring, and an unseen finished turn as done", () => {
    expect(statusOf({ address: 't1' })).toBe('unknown');
    expect(statusOf({ address: 't1', status: { state: 'working' } })).toBe('working');
    expect(statusOf({ address: 't1', status: { state: 'error' } })).toBe('blocked');
    expect(statusOf({ address: 't1', status: { state: 'idle' }, records: { bg: { state: 'working' } } })).toBe('monitoring');
    expect(statusOf({ address: 't1', status: { state: 'working', msg: '1 shell still running' } })).toBe('monitoring');
    expect(statusOf({ address: 't1', status: { state: 'idle' } }, true)).toBe('monitoring');
    expect(statusOf({ address: 't1', status: { state: 'done' } }, true)).toBe('monitoring');
    expect(statusOf({ address: 't1', status: { state: 'idle' }, turn: 3, labels: { 'herdr.seen': '2' } })).toBe('done');
    expect(statusOf({ address: 't1', status: { state: 'idle' }, turn: 3, labels: { 'herdr.seen': '3' } })).toBe('idle');
    expect(statusOf({ address: 't1', status: { state: 'idle' }, turn: 1 })).toBe('done');
    expect(statusOf({ address: 't1', status: { state: 'idle' }, turn: 0 })).toBe('idle');
  });
});

describe('conversationsOf', () => {
  it('lists live terminals oldest first, named by label, a plain shell running an agent by the agent', () => {
    const convs = conversationsOf([
      { address: 't3', created_ms: 3, labels: { 'obsidian.tab': 'notes' }, status: { app: 'claude', state: 'working' } },
      { address: 't1', created_ms: 1, labels: { 'obsidian.tab': 'shell' }, status: { app: 'pi-coding-agent', state: 'idle' } },
      { address: 't2', created_ms: 2, labels: { 'obsidian.tab': 'shell' } },
      { address: 't4', created_ms: 4, state: 'finished', labels: { 'obsidian.tab': 'gone' } }
    ]);
    expect(convs).toEqual([
      { tab_id: 't1', pane_id: 't1', agent: 'pi', status: 'idle', label: 'pi', running: true },
      { tab_id: 't2', pane_id: 't2', agent: null, status: 'unknown', label: 'shell', running: true },
      { tab_id: 't3', pane_id: 't3', agent: 'claude', status: 'working', label: 'notes', running: true }
    ]);
  });

  it('uses cleaned terminal titles when no custom tab name was given, and tracks turn/seen', () => {
    const convs = conversationsOf([
      { address: 't1', created_ms: 1, labels: { 'obsidian.tab': 'claude' }, status: { app: 'claude', state: 'idle' }, title: 'Claude Code', turn: 2, labels2: {} } as any,
      { address: 't2', created_ms: 2, labels: { 'obsidian.tab': 'opencode' }, status: { app: 'opencode', state: 'working' }, title: 'OC | Refactor parser' },
      { address: 't3', created_ms: 3, labels: { 'obsidian.tab': 'grok' }, status: { app: 'grok', state: 'idle' }, title: 'Fix tests - grok', cwd: '/home/u/vault' },
      { address: 't4', created_ms: 4, labels: { 'obsidian.tab': 'codex', 'herdr.seen': '4' }, status: { app: 'codex', state: 'idle' }, title: 'vault', cwd: '/home/u/vault', turn: 5 },
      { address: 't5', created_ms: 5, labels: { 'obsidian.tab': 'custom' }, status: { app: 'claude', state: 'idle' }, title: 'Ignored title' }
    ]);
    expect(convs.map((c) => ({ id: c.tab_id, label: c.label, status: c.status, turn: c.turn, seen: c.seen }))).toEqual([
      { id: 't1', label: 'claude', status: 'done', turn: 2, seen: undefined },
      { id: 't2', label: 'Refactor parser', status: 'working', turn: undefined, seen: undefined },
      { id: 't3', label: 'Fix tests', status: 'idle', turn: undefined, seen: undefined },
      { id: 't4', label: 'codex', status: 'done', turn: 5, seen: 4 },
      { id: 't5', label: 'custom', status: 'idle', turn: undefined, seen: undefined }
    ]);
  });

  it('drops status glyphs from titles, and titles that only say where the shell is or repeat the agent', () => {
    const label = (title: string, app?: string) => conversationsOf([
      { address: 't', labels: { 'obsidian.tab': 'shell' }, title, ...(app ? { status: { app, state: 'idle' } } : {}) }
    ])[0].label;
    expect(label('⠋ Fix auth bug', 'claude')).toBe('Fix auth bug');
    expect(label('✳ Refactor parser', 'claude')).toBe('Refactor parser');
    expect(label('[ ! ] Needs input', 'pi')).toBe('Needs input');
    expect(label('"quoted" task', 'claude')).toBe('"quoted" task');
    expect(label('⠋ ~/vault/notes')).toBe('shell');
    expect(label('/home/u/vault')).toBe('shell');
    expect(label('u@host: ~/vault')).toBe('shell');
    expect(label('⠋ Codex', 'codex')).toBe('codex');
  });
});

describe('HerdrClient', () => {
  it('says hello in plain JSON, then calls in frames on channel 0', async () => {
    const { core } = await connected();
    expect(JSON.parse(new TextDecoder().decode(core.written[0]))).toMatchObject({ method: 'hello', params: { framed: true } });
    expect(core.calls()[0]).toMatchObject({ id: 1, method: 'server.status' });
  });

  it('reassembles frames split across reads, and rejects calls with the error message', async () => {
    const { client, core } = await connected();
    const a = client.call('terminal.get', { terminal: 't1' });
    const b = client.call('terminal.get', { terminal: 'nope' });
    await tick();
    const both = new Uint8Array([...reply(2, { address: 't1' }), ...frame(0, DATA, JSON.stringify({ jsonrpc: '2.0', id: 3, error: { message: 'not_found' } }))]);
    core.out(both.subarray(0, 5));
    core.out(both.subarray(5));
    expect(await a).toEqual({ address: 't1' });
    await expect(b).rejects.toThrow('not_found');
  });

  it('hands stream frames to their listener, early ones too, and credits the bytes taken', async () => {
    const { client, core } = await connected();
    core.out(frame(5, DATA, 'early'));
    const got: string[] = [];
    client.listen(5, (kind, p) => got.push(`${kind}:${new TextDecoder().decode(p)}`));
    core.out(frame(5, DATA, 'late'));
    expect(got).toEqual(['0:early', '0:late']);
    const credits = core.frames().filter((f) => f.kind === CREDIT);
    expect(credits.map((f) => new DataView(f.payload.buffer, f.payload.byteOffset).getUint32(0, true))).toEqual([5, 4]);
  });

  it("keeps the vault's tabs as its own labelled terminals, outside Herdr's spaces", async () => {
    const { client, core } = await connected();
    const tabs = client.tabs('/v');
    await tick();
    expect(core.calls().at(-1)).toMatchObject({ method: 'terminal.list', params: { labels: { 'obsidian.vault': '/v' } } });
    core.out(reply(2, { terminals: [{ address: 't9', labels: { 'obsidian.tab': 'notes' } }] }));
    expect((await tabs).map((c) => c.label)).toEqual(['notes']);

    const created = client.createTab('/v', 'claude', '/v', { bg: '#ffffff' });
    await tick();
    expect(core.calls().at(-1)).toMatchObject({
      method: 'terminal.run',
      params: { cwd: '/v', labels: { 'obsidian.vault': '/v', 'obsidian.tab': 'claude', 'herdr.seen': '0' }, keep: true, rm: true, no_parent: true, display: { bg: '#ffffff' } }
    });
    core.out(reply(3, { address: 't10' }));
    expect(await created).toBe('t10');
  });

  it('types lines, renames, marks seen, and closes tabs through herdr-core', async () => {
    const { client, core } = await connected();
    void client.typeLine('t10', 'claude');
    void client.renameTab('t10', 'review');
    void client.markSeen('t10', 7);
    void client.closeTab('t10');
    await tick();
    expect(core.calls().slice(1).map((c) => [c.method, c.params])).toEqual([
      ['terminal.send', { terminal: 't10', text: 'claude' }],
      ['terminal.label', { terminal: 't10', labels: { 'obsidian.tab': 'review' } }],
      ['terminal.label', { terminal: 't10', labels: { 'herdr.seen': '7' } }],
      ['terminal.kill', { terminal: 't10' }]
    ]);
  });

  it('closing a tab herdr-core already removed is no failure', async () => {
    const { client, core } = await connected();
    const closing = client.closeTab('t10');
    await tick();
    core.out(frame(0, DATA, JSON.stringify({ jsonrpc: '2.0', id: 2, error: { message: 't10 was removed', data: { kind: 'not_found' } } })));
    await expect(closing).resolves.toBeUndefined();
    const failing = client.closeTab('t11');
    await tick();
    core.out(frame(0, DATA, JSON.stringify({ jsonrpc: '2.0', id: 3, error: { message: 'unavailable', data: { kind: 'unavailable' } } })));
    await expect(failing).rejects.toThrow('unavailable');
  });

  it('on a drop, fails pending calls and closes streams; the next call reconnects', async () => {
    const { client, core } = await connected();
    const closed = vi.fn();
    client.listen(7, closed);
    const pending = client.call('terminal.list');
    await tick();
    core.emit('exit');
    await expect(pending).rejects.toThrow();
    expect(closed).toHaveBeenCalledWith(CLOSE, expect.any(Uint8Array));
    void client.call('terminal.list').catch(() => {});
    await vi.waitFor(() => expect(cores).toHaveLength(2));
  });

  it('subscribes to events and reports changes, not heartbeats; close ends it for good', async () => {
    const { client, core } = await connected();
    const onChange = vi.fn();
    client.subscribe('/v', onChange);
    await tick();
    expect(core.calls().at(-1)).toMatchObject({ method: 'events.subscribe', params: { labels: { 'obsidian.vault': '/v' } } });
    core.out(reply(2, { channel: 3, seq: 1, terminals: [] }));
    await tick();
    expect(onChange).toHaveBeenCalledTimes(1);
    core.out(frame(3, DATA, '{"method":"heartbeat"}\n{"method":"event","params":{"type":"st'));
    expect(onChange).toHaveBeenCalledTimes(1);
    core.out(frame(3, DATA, 'atus"}}\n'));
    expect(onChange).toHaveBeenCalledTimes(2);
    client.close();
    expect(core.killed).toBe(true);
    await expect(client.call('terminal.list')).rejects.toThrow('closed');
  });
});
