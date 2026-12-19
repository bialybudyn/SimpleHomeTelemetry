import { describe, expect, it } from 'vitest';
import { RoomsService, RoomError, matchRoom } from '../rooms';
import type { Device } from '../../app/models/telemetry.models';
import type { Automation } from '../../app/models/automation.models';

function setup(devRooms: Record<string, string | null>, autoRooms: Record<string, string | null> = {}) {
  const settings = new Map<string, unknown>();
  const db = {
    getSetting: <T,>(k: string, d: T) => (settings.has(k) ? (settings.get(k) as T) : d),
    setSetting: (k: string, v: unknown) => void settings.set(k, v),
  };
  const devices = Object.entries(devRooms).map(([id, room]) => ({ ieee_address: id, friendly_name: id, room }) as Device);
  const registry = {
    all: () => devices,
    upsert: (id: string, patch: Partial<Device>) => Object.assign(devices.find((d) => d.ieee_address === id)!, patch),
  };
  const autos = Object.entries(autoRooms).map(([id, room]) => ({ id, name: id, room }) as Automation);
  const rules = { list: () => autos, update: (id: string, p: Partial<Automation>) => Object.assign(autos.find((a) => a.id === id)!, p) };
  const svc = new RoomsService(db as never, registry as never, rules);
  return { svc, devices, autos, settings };
}

describe('pomieszczenia', () => {
  it('piętra: zapis, pomieszczenie na jednym piętrze, zmiana nazwy i usunięcie pomieszczenia', () => {
    const { svc } = setup({ a: 'Salon', b: 'Kuchnia', c: 'Sypialnia' });
    expect(svc.floors()).toEqual([]);
    svc.saveFloors([{ name: ' Parter ', rooms: ['salon', 'Kuchnia', 'nieznane'] }, { name: 'Góra', rooms: ['Sypialnia'] }, { name: '', rooms: [] }]);
    expect(svc.floors()).toEqual([{ name: 'Parter', rooms: ['Salon', 'Kuchnia'] }, { name: 'Góra', rooms: ['Sypialnia'] }]);
    expect(svc.floorOf('kuchnia')).toBe('Parter');
    expect(() => svc.saveFloors([{ name: 'A', rooms: ['Salon'] }, { name: 'B', rooms: ['Salon'] }])).toThrow(RoomError);
    expect(() => svc.saveFloors([{ name: 'A', rooms: [] }, { name: 'a', rooms: [] }])).toThrow(/dwa razy/);
    svc.save(['Salon główny', 'Sypialnia'], { Salon: 'Salon główny' });
    expect(svc.floors()).toEqual([{ name: 'Parter', rooms: ['Salon główny'] }, { name: 'Góra', rooms: ['Sypialnia'] }]);
  });

  it('pierwszy odczyt przepisuje pomieszczenia nadane urządzeniom (bez duplikatów, alfabetycznie)', () => {
    const { svc } = setup({ a: 'Salon', b: 'salon', c: 'Kuchnia', d: null });
    expect(svc.list()).toEqual(['Kuchnia', 'salon']);
  });

  it('ensure: pisownia z listy, nowe dopisuje', () => {
    const { svc } = setup({ a: 'Salon' });
    expect(svc.ensure('SALON')).toBe('Salon');
    expect(svc.ensure('Garaż')).toBe('Garaż');
    expect(svc.list()).toEqual(['Salon', 'Garaż']);
  });

  it('zmiana nazwy przenosi urządzenia i automatyzacje, usunięcie je odpina', () => {
    const { svc, devices, autos } = setup({ a: 'Salon', b: 'Kuchnia' }, { r1: 'Salon', r2: 'Kuchnia' });
    svc.list();
    const out = svc.save(['Pokój dzienny'], { Salon: 'Pokój dzienny' });
    expect(out).toMatchObject({ rooms: ['Pokój dzienny'], devices: 2, automations: 2 });
    expect(devices.map((d) => d.room)).toEqual(['Pokój dzienny', null]);
    expect(autos.map((a) => a.room)).toEqual(['Pokój dzienny', null]);
  });

  it('odrzuca duplikaty i za długie nazwy', () => {
    const { svc } = setup({});
    expect(() => svc.save(['Salon', 'salon'])).toThrow(RoomError);
    expect(() => svc.save(['x'.repeat(41)])).toThrow(RoomError);
  });

  it('pomieszczenie z nazwy automatyzacji', () => {
    const rooms = ['Kanciapa', 'Pokój Alberta', 'Łazienka', 'Łazienka Góra', 'Salon'];
    expect(matchRoom('Włączenie świateł Kanciapa', rooms)).toBe('Kanciapa');
    expect(matchRoom('Wykrywanie Albert', rooms)).toBe('Pokój Alberta');
    expect(matchRoom('Wentylator w łazience', rooms)).toBe('Łazienka');
    expect(matchRoom('Grzanie łazienka góra', rooms)).toBe('Łazienka Góra');
    expect(matchRoom('Wyłączenie świateł w domu', rooms)).toBeNull();
    expect(matchRoom('Ostrzeżenie burza', rooms)).toBeNull();
  });

  it('assignByName: tylko automatyzacje bez pomieszczenia, apply zapisuje', () => {
    const { svc, autos } = setup({ a: 'Salon', b: 'Kanciapa' }, { 'Światła Kanciapa': null, 'Salon wieczór': 'Kanciapa', akwarium: null });
    expect(svc.assignByName(false)).toEqual([{ id: 'Światła Kanciapa', name: 'Światła Kanciapa', room: 'Kanciapa' }]);
    expect(autos[0].room).toBeNull();
    svc.assignByName(true);
    expect(autos.map((a) => a.room)).toEqual(['Kanciapa', 'Kanciapa', null]);
  });
});
