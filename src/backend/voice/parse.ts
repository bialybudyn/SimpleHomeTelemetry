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
    return ['na', 'do', 'o', 'przez', 'i', 'przecinek'].includes(prev) || /^(stop|godzin|minut|procent)/.test(next);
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

// --- typy urządzeń w mowie ---

export type SpokenType = 'light' | 'plug' | 'tv' | 'fan' | 'climate' | 'sensor' | 'contact' | 'occupancy' | 'heating' | 'fireplace' | 'automation';

const TYPE_WORDS: [RegExp, SpokenType][] = [
  [/^(swiat|lamp|oswietl|zarow|zyrandol)/, 'light'],
  [/^(gniazd|wtycz)/, 'plug'],
  [/^(telewiz|tv$|tiwi|telewizj)/, 'tv'],
  [/^(wentylat|wiatrak)/, 'fan'],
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
  | { kind: 'power'; on: boolean | 'toggle'; target: string[]; types: SpokenType[]; all: boolean }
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
  | { kind: 'help' }
  | { kind: 'unknown' };

/** Polecenia kamer PTZ: pozycja, pozycja domowa, trasa, obrót w kierunku, śledzenie ruchu, „gdzie patrzy”. */
export type PtzVoiceOp = 'goto' | 'home' | 'tour' | 'stop_tour' | 'nudge' | 'track_on' | 'track_off' | 'where';

/** Słowa polecenia kamery — nie są nazwą pozycji. */
const PTZ_WORD = /^(kamer|obroc|obrot|skieruj|przekrec|pozycj|ustaw|pokaz|patrz|spojrz|tras|patrol|sledz|lewo|prawo|gore|gory|dol|dolu|troche|lekko|odrobin|bardziej|mocn|duzo|gdzie|celuje|skierowan|start|stop|wznow|przerwij|zakoncz|wlacz|wylacz|uruchom|zatrzymaj|odpal|domow|wyjsciow|poczatk|srodk|centrum)/;

function parsePtz(t: string[], target: string[]): Intent | null {
  const cam = has(t, /^kamer/);
  const turn = has(t, /^(obroc|obrot|skieruj|przekrec)/);
  const track = has(t, /^sledz/);
  const patrol = has(t, /^patrol/);
  if (!cam && !turn && !track && !patrol) return null;
  if (has(t, /^(automatyzac|scen)/)) return null; // „uruchom automatyzację ruch kamera”
  const off = has(t, /^(wylacz|wylaczyc|zatrzymaj|stop|zakoncz|przerwij|anuluj)$/);
  const words = target.filter((w) => !PTZ_WORD.test(w));
  const base = { kind: 'ptz' as const, target: words, pan: 0, tilt: 0, amount: 2 as 1 | 2 | 3 };
  if (track) return { ...base, op: off ? 'track_off' : 'track_on' };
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

export function parseCommand(text: string): Intent {
  const t = wordsToNumbers(tokens(text));
  if (!t.length) return { kind: 'unknown' };
  const { target, types } = targetOf(t);
  const isQuestion = has(t, /^(czy|jaka|jaki|jakie|ile|jak)$/);

  if (has(t, /^(pomoc|pomocy)$/) || (t.includes('co') && has(t, /^(potrafisz|umiesz|mozesz)$/))) return { kind: 'help' };

  // Kamery PTZ (przed pogodą i ustawianiem: „ustaw kamerę na schody dwa”)
  const ptz = parsePtz(t, target);
  if (ptz) return ptz;

  // Pogoda i prognoza
  const weatherWord = has(t, /^(pogod|prognoz|padac|pada|padal|deszcz|snieg|sniez|wiatr$|wiatru|wiatrem|wiac|wieje|wietrzn|burz|parasol|slonecz|slonce|pochmurn)/);
  const outside = has(t, /^(zewnatrz|dworze|polu|zewnetrzn)$/);
  const dayWord = has(t, /^(jutro|pojutrze|weekend)/) || t.some((w) => WEEKDAYS.some(([re]) => re.test(w)));
  if (weatherWord || (outside && has(t, /^(temperatur|stopni|cieplo|zimno|ile)/)) || (dayWord && has(t, /^(temperatur|stopni|cieplo|zimno|bedzie)/))) {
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

  // Temperatura zadana: „ustaw … na 21”, „zrób 21 stopni”
  const num = numberIn(t);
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
    if (has(t, /^(wylacz|wylaczyc|zatrzymaj)$/)) return { kind: 'heating_mode', mode: 'off' };
    if (has(t, /^(wlacz|wlaczyc|uruchom)$/)) return { kind: 'heating_mode', mode: 'auto' };
  }

  // Automatyzacje i sceny
  if (types.includes('automation') || (has(t, /^(uruchom|odpal|aktywuj|wykonaj)$/) && !types.some((x) => x !== 'automation'))) {
    if (target.length) return { kind: 'run_automation', target };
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
  if (has(t, /^(wlacz|wlaczyc|zapal|zapalic|uruchom|odpal)$/)) return { kind: 'power', on: true, target, types, all };
  if (has(t, /^(wylacz|wylaczyc|zgas|zgasic|zatrzymaj)$/)) return { kind: 'power', on: false, target, types, all };
  if (has(t, /^(przelacz|przelaczyc)$/)) return { kind: 'power', on: 'toggle', target, types, all };

  if (has(t, /^(temperatur|wilgotn)/)) return { kind: 'query_temp', target, types, humidity: has(t, /^wilgotn/) };
  return { kind: 'unknown' };
}

// --- słownik dla rozpoznawania mowy ---

/** Słowa poleceń (z polskimi znakami, tak jak w modelu mowy). */
export const COMMAND_WORDS = (
  'włącz wyłącz włączyć wyłączyć zapal zgaś przełącz uruchom odpal aktywuj wykonaj zatrzymaj ustaw zmień zrób nastaw podnieś obniż ' +
  'światło światła światło lampa lampę lampy lampka lampkę lampki oświetlenie żyrandol gniazdko gniazdka gniazdku wtyczkę ' +
  'telewizor telewizora telewizorze telewizję wentylator wentylatora wiatrak termostat termostatu głowicę głowica kaloryfer grzejnik czujnik termometr ' +
  'drzwi okno okna oknie brama bramy furtka piec pieca piecu ogrzewanie ogrzewania kominek kominka kominku boost dogrzej podgrzej ' +
  'automatyzację automatyzacja scenę scena tryb trybie automatyczny harmonogram ręczny ' +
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
