import type { Device } from '../../app/models/telemetry.models';
import type { HeatingController, HeatingStatus } from '../../app/models/heating.models';
import type { Automation } from '../../app/models/automation.models';
import type { CommandResult } from '../registry';
import { sanitizeController } from '../heating/logic';
import { buildGrammar, parseCommand, tokens, wordMatch, wordsToNumbers, type Intent, type SpokenType } from './parse';

/**
 * Wykonanie poleceń głosowych: zamiar z parsera → urządzenie / piec / automatyzacja → odpowiedź po polsku.
 * Urządzenie wybierane po słowach z nazwy i pomieszczenia (z odmianą: „w salonie” = „Salon”).
 */

export interface VoiceDeps {
  devices: () => Device[];
  send: (dev: Device, command: Record<string, unknown>) => Promise<CommandResult>;
  heating: {
    list: () => HeatingController[];
    statuses: () => HeatingStatus[];
    update: (id: string, patch: Partial<HeatingController>) => Promise<unknown>;
    startFireplace: (o: { temp: number; minutes: number }) => Promise<unknown>;
    stopFireplace: () => Promise<unknown>;
    fireplaceActive: () => boolean;
  };
  automations: () => Automation[];
  runAutomation: (id: string) => Promise<{ success: boolean; result: string }>;
  audit: (text: string) => void;
}

export interface VoiceReply {
  ok: boolean;
  reply: string;
  intent: Intent['kind'];
  /** Urządzenia, których dotyczyło polecenie (do podświetlenia w panelu). */
  devices: string[];
}

const DEG = (v: number) => `${String(Math.round(v * 10) / 10).replace('.', ',')}°`;
const list = (names: string[]) => (names.length <= 1 ? names.join('') : `${names.slice(0, -1).join(', ')} i ${names[names.length - 1]}`);

/** Słowa nazw, które mówią o typie, a nie o konkretnym urządzeniu („Czujnik C Salon”). */
const GENERIC = new Set(['czujnik', 'c', 'termostat', 'telewizor', 'gniazdko', 'drzwi', 'ruchu', 'przycisk', 'sterownik', 'w', 'na', 'i', 'swiatla', 'swiatlo', 'lampa', 'lampki', 'zew']);

const CONTROLLABLE = new Set(['plug', 'switch', 'fan', 'tv']);

function typeFits(d: Device, t: SpokenType): boolean {
  const c = d.category ?? '';
  switch (t) {
    case 'light':
      return c === 'switch' || c === 'plug';
    case 'plug':
      return c === 'plug';
    case 'tv':
      return c === 'tv';
    case 'fan':
      return c === 'fan';
    case 'climate':
      return c === 'climate';
    case 'sensor':
      return c === 'sensor' || c === 'climate';
    case 'contact':
      return c === 'contact';
    default:
      return false;
  }
}

const temperatureOf = (d: Device): number | null => {
  const r = (d.raw_state ?? {}) as Record<string, unknown>;
  const v = (d as unknown as Record<string, unknown>)['temperature'] ?? r['temperature'] ?? d.local_temperature;
  return typeof v === 'number' ? v : null;
};
const humidityOf = (d: Device): number | null => {
  const r = (d.raw_state ?? {}) as Record<string, unknown>;
  const v = (d as unknown as Record<string, unknown>)['humidity'] ?? r['humidity'];
  return typeof v === 'number' ? v : null;
};
const isOn = (d: Device) => String((d as unknown as Record<string, unknown>)['state'] ?? '').toUpperCase() === 'ON';

export class VoiceService {
  constructor(private readonly deps: VoiceDeps) {}

  /** Słownik dla rozpoznawania mowy: polecenia + nazwy urządzeń, pomieszczeń, automatyzacji i pieców. */
  grammar(): string[] {
    const devs = this.devices();
    return buildGrammar([
      ...devs.map((d) => d.friendly_name),
      ...devs.map((d) => d.room ?? ''),
      ...this.deps.automations().map((a) => a.name),
      ...this.deps.heating.list().map((c) => c.name),
    ]);
  }

  /** Lista pomieszczeń (do podpowiedzi w panelu). */
  rooms(): string[] {
    return [...new Set(this.devices().map((d) => d.room?.trim()).filter((r): r is string => !!r))].sort((a, b) => a.localeCompare(b, 'pl'));
  }

