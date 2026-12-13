import { afterEach, describe, expect, it } from 'vitest';
import { parseEvents, type OnvifEvent } from '../cctv/onvif';
import { PersonAlarms, inAlarmHours } from '../cctv/person-alarm';
import type { CameraConfig } from '../cctv/service';

const msg = (topic: string, state: string) =>
  `<wsnt:NotificationMessage><wsnt:Topic Dialect="x">${topic}</wsnt:Topic><wsnt:Message><tt:Message UtcTime="2026-12-13T18:00:00Z" PropertyOperation="Changed">` +
  `<tt:Source><tt:SimpleItem Name="VideoSourceConfigurationToken" Value="VideoSourceToken"/></tt:Source>` +
  `<tt:Data><tt:SimpleItem Name="State" Value="${state}"/></tt:Data></tt:Message></wsnt:Message></wsnt:NotificationMessage>`;

/** Kamera, która oddaje kolejne paczki zdarzeń, a potem czeka. */
class FakeEvents {
  batches: OnvifEvent[][];
  subscribed = 0;
  constructor(batches: OnvifEvent[][]) {
    this.batches = batches;
  }
  subscribeEvents = async () => {
    this.subscribed++;
    return 'sub';
  };
  pullEvents = async () => {
    const b = this.batches.shift();
    if (b) return b;
    await new Promise((r) => setTimeout(r, 20));
    return [];
  };
  renewEvents = async () => undefined;
  unsubscribeEvents = async () => undefined;
}

const PEOPLE = 'tns1:RuleEngine/MyRuleDetector/PeopleDetect';
const cam = (p: Partial<CameraConfig> = {}): CameraConfig => ({ id: 'c1', name: 'Sonoff', url: 'rtsp://u:p@10.0.0.39/x', sub_url: '', enabled: true, person_alarm: true, ...p });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let running: PersonAlarms[] = [];
afterEach(() => {
  for (const p of running) p.stop();
  running = [];
});

function setup(cams: CameraConfig[], fake: FakeEvents, now = () => new Date('2026-12-13T23:00:00')) {
  const alarms: string[] = [];
  const pa = new PersonAlarms(
    { configsWithSecrets: () => cams, snapshot: async () => ({ frame: Buffer.from('jpg'), source: 'live' as const }) },
    { alarm: (dev, type, message) => void alarms.push(`${dev.ieee_address} ${dev.friendly_name} ${type} ${message}`) },
    { client: () => fake, retryMs: 10, now },
  );
  running.push(pa);
  return { pa, alarms };
}

describe('Alarm wykrycia osoby (zdarzenia ONVIF)', () => {
  it('odczytuje temat i stan z PullMessages', () => {
    const xml = `<tev:PullMessagesResponse>${msg('tns1:VideoSource/MotionAlarm', 'false')}${msg(PEOPLE, 'true')}</tev:PullMessagesResponse>`;
    expect(parseEvents(xml)).toEqual([
      { topic: 'tns1:VideoSource/MotionAlarm', state: false },
      { topic: PEOPLE, state: true },
    ]);
  });

  it('alarm na przejściu w „osoba”, nie przy stanie początkowym ani przy samym ruchu', async () => {
    const fake = new FakeEvents([
      [{ topic: PEOPLE, state: true }], // stan w chwili subskrypcji — bez alarmu
      [{ topic: PEOPLE, state: false }],
      [{ topic: 'tns1:RuleEngine/CellMotionDetector/Motion', state: true }],
      [{ topic: PEOPLE, state: true }],
      [{ topic: PEOPLE, state: true }], // to samo wykrycie trwa
    ]);
    const { pa, alarms } = setup([cam()], fake);
    pa.start();
    await sleep(80);
    expect(alarms).toEqual(['cctv:c1 Sonoff person_detected Kamera wykryła osobę.']);
    await sleep(10);
    expect(pa.snapshot('c1')?.jpeg.toString()).toBe('jpg');
  });

  it('godziny czuwania (także przez północ)', () => {
    expect(inAlarmHours('', '', new Date('2026-12-13T12:00:00'))).toBe(true);
    expect(inAlarmHours('22:00', '06:00', new Date('2026-12-13T23:30:00'))).toBe(true);
    expect(inAlarmHours('22:00', '06:00', new Date('2026-12-13T05:59:00'))).toBe(true);
    expect(inAlarmHours('22:00', '06:00', new Date('2026-12-13T12:00:00'))).toBe(false);
    expect(inAlarmHours('08:00', '16:00', new Date('2026-12-13T12:00:00'))).toBe(true);
  });

  it('poza godzinami czuwania i przy wyłączonym alarmie — bez alarmu i bez nasłuchu', async () => {
    const cams = [cam({ person_alarm_from: '08:00', person_alarm_to: '16:00' })];
    const fake = new FakeEvents([]);
    const { pa, alarms } = setup(cams, fake);
    pa.onPerson('c1'); // 23:00
    expect(alarms).toEqual([]);
    cams[0] = cam({ person_alarm: false });
    pa.sync();
    expect(fake.subscribed).toBe(0);
  });

  it('po błędzie kamery subskrypcja zakładana od nowa', async () => {
    const fake = new FakeEvents([]);
    let fail = true;
    const orig = fake.pullEvents;
    fake.pullEvents = async () => {
      if (fail) {
        fail = false;
        throw new Error('timeout');
      }
      return orig();
    };
    const { pa } = setup([cam()], fake);
    pa.start();
    await sleep(60);
    expect(fake.subscribed).toBe(2);
  });
});
