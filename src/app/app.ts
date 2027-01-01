import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  HostListener,
  inject,
  PLATFORM_ID,
  signal,
  untracked,
} from '@angular/core';
import { isPlatformBrowser } from '@angular/common';
import { Icon } from './utils/icon';
import { ChatView } from './components/chat-view/chat-view';
import { Assistant } from './services/assistant';
import { Chat } from './services/chat';
import { CalendarWidget } from './components/calendar-widget/calendar-widget';
import { Calendar } from './services/calendar';
import { CdkDragDrop, CdkDropList, CdkDrag, CdkDragHandle } from '@angular/cdk/drag-drop';
import { Telemetry } from './services/telemetry';
import { Rooms } from './services/rooms';
import { AppRefresh } from './services/app-refresh';
import { AlarmPush } from './services/alarm-push';
import { LocalSwitch } from './services/local-switch';
import { Help } from './services/help';
import { Weather } from './services/weather';
import { Device, DeviceCategory } from './models/telemetry.models';
import { DeviceCard } from './components/device-card/device-card';
import { AnalyticsModal } from './components/analytics-modal/analytics-modal';
import { AnalyticsView } from './components/analytics-view/analytics-view';
import { HouseView } from './components/house-view/house-view';
import { ServerSettings, ServerSubTab } from './components/server-settings/server-settings';
import { Auth } from './services/auth';
import { WeatherView } from './components/weather-view/weather-view';
import { EnergyMonitorView } from './components/energy-monitor-view/energy-monitor-view';
import { CctvView } from './components/cctv-view/cctv-view';
import { WeatherWidget } from './components/weather-widget/weather-widget';
import { VoiceControl } from './components/voice-control/voice-control';
import { HeatingTiles } from './components/heating-modal/heating-tiles';
import { ScenesPanel } from './components/scenes-panel/scenes-panel';
import { ArmToggle } from './components/arm-toggle/arm-toggle';
import { PresenceCard } from './components/presence-card/presence-card';
import { NgTemplateOutlet } from '@angular/common';
import { DashboardEditor, type LayoutList, type LayoutMove, type LayoutRow } from './components/dashboard-editor/dashboard-editor';
import { DashboardLayout } from './services/dashboard-layout';
import { DASHBOARD_SECTIONS, type DashboardSectionId } from './models/dashboard.models';
import { batteryAdvice } from './utils/battery';
import { applyOrder, moveWithin } from './utils/order';
import { AlarmPhotos } from './components/arm-toggle/alarm-photos';
import { AlarmOverlay } from './components/arm-toggle/alarm-overlay';
import { DeviceSearch, normalizeSearch } from './services/device-search';
import { DeviceConfigModal } from './components/device-config-modal/device-config-modal';
import { AutomationsView } from './components/automations-view/automations-view';
import { UptimeView } from './components/uptime-view/uptime-view';
import { MotionCameraPopups } from './components/motion-camera-popups/motion-camera-popups';
import { ConfirmDialogHost } from './components/confirm-dialog/confirm-dialog';
import { SnapshotCalibratorHost } from './components/snapshot-calibrator/snapshot-calibrator';
import { TvSection } from './components/tv-section/tv-section';
import { TvCard, type TvCommandEvent } from './components/tv-section/tv-card';
import { AlarmBanner } from './components/alarm-banner/alarm-banner';
import { AccountsManager } from './components/server-settings/accounts-manager';
import { canUse, type AccessSection } from './models/access.models';
import { Hint } from './utils/hint';

/** Klucze podzakładek (typów) Pulpitu Zigbee. */
type ZigbeeGroupKey = 'all' | 'climate' | 'sensor' | 'occupancy' | 'contact' | 'water_leak' | 'valve' | 'plug' | 'switch' | 'button' | 'other';

/** Metadane podgrupy Zigbee (etykieta, ikona, kolor identyfikujący). */
interface ZigbeeGroupDef {
  key: Exclude<ZigbeeGroupKey, 'all'>;
  label: string;
  icon: string;
  color: string;
}

/** Sekcja Pulpitu: typ urządzeń albo pomieszczenie (wtedy z piętrem). */
interface DashGroup {
  key: string;
  label: string;
  icon: string;
  color: string;
  devices: Device[];
  /** Piętro pomieszczenia (tryb „wg pomieszczeń”); null = bez piętra. */
  floor?: string | null;
  /** Pierwsza sekcja piętra — nad nią nagłówek piętra. */
  floorStart?: boolean;
}