  private devices(): Device[] {
    return this.deps.devices().filter((d) => !d.is_deleted);
  }

  /**
   * Ocena dopasowania urządzenia do słów celu. Słowo z pomieszczenia albo konkretne słowo nazwy = 1,
   * słowo ogólne („czujnik”) = 0,3. Zwraca też, czy padło jakieś słowo, którego urządzenie nie ma.
   */
  private score(d: Device, target: string[]): { score: number; specific: number } {
    const nameTok = tokens(d.friendly_name);
    const roomTok = tokens(d.room ?? '');
    let score = 0;
    let specific = 0;
    for (const w of target) {
      const inRoom = roomTok.some((r) => wordMatch(w, r));
      const inName = nameTok.find((n) => wordMatch(w, n));
      if (inRoom || (inName && !GENERIC.has(inName))) {
        score += 1;
        specific++;
      } else if (inName) score += 0.3;
    }
    // Pełne dopasowanie nazwy wygrywa z częściowym („Gniazdko 1” vs „Gniazdko 2”)
    const nums = nameTok.filter((n) => /^\d/.test(n));
    if (nums.length && nums.every((n) => target.includes(n))) score += 1;
    return { score, specific };
  }

  /**
   * Wybór urządzeń: najlepiej dopasowane spośród `pool`. Gdy padł typ („światło”, „telewizor”) —
   * tylko urządzenia tego typu. Zwraca listę remisów (dwuznaczność) albo nic.
   */
  private resolve(pool: Device[], target: string[], types: SpokenType[], numbers: string[] = []): { best: Device[]; unmatched: boolean } {
    const typed = types.filter((t) => !['heating', 'fireplace', 'automation'].includes(t));
    let cands = typed.length ? pool.filter((d) => typed.some((t) => typeFits(d, t))) : pool;
    if (!cands.length) cands = pool;
    const words = [...target, ...numbers];
    if (!words.length) return { best: cands, unmatched: false };
    const scored = cands.map((d) => ({ d, ...this.score(d, words) })).filter((x) => x.score > 0);
    if (!scored.length) return { best: [], unmatched: true };
    const top = Math.max(...scored.map((x) => x.score));
    return { best: scored.filter((x) => x.score === top).map((x) => x.d), unmatched: false };
  }

  private numbersIn(text: string): string[] {
    return wordsToNumbers(tokens(text)).filter((t) => /^\d+$/.test(t));
  }

  private heatingController(): HeatingController | undefined {
    return this.deps.heating.list().find((c) => c.enabled) ?? this.deps.heating.list()[0];
  }

  async handle(text: string): Promise<VoiceReply> {
    const intent = parseCommand(text);
    const r = await this.run(intent, text).catch((e: unknown): VoiceReply => ({
      ok: false,
      reply: `Nie udało się: ${e instanceof Error ? e.message : String(e)}`,
      intent: intent.kind,
      devices: [],
    }));
    this.deps.audit(`„${text}” → ${r.reply}`);
    return r;
  }

