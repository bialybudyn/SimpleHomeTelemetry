import { describe, expect, it } from 'vitest';
import { isValidIpv4 } from '../net/arp';

describe('isValidIpv4 — walidacja ręcznie wpisanego adresu', () => {
  it('przyjmuje poprawne adresy IPv4', () => {
    for (const ip of ['10.0.0.1', '192.168.1.50', '0.0.0.0', '255.255.255.255', '10.0.0.7']) {
      expect(isValidIpv4(ip)).toBe(true);
    }
  });

  it('obcina otaczające spacje', () => {
    expect(isValidIpv4('  10.0.0.36  ')).toBe(true);
  });

  it('odrzuca oktet poza zakresem 0–255', () => {
    expect(isValidIpv4('10.0.0.256')).toBe(false);
    expect(isValidIpv4('999.1.1.1')).toBe(false);
  });

  it('odrzuca zera wiodące (dwuznaczne, np. ósemkowe)', () => {
    expect(isValidIpv4('010.0.0.1')).toBe(false);
    expect(isValidIpv4('10.00.0.1')).toBe(false);
  });

  it('odrzuca niepełne, nadmiarowe i nie-IPv4', () => {
    for (const bad of ['10.0.0', '10.0.0.1.2', '10.0.0.', 'abc', '10,0,0,1', '', '10.0.0.1:80', 'fe80::1']) {
      expect(isValidIpv4(bad)).toBe(false);
    }
  });

  it('odrzuca wartości nietekstowe', () => {
    expect(isValidIpv4(null)).toBe(false);
    expect(isValidIpv4(undefined)).toBe(false);
    expect(isValidIpv4(1234)).toBe(false);
  });
});
