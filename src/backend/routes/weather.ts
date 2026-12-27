import { Router, type Response } from 'express';
import {
  getImgwFavoriteStations,
  getImgwHydroStations,
  getImgwLocationDetails,
  getImgwLocations,
  getImgwMeteoStations,
  getImgwStationHistory,
  getImgwSynopStationById,
  getImgwSynopStations,
  getImgwWarnings,
  setImgwFavoriteStations,
  getWeatherComparison,
  setWeatherComparison,
  addCustomPlace,
  removeCustomPlace,
  type WeatherLocation,
} from '../imgw';
import { locationCoords, stationCoords } from '../weather/coords';
import { weatherServices } from '../weather/services';
import { fetchTemperatureGrid, fetchWindGrid, fetchAirQualityGrid, fetchPointWeather, gridMeta, fetchEuropeGrid } from '../weather/grid';
import { fetchGiosStations } from '../weather/gios';

async function findLocation(id: string): Promise<WeatherLocation | null> {
  const all = await getImgwLocations();
  return all.find((l) => l.id === id) ?? all.find((l) => l.synopStationId === id) ?? null;
}

/** Dane pogodowe IMGW-PIB (danepubliczne.imgw.pl). */
export function weatherRouter(): Router {
  const r = Router();
  const fail = (res: Response, what: string, err: unknown) =>
    res.status(502).json({ error: `Błąd pobierania danych IMGW (${what})`, details: String(err) });

  r.get('/api/weather/locations', async (req, res) => {
    try {
      res.json(await getImgwLocations(String(req.query['search'] ?? ''), String(req.query['voivodeship'] ?? 'all'), String(req.query['type'] ?? 'all')));
    } catch (err) {
      fail(res, 'miejscowości', err);
    }
  });

  r.get('/api/weather/location/:id', async (req, res) => {
    try {
      const details = await getImgwLocationDetails(String(req.params['id']));
      if (!details) return void res.status(404).json({ error: 'Nie znaleziono miejscowości/stacji' });
      res.json(details);
    } catch (err) {
      fail(res, 'szczegóły miejscowości', err);
    }
  });

  r.get('/api/weather/synop', async (req, res) => {
    try {
      res.json(await getImgwSynopStations(req.query['force'] === 'true'));
    } catch (err) {
      fail(res, 'stacje synoptyczne', err);
    }
  });

  r.get('/api/weather/synop/:id', async (req, res) => {
    try {
      const station = await getImgwSynopStationById(String(req.params['id']));
      if (!station) return void res.status(404).json({ error: 'Nie znaleziono stacji synoptycznej' });
      res.json(station);
    } catch (err) {
      fail(res, 'stacja synoptyczna', err);
    }
  });

  r.get('/api/weather/history/:id', async (req, res) => {
    try {
      res.json(await getImgwStationHistory(String(req.params['id'])));
    } catch (err) {
      fail(res, 'historia stacji', err);
    }
  });

  r.get('/api/weather/hydro', async (req, res) => {
    try {
      res.json(await getImgwHydroStations(String(req.query['search'] ?? ''), Number(req.query['limit'] ?? 50)));
    } catch (err) {
      fail(res, 'hydrologia', err);
    }
  });

  r.get('/api/weather/meteo', async (req, res) => {
    try {
      res.json(await getImgwMeteoStations(String(req.query['search'] ?? ''), Number(req.query['limit'] ?? 50)));
    } catch (err) {
      fail(res, 'meteo', err);
    }
  });

  r.get('/api/weather/warnings', async (_req, res) => {
    try {
      res.json(await getImgwWarnings());
    } catch (err) {
      fail(res, 'ostrzeżenia', err);
    }
  });

  // Prognoza COSMO dla miejscowości (punkt: współrzędne powiązanej stacji meteo IMGW)
  r.get('/api/weather/forecast/:id', async (req, res) => {
    try {
      const loc = await findLocation(String(req.params['id']));
      if (!loc) return void res.status(404).json({ error: 'Nie znaleziono miejscowości' });
      const coords = await locationCoords(loc);
      const cosmo = weatherServices.cosmo();
      res.json({
        location: loc.name,
        coords,
        forecast: coords ? cosmo.forecast(coords.lat, coords.lon) : null,
        status: cosmo.status(),
      });
    } catch (err) {
      fail(res, 'prognoza COSMO', err);
    }
  });

  // Radar: lista klatek i opad w okolicy miejscowości
  r.get('/api/weather/radar', async (req, res) => {
    try {
      const radar = weatherServices.radar();
      const frames = await radar.frames();
      const id = typeof req.query['location'] === 'string' ? req.query['location'] : '';
      const loc = id ? await findLocation(id) : null;
      const coords = loc ? await locationCoords(loc) : null;
      const rain = coords ? await radar.rainNear(coords.lat, coords.lon).catch(() => null) : null;
      res.json({ frames, coords, rain });
    } catch (err) {
      fail(res, 'radar', err);
    }
  });

  r.get('/api/weather/radar/image/:stamp', async (req, res) => {
    const stamp = String(req.params['stamp']);
    if (!/^\d{12}$/.test(stamp)) return void res.status(400).json({ error: 'Zły znacznik czasu' });
    try {
      const img = await weatherServices.radar().image(stamp, req.query['kind'] === 'echo' ? 'echo' : 'map');
      if (!img) return void res.status(404).json({ error: 'Brak klatki radaru' });
      res.setHeader('Content-Type', 'image/png');
      res.setHeader('Cache-Control', 'private, max-age=86400');
      res.end(img);
    } catch (err) {
      fail(res, 'obraz radaru', err);
    }
  });

  // Normy klimatyczne 1991–2020 i rekordy dla stacji synoptycznej miejscowości
  r.get('/api/weather/climate/:id', async (req, res) => {
    try {
      const loc = await findLocation(String(req.params['id']));
      if (!loc) return void res.status(404).json({ error: 'Nie znaleziono miejscowości' });
      const climate = weatherServices.climate();
      if (loc.lat !== undefined && loc.lon !== undefined) {
        const near = await climate.nearest(loc.lat, loc.lon);
        return void res.json({ location: loc.name, station: near?.station ?? null, distanceKm: near?.km ?? null, status: climate.status() });
      }
      const station = (await climate.forStation(loc.synopStationName ?? loc.name)) ?? (await climate.forStation(loc.name));
      res.json({ location: loc.name, station, distanceKm: null, status: climate.status() });
    } catch (err) {
      fail(res, 'normy klimatyczne', err);
    }
  });

  // Mapa: stacje hydrologiczne i meteorologiczne ze współrzędnymi
  r.get('/api/weather/map', async (req, res) => {
    try {
      const [hydro, meteo] = await Promise.all([getImgwHydroStations('', 5000), getImgwMeteoStations('', 5000)]);
      const num = (v: unknown) => (v === null || v === undefined || v === '' ? null : Number(v));
      const id = typeof req.query['location'] === 'string' ? req.query['location'] : '';
      const loc = id ? await findLocation(id) : null;
      res.json({
        home: loc ? { name: loc.name, coords: await locationCoords(loc) } : null,
        hydro: hydro
          .map((h) => {
            const raw = h as unknown as Record<string, unknown>;
            const lat = num(raw['lat']);
            const lon = num(raw['lon']);
            if (lat == null || lon == null || !lat || !lon) return null;
            return {
              id: h.id_stacji,
              name: h.stacja,
              river: h.rzeka,
              lat,
              lon,
              level: num(h.stan_wody),
              warning: num(h.stan_ostrzegawczy),
              alarm: num(h.stan_alarmowy),
              flow: num(h.przeplyw),
              time: h.stan_wody_data_pomiaru,
            };
          })
          .filter((x) => x !== null),
        meteo: meteo
          .map((m) => {
            const c = stationCoords(m);
            if (!c) return null;
            return { code: m.kod_stacji, name: m.nazwa_stacji, lat: c.lat, lon: c.lon, temp: num(m.temperatura_powietrza), wind: num(m.wiatr_srednia_predkosc), rain10: num(m.opad_10min) };
          })
          .filter((x) => x !== null),
      });
    } catch (err) {
      fail(res, 'mapa stacji', err);
    }
  });

  // Dowolna miejscowość / wieś / adres (OpenStreetMap Nominatim) — tylko na wyraźne zapytanie
  r.get('/api/weather/geocode', async (req, res) => {
    try {
      res.json({ results: await weatherServices.geocoder().search(String(req.query['q'] ?? '')) });
    } catch (err) {
      res.status(502).json({ error: err instanceof Error ? err.message : String(err), results: [] });
    }
  });

  r.post('/api/weather/places', (req, res) => {
    const b = req.body ?? {};
    const lat = Number(b.lat);
    const lon = Number(b.lon);
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 80) : '';
    if (!name || !Number.isFinite(lat) || !Number.isFinite(lon) || lat < 48.5 || lat > 55.2 || lon < 13.8 || lon > 24.5) {
      return void res.status(400).json({ error: 'Podaj nazwę i współrzędne miejsca w Polsce.' });
    }
    const place = addCustomPlace({
      name,
      label: typeof b.label === 'string' ? b.label.slice(0, 200) : '',
      voivodeship: typeof b.voivodeship === 'string' && b.voivodeship ? b.voivodeship.slice(0, 40) : 'Polska',
      lat,
      lon,
    });
    // Prognoza dokładnie dla tego punktu: bieżący przebieg modelu pobierany jeszcze raz w tle
    const cosmo = weatherServices.cosmo();
    if (!cosmo.hasPoint(lat, lon)) cosmo.refreshForNewPoint();
    res.json({ place });
  });

  r.delete('/api/weather/places/:id', (req, res) => {
    res.json({ removed: removeCustomPlace(String(req.params['id'])) });
  });

  // --- Warstwy mapy interaktywnej (Open-Meteo, dane otwarte) ---
  // Siatka temperatur nad Polską do heatmapy / wypełnionych konturów.
  r.get('/api/weather/temperature-grid', async (_req, res) => {
    try {
      const data = await fetchTemperatureGrid();
      res.json({ points: data.points, updated: data.updated, count: data.points.length, grid: gridMeta(), stale: data.stale ?? false });
    } catch (err) {
      fail(res, 'siatka temperatur Open-Meteo', err);
    }
  });

  // Siatka wiatru w formacie zgodnym z leaflet-velocity.
  r.get('/api/weather/wind-grid', async (_req, res) => {
    try {
      const data = await fetchWindGrid();
      res.json({ data: data.data, updated: data.updated, stale: data.stale ?? false });
    } catch (err) {
      fail(res, 'siatka wiatru Open-Meteo', err);
    }
  });

  // Europa: temperatura, wiatr i ciśnienie (izobary) — widok kontynentu na mapie.
  r.get('/api/weather/europe-grid', async (_req, res) => {
    try {
      res.json(await fetchEuropeGrid());
    } catch (err) {
      fail(res, 'siatka Europy Open-Meteo', err);
    }
  });

  // Siatka jakości powietrza (European AQI) do wypełnionych konturów.
  r.get('/api/weather/air-quality-grid', async (_req, res) => {
    try {
      const data = await fetchAirQualityGrid();
      res.json({ points: data.points, updated: data.updated, count: data.points.length, grid: gridMeta(), stale: data.stale ?? false });
    } catch (err) {
      fail(res, 'jakość powietrza Open-Meteo', err);
    }
  });

  // Dane punktowe po kliknięciu na mapie: temperatura, wilgotność, wiatr, jakość powietrza.
  r.get('/api/weather/point', async (req, res) => {
    const lat = Number(req.query['lat']);
    const lon = Number(req.query['lon']);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) return void res.status(400).json({ error: 'Wymagane poprawne lat i lon' });
    try {
      res.json(await fetchPointWeather(lat, lon));
    } catch (err) {
      fail(res, 'dane punktu Open-Meteo', err);
    }
  });

  // Naziemne stacje jakości powietrza GIOŚ (przez OpenAQ, wymaga OPENAQ_API_KEY).
  r.get('/api/weather/gios-stations', async (_req, res) => {
    try {
      const data = await fetchGiosStations();
      res.json({ stations: data.stations, updated: data.updated, count: data.stations.length, stale: data.stale ?? false });
    } catch (err) {
      fail(res, 'stacje GIOŚ (OpenAQ)', err);
    }
  });

  r.get('/api/weather/favorites', (_req, res) => {
    res.json({ favorites: getImgwFavoriteStations() });
  });

  r.post('/api/weather/favorites', (req, res) => {
    res.json({ favorites: setImgwFavoriteStations(Array.isArray(req.body?.favorites) ? req.body.favorites : []) });
  });

  // GLOBALNY czujnik porównawczy panelu IMGW (Pulpit): odczyt dla wszystkich, zapis tylko admin.
  r.get('/api/weather/comparison', (_req, res) => {
    res.json(getWeatherComparison());
  });
  r.post('/api/weather/comparison', (req, res) => {
    if ((req.account?.role ?? 'admin') !== 'admin') {
      return void res.status(403).json({ detail: 'Czujnik porównawczy ustawia tylko administrator.' });
    }
    const body = (req.body ?? {}) as { sensorIeee?: unknown; placement?: unknown };
    res.json(setWeatherComparison({
      sensorIeee: typeof body.sensorIeee === 'string' ? body.sensorIeee : body.sensorIeee === null ? null : undefined,
      placement: body.placement && typeof body.placement === 'object' ? (body.placement as Record<string, 'outdoor' | 'indoor'>) : undefined,
    }));
  });

  return r;
}