  private async run(intent: Intent, text: string): Promise<VoiceReply> {
    const done = (ok: boolean, reply: string, devices: Device[] = []): VoiceReply => ({ ok, reply, intent: intent.kind, devices: devices.map((d) => d.ieee_address) });
    const all = this.devices();
    const boilerIds = new Set(this.deps.heating.list().map((c) => c.boilerId));
    const nums = this.numbersIn(text).filter((n) => !('value' in intent) || Number(n) !== (intent as { value: number | null }).value);
    const notFound = (target: string[]) => done(false, target.length ? `Nie znalazłem urządzenia „${target.join(' ')}”.` : 'Nie wiem, o które urządzenie chodzi.');
    const ambiguous = (ds: Device[]) => done(false, `Pasuje kilka urządzeń: ${list(ds.slice(0, 5).map((d) => d.friendly_name))}. Powiedz dokładniej, o które chodzi.`, ds);

    switch (intent.kind) {
      case 'help':
        return done(true, 'Możesz powiedzieć na przykład: włącz światło w salonie, ustaw ogrzewanie na 21 stopni, jaka jest temperatura w sypialni, czy drzwi są zamknięte, włącz kominek na 3 godziny, uruchom automatyzację.');

      case 'unknown':
        return done(false, 'Nie zrozumiałem polecenia. Powiedz na przykład: włącz światło w salonie.');

      case 'power': {
        const pool = all.filter((d) => CONTROLLABLE.has(d.category ?? '') && !boilerIds.has(d.ieee_address));
        if (intent.all) {
          if (!intent.target.length) return done(false, 'Powiedz, w którym pomieszczeniu, np. wyłącz wszystko w salonie.');
          const { best, unmatched } = this.resolve(pool, intent.target, intent.types);
          if (unmatched || !best.length) return notFound(intent.target);
          const on = intent.on === 'toggle' ? !best.some(isOn) : intent.on;
          const res = await Promise.all(best.map((d) => this.deps.send(d, { state: on ? 'ON' : 'OFF' }).then((x) => ({ d, x }))));
          const okN = res.filter((x) => x.x.success).map((x) => x.d.friendly_name);
          const bad = res.filter((x) => !x.x.success).map((x) => x.d.friendly_name);
          return done(bad.length === 0, `${on ? 'Włączam' : 'Wyłączam'}: ${list(okN)}.${bad.length ? ` Nie odpowiada: ${list(bad)}.` : ''}`, best);
        }
        if (!intent.target.length && !intent.types.length) return notFound([]);
        const { best, unmatched } = this.resolve(pool, intent.target, intent.types, nums);
        if (unmatched || !best.length) return notFound(intent.target);
        if (best.length > 1) {
          // „wyłącz telewizor” przy dwóch telewizorach: włącz/wyłącz tylko te, które tego potrzebują
          const want = intent.on;
          if (want !== 'toggle') {
            const need = best.filter((d) => isOn(d) !== want);
            if (need.length === 1) return this.power(need[0], want, done);
            if (need.length === 0) return done(true, `${list(best.map((d) => d.friendly_name))} już ${want ? 'działają' : 'są wyłączone'}.`, best);
          }
          return ambiguous(best);
        }
        const d = best[0];
        return this.power(d, intent.on === 'toggle' ? !isOn(d) : intent.on, done);
      }

      case 'set_temp': {
        const v = intent.value;
        if (v < 5 || v > 30) return done(false, `Temperatura ${DEG(v)} jest poza zakresem 5–30°.`);
        const c = this.heatingController();
        const trvs = all.filter((d) => d.category === 'climate' || typeof d.current_heating_setpoint === 'number');
        const roomWords = intent.target;
        if (roomWords.length && !intent.types.includes('heating')) {
          const { best } = this.resolve(trvs, roomWords, ['climate']);
          if (best.length === 1) {
            const d = best[0];
            const managed = c && c.trvIds.includes(d.ieee_address) && (c.syncTrvSetpoints || !!c.trvSchedules?.[d.ieee_address]);
            if (managed) return done(false, `${d.friendly_name} jest sterowany harmonogramem „${c!.name}”. Powiedz: ustaw ogrzewanie na ${DEG(v)}, żeby zmienić temperaturę dla całego domu.`, [d]);
            const res = await this.deps.send(d, { current_heating_setpoint: Math.round(v * 2) / 2 });
            return done(res.success, res.success ? `Ustawiam ${d.friendly_name} na ${DEG(v)}.` : `${d.friendly_name}: ${res.message}`, [d]);
          }
          if (best.length > 1) return ambiguous(best);
        }
        if (!c) return done(false, 'Nie ma skonfigurowanego sterowania piecem.');
        const v2 = sanitizeController({ ...c, mode: 'manual', manualTemp: Math.round(v * 2) / 2, vacationUntil: null }, c);
        if (!v2.ok) return done(false, v2.error);
        await this.deps.heating.update(c.id, v2.value);
        return done(true, `Ustawiam ogrzewanie na ${DEG(v)} w trybie ręcznym. Powiedz „tryb automatyczny”, żeby wrócić do harmonogramu.`);
      }

      case 'boost': {
        const c = this.heatingController();
        if (!c) return done(false, 'Nie ma skonfigurowanego sterowania piecem.');
        const until = intent.on ? new Date(Date.now() + c.boostMinutes * 60_000).toISOString() : null;
        await this.deps.heating.update(c.id, { ...c, boostUntil: until });
        return done(true, intent.on ? `Włączam boost: plus ${DEG(c.boostDelta)} na ${c.boostMinutes} minut.` : 'Wyłączam boost.');
      }

      case 'heating_mode': {
        const c = this.heatingController();
        if (!c) return done(false, 'Nie ma skonfigurowanego sterowania piecem.');
        await this.deps.heating.update(c.id, { ...c, mode: intent.mode, vacationUntil: null });
        return done(true, intent.mode === 'auto' ? 'Ogrzewanie wraca do harmonogramu.' : 'Wyłączam ogrzewanie. Ochrona przed zamarzaniem nadal działa.');
      }

      case 'fireplace': {
        if (!intent.on) {
          if (!this.deps.heating.fireplaceActive()) return done(true, 'Tryb kominka nie jest włączony.');
          await this.deps.heating.stopFireplace();
          return done(true, 'Wyłączam tryb kominka, głowice wracają do poprzednich ustawień.');
        }
        const temp = intent.temp ?? 22;
        const hours = Math.min(12, Math.max(0.5, intent.hours ?? 3));
        await this.deps.heating.startFireplace({ temp, minutes: Math.round(hours * 60) });
        return done(true, `Włączam tryb kominka: ${DEG(temp)} na ${String(hours).replace('.', ',')} ${hours === 1 ? 'godzinę' : hours < 5 && Number.isInteger(hours) ? 'godziny' : 'godzin'}.`);
      }

      case 'query_heating': {
        const c = this.heatingController();
        const s = c && this.deps.heating.statuses().find((x) => x.id === c.id);
        if (!c || !s) return done(false, 'Nie ma skonfigurowanego sterowania piecem.');
        const now = s.relayOn ? 'Piec grzeje' : 'Piec nie grzeje';
        const temps = s.currentTemp != null ? `, w domu ${DEG(s.currentTemp)}` : '';
        const target = s.targetTemp != null ? `, zadana ${DEG(s.targetTemp)}` : '';
        return done(true, `${now}${temps}${target}.`);
      }

      case 'query_temp': {
        const sensors = all.filter((d) => temperatureOf(d) != null || humidityOf(d) != null);
        if (!intent.target.length) {
          const c = this.heatingController();
          const s = c && this.deps.heating.statuses().find((x) => x.id === c.id);
          const parts: string[] = [];
          if (s?.currentTemp != null) parts.push(`W domu średnio ${DEG(s.currentTemp)}`);
          if (s?.outdoorTemp != null) parts.push(`na zewnątrz ${DEG(s.outdoorTemp)}`);
          if (parts.length) return done(true, `${parts.join(', ')}.`);
          return done(false, 'Powiedz, w którym pomieszczeniu, np. jaka jest temperatura w salonie.');
        }
        const { best, unmatched } = this.resolve(sensors, intent.target, []);
        if (unmatched || !best.length) return notFound(intent.target);
        // Czujnik temperatury ma pierwszeństwo przed głowicą w tym samym pokoju
        const pick = best.find((d) => d.category === 'sensor') ?? best[0];
        const t = temperatureOf(pick);
        const h = humidityOf(pick);
        const where = pick.room || pick.friendly_name;
        if (intent.humidity) return done(h != null, h != null ? `${where}: wilgotność ${Math.round(h)} procent.` : `${pick.friendly_name} nie mierzy wilgotności.`, [pick]);
        return done(t != null, t != null ? `${where}: ${DEG(t)}${h != null ? `, wilgotność ${Math.round(h)} procent` : ''}.` : `Brak odczytu z ${pick.friendly_name}.`, [pick]);
      }

      case 'query_open': {
        const contacts = all.filter((d) => d.category === 'contact');
        if (!contacts.length) return done(false, 'Nie ma czujników otwarcia.');
        const openOf = (d: Device) => (d as unknown as Record<string, unknown>)['contact'] === false;
        if (!intent.target.length) {
          const open = contacts.filter(openOf);
          return done(true, open.length ? `Otwarte: ${list(open.map((d) => d.friendly_name))}.` : 'Wszystkie drzwi i okna są zamknięte.', open);
        }
        const { best, unmatched } = this.resolve(contacts, intent.target, []);
        if (unmatched || !best.length) return notFound(intent.target);
        return done(true, best.map((d) => `${d.friendly_name}: ${openOf(d) ? 'otwarte' : 'zamknięte'}`).join('. ') + '.', best);
      }

      case 'query_motion': {
        const occ = all.filter((d) => d.category === 'occupancy');
        const { best, unmatched } = intent.target.length ? this.resolve(occ, intent.target, []) : { best: occ, unmatched: false };
        if (unmatched || !best.length) return notFound(intent.target);
        const moving = best.filter((d) => (d as unknown as Record<string, unknown>)['occupancy'] === true);
        if (!intent.target.length) return done(true, moving.length ? `Ruch: ${list(moving.map((d) => d.friendly_name))}.` : 'Żaden czujnik nie wykrywa teraz ruchu.', moving);
        return done(true, best.map((d) => `${d.friendly_name}: ${moving.includes(d) ? 'jest ruch' : 'brak ruchu'}`).join('. ') + '.', best);
      }

      case 'query_power': {
        const meters = all.filter((d) => typeof (d as unknown as Record<string, unknown>)['power'] === 'number');
        const { best, unmatched } = this.resolve(meters, intent.target, intent.types, nums);
        if (unmatched || !best.length) return notFound(intent.target);
        return done(true, best.slice(0, 4).map((d) => `${d.friendly_name}: ${Math.round(Number((d as unknown as Record<string, unknown>)['power']))} watów`).join(', ') + '.', best);
      }

      case 'query_state': {
        const pool = all.filter((d) => CONTROLLABLE.has(d.category ?? ''));
        const { best, unmatched } = this.resolve(pool, intent.target, intent.types, nums);
        if (unmatched || !best.length) return notFound(intent.target);
        return done(true, best.slice(0, 5).map((d) => `${d.friendly_name}: ${isOn(d) ? 'włączone' : 'wyłączone'}`).join(', ') + '.', best);
      }

      case 'run_automation': {
        const autos = this.deps.automations();
        const scored = autos
          .map((a) => ({ a, s: intent.target.filter((w) => tokens(a.name).some((n) => wordMatch(w, n))).length }))
          .filter((x) => x.s > 0);
        if (!scored.length) return done(false, `Nie znalazłem automatyzacji „${intent.target.join(' ')}”.`);
        const top = Math.max(...scored.map((x) => x.s));
        const best = scored.filter((x) => x.s === top);
        if (best.length > 1) return done(false, `Pasuje kilka automatyzacji: ${list(best.map((x) => x.a.name))}.`);
        const res = await this.deps.runAutomation(best[0].a.id);
        return done(res.success, res.success ? `Uruchamiam „${best[0].a.name}”.` : res.result);
      }

      case 'tv_volume': {
        const tvs = all.filter((d) => d.category === 'tv');
        let { best } = this.resolve(tvs, intent.target, ['tv']);
        if (best.length > 1) best = best.filter((d) => isOn(d));
        if (best.length !== 1) return best.length ? ambiguous(best) : done(false, 'Żaden telewizor nie jest włączony.');
        const d = best[0];
        const cmd: Record<string, unknown> =
          intent.op === 'mute' ? { tv_muted: true }
          : intent.op === 'unmute' ? { tv_muted: false }
          : intent.op === 'set' ? { tv_volume: Math.max(0, Math.min(100, intent.value ?? 10)) }
          : { tv_volume_step: (intent.op === 'up' ? 1 : -1) * Math.min(10, intent.value ?? 3) };
        const res = await this.deps.send(d, cmd);
        return done(res.success, res.success ? `${d.friendly_name}: ${res.message}.` : `${d.friendly_name}: ${res.message}`, [d]);
      }
    }
  }

  private async power(d: Device, on: boolean, done: (ok: boolean, reply: string, devices?: Device[]) => VoiceReply): Promise<VoiceReply> {
    const res = await this.deps.send(d, { state: on ? 'ON' : 'OFF' });
    return done(res.success, res.success ? `${on ? 'Włączam' : 'Wyłączam'} ${d.friendly_name}.` : `${d.friendly_name}: ${res.message}`, [d]);
  }
}