@Component({
  changeDetection: ChangeDetectionStrategy.OnPush,
  selector: 'app-root',
  imports: [Hint, 
    Icon,
    VoiceControl,
    NgTemplateOutlet,
    DashboardEditor,
    CdkDropList,
    CdkDrag,
    CdkDragHandle,
    DeviceCard,
    AnalyticsModal,
    AnalyticsView,
    HouseView,
    ServerSettings,
    WeatherView,
    EnergyMonitorView,
    CctvView,
    WeatherWidget,
    PresenceCard,
    HeatingTiles,
    ArmToggle,
    ScenesPanel,
    AlarmOverlay,
    AlarmPhotos,
    DeviceConfigModal,
    AutomationsView,
    UptimeView,
    MotionCameraPopups,
    ConfirmDialogHost,
    SnapshotCalibratorHost,
    TvSection,
    TvCard,
    AlarmBanner,
    AccountsManager,
    ChatView,
    CalendarWidget,
  ],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  private readonly platformId = inject(PLATFORM_ID);
  readonly telemetry = inject(Telemetry);
  readonly auth = inject(Auth);
  /** Konto ograniczone do pomieszczeń (np. dziecka): bez ustawień, automatyzacji i parowania. */
  readonly restricted = computed(() => !!this.auth.user()?.access);
  readonly showAllWarnings = signal(false);
  /** Panel działa w apce (skorupa Capacitora nawiguje do panelu z ?apphome). */
  readonly inApp = this.detectInApp();
  /** Pomarańczowy baner „Ostrzeżenia systemu": w apce startuje zwinięty (klik rozwija), w przeglądarce rozwinięty. */
  readonly warningsCollapsed = signal(this.inApp);
  toggleWarnings(): void {
    this.warningsCollapsed.update((v) => !v);
  }

  /** Ostrzeżenia rozwinięte do pełnej treści (klucze); domyślnie treść jest skrócona do 2 linii. */
  readonly expandedWarnings = signal<Set<string>>(new Set());
  isWarningExpanded(key: string): boolean {
    return this.expandedWarnings().has(key);
  }
  toggleWarning(key: string): void {
    this.expandedWarnings.update((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  ackWarnings(list: { ids: number[] }[]): void {
    this.telemetry.acknowledgeAlarms(list.flatMap((w) => w.ids));
    this.showAllWarnings.set(false);
  }

  warnTime(ts: string): string {
    return new Date(ts).toLocaleString('pl-PL', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
  }

  /** „Jestem w apce" — skorupa dokleja ?apphome do adresu panelu; zapamiętane też w sessionStorage. */
  private detectInApp(): boolean {
    if (!isPlatformBrowser(this.platformId)) return false;
    try {
      if (new URL(location.href).searchParams.get('apphome')) return true;
      return typeof sessionStorage !== 'undefined' && !!sessionStorage.getItem('apphome');
    } catch {
      return false;
    }
  }
  readonly settingsSubTab = signal<ServerSubTab | undefined>(undefined);
  readonly weather = inject(Weather);
  readonly chat = inject(Chat);
  readonly calendar = inject(Calendar);
  /** Popup czatu otwierany okrągłym przyciskiem obok mikrofonu. */
  readonly chatOpen = signal<boolean>(false);
  /** Zakładka, do której wracamy po „Pomniejsz do okna" z pełnoekranowego czatu. */
  readonly chatReturnTab = signal<'dashboard' | 'analytics' | 'settings' | 'weather' | 'energy' | 'cctv' | 'automations' | 'uptime' | 'chat'>('dashboard');

  constructor() {
    // Skorupa aplikacji przekazuje swój adres w ?apphome — zapamiętujemy, by wrócić do ustawień aplikacji (nasłuch „hej dom" w tle).
    if (isPlatformBrowser(this.platformId)) {
      try {
        const home = new URL(location.href).searchParams.get('apphome');
        if (home) sessionStorage.setItem('apphome', home);
      } catch {
        /* brak dostępu — pomijamy */
      }
    }
    // Ekrany na ścianie same przeładują się po aktualizacji serwera
    inject(AppRefresh).start();
    // W aplikacji mobilnej: po zalogowaniu skonfiguruj push/alarmy (ntfy) dla usługi w tle
    inject(AlarmPush).start();
    // W aplikacji: po wejściu w domowe WiFi przełącz panel na lokalny adres (bez restartu apki).
    const localSwitch = inject(LocalSwitch);
    if (this.inApp) localSwitch.start();
    void this.roomsSvc.load();
    // Komunikator: odświeżaj listę wątków, by odznaka nieprzeczytanych w nawigacji była aktualna
    if (isPlatformBrowser(this.platformId)) {
      void this.chat.loadThreads();
      setInterval(() => void this.chat.loadThreads(), 20_000);
      // Kalendarz domowy: najbliższe wydarzenia do widgetu (odświeżaj co 5 min)
      void this.calendar.load();
      setInterval(() => void this.calendar.load(), 300_000);
    }
    // Ikona „i" przy kafelku → Ustawienia → Instrukcja obsługi (serwis Help nie zna zakładek panelu)
    inject(Help).registerNav(() => {
      this.settingsSubTab.set(undefined);
      this.setTab('settings');
      setTimeout(() => this.settingsSubTab.set('help'));
    });
    // „Sprawdź szkic” w rozmowie z asystentem → zakładka Automatyzacje (edytor otwiera się tam sam)
    const assistant = inject(Assistant);
    effect(() => {
      if (!assistant.draftToOpen()) return;
      untracked(() => {
        this.chatOpen.set(false);
        this.setTab('automations');
      });
    });
    // Konto ograniczone nie zostaje na zakładce, do której nie ma dostępu (np. zapamiętanej z adresu)
    effect(() => {
      this.auth.user();
      if (!this.tabAllowed(this.activeTab())) this.activeTab.set('dashboard');
    });
  }

  // Stan modala / rozwinięcia szczegółów ostrzeżenia meteorologicznego
  readonly showWeatherWarningDetailsModal = signal<boolean>(false);

  readonly activeTab = signal<'dashboard' | 'analytics' | 'settings' | 'weather' | 'energy' | 'cctv' | 'automations' | 'uptime' | 'chat'>('dashboard');

  /** Zwijane menu nawigacji na telefonie (hamburger). */
  readonly mobileMenuOpen = signal<boolean>(false);
  toggleMobileMenu(): void {
    this.mobileMenuOpen.update((v) => !v);
  }

  // Stany zwijania pulpitów (Pulpit Zigbee oraz Pulpit Wi-Fi)
  readonly isZigbeeCollapsed = signal<boolean>(this.loadBoolean('z2m_zigbee_collapsed', false));
  readonly isWifiCollapsed = signal<boolean>(this.loadBoolean('z2m_wifi_collapsed', false));

  // Filtry kategorii dla Pulpitu Zigbee
  readonly selectedZigbeeFilter = signal<ZigbeeGroupKey>('all');

  /** Definicje podzakładek (typów) Pulpitu Zigbee — kolejność = kolejność sekcji. */
  readonly zigbeeGroupDefs: ZigbeeGroupDef[] = [
    { key: 'climate', label: 'Głowice / Termostaty', icon: 'thermostat', color: '#fb7185' },
    { key: 'sensor', label: 'Temperatura / Wilgotność', icon: 'device_thermostat', color: '#60a5fa' },
    { key: 'occupancy', label: 'Ruch / Obecność', icon: 'directions_run', color: '#a78bfa' },
    { key: 'contact', label: 'Okno / Drzwi', icon: 'sensor_door', color: '#fbbf24' },
    { key: 'water_leak', label: 'Zalanie', icon: 'water_drop', color: '#22d3ee' },
    { key: 'valve', label: 'Zawory wody', icon: 'shower', color: '#0ea5e9' },
    { key: 'plug', label: 'Gniazdka', icon: 'power', color: '#34d399' },
    { key: 'switch', label: 'Przekaźniki / Wyłączniki', icon: 'toggle_on', color: '#38bdf8' },
    { key: 'button', label: 'Przyciski / Piloty', icon: 'radio_button_checked', color: '#f472b6' },
    { key: 'other', label: 'Pozostałe', icon: 'category', color: '#94a3b8' },
  ];

  /** Stan zwinięcia poszczególnych sekcji typów (klucz grupy -> zwinięta?). */
  readonly zigbeeGroupCollapsed = signal<Record<string, boolean>>(this.loadJson('z2m_zigbee_group_collapsed', {}));

  /** Tryb sortowania w każdej sekcji: 'manual' (Drag&Drop), 'desc' (malejąco), 'asc' (rosnąco). */
  readonly zigbeeGroupSort = signal<Record<string, 'manual' | 'desc' | 'asc'>>(this.loadJson('z2m_zigbee_group_sort', {}));

  isGroupCollapsed(key: string): boolean {
    return !!this.zigbeeGroupCollapsed()[key];
  }

  toggleGroupCollapse(key: string): void {
    const next = { ...this.zigbeeGroupCollapsed(), [key]: !this.isGroupCollapsed(key) };
    this.zigbeeGroupCollapsed.set(next);
    this.saveJson('z2m_zigbee_group_collapsed', next);
  }

  groupSortMode(key: string): 'manual' | 'desc' | 'asc' {
    return this.zigbeeGroupSort()[key] || 'manual';
  }

  /** Przełącza tryb sortowania sekcji: ręcznie -> malejąco -> rosnąco -> ręcznie. */
  cycleGroupSort(key: string): void {
    const order: ('manual' | 'desc' | 'asc')[] = ['manual', 'desc', 'asc'];
    const nextMode = order[(order.indexOf(this.groupSortMode(key)) + 1) % order.length];
    const next = { ...this.zigbeeGroupSort(), [key]: nextMode };
    this.zigbeeGroupSort.set(next);
    this.saveJson('z2m_zigbee_group_sort', next);
  }

  groupSortIcon(key: string): string {
    const m = this.groupSortMode(key);
    return m === 'desc' ? 'south' : m === 'asc' ? 'north' : 'drag_indicator';
  }

  groupSortLabel(key: string): string {
    const m = this.groupSortMode(key);
    return m === 'desc' ? 'Malejąco' : m === 'asc' ? 'Rosnąco' : 'Ręcznie';
  }

  /** Wartość liczbowa używana do sortowania sekcji wg typu (null = brak, trafia na koniec). */
  private deviceSortValue(d: Device, key: string): number | null {
    switch (key) {
      case 'climate':
        return d.local_temperature ?? d.last_temperature ?? d.occupied_heating_setpoint ?? null;
      case 'sensor':
        return d.last_temperature ?? d.last_humidity ?? null;
      case 'plug':
        return d.power ?? null;
      case 'switch':
        return d.power ?? (d.state === 'ON' ? 1 : d.state === 'OFF' ? 0 : null);
      case 'occupancy':
      case 'contact':
      case 'water_leak':
        return d.battery ?? null;
      case 'valve':
        return d.daily_irrigation_volume ?? d.flow ?? null;
      default:
        return d.battery ?? d.linkquality ?? null;
    }
  }

  // Filtry kategorii dla Pulpitu Wi-Fi
  readonly selectedWifiFilter = signal<'all' | 'plug' | 'switch' | 'fan' | 'climate' | 'sensor'>('all');

  // --- UKŁAD PULPITU (per konto): kolejność i ukrycie sekcji, kolejność pomieszczeń / rodzajów i kafelków ---
  readonly dashLayout = inject(DashboardLayout);
  private readonly sectionLabels: Record<DashboardSectionId, { label: string; icon: string }> = {
    calendar: { label: 'Kalendarz', icon: 'calendar_month' },
    search: { label: 'Szukajka urządzeń', icon: 'search' },
    scenes: { label: 'Sceny', icon: 'touch_app' },
    presence: { label: 'Obecność', icon: 'home_pin' },
    weather: { label: 'Pogoda', icon: 'cloud' },
    heating: { label: 'Ogrzewanie', icon: 'local_fire_department' },
    house: { label: 'Plan domu', icon: 'home' },
    devices: { label: 'Urządzenia', icon: 'devices_other' },
    wifi: { label: 'Urządzenia Wi-Fi', icon: 'wifi' },
  };
  private readonly orderedSections = computed(() => applyOrder(DASHBOARD_SECTIONS, this.dashLayout.layout().sections, (id) => id));
  /** Sekcje, które to konto w ogóle ma (uprawnienia; w widoku pomieszczeń Wi-Fi jest w pokojach). */
  private readonly availableSections = computed(() => this.orderedSections().filter((id) => {
    if (id === 'weather' || id === 'heating') return this.can(id);
    if (id === 'scenes') return !this.restricted();
    if (id === 'wifi') return this.dashGroupBy() !== 'room';
    return true;
  }));
  /** Sekcje do narysowania. Przy układaniu tylko kafelki urządzeń, a szukanie pokazuje też schowane urządzenia. */
  readonly visibleSections = computed(() => {
    const hidden = new Set(this.dashLayout.layout().hidden);
    const editing = this.dashLayout.editing();
    return this.availableSections().filter((id) => {
      const devices = id === 'devices' || id === 'wifi';
      if (editing && !devices) return false;
      return !hidden.has(id) || (devices && this.deviceSearch.active());
    });
  });
  /** Listy w trybie układania: sekcje oraz pomieszczenia (osobno na każdym piętrze) albo rodzaje urządzeń. */
  readonly layoutLists = computed<LayoutList[]>(() => {
    const hidden = new Set(this.dashLayout.layout().hidden);
    const lists: LayoutList[] = [{
      key: 'sections',
      title: 'Sekcje',
      rows: this.availableSections().map((id) => ({ id, ...this.sectionLabels[id], hidden: hidden.has(id) })),
    }];
    const row = (g: DashGroup): LayoutRow => ({ id: g.key, label: g.label, icon: g.icon });
    if (this.dashGroupBy() === 'room') {
      const floors = new Map<string, LayoutRow[]>();
      for (const g of this.roomGroups()) {
        if (g.key === 'room:') continue; // „Bez pomieszczenia” zawsze na końcu
        const f = g.floor ?? '';
        floors.set(f, [...(floors.get(f) ?? []), row(g)]);
      }
      for (const [f, rows] of floors) lists.push({ key: 'floor:' + f, title: f ? `Pomieszczenia: ${f}` : 'Pomieszczenia', rows });
    } else {
      lists.push({ key: 'types', title: 'Rodzaje urządzeń', rows: this.zigbeeGroups().map(row) });
    }
    return lists.filter((l) => l.key === 'sections' || l.rows.length > 1);
  });

  startLayoutEdit(): void {
    this.setTab('dashboard');
    this.clearSearch();
    void this.dashLayout.load();
    this.dashLayout.saveState.set('idle');
    this.dashLayout.editing.set(true);
    if (isPlatformBrowser(this.platformId)) setTimeout(() => window.scrollTo({ top: 0 }));
  }

  finishLayoutEdit(): void {
    this.dashLayout.editing.set(false);
    if (isPlatformBrowser(this.platformId)) setTimeout(() => window.scrollTo({ top: 0 }));
  }

  moveLayoutRow({ list, from, to }: LayoutMove): void {
    const subset = list.rows.map((r) => r.id);
    const l = this.dashLayout.layout();
    if (list.key === 'sections') this.dashLayout.patch({ sections: moveWithin(this.orderedSections(), subset, from, to) });
    else {
      const all = this.dashGroupBy() === 'room' ? this.roomGroups().map((g) => g.key) : this.zigbeeGroups().map((g) => g.key);
      this.dashLayout.patch({ groups: moveWithin(all, subset, from, to, l.groups) });
    }
  }

  toggleSection(id: string): void {
    const hidden = this.dashLayout.layout().hidden;
    this.dashLayout.patch({ hidden: hidden.includes(id) ? hidden.filter((x) => x !== id) : [...hidden, id] });
  }

  private readonly tileOrder = computed(() => this.dashLayout.layout().tiles);

  readonly selectedDeviceForModal = signal<Device | null>(null);
  readonly renamingDevice = signal<Device | null>(null);
  readonly renameValue = signal<string>('');
  readonly showWifiModal = signal<boolean>(false);

  // Panel Konfiguracja urządzenia (Sonoff LAN & Baza OUI / Tuya Local Key)
  readonly showDeviceConfigModal = signal<boolean>(false);
  readonly selectedDeviceForConfig = signal<Device | null>(null);
  readonly initialConfigBrand = signal<'sonoff' | 'tuya'>('sonoff');

  openDeviceConfigModal(dev?: Device, brand: 'sonoff' | 'tuya' = 'sonoff'): void {
    this.initialConfigBrand.set(dev?.driver === 'tuya' ? 'tuya' : dev?.driver === 'sonoff' ? 'sonoff' : brand);
    this.selectedDeviceForConfig.set(dev || null);
    this.showDeviceConfigModal.set(true);
  }

  closeDeviceConfigModal(): void {
    this.showDeviceConfigModal.set(false);
    this.selectedDeviceForConfig.set(null);
  }

  openTuyaQrModal(dev?: Device): void {
    // Przekieruj do ujednoliconego Panelu Konfiguracja Urządzenia z wybraną zakładką Tuya!
    this.openDeviceConfigModal(dev, 'tuya');
  }

  /** Adres brokera MQTT do paska stanu (bez ewentualnego loginu i hasła w adresie). */
  readonly brokerLabel = computed(() => (this.telemetry.mqttStatus()?.url ?? '').replace(/\/\/[^@/]*@/, '//'));

  // Identyfikacja czujników z najwyższą (czerwony) i najniższą (niebieski) temperaturą
  // ZGODNIE Z ŻYCZENIEM: Wykluczamy głowice/termostaty ('climate'), bierzemy pod uwagę TYLKO czujniki temperatury ('sensor')!
  readonly maxTempSensorIeee = computed<string | null>(() => {
    const sensorDevices = this.telemetry.devices().filter((d) => {
      const cat = d.category || this.inferCategory(d);
      return (
        cat === 'sensor' &&
        d.connection_status !== 'offline' &&
        d.last_temperature !== null &&
        d.last_temperature !== undefined &&
        !isNaN(Number(d.last_temperature))
      );
    });

    if (sensorDevices.length === 0) return null;
    let maxDev = sensorDevices[0];
    for (const d of sensorDevices) {
      if (Number(d.last_temperature) > Number(maxDev.last_temperature)) {
        maxDev = d;
      }
    }
    return maxDev.ieee_address;
  });

  readonly minTempSensorIeee = computed<string | null>(() => {
    const sensorDevices = this.telemetry.devices().filter((d) => {
      const cat = d.category || this.inferCategory(d);
      return (
        cat === 'sensor' &&
        d.connection_status !== 'offline' &&
        d.last_temperature !== null &&
        d.last_temperature !== undefined &&
        !isNaN(Number(d.last_temperature))
      );
    });

    // Wymagamy minimum 2 czujników temperatury, aby wyróżnić skrajne wartości min i max
    if (sensorDevices.length < 2) return null;

    let minDev = sensorDevices[0];
    for (const d of sensorDevices) {
      if (Number(d.last_temperature) < Number(minDev.last_temperature)) {
        minDev = d;
      }
    }

    // Jeśli minimalna temperatura jest identyczna jak maksymalna (wszystkie mają tyle samo), nie dublujemy
    if (minDev.ieee_address === this.maxTempSensorIeee()) {
      return null;
    }

    return minDev.ieee_address;
  });

  getTempRank(ieee: string): 'max' | 'min' | null {
    if (ieee === this.maxTempSensorIeee()) return 'max';
    if (ieee === this.minTempSensorIeee()) return 'min';
    return null;
  }

  readonly batteryAdvice = batteryAdvice;

  // Sprawdzanie czy urządzenie jest urządzeniem Wi-Fi (nie Zigbee)
  isWifiDevice(d: Device): boolean {
    // Protokół ustawia serwer; nazwa urządzenia nie decyduje o tym, na którym pulpicie jest kafelek
    return d.protocol === 'wifi' || d.driver === 'sonoff' || d.driver === 'tuya' || d.driver === 'tv';
  }

  // --- GLOBALNA SZUKAJKA URZĄDZEŃ (Pulpit na żywo) ---
  readonly deviceSearch = inject(DeviceSearch);
  readonly searchOpen = signal(false);
  readonly searchIndex = signal(0);
  /** Trafienia ze wszystkich sekcji (Zigbee, Wi-Fi, telewizory), najpierw te, których nazwa zaczyna się od zapytania. */
  readonly searchResults = computed(() => {
    if (!this.deviceSearch.active()) return [];
    const q = normalizeSearch(this.deviceSearch.query().trim());
    return this.telemetry
      .devices()
      .filter((d) => this.deviceSearch.matches(d))
      .sort((a, b) => {
        const sa = normalizeSearch(a.friendly_name).startsWith(q) ? 0 : 1;
        const sb = normalizeSearch(b.friendly_name).startsWith(q) ? 0 : 1;
        return sa - sb || a.friendly_name.localeCompare(b.friendly_name, 'pl');
      });
  });
  setSearch(q: string): void {
    this.deviceSearch.query.set(q);
    this.searchOpen.set(true);
    this.searchIndex.set(0);
  }
  clearSearch(): void {
    this.deviceSearch.query.set('');
    this.searchOpen.set(false);
  }
  searchKey(e: KeyboardEvent): void {
    const n = Math.min(this.searchResults().length, 8);
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this.searchOpen.set(true);
      this.searchIndex.set(n ? (this.searchIndex() + 1) % n : 0);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this.searchIndex.set(n ? (this.searchIndex() - 1 + n) % n : 0);
    } else if (e.key === 'Enter') {
      const d = this.searchResults()[this.searchIndex()];
      if (d) this.jumpToDevice(d);
    } else if (e.key === 'Escape') {
      if (this.searchOpen()) this.searchOpen.set(false);
      else this.clearSearch();
    }
  }
  /** Ukośnik „/” w dowolnym miejscu Pulpitu ustawia kursor w szukajce. */
  @HostListener('document:keydown', ['$event'])
  focusSearchShortcut(e: KeyboardEvent): void {
    if (e.key !== '/' || this.activeTab() !== 'dashboard') return;
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    const input = document.getElementById('device-search');
    if (!input) return;
    e.preventDefault();
    input.focus();
  }
  searchIcon(d: Device): string {
    if (d.driver === 'tv' || d.category === 'tv') return 'tv';
    const key = this.isWifiDevice(d) ? null : this.zigbeeGroupKey(d);
    return this.zigbeeGroupDefs.find((g) => g.key === key)?.icon ?? (this.isWifiDevice(d) ? 'wifi' : 'category');
  }
  /** Przewija do kafelka urządzenia i na chwilę go podświetla; telewizor bez kafelka — otwiera analitykę. */
  jumpToDevice(d: Device): void {
    this.searchOpen.set(false);
    setTimeout(() => {
      const el = document.getElementById(`dev-${d.ieee_address}`);
      if (!el) {
        this.openAnalytics(d);
        return;
      }
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.classList.add('search-flash');
      setTimeout(() => el.classList.remove('search-flash'), 1800);
    }, 50);
  }

  // --- PULPIT ZIGBEE: Urządzenia i Kolejność Drag & Drop ---
  readonly allZigbeeDevices = computed(() => {
    return this.telemetry.devices().filter((d) => !this.isWifiDevice(d));
  });

  readonly sortedZigbeeDevices = computed(() => applyOrder(this.allZigbeeDevices(), this.tileOrder(), (d) => d.ieee_address));

  /** Mapuje urządzenie na klucz podzakładki (typu). fan/smoke/nieznane -> 'other'. */
  private zigbeeGroupKey(d: Device): Exclude<ZigbeeGroupKey, 'all'> {
    const c = d.category || this.inferCategory(d);
    switch (c) {
      case 'climate':
        return 'climate';
      case 'sensor':
        return 'sensor';
      case 'occupancy':
        return 'occupancy';
      case 'contact':
        return 'contact';
      case 'water_leak':
        return 'water_leak';
      case 'valve':
        return 'valve';
      case 'plug':
        return 'plug';
      case 'switch':
        return 'switch';
      case 'button':
        return 'button';
      default:
        return 'other';
    }
  }

  /** Urządzenia Zigbee pogrupowane wg typu (tylko niepuste grupy), w kolejności zigbeeGroupDefs
   *  i z zachowaniem kolejności Drag & Drop wewnątrz grupy. */
  readonly zigbeeGroups = computed(() => {
    const list = this.sortedZigbeeDevices().filter((d) => this.deviceSearch.matches(d));
    const sortModes = this.zigbeeGroupSort();
    return applyOrder(this.zigbeeGroupDefs, this.dashLayout.layout().groups, (g) => g.key)
      .map((def) => {
        let devices = list.filter((d) => this.zigbeeGroupKey(d) === def.key);
        const mode = sortModes[def.key] || 'manual';
        if (mode === 'desc' || mode === 'asc') {
          devices = [...devices].sort((a, b) => {
            const va = this.deviceSortValue(a, def.key);
            const vb = this.deviceSortValue(b, def.key);
            if (va === null && vb === null) return 0;
            if (va === null) return 1; // brak wartości na koniec
            if (vb === null) return -1;
            return mode === 'desc' ? vb - va : va - vb;
          });
        }
        return { ...def, devices };
      })
      .filter((g) => g.devices.length > 0);
  });

  // --- Pulpit wg pomieszczeń (i pięter) ---
  readonly roomsSvc = inject(Rooms);
  /** Grupowanie kafelków: wg rodzaju (domyślnie) albo wg pomieszczeń i pięter — zapamiętane w przeglądarce. */
  readonly dashGroupBy = signal<'type' | 'room'>(this.loadJson<'type' | 'room'>('dash_group_by', 'type') === 'room' ? 'room' : 'type');
  /** Wybrane piętro w trybie pomieszczeń: 'all', nazwa piętra albo '' (bez piętra). */
  readonly selectedFloor = signal<string>('all');

  setGroupBy(mode: 'type' | 'room'): void {
    this.dashGroupBy.set(mode);
    this.saveJson('dash_group_by', mode);
    if (mode === 'room') void this.roomsSvc.load();
  }

  /** Wszystkie urządzenia (Zigbee, Wi-Fi i telewizory) w sekcjach pomieszczeń, piętro po piętrze. */
  readonly roomGroups = computed<DashGroup[]>(() => {
    const tvs = this.telemetry.devices().filter((d) => d.driver === 'tv' || d.category === 'tv');
    const devs = applyOrder([...this.sortedZigbeeDevices(), ...this.sortedWifiDevices(), ...tvs], this.tileOrder(), (d) => d.ieee_address).filter((d) => this.deviceSearch.matches(d));
    const floors = this.roomsSvc.floors();
    const rooms = this.roomsSvc.list();
    const k = (s: string) => s.toLocaleLowerCase('pl-PL');
    const byRoom = new Map<string, Device[]>();
    const none: Device[] = [];
    for (const d of devs) {
      const r = d.room ? (rooms.find((x) => k(x) === k(d.room!)) ?? d.room) : null;
      if (!r) none.push(d);
      else byRoom.set(r, [...(byRoom.get(r) ?? []), d]);
    }
    const sortModes = this.zigbeeGroupSort();
    const groupOrder = this.dashLayout.layout().groups;
    const inOrder = (names: string[]) => applyOrder(names, groupOrder, (r) => 'room:' + r);
    const make = (room: string, floor: string | null): DashGroup => {
      let devices = byRoom.get(room) ?? [];
      const mode = sortModes['room:' + room] || 'manual';
      if (mode !== 'manual') devices = [...devices].sort((a, b) => (mode === 'asc' ? 1 : -1) * a.friendly_name.localeCompare(b.friendly_name, 'pl'));
      return { key: 'room:' + room, label: room, icon: 'meeting_room', color: '#22d3ee', devices, floor };
    };
    const out: DashGroup[] = [];
    const done = new Set<string>();
    for (const f of floors) {
      let first = true;
      for (const r of inOrder(f.rooms)) {
        done.add(r);
        if (!byRoom.has(r)) continue;
        out.push({ ...make(r, f.name), floorStart: first });
        first = false;
      }
    }
    let first = true;
    for (const r of inOrder([...rooms, ...[...byRoom.keys()].filter((x) => !rooms.includes(x))])) {
      if (done.has(r) || !byRoom.has(r)) continue;
      done.add(r);
      out.push({ ...make(r, null), floorStart: floors.length > 0 && first });
      first = false;
    }
    if (none.length) out.push({ key: 'room:', label: 'Bez pomieszczenia', icon: 'help_outline', color: '#94a3b8', devices: none, floor: null, floorStart: floors.length > 0 && first });
    return out;
  });

  /** Piętra z urządzeniami (przyciski nad sekcjami w trybie pomieszczeń). */
  readonly floorChips = computed(() => {
    const groups = this.roomGroups();
    const chips = this.roomsSvc.floors()
      .map((f) => ({ key: f.name, label: f.name, count: groups.filter((g) => g.floor === f.name).reduce((n, g) => n + g.devices.length, 0) }))
      .filter((c) => c.count > 0);
    const rest = groups.filter((g) => !g.floor).reduce((n, g) => n + g.devices.length, 0);
    if (chips.length && rest) chips.push({ key: '', label: 'Bez piętra', count: rest });
    return chips;
  });

  /** Które grupy pokazać: wszystkie (segregacja na sekcje) albo tylko wybrana podzakładka. */
  readonly visibleZigbeeGroups = computed<DashGroup[]>(() => {
    if (this.dashGroupBy() === 'room') {
      const fl = this.selectedFloor();
      const groups = this.roomGroups();
      if (fl === 'all' || this.deviceSearch.active()) return groups;
      const match = groups.filter((g) => (g.floor ?? '') === fl);
      return match.length ? match.map((g, i) => ({ ...g, floorStart: i === 0 })) : groups;
    }
    const f = this.selectedZigbeeFilter();
    const groups = this.zigbeeGroups();
    if (f === 'all' || this.deviceSearch.active()) return groups; // szukajka przeszukuje wszystkie typy
    const match = groups.filter((g) => g.key === f);
    return match.length > 0 ? match : groups; // wybrana grupa zniknęła -> pokaż wszystkie
  });

  /** Czy wszystkie widoczne sekcje Pulpitu są zwinięte — etykieta przycisku „zwiń/rozwiń wszystko". */
  readonly allGroupsCollapsed = computed<boolean>(() => {
    const gs = this.visibleZigbeeGroups();
    return gs.length > 0 && gs.every((g) => this.isGroupCollapsed(g.key));
  });

  /** Zwiń albo rozwiń WSZYSTKIE widoczne sekcje Pulpitu (pomieszczenia lub typy — zależnie od trybu). */
  toggleAllGroups(): void {
    const collapse = !this.allGroupsCollapsed();
    const next = { ...this.zigbeeGroupCollapsed() };
    for (const g of this.visibleZigbeeGroups()) next[g.key] = collapse;
    this.zigbeeGroupCollapsed.set(next);
    this.saveJson('z2m_zigbee_group_collapsed', next);
  }

  // --- PULPIT WI-FI: Urządzenia i Kolejność Drag & Drop ---
  readonly allWifiDevices = computed(() => {
    // Telewizory mają własną sekcję pod kafelkami Wi-Fi
    return this.telemetry.devices().filter((d) => this.isWifiDevice(d) && d.driver !== 'tv' && d.category !== 'tv');
  });

  readonly sortedWifiDevices = computed(() => applyOrder(this.allWifiDevices(), this.tileOrder(), (d) => d.ieee_address));

  readonly filteredWifiDevices = computed(() => {
    const list = this.sortedWifiDevices().filter((d) => this.deviceSearch.matches(d));
    const filter = this.selectedWifiFilter();
    if (filter === 'all' || this.deviceSearch.active()) return list;

    return list.filter((d) => {
      const cat = d.category || this.inferCategory(d);
      if (filter === 'plug') return cat === 'plug';
      if (filter === 'switch') return cat === 'switch';
      if (filter === 'fan') return cat === 'fan';
      if (filter === 'climate') return cat === 'climate';
      if (filter === 'sensor') return cat === 'sensor' || cat === 'contact' || cat === 'occupancy' || cat === 'water_leak' || cat === 'smoke';
      return true;
    });
  });

  readonly wifiPlugCount = computed(() => {
    return this.allWifiDevices().filter((d) => (d.category || this.inferCategory(d)) === 'plug').length;
  });

  readonly wifiSwitchCount = computed(() => {
    return this.allWifiDevices().filter((d) => (d.category || this.inferCategory(d)) === 'switch').length;
  });

  readonly wifiFanCount = computed(() => {
    return this.allWifiDevices().filter((d) => (d.category || this.inferCategory(d)) === 'fan').length;
  });

  readonly wifiClimateCount = computed(() => {
    return this.allWifiDevices().filter((d) => (d.category || this.inferCategory(d)) === 'climate').length;
  });

  readonly wifiSensorCount = computed(() => {
    return this.allWifiDevices().filter((d) => {
      const c = d.category || this.inferCategory(d);
      return c === 'sensor' || c === 'contact' || c === 'occupancy' || c === 'water_leak' || c === 'smoke';
    }).length;
  });

  private inferCategory(d: Device): DeviceCategory {
    const m = (d.model || '').toLowerCase();
    const f = (d.friendly_name || '').toLowerCase();
    if (f.includes('czujnik c') || f.includes('czujnik temp') || f.includes('temperatura') || f.includes('wilgotn') || m.includes('snzb-02d') || m.includes('snzb-02')) return 'sensor';
    if (m.includes('trv') || m.includes('thermostat') || m.includes('termostat') || m.includes('sonoff trvzb') || f.includes('termostat') || f.includes('glowica') || f.includes('głowica') || d.occupied_heating_setpoint !== undefined) return 'climate';
    if (m.startsWith('swv') || d.flow !== undefined || d.current_device_status !== undefined) return 'valve';
    if (m.includes('plug') || m.includes('s26') || m.includes('s40') || m.includes('s31') || m.includes('ts011f') || f.includes('gniazdko') || d.power !== undefined) return 'plug';
    if (m.includes('mini') || m.includes('zbmini') || m.includes('switch') || m.includes('relay') || f.includes('przekaźnik') || f.includes('włącznik') || (d.state !== undefined && d.power === undefined)) return 'switch';
    if (m.includes('gow') || m.includes('fan') || f.includes('wentylator') || d.fan_speed !== undefined) return 'fan';
    if (m.includes('snzb-04') || m.includes('contact') || d.contact !== undefined) return 'contact';
    if (m.includes('snzb-03') || m.includes('motion') || m.includes('pir') || d.occupancy !== undefined) return 'occupancy';
    if (m.includes('snzb-05') || m.includes('water') || d.water_leak !== undefined) return 'water_leak';
    return 'sensor';
  }

  // --- PRZECIĄGANIE KAFELKÓW ---
  /** Zmienia kolejność w obrębie widocznych kafelków (pokój, rodzaj, filtr); pozostałe zostają na swoich miejscach. */
  onTileDrop(event: CdkDragDrop<unknown>, shown: Device[]): void {
    if (event.previousIndex === event.currentIndex) return;
    const saved = this.tileOrder();
    const all = applyOrder(this.telemetry.devices(), saved, (d) => d.ieee_address).map((d) => d.ieee_address);
    this.dashLayout.patch({ tiles: moveWithin(all, shown.map((d) => d.ieee_address), event.previousIndex, event.currentIndex, saved) });
  }

  // --- ZWIJANIE / ROZWIJANIE PULPITÓW ---
  toggleZigbeeCollapse(): void {
    const next = !this.isZigbeeCollapsed();
    this.isZigbeeCollapsed.set(next);
    this.saveBoolean('z2m_zigbee_collapsed', next);
  }

  toggleWifiCollapse(): void {
    const next = !this.isWifiCollapsed();
    this.isWifiCollapsed.set(next);
    this.saveBoolean('z2m_wifi_collapsed', next);
  }

  /** Ustawienia serwera → Konta (z przycisku konta w nagłówku). */
  openAccounts(): void {
    this.settingsSubTab.set(undefined);
    this.setTab('settings');
    setTimeout(() => this.settingsSubTab.set('accounts'));
  }

  /** Dział panelu dostępny dla zalogowanego konta. */
  can(section: AccessSection): boolean {
    return canUse(this.auth.user()?.access, section);
  }

  tabAllowed(tab: 'dashboard' | 'analytics' | 'settings' | 'weather' | 'energy' | 'cctv' | 'automations' | 'uptime' | 'chat'): boolean {
    switch (tab) {
      case 'weather':
      case 'energy':
      case 'cctv':
        return this.can(tab);
      case 'automations':
      case 'uptime':
        return !this.restricted();
      case 'chat':
        return !!this.auth.user();
      default:
        return true;
    }
  }

  setTab(tab: 'dashboard' | 'analytics' | 'settings' | 'weather' | 'energy' | 'cctv' | 'automations' | 'uptime' | 'chat'): void {
    if (!this.tabAllowed(tab)) tab = 'dashboard';
    this.activeTab.set(tab);
    this.mobileMenuOpen.set(false);
    this.dashLayout.editing.set(false);
  }

  setZigbeeFilter(filter: ZigbeeGroupKey): void {
    this.selectedZigbeeFilter.set(filter);
  }

  setWifiFilter(filter: 'all' | 'plug' | 'switch' | 'fan' | 'climate' | 'sensor'): void {
    this.selectedWifiFilter.set(filter);
  }

  openAnalytics(device: Device): void {
    this.selectedDeviceForModal.set(device);
  }

  closeAnalytics(): void {
    this.selectedDeviceForModal.set(null);
  }

  openRenameDialog(device: Device): void {
    this.renamingDevice.set(device);
    this.renameValue.set(device.friendly_name || '');
  }

  updateRenameValue(val: string): void {
    this.renameValue.set(val);
  }

  confirmRename(): void {
    const dev = this.renamingDevice();
    const val = this.renameValue().trim();
    if (dev && val) {
      this.telemetry.renameDevice(dev.ieee_address, val);
    }
    this.renamingDevice.set(null);
  }

  cancelRename(): void {
    this.renamingDevice.set(null);
  }

  triggerPairing(): void {
    this.telemetry.triggerPermitJoin(160);
  }

  openWifiModal(): void {
    this.showWifiModal.set(true);
  }

  closeWifiModal(): void {
    this.showWifiModal.set(false);
  }

  handleDeviceCommand(event: { device: Device; command: Record<string, unknown> }): void {
    this.telemetry.sendDeviceCommand(event.device.ieee_address, event.command);
  }

  /** Polecenie z kafelka telewizora (w trybie „Pomieszczenia" TV są w sekcjach pokoi). */
  async handleTvCommand(event: TvCommandEvent): Promise<void> {
    const ok = await this.telemetry.sendDeviceCommand(event.device.ieee_address, event.command);
    if (!ok) this.telemetry.showActionMessage(this.telemetry.devices().find((d) => d.ieee_address === event.device.ieee_address)?.last_error || 'Telewizor nie wykonał polecenia.', false);
  }

  private loadBoolean(key: string, fallback: boolean): boolean {
    if (!isPlatformBrowser(this.platformId)) return fallback;
    try {
      const val = localStorage.getItem(key);
      return val !== null ? val === 'true' : fallback;
    } catch {
      return fallback;
    }
  }

  private saveBoolean(key: string, val: boolean): void {
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      localStorage.setItem(key, String(val));
    } catch {
      // ignore
    }
  }

  private loadJson<T>(key: string, fallback: T): T {
    if (!isPlatformBrowser(this.platformId)) return fallback;
    try {
      const data = localStorage.getItem(key);
      return data ? (JSON.parse(data) as T) : fallback;
    } catch {
      return fallback;
    }
  }

  private saveJson(key: string, val: unknown): void {
    if (!isPlatformBrowser(this.platformId)) return;
    try {
      localStorage.setItem(key, JSON.stringify(val));
    } catch {
      // ignore
    }
  }
}
