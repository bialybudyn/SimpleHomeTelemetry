import { Injectable, computed, signal } from '@angular/core';
import type { Device } from '../models/telemetry.models';

/** Polskie nazwy kategorii — żeby dało się szukać np. „gniazdko”, „ruch”, „głowica”. */
const CATEGORY_WORDS: Record<string, string> = {
  climate: 'głowica termostat grzejnik',
  fan: 'wentylator',
  vacuum: 'odkurzacz robot sprzątanie',
  plug: 'gniazdko gniazdo wtyczka',
  switch: 'przekaźnik wyłącznik włącznik światło',
  sensor: 'czujnik temperatura wilgotność termometr',
  smoke: 'dym czujnik dymu',
  contact: 'okno drzwi kontaktron',
  occupancy: 'ruch obecność czujnik ruchu',
  water_leak: 'zalanie woda wyciek',
  button: 'przycisk pilot',
  tv: 'telewizor tv',
};

/** Małe litery bez polskich znaków: „Łazienka” = „lazienka”. */
export function normalizeSearch(s: string): string {
  return s
    .toLocaleLowerCase('pl-PL')
    .replace(/ł/g, 'l')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '');
}

/** Czy urządzenie pasuje do zapytania (każde słowo musi wystąpić: nazwa, model, producent, kategoria, IP, adres). */
export function deviceMatches(d: Device, query: string): boolean {
  const words = normalizeSearch(query).split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = normalizeSearch(
    [d.friendly_name, d.room, d.model, d.vendor, d.description, d.ip_address, d.ieee_address, d.tuya_product_name, d.category, CATEGORY_WORDS[d.category ?? ''], d.protocol === 'wifi' ? 'wifi wi-fi' : 'zigbee']
      .filter(Boolean)
      .join(' '),
  );
  return words.every((w) => hay.includes(w));
}

/** Globalna szukajka urządzeń na Pulpicie (wspólna dla sekcji Zigbee, Wi-Fi i telewizorów). */
@Injectable({ providedIn: 'root' })
export class DeviceSearch {
  readonly query = signal('');
  readonly active = computed(() => this.query().trim().length > 0);
  matches(d: Device): boolean {
    return deviceMatches(d, this.query());
  }
}
