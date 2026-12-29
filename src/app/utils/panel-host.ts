export interface PanelHosts {
  /** Adresy w sieci domowej (szybkie). */
  local: string[];
  /** Adresy przez ZeroTier (działają wszędzie). */
  remote: string[];
}

export type Probe = (host: string) => Promise<boolean>;

/** Pierwszy host, który odpowie (pytamy wszystkie naraz); null, gdy żaden. */
export async function firstReachable(hosts: string[], probe: Probe): Promise<string | null> {
  if (!hosts.length) return null;
  return Promise.any(hosts.map(async (h) => ((await probe(h)) ? h : Promise.reject(new Error(h))))).catch(() => null);
}

/**
 * Pod jakim adresem powinien działać panel: `stay` — zostajemy, `offline` — nic nie odpowiada, inaczej nowy host.
 * Adres domowy ma pierwszeństwo; z działającego połączenia domowego nie schodzimy, a po nieudanej próbie
 * pytamy obecny adres jeszcze raz, żeby chwilowe zacięcie Wi-Fi nie przeładowało panelu.
 */
export async function chooseHost(current: string, hosts: PanelHosts, probe: Probe): Promise<{ stay: true } | { offline: true } | { host: string }> {
  const onLocal = hosts.local.includes(current);
  const [self, local] = await Promise.all([probe(current), onLocal ? null : firstReachable(hosts.local, probe)]);
  if (local) return { host: local };
  if (self) return { stay: true };
  const others = [...hosts.local, ...hosts.remote].filter((h) => h !== current);
  const [again, other] = await Promise.all([probe(current), firstReachable(others, probe)]);
  if (again) return { stay: true };
  return other ? { host: other } : { offline: true };
}
