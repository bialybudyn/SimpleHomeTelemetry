import { durationAt, findTime, formatDuration } from './timers';

/**
 * Polecenia głosowe po polsku: tekst z rozpoznawania mowy → zamiar (intencja) + słowa celu.
 * Czyste funkcje bez dostępu do urządzeń — dopasowanie do urządzeń robi VoiceService.
 */

/** Małe litery bez polskich znaków (jak szukajka urządzeń): „Łazience” → „lazience”. */
export function norm(s: string): string {
  return s
    .toLocaleLowerCase('pl-PL')
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/** Słowa tekstu; liczby sklejone z literami rozdzielone („gniazdko2” → „gniazdko”, „2”). */
export function tokens(s: string): string[] {
  return norm(s)
    .replace(/(\d)([a-z])/g, '$1 $2')
    .replace(/([a-z])(\d)/g, '$1 $2')
    .split(/[^a-z0-9.,]+/)
    .map((t) => t.replace(/^[.,]+|[.,]+$/g, ''))
    .filter(Boolean);
}

// --- liczby słownie ---

const UNITS: Record<string, number> = {
  zero: 0, jeden: 1, jedna: 1, jedno: 1, jedynka: 1, dwa: 2, dwie: 2, trzy: 3, cztery: 4, piec: 5, szesc: 6, siedem: 7, osiem: 8, dziewiec: 9,
  dziesiec: 10, jedenascie: 11, dwanascie: 12, trzynascie: 13, czternascie: 14, pietnascie: 15, szesnascie: 16, siedemnascie: 17,
  osiemnascie: 18, dziewietnascie: 19,
};
const TENS: Record<string, number> = {
  dwadziescia: 20, trzydziesci: 30, czterdziesci: 40, piecdziesiat: 50, szescdziesiat: 60, siedemdziesiat: 70, osiemdziesiat: 80, dziewiecdziesiat: 90, sto: 100,
};

/**
 * Zamienia liczby słownie na cyfry: „dwadzieścia jeden i pół” → „21.5”, „dwadzieścia przecinek pięć” → „20.5”.
 * „piec” (5) i „piec” (kocioł) to po normalizacji to samo słowo — liczbą jest tylko po „na”, „do”, „o”
 * albo przed „stopni”/„godzin”/„minut”, albo jako część większej liczby.
 */
export function wordsToNumbers(tok: string[]): string[] {
  const out: string[] = [];
  const unitAllowed = (i: number) => {
    if (tok[i] !== 'piec') return true;
    const prev = tok[i - 1] ?? '';
    const next = tok[i + 1] ?? '';
    return ['na', 'do', 'o', 'przez', 'i', 'przecinek', 'kanal', 'kanale', 'hdmi', 'za'].includes(prev) || /^(stop|godzin|minut|procent)/.test(next);
  };
  for (let i = 0; i < tok.length; i++) {
    const t = tok[i];
    if (/^\d+([.,]\d+)?$/.test(t)) {
      let v = Number(t.replace(',', '.'));
      let j = i + 1;
      if (tok[j] === 'i' && tok[j + 1] === 'pol') {
        v += 0.5;
        j += 2;
      }
      out.push(String(v));
      i = j - 1;
      continue;
    }
    let v: number | null = null;
    let j = i;
    if (t in TENS) {
      v = TENS[t];
      j = i + 1;
      if (tok[j] in UNITS && UNITS[tok[j]] < 10 && UNITS[tok[j]] > 0) {
        v += UNITS[tok[j]];
        j++;
      }
    } else if (t in UNITS && unitAllowed(i)) {
      v = UNITS[t];
      j = i + 1;
    }
    if (v === null) {
      if ((t === 'poltorej' || t === 'poltora') && /^(godzin|minut)/.test(tok[i + 1] ?? '')) {
        out.push('1.5');
        continue;
      }
      if (t === 'pol' && (tok[i + 1] ?? '').startsWith('godzin')) {
        out.push('0.5');
        continue;
      }
      out.push(t);
      continue;
    }
    // ułamki: „i pół”, „przecinek pięć”
    if (tok[j] === 'i' && tok[j + 1] === 'pol') {
      v += 0.5;
      j += 2;
    } else if (tok[j] === 'przecinek' && tok[j + 1] && (tok[j + 1] in UNITS || /^\d$/.test(tok[j + 1]))) {
      const d = tok[j + 1] in UNITS ? UNITS[tok[j + 1]] : Number(tok[j + 1]);
      if (d < 10) {
        v += d / 10;
        j += 2;
      }
    }
    out.push(String(v));
    i = j - 1;
  }
  return out;
}

// --- dopasowanie słów z odmianą ---

/** Czy dwa słowa to (prawdopodobnie) ta sama nazwa w innym przypadku: „salonie”~„salon”, „lazience”~„lazienka”. */
export function wordMatch(a: string, b: string): boolean {
  if (a === b) return true;
  if (/^\d/.test(a) || /^\d/.test(b)) return false;
  const min = Math.min(a.length, b.length);
  if (min < 3) return false;
  let p = 0;
  while (p < min && a[p] === b[p]) p++;
  if (p === min) return true; // jedno jest początkiem drugiego
  // oboczności w końcówkach: łazienka/łazience, góra/górze, ganek/ganku, gabinet/gabinecie
  return p >= 3 && p >= min - 2;
}

// --- piętra ---

/** Potoczne nazwy pięter: „góra” = „piętro”, „dół” = „parter”, „strych” = „poddasze”. */
const FLOOR_ALIASES = [
  ['gora', 'pietro', 'gorne'],
  ['parter', 'dol', 'dolne'],
  ['strych', 'poddasze'],
  ['piwnica', 'suterena'],
];

/** Słowa, po których rozpoznajemy piętro: z nazwy i potoczne zamienniki. */
export function floorWords(name: string): string[] {
  const t = tokens(name);
  const out = new Set(t);
  for (const group of FLOOR_ALIASES) if (t.some((w) => group.some((a) => wordMatch(w, a)))) for (const a of group) out.add(a);
  return [...out];
}

/**
 * Piętra w słowach polecenia („na górze”, „parter”) i słowa, które zostały. Gdy dwa piętra pasują
 * tak samo (np. „piętro 1” i „piętro 2” przy samym „piętro”), żadne nie jest wybrane.
 */
export function floorsIn<F extends { name: string }>(words: string[], floors: F[]): { floors: F[]; rest: string[] } {
  const found: F[] = [];
  const used = new Set<string>();
  const scored = floors.map((f) => {
    const fw = floorWords(f.name);
    const hit = words.filter((w) => fw.some((x) => wordMatch(w, x)));
    // numer z nazwy („piętro 2”) musi paść
    const nums = tokens(f.name).filter((x) => /^\d+$/.test(x));
    const numsOk = nums.every((n) => words.includes(n));
    return { f, hit, score: numsOk ? hit.length + nums.length : 0 };
  });
  for (const s of scored) {
    if (!s.score) continue;
    const rivals = scored.filter((o) => o !== s && o.score >= s.score && o.hit.some((w) => s.hit.includes(w)));
    if (rivals.length) continue;
    found.push(s.f);
    for (const w of s.hit) used.add(w);
    for (const n of tokens(s.f.name).filter((x) => /^\d+$/.test(x))) used.add(n);
  }
  const rest = words.filter((w) => !used.has(w) && !/^(i|oraz|a|w|we|na|po|tez|calym|cale|calej|cala|calego|pietrze)$/.test(w));
  return { floors: found, rest };
}

// --- typy urządzeń w mowie ---

export type SpokenType = 'light' | 'plug' | 'tv' | 'fan' | 'vacuum' | 'climate' | 'sensor' | 'contact' | 'occupancy' | 'heating' | 'fireplace' | 'automation';

const TYPE_WORDS: [RegExp, SpokenType][] = [
  [/^(swiat|lamp|oswietl|zarow|zyrandol)/, 'light'],
  [/^(gniazd|wtycz)/, 'plug'],
  [/^(telewiz|tv$|tiwi|telewizj)/, 'tv'],
  [/^(wentylat|wiatrak)/, 'fan'],
  [/^odkurzacz/, 'vacuum'],
  [/^(termostat|glowic|kaloryfer|grzejnik)/, 'climate'],
  [/^(czujnik|termometr)/, 'sensor'],
  [/^(drzwi|okn|okien|brama|bramy|furtk)/, 'contact'],
  [/^(pieca|piecu|piecem|ogrzewan|kociol|kotla|kotl|centraln)/, 'heating'],
  [/^(kominek|kominka|kominku|kominkiem)/, 'fireplace'],
  [/^(automatyzac|scen|scenariusz)/, 'automation'],
];

export function typeOf(word: string): SpokenType | null {
  if (word === 'piec') return 'heating';
  for (const [re, t] of TYPE_WORDS) if (re.test(word)) return t;
  return null;
}

/** Słowa bez znaczenia dla wyboru urządzenia. */
const STOP = new Set([
  'w', 'we', 'na', 'do', 'u', 'z', 'ze', 'i', 'a', 'o', 'oraz', 'jest', 'sa', 'jaka', 'jaki', 'jakie', 'ile', 'czy', 'mi', 'prosze', 'teraz', 'tam',
  'pokoju', 'pokoj', 'pokoje', 'pomieszczeniu', 'domu', 'dom', 'calym', 'caly', 'wszystko', 'wszystkie', 'wszystkich', 'cale', 'temperatura', 'temperature', 'temperatury',
  'stopni', 'stopnia', 'stopnie', 'stopien', 'wilgotnosc', 'wilgotnosci', 'otwarte', 'otwarta', 'otwarty', 'otwarci', 'zamkniete', 'zamknieta', 'zamkniety',
  'wlacz', 'wlaczyc', 'wylacz', 'wylaczyc', 'zapal', 'zgas', 'przelacz', 'uruchom', 'odpal', 'aktywuj', 'zatrzymaj', 'ustaw', 'zmien', 'podnies', 'obniz',
  'wlaczone', 'wlaczony', 'wlaczona', 'wylaczone', 'wylaczony', 'wylaczona', 'zapalone', 'zapalony', 'zapalona', 'grzeje', 'dziala', 'chodzi', 'pracuje', 'swieci',
  'godzin', 'godziny', 'godzine', 'minut', 'minuty', 'na', 'przez', 'tryb', 'trybie', 'trybu', 'moc', 'pobiera', 'bierze', 'zuzywa', 'zuzycie', 'pradu', 'prad', 'watow',
  'glosniej', 'ciszej', 'wycisz', 'glosnosc', 'glosnosci', 'dzwiek', 'jak', 'stan', 'ruch', 'ruchu', 'wykryty', 'ktos', 'pogoda', 'na', 'zewnatrz', 'dworze', 'polu',
  'zadana', 'zadanej', 'zadanych', 'nastawa', 'nastawy', 'nastawe', 'ustawiony', 'ustawiona', 'ustawione', 'ustawiony', 'ktore', 'ktory', 'ktora', 'grzeja', 'grzeje',
  'bateria', 'baterii', 'baterie', 'bateriach', 'pokazuje', 'pokazuja', 'co', 'okno', 'otwartym', 'oknem', 'wykryl', 'wykryla', 'wykryly', 'wykryte', 'wykryto', 'ma', 'maja', 'mam',
  'zgasic', 'zapalic', 'zaswiec', 'zaswiecic', 'odpalic', 'uruchomic', 'daj', 'dajcie', 'zrob', 'ciemno', 'jasno', 'za', 'mi', 'nam', 'cieplej', 'chlodniej', 'zimniej', 'podkrec', 'zwieksz', 'zmniejsz', 'przykrec', 'goraco', 'duszno',
  'boost', 'bust', 'dogrzej', 'podgrzej', 'automatyczny', 'automatycznym', 'harmonogram', 'harmonogramu', 'harmonogramem', 'reczny', 'zimno', 'cieplo', 'cieplej', 'chlodniej',
]);

/** Dzień prognozy: przesunięcie od dziś, dzień tygodnia (0 = niedziela), weekend albo „teraz”. */
export type WeatherDay = { offset: number } | { weekday: number } | 'weekend' | 'now';

const WEEKDAYS: [RegExp, number][] = [
  [/^niedziel/, 0], [/^poniedzial/, 1], [/^wtor/, 2], [/^sro/, 3], [/^czwart/, 4], [/^piat/, 5], [/^sobot/, 6],
];

function weatherDay(t: string[]): WeatherDay {
  if (t.includes('pojutrze')) return { offset: 2 };
  if (t.includes('jutro') || t.includes('jutrze')) return { offset: 1 };
  if (has(t, /^weekend/)) return 'weekend';
  for (const w of t) for (const [re, d] of WEEKDAYS) if (re.test(w)) return { weekday: d };
  if (has(t, /^(dzis|dzisiaj)$/) || t.includes('bedzie')) return { offset: 0 };
  return 'now';
}

export type Intent =
  | { kind: 'power'; on: boolean | 'toggle'; target: string[]; types: SpokenType[]; all: boolean; lightVerb?: boolean; many?: boolean }
  | { kind: 'set_temp'; value: number; target: string[]; types: SpokenType[] }
  | { kind: 'boost'; on: boolean }
  | { kind: 'heating_mode'; mode: 'auto' | 'off' }
  | { kind: 'fireplace'; on: boolean; temp: number | null; hours: number | null }
  | { kind: 'query_temp'; target: string[]; types: SpokenType[]; humidity: boolean }
  | { kind: 'query_open'; target: string[]; types: SpokenType[] }
  | { kind: 'query_motion'; target: string[] }
  | { kind: 'query_heating' }
  | { kind: 'query_power'; target: string[]; types: SpokenType[] }
  | { kind: 'query_state'; target: string[]; types: SpokenType[] }
  | { kind: 'run_automation'; target: string[] }
  | { kind: 'tv_volume'; op: 'up' | 'down' | 'mute' | 'unmute' | 'set'; value: number | null; target: string[] }
  | { kind: 'weather'; day: WeatherDay; aspect: 'general' | 'rain' | 'snow' | 'wind' | 'temp' }
  | { kind: 'query_thermostat'; target: string[]; aspect: 'all' | 'heating' | 'battery' | 'window' }
  | { kind: 'ptz'; op: PtzVoiceOp; target: string[]; pan: number; tilt: number; amount: 1 | 2 | 3 }
  | { kind: 'lights_all'; on: boolean; magic: boolean }
  | { kind: 'remind'; at: number | null; label: string; text: string }
  | { kind: 'timer'; at: number | null; label: string }
  | { kind: 'timers_list' }
  | { kind: 'timers_cancel'; which: 'all' | 'remind' | 'timer' | 'command' }
  | { kind: 'delayed'; at: number; label: string; command: string; inner: Intent['kind'] }
  | { kind: 'inverter'; aspect: 'all' | 'pv' | 'load' | 'battery' | 'grid' | 'today' | 'yesterday' }
  | { kind: 'camera_events'; target: string[]; human: boolean; period: 'recent' | 'today' | 'night' | 'yesterday' | 'last' }
  | { kind: 'scene'; scene: 'goodnight' | 'leaving' | 'back' | 'morning'; target: string[] }
  | { kind: 'list_scenes'; target: string[] }
  | { kind: 'tv_app'; app: string; target: string[] }
  | { kind: 'tv_input'; input: string; target: string[] }
  | { kind: 'tv_channel'; value: number | null; step: number; target: string[] }
  | { kind: 'tv_media'; op: 'play' | 'pause'; target: string[] }
  | { kind: 'tv_query'; target: string[] }
  | { kind: 'valve'; op: 'open' | 'close' | 'status' | 'usage'; seconds: number | null; target: string[] }
  | { kind: 'adjust_temp'; delta: number; target: string[]; types: SpokenType[] }
  | { kind: 'clock'; what: 'time' | 'date'; offset: number }
  | { kind: 'help' }
  /** Uzbrojenie domu: true = uzbrój, false = rozbrój, null = pytanie o stan. */
  | { kind: 'arm'; armed: boolean | null }
  | { kind: 'unknown' };

/** Polecenia kamer PTZ: pozycja, pozycja domowa, trasa, obrót w kierunku, śledzenie ruchu, „gdzie patrzy”. */
export type PtzVoiceOp = 'goto' | 'home' | 'tour' | 'stop_tour' | 'nudge' | 'track_on' | 'track_off' | 'light_on' | 'light_off' | 'where';

/** Słowa polecenia kamery — nie są nazwą pozycji. */
const PTZ_WORD = /^(kamer|obroc|obrot|skieruj|przekrec|pozycj|ustaw|pokaz|patrz|spojrz|tras|patrol|sledz|lewo|prawo|gore|gory|dol|dolu|troche|lekko|odrobin|bardziej|mocn|duzo|gdzie|celuje|skierowan|start|stop|wznow|przerwij|zakoncz|wlacz|wylacz|uruchom|zatrzymaj|odpal|domow|wyjsciow|poczatk|srodk|centrum)/;

function parsePtz(t: string[], target: string[]): Intent | null {
  const cam = has(t, /^kamer/);
  const turn = has(t, /^(obroc|obrot|skieruj|przekrec)/);
  const track = has(t, /^sledz/);
  const patrol = has(t, /^patrol/);
  if (!cam && !turn && !track && !patrol) return null;
  if (has(t, /^(automatyzac|scen)/)) return null; // „uruchom automatyzację ruch kamera”
  if (has(t, PAST_WORD)) return null; // „co wykryła kamera” → zdarzenia z kamer
  const off = has(t, /^(wylacz|wylaczyc|zatrzymaj|stop|zakoncz|przerwij|anuluj)$/);
  const words = target.filter((w) => !PTZ_WORD.test(w));
  const base = { kind: 'ptz' as const, target: words, pan: 0, tilt: 0, amount: 2 as 1 | 2 | 3 };
  if (track) return { ...base, op: off ? 'track_off' : 'track_on' };
  // „włącz światło w kamerze”, „zgaś lampę kamery” — białe światło kamery
  if (cam && has(t, /^(swiatl|swiatel|oswietl|lamp|latark|reflektor|podswietl)/)) return { ...base, op: off || has(t, /^(zgas|zgasic)$/) ? 'light_off' : 'light_on' };
  if (patrol || has(t, /^tras/)) return { ...base, op: off ? 'stop_tour' : 'tour' };
  if (has(t, /^gdzie$/) || has(t, /^(patrzy|celuje|skierowan)/)) return { ...base, op: 'where' };
  const pan = has(t, /^lewo$/) ? -1 : has(t, /^prawo$/) ? 1 : 0;
  const tilt = has(t, /^(gore|gory)$/) ? 1 : has(t, /^(dol|dolu)$/) ? -1 : 0;
  if (pan || tilt) {
    const amount = has(t, /^(troche|lekko|odrobin)/) ? 1 : has(t, /^(bardziej|mocn|duzo|maksymaln)/) ? 3 : 2;
    return { ...base, op: 'nudge', pan, tilt, amount };
  }
  if (has(t, /^(domow|wyjsciow|poczatk|srodk|centrum)/) || (!words.length && has(t, /^(domu|start)$/))) return { ...base, op: 'home' };
  if (off && !words.length) return { ...base, op: 'stop_tour' };
  return { ...base, op: 'goto' };
}

const has = (t: string[], re: RegExp) => t.some((w) => re.test(w));
const first = (t: string[], re: RegExp) => t.findIndex((w) => re.test(w));

/** Słowa celu: bez słów funkcyjnych, liczb i słów typu. */
function targetOf(t: string[]): { target: string[]; types: SpokenType[] } {
  const types: SpokenType[] = [];
  const target: string[] = [];
  for (const w of t) {
    const ty = typeOf(w);
    if (ty) {
      if (!types.includes(ty)) types.push(ty);
      continue;
    }
    if (STOP.has(w) || /^\d/.test(w)) continue;
    target.push(w);
  }
  return { target, types };
}

/** Pierwsza liczba w poleceniu (po zamianie słów na cyfry). */
function numberIn(t: string[], after = 0): number | null {
  for (let i = after; i < t.length; i++) if (/^\d+(\.\d+)?$/.test(t[i])) return Number(t[i]);
  return null;
}

/** Aplikacje telewizora rozpoznawane po nazwie (klucz → słowa w mowie). */
export const TV_APPS: { key: string; title: string; re: RegExp }[] = [
  { key: 'youtube', title: 'YouTube', re: /^(youtub|jutub)/ },
  { key: 'netflix', title: 'Netflix', re: /^netfli/ },
  { key: 'spotify', title: 'Spotify', re: /^spotif/ },
  { key: 'disney', title: 'Disney+', re: /^(disne|dysne)/ },
  { key: 'prime', title: 'Prime Video', re: /^(prime|prajm|amazon)/ },
  { key: 'max', title: 'Max', re: /^(max|hbo)$/ },
  { key: 'plex', title: 'Plex', re: /^(plex|pleks)/ },
  { key: 'kodi', title: 'Kodi', re: /^kodi/ },
  { key: 'twitch', title: 'Twitch', re: /^(twitch|twicz)/ },
];

const PAST_WORD = /^(byl|byla|bylo|byli|przechodzil|przechodzila|wykryl|wykryla|wykryly|wykryto|nagral|nagrala|nagraly|dzialo|ostatnio|kiedy)$/;
const EVENT_WORD = /^(kto$|kamer|monitoring|byl|byla|bylo|byli|ostatnio|kiedy|przechodzil|wykryl|wykryto|nagral|dzialo|sie|cos|ruch|osob|czlowiek|ludzi|ktos|przed|nocy|noc$|dzis|dzisiaj|wczoraj|twarz)/;
/** Polecenia, które można odłożyć w czasie („wyłącz światło za godzinę”). */
const DELAYABLE = new Set<Intent['kind']>(['valve', 'power', 'set_temp', 'boost', 'heating_mode', 'fireplace', 'run_automation', 'tv_volume', 'tv_app', 'tv_input', 'tv_channel', 'tv_media', 'ptz', 'lights_all', 'scene']);

/** Słowa treści przypomnienia bez „przypomnij mi”. */
function reminderText(words: string[]): string {
  const out = [...words];
  while (out.length && /^(przypomnij|przypomnisz|mi|nam|prosze|ze|zeby|abym|bym)$/.test(norm(out[0]).replace(/[^a-z]/g, ''))) {
    const w = norm(out[0]).replace(/[^a-z]/g, '');
    if (/^(ze|zeby|abym|bym)$/.test(w)) break;
    out.shift();
  }
  return out.join(' ').replace(/[.?!]+$/, '').trim();
}

/** Przypomnienia, minutnik, lista i odwołanie zaplanowanych. */
function parseTimers(text: string, t: string[], now: Date): Intent | null {
  const remindWord = has(t, /^(przypomnien|zaplanowan|minutnik|odliczan|timer)/);
  if (has(t, /^(anuluj|usun|odwolaj|skasuj|wylacz|zatrzymaj|stop|kasuj)$/) && (remindWord || has(t, /^odlicz/))) {
    const which = has(t, /^(minutnik|odlicz|timer)/) ? 'timer' : has(t, /^przypomnien/) ? 'remind' : 'all';
    return { kind: 'timers_cancel', which };
  }
  if ((remindWord && has(t, /^(jakie|jaki|lista|liste|pokaz|ile|co|mam|sa)$/) && !has(t, /^przypomnij$/)) || (has(t, /^zostalo$/) && has(t, /^ile$/)))
    return { kind: 'timers_list' };
  if (has(t, /^(przypomnij|przypomnisz)$/)) {
    const spec = findTime(text, now);
    const body = reminderText(spec ? spec.rest : text.split(/\s+/));
    return { kind: 'remind', at: spec?.at ?? null, label: spec?.label ?? '', text: body };
  }
  if (has(t, /^(minutnik|odlicz|timer|stoper)/)) {
    const w = text.split(/\s+/).map((x) => norm(x).replace(/[^a-z0-9:.,]/g, ''));
    for (let i = 0; i < w.length; i++) {
      const d = durationAt(w, i);
      if (d) return { kind: 'timer', at: now.getTime() + d.seconds * 1000, label: formatDuration(d.seconds) };
    }
    return { kind: 'timer', at: null, label: '' };
  }
  return null;
}

/**
 * Zamiar z tekstu. `now` — do godzin w przypomnieniach i poleceniach odłożonych w czasie.
 */
export function parseCommand(text: string, now = new Date()): Intent {
  const t = wordsToNumbers(tokens(text));
  if (!t.length) return { kind: 'unknown' };
  const timers = parseTimers(text, t, now);
  if (timers) return timers;
  // „wyłącz światło w salonie za godzinę”, „włącz kominek o osiemnastej”
  const spec = findTime(text, now);
  if (spec && spec.rest.length) {
    const command = spec.rest.join(' ');
    const inner = parseNow(command);
    if (DELAYABLE.has(inner.kind) && !(inner.kind === 'ptz' && inner.op === 'where')) return { kind: 'delayed', at: spec.at, label: spec.label, command, inner: inner.kind };
  }
  return parseNow(text);
}

// --- warianty wypowiedzi ---

/** Odmiany czasowników i potoczne zamienniki → forma, którą rozumie parser. */
const VARIANTS: [RegExp, string][] = [
  [/^(zaswiec|zaswiecic|zaswiecisz|zaswiecmy|zapalcie|zapalisz|zapalmy|zapalaj)$/, 'zapal'],
  [/^(wlaczcie|wlaczysz|wlaczmy|wlaczaj)$/, 'wlacz'],
  [/^(odpalcie|odpalisz|odpalmy|odpalic|odpalaj)$/, 'odpal'],
  [/^(uruchomic|uruchomcie|uruchomisz|uruchommy|startuj)$/, 'uruchom'],
  [/^(gasimy|gascie|zgascie|zgasisz|zgasmy|gas|gasic)$/, 'zgas'],
  [/^(wylaczcie|wylaczysz|wylaczmy|wylaczaj)$/, 'wylacz'],
  [/^(poglos|poglosnij|podglos|podglosnij|zglosnij|glosno)$/, 'glosniej'],
  [/^(przycisz|przyciszyc|przyciszysz|sciszysz|scisz|sciszyc)$/, 'ciszej'],
  [/^(podlewaj|podlewac|podlejesz|podlewajmy)$/, 'podlej'],
  [/^(otworzysz|otworzcie|otworzmy)$/, 'otworz'],
  [/^(zamkniesz|zamknijcie|zamknijmy)$/, 'zamknij'],
];

/** Grzecznościowe i wtrącone słowa: „czy możesz…”, „proszę…”, „hej, …” — pomijane. */
const FILLER = /^(mozesz|moglbys|moglabys|moglbym|mozna|mozecie|prosze|prosilbym|prosilabym|prosimy|chce|chcialbym|chcialabym|chcemy|potrzebuje|potrzebujemy|hej|okej|ok|nam|tez|jeszcze|no|szybko|tutaj|ten|ta|to|te|tego|tej|sobie|wiec)$/;

/** Słowa grzecznościowe usunięte, odmiany czasowników ujednolicone. „Co możesz” zostaje (pomoc). */
export function canonical(t: string[]): string[] {
  const help = t.includes('co') && has(t, /^(mozesz|potrafisz|umiesz)$/);
  const out: string[] = [];
  for (const w of t) {
    if (!help && FILLER.test(w)) continue;
    const v = VARIANTS.find(([re]) => re.test(w));
    out.push(v ? v[1] : w);
  }
  return out;
}

function isQuestionWord(t: string[]): boolean {
  return has(t, /^(czy|jaka|jaki|jakie|ile|jak)$/);
}

/** Słowa podnoszące / obniżające nastawę: „cieplej”, „podkręć ogrzewanie”, „zimno mi”. */
const WARMER = /^(cieplej|podkrec|podkrecic|zwieksz|zwiekszyc|podnies|podniesc|dogrzac)$/;
const COOLER = /^(chlodniej|zimniej|przykrec|przykrecic|skrec|skrecic|zmniejsz|zmniejszyc|obniz|obnizyc|zmniejszyc)$/;

function parseNow(text: string): Intent {
  const raw = wordsToNumbers(tokens(text));
  const t = canonical(raw);
  if (!t.length) return { kind: 'unknown' };
  const { target, types } = targetOf(t);
  const isQuestion = has(t, /^(czy|jaka|jaki|jakie|ile|jak)$/);

  if (has(t, /^(pomoc|pomocy)$/) || (t.includes('co') && has(t, /^(potrafisz|umiesz|mozesz)$/))) return { kind: 'help' };

  // Godzina i data: „która godzina”, „jaki dziś dzień”, „którego jest jutro”
  if (has(t, /^ktora$/) && has(t, /^godzin/) && !has(t, /^(przypomn|minutnik|odlicz)/)) return { kind: 'clock', what: 'time', offset: 0 };
  if ((has(t, /^(ktorego|data|date|daty)$/) || (has(t, /^(dzien|dzis|dzisiaj|jutro)$/) && has(t, /^(jaki|jaka|mamy)$/) && has(t, /^dzien$/)))
    && !has(t, /^(pogod|prognoz|padac|pada|temperatur|stopni)/)) {
    return { kind: 'clock', what: 'date', offset: t.includes('pojutrze') ? 2 : t.includes('jutro') ? 1 : t.includes('wczoraj') ? -1 : 0 };
  }

  // Alarm (uzbrojenie domu): „uzbrój alarm”, „rozbrój dom”, „czy alarm jest uzbrojony”, „włącz alarm”
  {
    const armWord = has(t, /^(uzbroj|zazbroj)/);
    const disarmWord = has(t, /^(rozbroj|odbroj)/);
    const alarmWord = has(t, /^(alarm|alarmu|alarmy)$/);
    const onlyAlarm = target.every((w) => /^(alarm|alarmu|alarmy|dom|domu|w|caly|calym|calego)$/.test(w));
    if (isQuestion && (armWord || disarmWord || (alarmWord && t.length <= 5))) return { kind: 'arm', armed: null };
    if (disarmWord) return { kind: 'arm', armed: false };
    if (armWord) return { kind: 'arm', armed: true };
    if (alarmWord && onlyAlarm && has(t, /^(wlacz|aktywuj|ustaw)$/)) return { kind: 'arm', armed: true };
    if (alarmWord && onlyAlarm && has(t, /^(wylacz|dezaktywuj)$/)) return { kind: 'arm', armed: false };
  }

  // Easter eggi: „lumos maxima” zapala, „nox” gasi wszystkie światła
  const joined = ` ${t.join(' ')} `;
  if (has(t, /^lumos$/) || joined.includes(' lu mos') || (has(t, /^(lumen|luna)$/) && has(t, /^(maxim|maksim|maksym|maxi)/)))
    return { kind: 'lights_all', on: true, magic: true };
  if ((t.length <= 2 && /^(nox|noks|nok)$/.test(t[0])) || (t.length === 1 && t[0] === 'noc')) return { kind: 'lights_all', on: false, magic: true };

  // Sceny (nie gdy to polecenie automatyzacji: „uruchom dobranoc”)
  const sceneOk = !has(t, /^(automatyzac|scen)/) && !has(t, /^(uruchom|odpal|aktywuj|wykonaj)$/);
  // Pomieszczenie przy scenie: „dobranoc w sypialni” (słowa sceny i wtrącenia odfiltrowane)
  const sceneTarget = () => target.filter((w) => !/^(dobranoc|dobra|noc|ide|klade|idziemy|kladziemy|spac|wychodze|wychodzimy|wyjezdzam|wyjezdzamy|wrocilem|wrocilam|wrocilismy|wrocilysmy|jestem|jestesmy|dzien|dobry)$/.test(w));
  if (sceneOk && (has(t, /^dobranoc$/) || joined.includes(' dobra noc ') || (has(t, /^(ide|klade|idziemy|kladziemy)$/) && has(t, /^spac$/)))) return { kind: 'scene', scene: 'goodnight', target: sceneTarget() };
  if (sceneOk && has(t, /^(wychodze|wychodzimy|wyjezdzam|wyjezdzamy)$/)) return { kind: 'scene', scene: 'leaving', target: sceneTarget() };
  if (has(t, /^(wrocilem|wrocilam|wrocilismy|wrocilysmy)$/) || (has(t, /^(jestem|jestesmy)$/) && has(t, /^(domu|dom)$/) && t.length <= 4)) return { kind: 'scene', scene: 'back', target: [] };
  if (joined.includes(' dzien dobry ')) return { kind: 'scene', scene: 'morning', target: sceneTarget() };

  // Wszystkie światła w domu
  const allWord = has(t, /^(wszystko|wszystkie|wszystkich|cale|caly|calym)$/);
  // „zgaś wszędzie”, „wyłącz światło wszędzie”
  const everywhere = has(t, /^wszedzie$/) && target.every((w) => /^(wszedzie|w|we|i)$/.test(w));
  const lightVerb = has(t, /^(zapal|zapalic|zgas|zgasic)$/);
  if ((types.includes('light') && allWord && !target.length) || (everywhere && (types.includes('light') || (lightVerb && !types.length)))) {
    if (has(t, /^(wlacz|wlaczyc|zapal|zapalic)$/)) return { kind: 'lights_all', on: true, magic: false };
    if (has(t, /^(wylacz|wylaczyc|zgas|zgasic)$/)) return { kind: 'lights_all', on: false, magic: false };
  }

  // Elektrozawór wody: „otwórz zawór”, „podlej ogród przez 10 minut”, „zakręć wodę”, „ile wody dziś”
  const valveWord = has(t, /^(zawor|elektrozawor|podlej|podlac|podlewa|nawadn|zraszacz|odkrec|zakrec)/) || has(t, /^(woda|wode|wody|woda)$/);
  if (valveWord && !has(t, /^(temperatur|stopni|cieplo|zimno)/)) {
    const vTarget = target.filter((w) => !/^(zawor|elektrozawor|podlej|podlac|podlewa|nawadn|zraszacz|odkrec|zakrec|woda|wode|wody|otworz|zamknij|pusc|przez|minut|godzin|sekund|pol|poltorej|litr|przeplyw|leci|zuzyl|zuzycie|otwart|zamkniet|dzis|dzisiaj|zacznij|rozpocznij|skoncz|zakoncz|koniec|przestan|poszlo|poszla|dziala|trwa|idzie|wlaczon|wylaczon|zuzyli|zuzylismy)/.test(w));
    if (has(t, /^ile$/) || has(t, /^(zuzyl|zuzycie|litr|przeplyw)/)) return { kind: 'valve', op: 'usage', seconds: null, target: vTarget };
    if (has(t, /^(zamknij|zakrec|zakrecic|wylacz|zatrzymaj|stop|przestan|skoncz|zakoncz|koniec|wstrzymaj|zgas)/)) return { kind: 'valve', op: 'close', seconds: null, target: vTarget };
    const w0 = text.split(/\s+/).map((x) => norm(x).replace(/[^a-z0-9:.,]/g, ''));
    const hasDuration = w0.some((_, i) => durationAt(w0, i) !== null);
    // „nawadnianie na 10 minut” (bez czasownika, z czasem) też otwiera
    const opening = has(t, /^(otworz|otworzyc|odkrec|wlacz|podlej|podlac|uruchom|odpal|pusc|zacznij|rozpocznij|start)/) || (hasDuration && !isQuestion);
    if (opening && !isQuestion) {
      const w = text.split(/\s+/).map((x) => norm(x).replace(/[^a-z0-9:.,]/g, ''));
      let seconds: number | null = null;
      for (let i = 0; i < w.length && seconds === null; i++) seconds = durationAt(w, i)?.seconds ?? null;
      // „podlej” bez czasu: 10 minut (woda nie leci bez końca)
      if (seconds === null && has(t, /^(podlej|podlac)$/)) seconds = 600;
      return { kind: 'valve', op: 'open', seconds, target: vTarget };
    }
    return { kind: 'valve', op: 'status', seconds: null, target: vTarget };
  }

  // Zdarzenia z kamer: „czy ktoś był na tarasie”, „co wykryły kamery w nocy”, „kiedy ostatnio był ruch”
  if ((has(t, /^kamer/) && has(t, PAST_WORD)) || (has(t, /^(ktos|kto$|ruch|osob|czlowiek|ludzi|twarz)/) && has(t, PAST_WORD)) || has(t, /^dzialo$/)) {
    const period = has(t, /^(kiedy|ostatnio)$/) ? 'last' : has(t, /^(nocy|noc)$/) ? 'night' : has(t, /^wczoraj$/) ? 'yesterday' : has(t, /^(dzis|dzisiaj)$/) ? 'today' : 'recent';
    return { kind: 'camera_events', target: target.filter((w) => !EVENT_WORD.test(w)), human: has(t, /^(ktos|kto$|osob|czlowiek|ludzi|twarz)/), period };
  }

  // Falownik i fotowoltaika
  const energyQ = has(t, /^(falownik|fotowolt|panel|pv$|magazyn|akumulator|produkc|produkuj|wyprodukow|produkowal|oddaj|eksport|siec$|sieci$|energi|kilowat)/)
    || (has(t, /^bateri/) && !types.includes('climate'))
    || (has(t, /^(pobiera|zuzywa|zuzycie|zuzyl|pradu|prad)/) && !types.length && target.every((w) => /^(dzis|dzisiaj|wczoraj|zuzy|pobier|prad|energi|dom|cal|wszystk)/.test(w)));
  if (energyQ && !types.includes('climate')) {
    const aspect = has(t, /^wczoraj$/) ? 'yesterday'
      : has(t, /^(dzis|dzisiaj)$/) ? 'today'
      : has(t, /^(panel|fotowolt|produk|wyprodukow|pv$)/) ? 'pv'
      : has(t, /^(bateri|magazyn|akumulator|naladowan)/) ? 'battery'
      : has(t, /^(siec$|sieci$|oddaj|eksport|import)/) ? 'grid'
      : has(t, /^(pobiera|zuzywa|zuzycie|pradu|prad)/) ? 'load'
      : 'all';
    return { kind: 'inverter', aspect };
  }

  // Telewizor: aplikacje, wejścia, kanały, odtwarzanie
  const tvTarget = target.filter((w) => !TV_APPS.some((a) => a.re.test(w)) && !/^(aplikac|otworz|hdmi|kanal|nastepn|poprzedn|kolejn|gore|dol|wyzej|nizej|pauz|zapauzuj|wstrzymaj|odtwarzaj|odtworz|wznow|graj|leci|telewizj|wejsci|przelacz|film)/.test(w));
  // „hbo światło jadalnię” — przesłyszane „zapal”: zdanie o świetle nie uruchamia aplikacji w telewizorze
  const aboutLight = has(t, /^(swiatl|swiatel|oswietl|lamp|zarow|zyrandol|kinkiet)/);
  // Aplikacja tylko z czasownikiem („włącz netflix”) albo sama nazwa („netflix na telewizorze”):
  // „jadalnią łazienki disney” to szum rozmowy, a nie polecenie
  const appVerb = has(t, /^(wlacz|wlaczyc|uruchom|uruchomic|odpal|otworz|otworzyc|pusc|zapusc|daj|wejdz|przejdz)$/);
  const appAlone = tvTarget.every((w) => /^(w|na|telewiz|tv$|tiwi)/.test(w));
  if (!has(t, /^przypomn/) && !aboutLight && !has(t, /^(obroc|obrot|kamer)/) && (appVerb || appAlone)) {
    const app = TV_APPS.find((a) => has(t, a.re));
    if (app) return { kind: 'tv_app', app: app.key, target: tvTarget };
    if (has(t, /^aplikac/) && has(t, /^(otworz|uruchom|wlacz|odpal)$/)) return { kind: 'tv_app', app: '', target: tvTarget };
  }
  if (has(t, /^hdmi$/)) return { kind: 'tv_input', input: `HDMI_${numberIn(t) ?? 1}`, target: tvTarget };
  if (has(t, /^telewizj/) && has(t, /^(przelacz|przelaczyc|zmien|wejscie)$/)) return { kind: 'tv_input', input: 'TV', target: tvTarget };
  if (has(t, /^kanal/)) {
    const step = has(t, /^(nastepn|kolejn|gore|wyzej|plus)/) ? 1 : has(t, /^(poprzedn|dol|nizej|minus|wczesniejsz)/) ? -1 : 0;
    return { kind: 'tv_channel', value: step ? null : numberIn(t), step, target: tvTarget };
  }
  if (has(t, /^(pauza|pauze|zapauzuj|wstrzymaj)$/)) return { kind: 'tv_media', op: 'pause', target: tvTarget };
  if (has(t, /^(odtwarzaj|odtworz|wznow|graj)$/)) return { kind: 'tv_media', op: 'play', target: tvTarget };
  if (has(t, /^leci$/) || (t.includes('co') && types.includes('tv') && !has(t, /^(wlacz|wylacz|zgas)/))) return { kind: 'tv_query', target: tvTarget };

  // Kamery PTZ (przed pogodą i ustawianiem: „ustaw kamerę na schody dwa”)
  const ptz = parsePtz(t, target);
  if (ptz) return ptz;

  // Pogoda i prognoza
  const weatherWord = has(t, /^(pogod|prognoz|padac|pada|padal|deszcz|snieg|sniez|wiatr$|wiatru|wiatrem|wiac|wieje|wietrzn|burz|parasol|slonecz|slonce|pochmurn)/);
  const outside = has(t, /^(zewnatrz|dworze|polu|zewnetrzn)$/);
  const dayWord = has(t, /^(jutro|pojutrze|weekend)/) || t.some((w) => WEEKDAYS.some(([re]) => re.test(w)));
  if (weatherWord || (outside && has(t, /^(temperatur|stopni|cieplo|zimno|ile|jak|jaka|co)$|^(temperatur|stopni)/)) || (dayWord && has(t, /^(temperatur|stopni|cieplo|zimno|bedzie)/))) {
    const aspect = has(t, /^(padac|pada|padal|deszcz|parasol)/) ? 'rain'
      : has(t, /^(snieg|sniez)/) ? 'snow'
      : has(t, /^(wiatr$|wiatru|wiatrem|wiac|wieje|wietrzn)/) ? 'wind'
      : has(t, /^(temperatur|stopni|cieplo|zimno)/) ? 'temp'
      : 'general';
    return { kind: 'weather', day: weatherDay(t), aspect };
  }

  // Telewizor: głośność
  if (has(t, /^(glosniej|podglosnij)$/)) return { kind: 'tv_volume', op: 'up', value: numberIn(t), target };
  if (has(t, /^(ciszej|sciszyc|scisz)$/)) return { kind: 'tv_volume', op: 'down', value: numberIn(t), target };
  if (has(t, /^(wycisz|wyciszyc)$/)) return { kind: 'tv_volume', op: 'mute', value: null, target };
  if (has(t, /^(glosnosc|glosnosci)$/) && numberIn(t) !== null) return { kind: 'tv_volume', op: 'set', value: numberIn(t), target };
  if (has(t, /^dzwiek$/) && has(t, /^(wlacz|przywroc)$/)) return { kind: 'tv_volume', op: 'unmute', value: null, target };

  // Kominek
  if (types.includes('fireplace')) {
    const off = has(t, /^(wylacz|zakoncz|zatrzymaj|stop|koniec)$/);
    const hi = first(t, /^(godzin|godziny|godzine)$/);
    const hours = hi > 0 && /^\d/.test(t[hi - 1]) ? Number(t[hi - 1]) : hi >= 0 ? 1 : null;
    const si = first(t, /^stop/);
    const temp = si > 0 && /^\d/.test(t[si - 1]) ? Number(t[si - 1]) : null;
    return { kind: 'fireplace', on: !off, temp, hours };
  }

  // Boost / dogrzanie
  if (has(t, /^(boost|bust|busta|boosta|dogrzej|podgrzej|dogrzanie)$/)) {
    return { kind: 'boost', on: !has(t, /^(wylacz|zakoncz|zatrzymaj|anuluj|stop)$/) };
  }

  // Zmiana nastawy o stopień: „cieplej w salonie”, „podkręć ogrzewanie”, „zimno mi”, „obniż temperaturę o dwa stopnie”
  const num = numberIn(t);
  const soundCtx = types.includes('tv') || has(t, /^(glos|dzwiek|telewiz|muzyk)/);
  const tempCtx = types.includes('climate') || types.includes('heating') || has(t, /^(temperatur|ogrzewan|grzani|cieplej|chlodniej|zimniej)/);
  const byStep = num !== null && num <= 5 && t[t.indexOf(String(num)) - 1] === 'o';
  if (!soundCtx && !isQuestionWord(t) && (num === null || byStep)) {
    const feel = has(t, /^(mi|nam)$/) || raw.includes('mi') || raw.includes('nam');
    const warmer = has(t, WARMER) || (has(t, /^zimno$/) && feel);
    const cooler = has(t, COOLER) || (has(t, /^(goraco|duszno)$/) && feel) || (t.includes('za') && has(t, /^(cieplo|goraco)$/));
    if ((warmer || cooler) && (tempCtx || has(t, /^(cieplej|chlodniej|zimniej|zimno|goraco|duszno|cieplo)$/)) && warmer !== cooler) {
      const step = byStep ? num! : 1;
      const tTypes = target.length ? types.filter((x) => x !== 'heating') : types;
      return { kind: 'adjust_temp', delta: warmer ? step : -step, types: tTypes, target: target.filter((w) => !WARMER.test(w) && !COOLER.test(w) && !/^(goraco|duszno|za|ogrzewan|grzani)/.test(w)) };
    }
  }

  // Temperatura zadana: „ustaw … na 21”, „zrób 21 stopni”
  const setVerb = has(t, /^(ustaw|zmien|zrob|nastaw|podnies|obniz)$/);
  if (num !== null && !isQuestion && (setVerb || has(t, /^stop/)) && !has(t, /^(glosnosc|glosnosci)$/)) {
    return { kind: 'set_temp', value: num, target, types };
  }

  // Termostaty i głowice: odczyt
  const climateQ = types.includes('climate') || has(t, /^(zadan|nastaw)/);
  if (climateQ && (isQuestion || has(t, /^(podaj|powiedz|sprawdz|stan|pokazuj|ktore|ktory|ktora|zadan|nastaw|co)$|^(pokazuj|zadan|nastaw)/))) {
    const aspect = has(t, /^bateri/) ? 'battery' : has(t, /^(okno|okna|oknem|otwart)/) ? 'window' : has(t, /^(grzeje|grzeja|grzanie|pracuj|dziala)/) ? 'heating' : 'all';
    return { kind: 'query_thermostat', target, aspect };
  }

  // Tryb ogrzewania
  if (types.includes('heating') || has(t, /^(harmonogram|harmonogramu|automatyczny|automatycznym)$/)) {
    if (has(t, /^(automatyczny|automatycznym|harmonogram|harmonogramu|harmonogramem)$/)) return { kind: 'heating_mode', mode: 'auto' };
    if (isQuestion || has(t, /^(grzeje|dziala|pracuje|chodzi)$/)) return { kind: 'query_heating' };
    if (has(t, /^(wylacz|wylaczyc|zatrzymaj|zgas|zgasic)$/)) return { kind: 'heating_mode', mode: 'off' };
    if (has(t, /^(wlacz|wlaczyc|uruchom|zapal|zapalic)$/)) return { kind: 'heating_mode', mode: 'auto' };
  }

  // Automatyzacje i sceny: „jakie są sceny w salonie”, „uruchom scenę kino w salonie”, „włącz scenę w kuchni”
  if (types.includes('automation') && (isQuestion || has(t, /^(lista|liste|pokaz|wymien|podaj|powiedz)$/))) {
    return { kind: 'list_scenes', target: target.filter((w) => !/^(lista|liste|pokaz|wymien|mamy|mam|sa)$/.test(w)) };
  }
  if (types.includes('automation') || (has(t, /^(uruchom|odpal|aktywuj|wykonaj)$/) && !types.some((x) => x !== 'automation'))) {
    if (target.length || types.includes('automation')) return { kind: 'run_automation', target };
  }

  // Pytania
  if (isQuestion || has(t, /^(podaj|powiedz|sprawdz)$/)) {
    if (has(t, /^(temperatur|stopni|cieplo|zimno|wilgotn)/)) return { kind: 'query_temp', target, types, humidity: has(t, /^wilgotn/) };
    if (has(t, /^(otwart|zamknie|otwarci)/) || types.includes('contact')) return { kind: 'query_open', target, types };
    if (has(t, /^(ruch|ruchu|ktos|obecn)/)) return { kind: 'query_motion', target };
    if (has(t, /^(moc|pobiera|bierze|zuzywa|zuzycie|pradu|prad|watow)$/)) return { kind: 'query_power', target, types };
    if (has(t, /^(wlaczon|wylaczon|zapalon|swieci|dziala|chodzi)/)) return { kind: 'query_state', target, types };
  }

  // Włącz / wyłącz
  const all = has(t, /^(wszystko|wszystkie|wszystkich|cale|caly)$/);
  // many: liczba mnoga („włącz gniazdka w kanciapie”, „zgaś lampy”) — wszystkie pasujące, bez dopytywania
  const many = has(t, /^(gniazdka|gniazda|wtyczki|lampy|lampki|swiatla|telewizory|wentylatory|wiatraki|ledy|kinkiety|zarowki)$/);
  const pm = many ? { many } : {};
  // lightVerb: „zgaś w salonie”, „zapal w kuchni” — samo pomieszczenie po zgaś / zapal znaczy światło
  if (has(t, /^(wlacz|wlaczyc|zapal|zapalic|uruchom|odpal)$/)) return { kind: 'power', on: true, target, types, all, ...pm, ...(lightVerb ? { lightVerb } : {}) };
  if (has(t, /^(wylacz|wylaczyc|zgas|zgasic|zatrzymaj)$/)) return { kind: 'power', on: false, target, types, all, ...pm, ...(lightVerb ? { lightVerb } : {}) };
  if (has(t, /^(przelacz|przelaczyc)$/)) return { kind: 'power', on: 'toggle', target, types, all, ...pm };

  // Światło bez czasownika: „daj światło w kuchni”, „potrzebuję światła”, „ciemno w salonie”, „światło w kuchni”
  // „ciemno w salonie” / „za jasno w kuchni” — światło, choć nie padło słowo „światło”
  if (!isQuestion && !types.length && (t.includes('ciemno') || (t.includes('za') && t.includes('jasno')))) {
    return { kind: 'power', on: t.includes('ciemno'), target: target.filter((w) => !/^(ciemno|jasno|za)$/.test(w)), types: ['light'], all: false };
  }
  if (types.includes('light') && !isQuestion) {
    const lt = target.filter((w) => !/^(daj|dajcie|zrob|ciemno|jasno|za)$/.test(w));
    if (has(raw, /^(daj|dajcie|zrob|chce|chcemy|potrzebuje|potrzebujemy|ciemno)$/)) return { kind: 'power', on: true, target: lt, types, all };
    if (t.includes('za') && t.includes('jasno')) return { kind: 'power', on: false, target: lt, types, all };
    if (t.length <= 4) return { kind: 'power', on: 'toggle', target: lt, types, all };
  }

  if (has(t, /^(temperatur|wilgotn)/)) return { kind: 'query_temp', target, types, humidity: has(t, /^wilgotn/) };
  return { kind: 'unknown' };
}

// --- słownik dla rozpoznawania mowy ---

/** Słowa poleceń (z polskimi znakami, tak jak w modelu mowy). */
/**
 * Nazwy spoza słownika modelu mowy: model zamiast nich słyszy podobne znane słowa („kanciapie” → „kanapie”).
 * Gdy taka nazwa jest w domu, te słowa trafiają do słownika poleceń i są zamieniane z powrotem.
 */
export const SPOKEN_STANDINS: { stem: RegExp; words: Record<string, string> }[] = [
  {
    stem: /^kanciap/,
    words: { kanapa: 'kanciapa', kanapie: 'kanciapie', kanapy: 'kanciapy', 'kanapę': 'kanciapę', 'kanapą': 'kanciapą', kanciasty: 'kanciapa', kanciasta: 'kanciapa' },
  },
];

/** Zastępcze słowa dla nazw z domu (bez tych, które same są w nazwach). */
export function standinsFor(names: string[]): Map<string, string> {
  const words = new Set(names.flatMap((n) => n.toLowerCase().split(/[^\p{L}\p{N}]+/u)).filter(Boolean));
  const out = new Map<string, string>();
  for (const s of SPOKEN_STANDINS) {
    if (![...words].some((w) => s.stem.test(norm(w)))) continue;
    for (const [heard, meant] of Object.entries(s.words)) if (!words.has(heard)) out.set(heard, meant);
  }
  return out;
}

export const COMMAND_WORDS = (
  'alarm alarmu uzbrój rozbrój uzbrojony uzbrojona rozbrojony dom domu ' +
  'góra górze górę piętro piętrze parter parterze dół dole strych strychu poddasze poddaszu piwnica piwnicy całym całe ' +
  'wszędzie oraz włącz wyłącz włączyć wyłączyć zapal zgaś przełącz uruchom odpal aktywuj wykonaj zatrzymaj ustaw zmień zrób nastaw podnieś obniż ' +
  'światło światła białe lampa lampę lampy lampka lampkę lampki oświetlenie żyrandol gniazdko gniazdka gniazdku wtyczkę ' +
  'telewizor telewizora telewizorze telewizję wentylator wentylatora wiatrak termostat termostatu głowicę głowica kaloryfer grzejnik czujnik termometr ' +
  'drzwi okno okna oknie brama bramy furtka piec pieca piecu ogrzewanie ogrzewania kominek kominka kominku boost dogrzej podgrzej ' +
  'automatyzację automatyzacja automatyzacje automatyzacji scenę scena sceny scen scenie wymień tryb trybie automatyczny harmonogram ręczny ' +
  'w we na do u z ze i o przez czy jaka jaki jakie ile jak jest są mi proszę teraz podaj powiedz sprawdź ' +
  'temperatura temperaturę temperatury stopni stopnia stopnie stopień wilgotność wilgotności ciepło zimno ' +
  'otwarte otwarta otwarty zamknięte zamknięta zamknięty włączone włączony włączona wyłączone wyłączony wyłączona zapalone zapalony zapalona świeci ' +
  'grzeje działa pracuje chodzi moc pobiera bierze zużywa prądu watów ruch ruchu wykryty ktoś ' +
  'głośniej ciszej wycisz głośność dźwięk przywróć wszystko wszystkie cały całym dom domu pokój pokoju ' +
  'pogoda pogody pogodę prognoza prognozę prognozy dziś dzisiaj jutro pojutrze poniedziałek wtorek środa środę czwartek piątek sobota sobotę niedziela niedzielę weekend ' +
  'będzie padać pada deszcz deszczu śnieg śniegu wiatr wiać wieje wietrznie burza burze parasol słonecznie zewnątrz dworze polu ' +
  'zadana zadaną zadanej nastawa nastawę ustawiony ustawiona które który która grzeją bateria baterii baterie bateriach pokazuje pokazują wykryły wykrył wykryte otwarte stan termostaty termostatów głowice głowic kaloryfery ' +
  'kamera kamerę kamery kamerze kamerą kamer obróć obrót skieruj pokaż pozycja pozycję pozycji domowa domową domowej wyjściowa wyjściową wyjściowej środek ' +
  'lewo prawo górę góry dół dołu trochę lekko bardziej mocniej gdzie patrzy patrzą celuje trasa trasę trasy patrol patrolu śledzenie śledzenia śledź wznów przerwij start ' +
  'lumos lu mos lumen luna maxima maksima nox ' +
  'przypomnij przypomnisz przypomnienie przypomnienia przypomnień zaplanowane minutnik minutnika odlicz odliczanie anuluj usuń odwołaj zostało lista ' +
  'za sekund sekundy sekundę minutę minuty półtorej że żeby ' +
  'pierwszej drugiej trzeciej czwartej piątej szóstej siódmej ósmej dziewiątej dziesiątej jedenastej dwunastej trzynastej czternastej piętnastej szesnastej siedemnastej osiemnastej dziewiętnastej dwudziestej ' +
  'pierwszą drugą trzecią czwartą piątą szóstą siódmą ósmą dziewiątą dziesiątą jedenastą dwunastą ' +
  'falownik falownika fotowoltaika fotowoltaiki panele paneli produkują produkcja produkcji wyprodukowały wyprodukowaliśmy zużycie zużyliśmy zużywa energii energia ' +
  'sieci sieć oddajemy pobieramy magazyn magazynu akumulator naładowana naładowany wczoraj kilowatów ' +
  'był była było byli ktoś przechodził wykryła wykryły wykryto nagrała ostatnio kiedy działo się coś noc nocy przed osoba osobę człowieka twarz kamery kamerach ' +
  'dobranoc dobra idę spać kładę wychodzę wychodzimy wróciłem wróciłam wróciliśmy jestem jesteśmy dzień dobry ' +
  'zaświeć zaświecić gasimy włączcie możesz mógłbyś mogłabyś chcę chciałbym chciałabym potrzebuję daj ciemno jasno hej okej też jeszcze ' +
  'cieplej chłodniej zimniej podkręcić zwiększ zmniejsz gorąco która którego data datę dzień godzina kto skończ zacznij koniec przestań leci poszło mamy ' +
  'zawór zaworu zawory woda wodę wody podlać podlewanie nawadnianie odkręcić zakręcić kran kranu trawnik ogród litrów litry przepływ puść ' +
  'youtube netflix spotify disney prime video max hbo plex kodi twitch aplikację aplikacja otwórz hdmi kanał kanału następny poprzedni pauza zapauzuj odtwarzaj leci telewizję ' +
  'godzin godziny godzinę godzina minut pół przecinek zakończ koniec anuluj stop pomoc co potrafisz umiesz ' +
  'zero jeden jedna dwa dwie trzy cztery pięć sześć siedem osiem dziewięć dziesięć jedenaście dwanaście trzynaście czternaście piętnaście ' +
  'szesnaście siedemnaście osiemnaście dziewiętnaście dwadzieścia trzydzieści czterdzieści pięćdziesiąt sześćdziesiąt siedemdziesiąt osiemdziesiąt dziewięćdziesiąt sto'
).split(/\s+/);

/**
 * Przypuszczalne formy odmiany słowa z nazwy („Salon” → „salonie”, „Łazienka” → „łazience”, „Ganek” → „ganku”).
 * Model mowy pomija słowa, których nie zna, więc nadmiarowe formy nie szkodzą.
 */
export function inflections(word: string): string[] {
  const w = word.toLocaleLowerCase('pl-PL');
  if (!/^[a-ząćęłńóśźż]{3,}$/.test(w)) return /^[a-ząćęłńóśźż]+$/.test(w) ? [w] : [];
  const out = new Set<string>([w]);
  const s = w.slice(0, -1);
  const last = w.slice(-1);
  if (w.endsWith('ia')) {
    out.add(s); // sypialnia → sypialni
    out.add(`${s}ę`);
    out.add(`${s}ą`);
  } else if (last === 'a') {
    for (const e of ['y', 'i', 'ę', 'ą', 'ie']) out.add(s + e);
    if (w.endsWith('ka')) out.add(`${w.slice(0, -2)}ce`);
    if (w.endsWith('ga')) out.add(`${w.slice(0, -2)}dze`);
    if (w.endsWith('ra')) out.add(`${w.slice(0, -2)}rze`);
    if (w.endsWith('ta')) out.add(`${w.slice(0, -2)}cie`);
    if (w.endsWith('pa') || w.endsWith('ba') || w.endsWith('na') || w.endsWith('sa') || w.endsWith('wa') || w.endsWith('ma')) out.add(`${s}ie`);
    out.add(w.replace(/óra$/, 'órze'));
  } else if (last === 'o' || last === 'e') {
    out.add(`${s}a`);
    out.add(`${s}u`);
    out.add(`${s}ie`);
    out.add(`${s}em`);
  } else if (w.endsWith('ek')) {
    const b = w.slice(0, -2);
    for (const e of ['ku', 'kiem', 'ka']) out.add(b + e);
  } else if (/[bcdfghjklłmnprstwzźżś]$/.test(w)) {
    for (const e of ['u', 'a', 'em', 'ie', 'owi']) out.add(w + e);
    if (last === 't') out.add(`${s}cie`);
    if (last === 'r') out.add(`${w}ze`);
    if (last === 'd') out.add(`${s}dzie`);
    if (w.endsWith('ół')) out.add(`${w.slice(0, -2)}ole`);
  }
  return [...out].filter((x) => x.length >= 2);
}

/** Słownik dla rozpoznawania: polecenia + słowa z nazw (z odmianą). */
export function buildGrammar(names: string[]): string[] {
  const words = new Set(COMMAND_WORDS);
  for (const n of names) {
    for (const w of n.toLocaleLowerCase('pl-PL').split(/[^a-ząćęłńóśźż]+/)) for (const f of inflections(w)) words.add(f);
  }
  return [...words].filter(Boolean).sort();
}
