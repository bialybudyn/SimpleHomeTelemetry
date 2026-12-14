import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { DigestHttp } from '../cctv/digest-http';
import { PersonAlarms } from '../cctv/person-alarm';
import type { CameraConfig } from '../cctv/service';
import {
  HanwhaCamera,
  HikvisionCamera,
  hanwhaEventKind,
  hikParseAlerts,
  hikPoints,
  sanitizeVendorPatch,
  xmlEdit,
  xmlSet,
} from '../cctv/vendor-camera';
import type { VendorDetection } from '../../app/models/cctv-vendor.models';

const md5 = (s: string) => createHash('md5').update(s).digest('hex');

type Handler = (method: string, path: string, body: string) => Response | Promise<Response>;

/** Udawana kamera z prawdziwym sprawdzaniem Digest MD5 (qop=auth). */
function digestServer(user: string, pass: string, handler: Handler) {
  const realm = 'IP Camera(test)';
  let nonce = 'abc1';
  const seen: { method: string; path: string; body: string }[] = [];
  let challenges = 0;
  const fetchFn = (async (url: string, init: RequestInit) => {
    const path = url.replace(/^http:\/\/[^/]+/, '');
    const method = init.method ?? 'GET';
    const auth = (init.headers as Record<string, string>)['Authorization'];
    const challenge = () => {
      challenges++;
      return new Response('', { status: 401, headers: { 'WWW-Authenticate': `Digest qop="auth", realm="${realm}", nonce="${nonce}", stale="FALSE"` } });
    };
    if (!auth) return challenge();
    const f = Object.fromEntries([...auth.matchAll(/(\w+)=(?:"([^"]*)"|([^,\s]*))/g)].map((m) => [m[1], m[2] ?? m[3]]));
    const ha1 = md5(`${user}:${realm}:${pass}`);
    const ok = f['nonce'] === nonce && f['uri'] === path && f['response'] === md5(`${ha1}:${nonce}:${f['nc']}:${f['cnonce']}:auth:${md5(`${method}:${path}`)}`);
    if (!ok) return challenge();
    const body = String(init.body ?? '');
    seen.push({ method, path, body });
    return handler(method, path, body);
  }) as unknown as typeof fetch;
  return { fetchFn, seen, rotate: () => (nonce = `n${Math.random()}`), challenges: () => challenges };
}

const xml = (s: string) => new Response(s, { headers: { 'Content-Type': 'application/xml' } });

describe('CCTV: API Hikvision i Hanwha', () => {
  const running: PersonAlarms[] = [];
  afterEach(() => {
    running.splice(0).forEach((p) => p.stop());
  });

  it('Digest MD5: loguje się, odnawia nonce i nie ponawia złego hasła (blokada konta)', async () => {
    const srv = digestServer('admin', 'tajne', () => new Response('ok'));
    const http = new DigestHttp('cam', 'admin', 'tajne', { fetch: srv.fetchFn });
    expect(await http.text('/ISAPI/System/deviceInfo')).toBe('ok');
    srv.rotate();
    expect(await http.text('/ISAPI/x?a=1')).toBe('ok');
    const bad = digestServer('admin', 'tajne', () => new Response('ok'));
    const before = bad.challenges();
    await expect(new DigestHttp('cam', 'admin', 'zle', { fetch: bad.fetchFn }).text('/a')).rejects.toThrow('odrzuciła login');
    expect(bad.challenges() - before).toBe(2); // jedno wyzwanie + jedna nieudana próba, bez powtórek
  });

  it('XML: zmienia tylko wskazany element; punkty Hikvision mają oś Y od dołu', () => {
    const doc = '<A><enabled>false</enabled><R><enabled>false</enabled><s>1</s></R></A>';
    expect(xmlEdit(xmlSet(doc, 'enabled', true), 'R', (r) => xmlSet(r, 's', 50))).toBe('<A><enabled>true</enabled><R><enabled>false</enabled><s>50</s></R></A>');
    const pts = hikPoints('<C><positionX>250</positionX><positionY>1000</positionY></C><C><positionX>500</positionX><positionY>250</positionY></C>', 'C', 1000, 1000);
    expect(pts).toEqual([
      { x: 0.25, y: 0 },
      { x: 0.5, y: 0.75 },
    ]);
  });

  it('Hikvision: zapis strefy wpisuje wielokąt i dopisuje powiadomienie do strumienia zdarzeń', async () => {
    const field =
      '<FieldDetection><id>1</id><enabled>false</enabled><normalizedScreenSize><normalizedScreenWidth>1000</normalizedScreenWidth><normalizedScreenHeight>1000</normalizedScreenHeight></normalizedScreenSize>' +
      '<FieldDetectionRegionList size="1"><FieldDetectionRegion><id>1</id><enabled>false</enabled><sensitivityLevel>50</sensitivityLevel><RegionCoordinatesList>\n</RegionCoordinatesList></FieldDetectionRegion></FieldDetectionRegionList></FieldDetection>';
    const trigger =
      '<EventTrigger><id>fielddetection-1</id><EventTriggerNotificationList><EventTriggerNotification><id>email</id><notificationMethod>email</notificationMethod></EventTriggerNotification></EventTriggerNotificationList></EventTrigger>';
    const srv = digestServer('admin', 'p', (method, path) => {
      if (method === 'PUT') return xml('<ResponseStatus><statusCode>1</statusCode></ResponseStatus>');
      if (path === '/ISAPI/Smart/FieldDetection/1') return xml(field);
      if (path === '/ISAPI/Event/triggers/fielddetection-1') return xml(trigger);
      return new Response('', { status: 404 });
    });
    const cam = new HikvisionCamera('h', 'admin', 'p', { fetch: srv.fetchFn });
    await expect(cam.apply({ section: 'zone', enabled: true })).rejects.toThrow('narysuj strefę');
    await cam.apply({ section: 'zone', enabled: true, points: [{ x: 0.1, y: 0.2 }, { x: 0.9, y: 0.2 }, { x: 0.5, y: 0.9 }] });
    const puts = srv.seen.filter((s) => s.method === 'PUT');
    expect(puts.map((p) => p.path)).toEqual(['/ISAPI/Smart/FieldDetection/1', '/ISAPI/Event/triggers/fielddetection-1']);
    expect(puts[0].body).toContain('<id>1</id><enabled>true</enabled>');
    expect(puts[0].body).toContain('<FieldDetectionRegion><id>1</id><enabled>true</enabled>');
    expect(puts[0].body).toContain('<RegionCoordinates><positionX>100</positionX><positionY>800</positionY></RegionCoordinates>');
    expect(puts[0].body).toContain('<positionX>500</positionX><positionY>100</positionY>');
    expect(puts[1].body).toContain('<notificationMethod>center</notificationMethod>');
    expect(puts[1].body).toContain('<notificationMethod>email</notificationMethod>');
  });

  it('Hikvision: strumień zdarzeń — powtarzane „active” to jedno wykrycie, nieznane typy pomijane', async () => {
    const part = (type: string, state = 'active') =>
      `--boundary\r\nContent-Type: application/xml\r\n\r\n<EventNotificationAlert version="2.0"><eventType>${type}</eventType><eventState>${state}</eventState></EventNotificationAlert>\r\n`;
    const parsed = hikParseAlerts(part('VMD') + part('videoloss', 'inactive') + '<EventNotificationAlert><eventType>line');
    expect(parsed.alerts).toEqual([
      { type: 'VMD', active: true },
      { type: 'videoloss', active: false },
    ]);
    expect(parsed.rest).toContain('<eventType>line');

    const body = part('VMD') + part('VMD') + part('linedetection') + part('videoloss', 'inactive') + part('fielddetection');
    const srv = digestServer('admin', 'p', () => new Response(body, { headers: { 'Content-Type': 'multipart/mixed; boundary=boundary' } }));
    const cam = new HikvisionCamera('h', 'admin', 'p', { fetch: srv.fetchFn });
    const got: VendorDetection[] = [];
    await expect(cam.events(new AbortController().signal, (k) => got.push(k))).rejects.toThrow('zamknęła');
    expect(got).toEqual(['motion', 'line', 'zone']);
  });

  it('Hanwha: stan z videoanalysis2 (JSON) i klucz=wartość; linia ustawia DetectionType, wyłączenie strefy ją usuwa', async () => {
    let va: Record<string, unknown> = {
      Channel: 0,
      DetectionType: 'MotionDetection',
      SensitivityLevel: 70,
      DefinedAreas: [{ DefinedArea: 1, Type: 'Inside', Mode: ['Intrusion'], Coordinates: [{ x: 0, y: 0 }, { x: 1919, y: 0 }, { x: 1919, y: 1079 }] }],
    };
    const srv = digestServer('admin', 'p', (_m, path) => {
      if (path.includes('deviceinfo')) return new Response('Model=XNB-6005\r\nFirmwareVersion=2.10\r\nDeviceName=Tele\r\n');
      if (path.includes('msubmenu=date')) return new Response('LocalTime=2000-01-18 12:14:55\nSyncType=Manual\n');
      if (path.includes('videoanalysis2&action=view')) return new Response(JSON.stringify({ VideoAnalysis: [va] }));
      if (path.includes('videoanalysis2&action=set')) {
        const dt = /DetectionType=(\w+)/.exec(path)?.[1];
        va = { ...va, DetectionType: dt };
        return new Response('{"Response": "Success"}');
      }
      if (path.includes('videoanalysis2&action=remove')) return new Response('{"Response": "Success"}');
      if (path.includes('facedetection')) return new Response('Channel.0.Enable=True\n');
      if (path.includes('attributes')) return new Response('<attribute name="ROICoordinate.MaxX" type="int" value="1919"/><attribute name="ROICoordinate.MaxY" type="int" value="1079"/>');
      return new Response('NG\nError Code: 600\nError Details: \nSubmenu Not Found\n');
    });
    const cam = new HanwhaCamera('h', 'admin', 'p', { fetch: srv.fetchFn });
    const s = await cam.state();
    expect(s.info).toEqual({ model: 'XNB-6005', firmware: '2.10', name: 'Tele' });
    expect(s.time).toEqual({ local: '2000-01-18 12:14:55', ntp: false });
    expect(s.motion).toEqual({ enabled: true, sensitivity: 70 });
    expect(s.zone?.enabled).toBe(false); // strefa jest, ale analityka (IV) wyłączona
    expect(s.zone?.points[1]).toEqual({ x: 1, y: 0 });
    expect(s.face).toEqual({ enabled: true });
    expect(s.tamper).toBeNull();
    expect(s.dayNight).toBeNull();

    await cam.apply({ section: 'line', enabled: true, direction: 'right', points: [{ x: 0, y: 0.5 }, { x: 1, y: 0.5 }] });
    const set = srv.seen.find((x) => x.path.includes('action=set'))!.path;
    expect(set).toContain('Line.1.Coordinate=0,540,1919,540');
    expect(set).toContain('Line.1.Mode=Right');
    expect(set).toContain('DetectionType=MDAndIV');

    srv.seen.length = 0;
    va = { ...va, DetectionType: 'MDAndIV' };
    await cam.apply({ section: 'zone', enabled: false });
    expect(srv.seen.some((x) => x.path.includes('action=remove') && x.path.includes('DefinedAreaIndex=1'))).toBe(true);
    // Linii w stanie kamery nie ma, więc po wyłączeniu strefy zostaje sam ruch
    expect(srv.seen.find((x) => x.path.includes('action=set'))!.path).toContain('DetectionType=MotionDetection');
  });

  it('Hanwha: monitordiff — pierwsza paczka to stan bieżący, wykrycie na przejściu False→True', async () => {
    const body =
      '--SamsungTechwin\r\nContent-type:text/plain\r\n\r\nChannel.0.MotionDetection=True\r\nChannel.0.VideoAnalytics.Passing=False\r\n\r\n' +
      '--SamsungTechwin\r\nContent-type:text/plain\r\n\r\nChannel.0.VideoAnalytics.Passing=True\r\nChannel.0.MotionDetection.RegionID.1=True\r\n\r\n' +
      '--SamsungTechwin\r\nContent-type:text/plain\r\n\r\nChannel.0.MotionDetection=False\r\n\r\n' +
      '--SamsungTechwin\r\nContent-type:text/plain\r\n\r\nChannel.0.MotionDetection=True\r\nChannel.0.VideoAnalytics.Intrusion=True\r\n\r\n--SamsungTechwin';
    const srv = digestServer('admin', 'p', () => new Response(body, { headers: { 'Content-Type': 'multipart/x-mixed-replace; boundary=SamsungTechwin' } }));
    const cam = new HanwhaCamera('h', 'admin', 'p', { fetch: srv.fetchFn });
    const got: VendorDetection[] = [];
    await expect(cam.events(new AbortController().signal, (k) => got.push(k))).rejects.toThrow();
    expect(got).toEqual(['line', 'motion', 'zone']);
    expect(hanwhaEventKind('Channel.0.FaceDetection')).toBe('face');
    expect(hanwhaEventKind('SystemEvent.SDInsert')).toBeNull();
  });

  it('sprawdza dane z panelu', () => {
    expect(sanitizeVendorPatch('line', { direction: 'left', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] })).toEqual({ section: 'line', direction: 'left', points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
    expect(() => sanitizeVendorPatch('line', { points: [{ x: 0, y: 0 }] })).toThrow('2 punkty');
    expect(() => sanitizeVendorPatch('zone', { points: [{ x: 0, y: 0 }, { x: 2, y: 0 }, { x: 0, y: 1 }] })).toThrow('poza obrazem');
    expect(() => sanitizeVendorPatch('dayNight', { mode: 'ir' })).toThrow();
    expect(() => sanitizeVendorPatch('motion', {})).toThrow('Brak zmian');
    expect(() => sanitizeVendorPatch('nope', {})).toThrow('Nieznana sekcja');
  });

  it('kamera z API producenta: zdarzenia z jej strumienia na oś czasu, alarm tylko za strefę/linię/twarz', async () => {
    const cam: CameraConfig = { id: 'c1', name: 'Taras', url: 'rtsp://a:b@10.0.0.185/x', sub_url: '', enabled: true, person_alarm: true, vendor_api: 'hikvision' };
    const detected: string[] = [];
    const alarms: string[] = [];
    let emit: ((k: VendorDetection) => void) | null = null;
    const pa = new PersonAlarms(
      { configsWithSecrets: () => [cam], snapshot: async () => ({ error: 'x' }) },
      { alarm: (_d, _t, msg) => void alarms.push(msg) },
      {
        client: () => {
          throw new Error('ONVIF nie powinien być użyty');
        },
        vendorClient: () => ({
          events: (signal, onDetect) =>
            new Promise<void>((resolve) => {
              emit = onDetect;
              signal.addEventListener('abort', () => resolve());
            }),
        }),
        onDetect: (id, kind) => detected.push(`${id}:${kind}`),
        retryMs: 10,
      },
    );
    running.push(pa);
    pa.sync();
    await new Promise((r) => setTimeout(r, 5));
    emit!('motion');
    emit!('zone');
    expect(detected).toEqual(['c1:motion', 'c1:zone']);
    expect(alarms).toEqual(['Wtargnięcie w strefę.']);
  });
});
