import Anthropic from '@anthropic-ai/sdk';
import express from 'express';
import { existsSync, mkdtempSync, rmSync, statSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBackend, type Backend } from '../context';
import { Assistant, costUsd, type AssistantApi } from '../ai/assistant';
import { AiToolError, localTime, type AiCaller } from '../ai/tools';
import { assistantPluginRouter, assistantRouter } from '../routes/assistant';
import { restrictedAllows } from '../access';

const KEY = `sk-ant-api03-${'x'.repeat(40)}`;
const ADMIN: AiCaller = { role: 'admin', access: null, source: 'panel' };
const USER: AiCaller = { role: 'user' as never, access: null, source: 'panel' };
const KID: AiCaller = { role: 'user' as never, access: { rooms: ['Pokój'], sections: [] }, source: 'panel' };
const me = { id: 1, role: 'admin' as const, access: null };

const dev = (ieee: string, name: string, exposes: unknown[], model = 'X') => ({ ieee_address: ieee, type: 'Router', friendly_name: name, power_source: 'Mains (single phase)', definition: { model, vendor: 'SONOFF', exposes } });
const sw = [{ type: 'switch', features: [{ property: 'state', access: 7 }] }, { type: 'numeric', property: 'power', access: 1 }];
const usage = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const say = (text: string, stop = 'end_turn') => ({ stop_reason: stop, content: [{ type: 'text', text }], usage });
const use = (name: string, input: unknown, id = 't1') => ({ stop_reason: 'tool_use', content: [{ type: 'thinking', thinking: '', signature: 's' }, { type: 'tool_use', id, name, input }], usage });
const draftOf = (over: Record<string, unknown> = {}) => ({
  automation: { name: 'Lampka nocą', trigger: { kind: 'schedule', time: '22:00', days: [] }, actions: [{ kind: 'device_command', deviceId: '0x1', command: { state: 'ON' } }], ...over },
  note: 'Włącza lampkę o 22.',
});

