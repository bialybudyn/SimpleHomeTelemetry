import { describe, expect, it } from 'vitest';
import { ipToInt, ipInCidr } from '../presence/cidr';

describe('presence: dopasowanie CIDR', () => {
  it('ipToInt parsuje IPv4 i odrzuca śmieci', () => {
    expect(ipToInt('0.0.0.0')).toBe(0);
    expect(ipToInt('255.255.255.255')).toBe(4_294_967_295);
    expect(ipToInt('10.0.0.21')).toBe(10 * 16_777_216 + 21);
    expect(ipToInt('::ffff:10.0.0.5')).toBe(10 * 16_777_216 + 5);
    expect(ipToInt('256.0.0.1')).toBeNull();
    expect(ipToInt('abc')).toBeNull();
    expect(ipToInt('10.0.0')).toBeNull();
  });

  it('dopasowuje adres do podsieci /24', () => {
    expect(ipInCidr('10.0.0.21', '10.0.0.0/24')).toBe(true);
    expect(ipInCidr('10.0.0.255', '10.0.0.0/24')).toBe(true);
    expect(ipInCidr('10.0.1.1', '10.0.0.0/24')).toBe(false);
    expect(ipInCidr('10.10.8.74', '10.0.0.0/24')).toBe(false); // ZeroTier ≠ dom
  });

  it('obsługuje /32, /16, /8, /0 i zmapowane ::ffff:', () => {
    expect(ipInCidr('10.0.0.5', '10.0.0.5')).toBe(true); // samo IP = /32
    expect(ipInCidr('10.0.0.6', '10.0.0.5')).toBe(false);
    expect(ipInCidr('10.0.5.9', '10.0.0.0/16')).toBe(true);
    expect(ipInCidr('10.9.0.1', '10.0.0.0/8')).toBe(true);
    expect(ipInCidr('192.168.1.1', '0.0.0.0/0')).toBe(true);
    expect(ipInCidr('::ffff:10.0.0.21', '10.0.0.0/24')).toBe(true);
  });

  it('odrzuca błędne CIDR i nie-IPv4', () => {
    expect(ipInCidr('10.0.0.1', '')).toBe(false);
    expect(ipInCidr('10.0.0.1', '10.0.0.0/33')).toBe(false);
    expect(ipInCidr('10.0.0.1', '10.0.0.0/-1')).toBe(false);
    expect(ipInCidr('nonsense', '10.0.0.0/24')).toBe(false);
  });
});