describe('asystent AI', () => {
  let b: Backend;
  let dir: string;
  let srv: Server | null = null;
  const run = (name: string, input: unknown = {}, c = ADMIN) => JSON.parse(b.ai.tools.call(name, input, c));
  const draft = (over: Record<string, unknown>) => () => b.ai.tools.call('draft_automation', draftOf(over), ADMIN);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'sh-ai-'));
    b = createBackend(':memory:', { fetchOutdoor: async () => null, aiTokenFile: join(dir, 'token') });
    b.z2m.handleMessage('zigbee2mqtt/bridge/devices', Buffer.from(JSON.stringify([
      dev('0x1', 'Lampka', sw), dev('0x2', 'Gniazdko', sw), dev('0xpiec', 'Przekaźnik', sw), dev('0xdin', 'Stycznik', sw, 'BASIC-ZB1GSP'),
      dev('0xg', 'Głowica', [{ type: 'climate', features: [{ property: 'occupied_heating_setpoint', access: 7 }, { property: 'local_temperature', access: 1 }] }]),
    ])));
    b.registry.upsert('0x1', { room: 'Pokój' });
    b.registry.upsert('0x2', { room: 'Salon' });
    b.registry.upsert('0xg', { room: 'Pokój', category: 'climate' });
    vi.spyOn(b.heating, 'list').mockReturnValue([{ id: 'h', name: 'Piec', boilerId: '0xpiec' }] as never);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    if (srv) await new Promise((r) => srv!.close(r));
    srv = null;
    b.db.close?.();
    rmSync(dir, { recursive: true, force: true });
  });

  describe('funkcje domu', () => {
    it('pokazuje każdemu tylko jego urządzenia', () => {
      const names = (c: AiCaller) => run('list_devices', {}, c).map((d: { name: string }) => d.name).sort();
      expect(names(ADMIN)).toContain('Głowica');
      expect(names(USER)).not.toContain('Głowica');
      expect(names(KID)).toEqual(['Lampka']);
      expect(() => b.ai.tools.call('device_history', { device_id: '0x2' }, KID)).toThrow(AiToolError);
      expect(() => b.ai.tools.call('device_history', { device_id: '0xg' }, USER)).toThrow(AiToolError);
    });

    it('konto ograniczone nie ma energii, ogrzewania, automatyzacji ani szkiców', () => {
      expect(b.ai.tools.list(KID).map((t) => t.name)).toEqual(['house_overview', 'list_devices', 'device_history', 'events']);
      for (const t of ['energy_report', 'heating_report', 'list_automations', 'automation_guide', 'draft_automation']) expect(() => b.ai.tools.call(t, {}, KID)).toThrow('nie ma dostępu');
      const o = run('house_overview', {}, KID);
      expect(o.rooms).toEqual(['Pokój']);
      expect(o).not.toHaveProperty('alarm_armed');
      expect(o).not.toHaveProperty('heating');
    });

    it('nie wydaje kluczy, adresów ani kalendarza', () => {
      b.registry.upsert('0x1', { local_key: 'TAJNE', ip_address: '10.9.9.9' } as never);
      b.db.sql.prepare("INSERT INTO notifications (ts, type, level, message) VALUES (?, 'calendar', 'info', 'Wizyta u lekarza')").run(Date.now() - 1000);
      const all = b.ai.tools.list(ADMIN).filter((t) => !['draft_automation', 'device_history'].includes(t.name)).map((t) => b.ai.tools.call(t.name, {}, ADMIN)).join();
      expect(all).not.toMatch(/TAJNE|10\.9\.9\.9|lekarza/);
    });

    it('historia: statystyki liczb i zmiany stanów', () => {
      const t = Date.now() - 2 * 3600_000;
      const ins = b.db.sql.prepare('INSERT INTO samples (device, key, ts, value) VALUES (?, ?, ?, ?)');
      for (const [k, dt, v] of [['power', 0, 10], ['power', 60, 30], ['state', 0, 1], ['state', 30, 1], ['state', 60, 0]] as const) ins.run('0x1', k, t + dt * 60_000, v);
      const h = run('device_history', { device_id: '0x1' });
      expect(h.numbers.power).toMatchObject({ min: 10, max: 30, samples: 2 });
      expect(h.events.state).toMatchObject({ changes: 2, minutes_in_state_1: 60, at_start: null });
      expect(() => b.ai.tools.call('device_history', { device_id: '0x1', from: 'wczoraj' }, ADMIN)).toThrow('Zły czas');
      expect(localTime(new Date(2027, 0, 1, 7, 5).getTime())).toBe('2027-01-01 07:05');
    });
  });

  describe('szkice', () => {
    it('szkic nie staje się automatyzacją', () => {
      const r = run('draft_automation', draftOf());
      expect(r.status).toContain('NIE działa');
      expect(b.rules.list()).toHaveLength(0);
      expect(b.ai.drafts.list()).toMatchObject([{ id: r.draft_id, source: 'panel', automation: { id: '', name: 'Lampka nocą' } }]);
      expect(b.ai.drafts.remove(r.draft_id)).toBe(true);
      expect(b.ai.drafts.list()).toEqual([]);
    });

    it('odrzuca piec, DIN, głowice, rozbrojenie i nieznane rzeczy', () => {
      const act = (deviceId: string, command: unknown = { state: 'ON' }) => draft({ actions: [{ kind: 'device_command', deviceId, command }] });
      expect(act('0xpiec')).toThrow('przekaźnik pieca');
      expect(act('0xdin')).toThrow('szynie DIN');
      expect(act('0xg', { current_heating_setpoint: 25 })).toThrow('głowica');
      expect(act('0xbrak')).toThrow('Nie ma urządzenia');
      expect(act('0x1', { state: 'ON', inching: 5 })).toThrow('nie ma polecenia');
      expect(act('0x1', { state: 'on' })).toThrow('"ON" albo "OFF"');
      expect(draft({ actions: [{ kind: 'arm', armed: false }] })).toThrow('Rozbrajania');
      expect(draft({ actions: [{ kind: 'arm', armed: true }] })).not.toThrow();
      expect(draft({ actions: [] })).toThrow(AiToolError);
      expect(draft({ trigger: { kind: 'device_state', deviceId: '0xbrak', attribute: 'power', op: '>', value: 1 } })).toThrow('Nie ma urządzenia');
    });
  });

  describe('rozmowa', () => {
    const make = async (...replies: unknown[]) => {
      const sent: Parameters<AssistantApi>[1][] = [];
      const api = vi.fn(async (_k: string, p: Parameters<AssistantApi>[1]) => {
        sent.push(structuredClone(p));
        const r = replies.shift();
        if (r instanceof Error) throw r;
        return r as never;
      });
      const a = new Assistant(b.db, b.ai.tools, b.ai.drafts, api);
      await a.update({ apiKey: KEY }, async () => {});
      return { a, api, sent };
    };

    it('bez klucza śpi', () => {
      expect(b.ai.assistant.thread(1).ready).toBe(false);
      expect(() => b.ai.assistant.ask(me, 'Hej')).toThrow('wyłączony');
    });

    it('wywołuje funkcję domu, odpowiada i pokazuje szkic', async () => {
      const { a, sent } = await make(use('draft_automation', draftOf()), say('Gotowe, sprawdź szkic.'), say('Druga'));
      await a.ask(me, 'Zrób automatyzację');
      const m = a.thread(1).messages;
      expect(m.at(-1)).toMatchObject({ role: 'assistant', text: 'Gotowe, sprawdź szkic.', drafts: [{ name: 'Lampka nocą' }] });
      // Historia jest tylko dopisywana, a blok rozumowania wraca bez zmian
      await a.ask(me, 'A teraz?');
      expect(sent[2].messages.slice(0, sent[1].messages.length)).toEqual(sent[1].messages);
      expect(sent[1].messages[1]).toMatchObject({ role: 'assistant', content: [{ type: 'thinking', signature: 's' }, { type: 'tool_use' }] });
      expect(sent[0]).not.toHaveProperty('fallbacks');
      expect(a.thread(2).messages).toEqual([]);
    });

    it('błąd funkcji trafia do modelu, a nie przerywa rozmowy', async () => {
      const { a, sent } = await make(use('device_history', { device_id: 'x' }), say('Nie znam.'));
      await a.ask(me, 'Historia x');
      expect(sent[1].messages.at(-1)).toMatchObject({ content: [{ type: 'tool_result', is_error: true }] });
      expect(a.thread(1).messages.at(-1)).toMatchObject({ text: 'Nie znam.' });
    });

    it('nieudane pytanie nie psuje kolejnych', async () => {
      const auth = new Anthropic.AuthenticationError(401, {}, 'zły klucz', new Headers());
      const { a, sent } = await make(auth, say('ucięte', 'max_tokens'), { stop_reason: 'refusal', content: [], usage }, say('OK'));
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await a.ask(me, '1');
      await a.ask(me, '2');
      await a.ask(me, '3');
      await a.ask(me, '4');
      expect(a.thread(1).messages.filter((m) => m.role === 'assistant').map((m) => m.error ?? false)).toEqual([true, true, true, false]);
      expect(a.thread(1).messages[1].text).toContain('odrzucił klucz');
      expect(sent[3].messages).toHaveLength(1);
    });

    it('pilnuje limitu i jednego pytania naraz', async () => {
      const { a, api } = await make(say('1'));
      const p = a.ask(me, 'pierwsze');
      expect(() => a.ask(me, 'drugie')).toThrow('Poczekaj');
      await p;
      expect(a.config()).toMatchObject({ questions: 1, spentUsd: expect.closeTo(0.00015, 4), model: 'claude-haiku-5-5', limitUsd: 5 });
      b.db.setSetting('ai.usage', { month: localTime(Date.now()).slice(0, 7), usd: 5, questions: 9 });
      expect(() => a.ask(me, 'trzecie')).toThrow('limit');
      b.db.setSetting('ai.usage', { month: '2020-01', usd: 5, questions: 9 });
      expect(a.config()).toMatchObject({ spentUsd: 0, questions: 0 });
      expect(api).toHaveBeenCalledTimes(1);
    });

    it('zmiana modelu zaczyna nową rozmowę; Opus ma model zapasowy', async () => {
      const { a, sent } = await make(say('1'), say('2'));
      await a.ask(me, 'jeden');
      await a.update({ model: 'claude-opus-5-6' });
      await a.ask(me, 'dwa');
      expect(sent[1].messages).toHaveLength(1);
      expect(sent[1]).toMatchObject({ model: 'claude-opus-5-6', fallbacks: 'default' });
    });

    it('sprawdza klucz i nie zwraca go', async () => {
      const a = b.ai.assistant;
      await expect(a.update({ apiKey: 'hasło' })).rejects.toThrow('nie wygląda');
      await expect(a.update({ apiKey: KEY }, async () => { throw new Anthropic.AuthenticationError(401, {}, 'x', new Headers()); })).rejects.toThrow('odrzucił');
      expect(a.config().hasKey).toBe(false);
      await expect(a.update({ limitUsd: 0 })).rejects.toThrow('Limit');
      await expect(a.update({ model: 'gpt' })).rejects.toThrow('model');
      expect(JSON.stringify(await a.update({ apiKey: KEY }, async () => {}))).not.toContain('sk-ant');
      expect((await a.update({ apiKey: null })).hasKey).toBe(false);
    });

    it('koszt według cennika, z droższym progiem Haiku', () => {
      expect(costUsd('claude-opus-5-6', { input_tokens: 1e6, output_tokens: 1e6 })).toBe(24);
      expect(costUsd('claude-haiku-5-5', { input_tokens: 50_000, output_tokens: 0 })).toBeCloseTo(0.005);
      expect(costUsd('claude-haiku-5-5', { input_tokens: 200_000, output_tokens: 0 })).toBeCloseTo(0.1);
    });
  });

  describe('adresy', () => {
    const listen = async (account?: unknown) => {
      b.ai.pluginToken.load();
      const app = express();
      app.use(assistantPluginRouter(b));
      app.use(express.json(), (req, _res, next) => { req.account = account as never; next(); }, assistantRouter(b));
      await new Promise<void>((r) => (srv = app.listen(0, '127.0.0.1', () => r())));
      return `http://127.0.0.1:${(srv!.address() as AddressInfo).port}`;
    };

    it('ustawienia tylko dla administratora', async () => {
      const url = await listen({ id: 2, role: 'user', access: null });
      expect((await fetch(`${url}/api/assistant/config`)).status).toBe(403);
      expect((await fetch(`${url}/api/assistant/config`, { method: 'PUT' })).status).toBe(403);
      expect((await fetch(`${url}/api/assistant`)).status).toBe(200);
      const ok = (m: string, p: string) => restrictedAllows(KID.access!, m, p, () => undefined);
      expect([ok('POST', '/api/assistant/ask'), ok('GET', '/api/assistant/config'), ok('GET', '/api/automation-drafts')]).toEqual([true, false, false]);
    });

    it('wtyczka wymaga tokenu z pliku 600 i działa przez MCP', async () => {
      const url = await listen();
      const file = join(dir, 'token');
      expect(existsSync(file) && statSync(file).mode & 0o777).toBe(0o600);
      expect((await fetch(`${url}/api/ai-plugin/tools`)).status).toBe(401);
      expect((await fetch(`${url}/api/ai-plugin/tools`, { headers: { Authorization: 'Bearer zly' } })).status).toBe(401);
      const auth = { Authorization: `Bearer ${readFileSync(file, 'utf8').trim()}` };
      expect((await fetch(`${url}/api/ai-plugin/tools`, { headers: { ...auth, 'X-Forwarded-For': '1.2.3.4' } })).status).toBe(401);

      const p = spawn(process.execPath, ['scripts/panel-mcp.mjs'], { env: { ...process.env, PANEL_PORT: new URL(url).port, PANEL_TOKEN_FILE: file, PANEL_HTTP: '1' } });
      const got: any[] = [];
      let buf = '';
      p.stdout.on('data', (d) => { buf += d; const l = buf.split('\n'); buf = l.pop()!; got.push(...l.filter(Boolean).map((x) => JSON.parse(x))); });
      const rpc = async (id: number, method: string, params: unknown) => {
        p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        await vi.waitFor(() => expect(got.some((g) => g.id === id)).toBe(true), { timeout: 15_000 });
        return got.find((g) => g.id === id).result;
      };
      try {
        await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
        p.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        expect((await rpc(2, 'tools/list', {})).tools).toHaveLength(9);
        expect((await rpc(3, 'tools/call', { name: 'list_devices', arguments: { query: 'lampka' } })).content[0].text).toContain('0x1');
        expect(await rpc(4, 'tools/call', { name: 'device_history', arguments: { device_id: 'x' } })).toMatchObject({ isError: true });
      } finally {
        p.kill();
      }
      expect(b.ai.assistant.config().pluginUsedAt).not.toBeNull();
    }, 30_000);
  });
});
