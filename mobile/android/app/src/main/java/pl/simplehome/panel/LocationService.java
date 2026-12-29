package pl.simplehome.panel;

import android.Manifest;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.pm.ServiceInfo;
import android.location.Location;
import android.location.LocationListener;
import android.location.LocationManager;
import android.os.Build;
import android.os.Handler;
import android.os.HandlerThread;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;
import android.util.Log;
import android.webkit.CookieManager;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayDeque;
import java.util.Arrays;
import java.util.LinkedHashSet;
import java.util.concurrent.TimeUnit;

import okhttp3.MediaType;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.RequestBody;
import okhttp3.Response;

/**
 * Udostępnianie pozycji GPS w tle (mapa rodziny). Czyta lokalizację (LocationManager, GPS + sieć)
 * i wysyła ją POST-em do panelu (/api/presence/report) jako {sharing, lat, lon, accuracyM} —
 * ten sam endpoint, którego używa obecność/geofencing. Pozycje pokazuje mapa rodziny w panelu.
 * Autoryzacja: ciasteczko sesji z CookieManagera WebView (jak HotwordService/AlarmConfigWatcher).
 * Nic nie jest nagrywane — to tylko współrzędne.
 */
public class LocationService extends Service implements LocationListener {
    private static final String TAG = "LocationService";
    private static final String CH_LOC = "simplehome_location";
    private static final int NOTIF_LOC = 1004;
    private static final long MIN_INTERVAL_MS = 90_000;  // domyślnie co ~1,5 min; panel może poprosić o gęstsze odczyty
    private static final int MAX_PENDING = 300;          // tyle odczytów czeka na łączność z panelem
    private static final float MIN_DISTANCE_M = 25f;      // albo po przejściu 25 m
    private static final long HEARTBEAT_MS = 300_000;     // odśwież znacznik czasu co 5 min
    private static final MediaType JSON = MediaType.parse("application/json; charset=utf-8");

    private LocationManager lm;
    private OkHttpClient client;
    private HandlerThread netThread;
    private Handler net;
    private Handler main;
    private Location last;
    private volatile boolean running = false;
    private volatile boolean firstSend = true;
    private volatile long intervalMs = MIN_INTERVAL_MS;

    /** Startuje usługę tylko gdy udostępnianie pozycji jest włączone w ustawieniach. */
    static void start(Context ctx) {
        if (!AlarmPrefs.locShare(ctx)) return;
        try {
            ContextCompat.startForegroundService(ctx, new Intent(ctx, LocationService.class));
        } catch (Exception e) {
            Log.w(TAG, "start: " + e.getMessage());
        }
    }

    static void stop(Context ctx) {
        try { ctx.stopService(new Intent(ctx, LocationService.class)); } catch (Exception ignored) {}
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannel();
        boolean granted = hasLocationPermission();
        try {
            startForegroundSafe(granted ? "Udostępniam pozycję rodzinie." : "Brak zgody na lokalizację");
        } catch (Exception e) {
            Log.w(TAG, "startForeground: " + e.getMessage());
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!granted) {
            updateNotification("Włącz zgodę na lokalizację w ustawieniach aplikacji, aby udostępniać pozycję.");
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!running) {
            running = true;
            client = new OkHttpClient.Builder()
                    .connectTimeout(6, TimeUnit.SECONDS) // krótko: zaraz próbujemy drugiego adresu
                    .callTimeout(20, TimeUnit.SECONDS)
                    .build();
            netThread = new HandlerThread("loc-net");
            netThread.start();
            net = new Handler(netThread.getLooper());
            main = new Handler(Looper.getMainLooper());
            startUpdates();
            main.postDelayed(heartbeat, HEARTBEAT_MS);
            diag("usługa wystartowała, nasłuch GPS/sieć");
        }
        return START_STICKY;
    }

    private void startUpdates() {
        lm = (LocationManager) getSystemService(Context.LOCATION_SERVICE);
        if (lm == null) { updateNotification("Lokalizacja niedostępna na tym urządzeniu."); return; }
        try {
            requestUpdates();
            Location lk = lm.getLastKnownLocation(LocationManager.GPS_PROVIDER);
            if (lk == null) lk = lm.getLastKnownLocation(LocationManager.NETWORK_PROVIDER);
            if (lk != null) onLocationChanged(lk);
        } catch (SecurityException e) {
            updateNotification("Brak zgody na lokalizację.");
            stopSelf();
        } catch (Exception e) {
            Log.w(TAG, "updates: " + e.getMessage());
        }
    }

    /** Zgłasza nasłuch z bieżącym odstępem (ponowne wywołanie zastępuje poprzednie zgłoszenie). */
    private void requestUpdates() {
        if (lm == null) return;
        try {
            for (String p : new String[]{ LocationManager.GPS_PROVIDER, LocationManager.NETWORK_PROVIDER }) {
                if (lm.isProviderEnabled(p)) lm.requestLocationUpdates(p, intervalMs, MIN_DISTANCE_M, this, Looper.getMainLooper());
            }
        } catch (SecurityException e) {
            updateNotification("Brak zgody na lokalizację.");
            stopSelf();
        }
    }

    private final Runnable heartbeat = new Runnable() {
        @Override public void run() {
            if (!running) return;
            if (last != null) send(last);
            if (main != null) main.postDelayed(this, HEARTBEAT_MS);
        }
    };

    @Override
    public void onLocationChanged(Location loc) {
        if (loc == null) return;
        last = loc;
        send(loc);
    }

    // Metody interfejsu LocationListener (na starszych API abstrakcyjne) — nie potrzebujemy ich logiki.
    public void onProviderEnabled(String provider) {}
    public void onProviderDisabled(String provider) {}
    public void onStatusChanged(String provider, int status, android.os.Bundle extras) {}

    /** Odczyt czekający na wysłanie; czas z zegara od startu telefonu (niezależny od zmian godziny). */
    private static final class Fix {
        final double lat, lon; final float acc; final long at;
        Fix(double lat, double lon, float acc, long at) { this.lat = lat; this.lon = lon; this.acc = acc; this.at = at; }

        JSONObject json() throws org.json.JSONException {
            JSONObject o = new JSONObject();
            o.put("lat", lat);
            o.put("lon", lon);
            if (acc >= 0) o.put("accuracyM", Math.round(acc));
            o.put("ageSec", Math.max(0, (SystemClock.elapsedRealtime() - at) / 1000));
            return o;
        }
    }

    /** Zaległe odczyty (tylko wątek sieciowy). Bez nich panel nie wiedziałby, od kiedy telefon jest poza domem. */
    private final ArrayDeque<Fix> pending = new ArrayDeque<>();
    /** Adres, który odpowiedział ostatnio — od niego zaczynamy. */
    private String goodBase = "";

    /** Dopisz odczyt do kolejki i wyślij (wątek sieciowy — nie blokuj głównego). */
    private void send(Location loc) {
        if (client == null || net == null) return;
        final Fix fix = new Fix(loc.getLatitude(), loc.getLongitude(), loc.hasAccuracy() ? loc.getAccuracy() : -1f, loc.getElapsedRealtimeNanos() / 1_000_000L);
        net.post(() -> {
            pending.addLast(fix);
            if (pending.size() > MAX_PENDING) thinPending();
            net.removeCallbacks(flush); // przy wolnym łączu wysyłamy raz, ze wszystkim, co się zebrało
            net.post(flush);
        });
    }

    /** Pełna kolejka: usuń co drugi odczyt, zostaw najstarszy (moment wyjazdu) i najnowszy. */
    private void thinPending() {
        ArrayDeque<Fix> kept = new ArrayDeque<>();
        int i = 0, n = pending.size();
        for (Fix f : pending) { if (i % 2 == 0 || i == n - 1) kept.addLast(f); i++; }
        pending.clear();
        pending.addAll(kept);
    }

    private final Runnable flush = new Runnable() {
        @Override public void run() {
            if (!running || pending.isEmpty()) return;
            String[] all = AlarmPrefs.locBases(LocationService.this);
            LinkedHashSet<String> order = new LinkedHashSet<>();
            for (String b : all) if (b.equals(goodBase)) order.add(b);
            order.addAll(Arrays.asList(all));
            boolean unauthorized = false;
            String error = "";
            for (String base : order) {
                // Sesja zapisana jest pod adresem, przez który się logowano — to ten sam panel, więc pasuje do obu
                LinkedHashSet<String> cookies = new LinkedHashSet<>();
                addCookie(cookies, base);
                for (String b : order) addCookie(cookies, b);
                if (cookies.isEmpty()) cookies.add("");
                try {
                    for (String cookie : cookies) {
                        int code = post(base, cookie);
                        if (code == 401) { unauthorized = true; continue; }
                        if (code >= 200 && code < 300) {
                            goodBase = base;
                            pending.clear();
                            updateNotification("Udostępniam pozycję rodzinie.");
                            if (firstSend) { firstSend = false; diag("pierwszy POST pozycji: " + code); }
                            return;
                        }
                        error = "HTTP " + code;
                        break;
                    }
                } catch (Exception e) {
                    error = String.valueOf(e.getMessage()); // ten adres nie odpowiada — próbujemy następny
                }
            }
            Log.w(TAG, "send: " + error);
            updateNotification(unauthorized ? "Zaloguj się w panelu, aby udostępniać pozycję."
                    : "Brak połączenia z panelem — wyślę pozycję, gdy wróci (poza domem włącz ZeroTier).");
        }
    };

    private static void addCookie(LinkedHashSet<String> out, String base) {
        String c = CookieManager.getInstance().getCookie(base);
        if (c != null && !c.isEmpty()) out.add(c);
    }

    private int post(String base, String cookie) throws Exception {
        JSONObject body = pending.getLast().json();
        body.put("sharing", true);
        if (pending.size() > 1) {
            JSONArray backlog = new JSONArray();
            int i = 0, n = pending.size();
            for (Fix f : pending) if (i++ < n - 1) backlog.put(f.json());
            body.put("backlog", backlog);
        }
        Request.Builder rb = new Request.Builder()
                .url(base + "/api/presence/report")
                .post(RequestBody.create(JSON, body.toString()));
        if (!cookie.isEmpty()) rb.header("Cookie", cookie);
        rb.header("Origin", base); // panel traktuje raport jak żądanie z tego samego źródła
        try (Response r = client.newCall(rb.build()).execute()) {
            if (r.isSuccessful() && r.body() != null) applyTracking(r.body().string());
            return r.code();
        }
    }

    /** Panel podpowiada, jak często czytać GPS: gęściej w drodze do domu, rzadko w domu i na postoju. */
    private void applyTracking(String response) {
        try {
            JSONObject t = new JSONObject(response).optJSONObject("tracking");
            if (t == null) return;
            final long ms = Math.max(5_000L, Math.min(600_000L, t.optLong("intervalSec", 90) * 1000L));
            // Małe zmiany pomijamy — każde ponowne zgłoszenie do systemu od nowa rozgrzewa GPS
            if (ms * 4 > intervalMs * 3 && ms * 3 < intervalMs * 4) return;
            intervalMs = ms;
            main.post(() -> { if (running) requestUpdates(); });
        } catch (Exception ignored) {}
    }

    /** Diagnostyka do dziennika serwera (/api/voice/log, trasa publiczna) — żeby dało się sprawdzić, co robi telefon. */
    private void diag(String msg) {
        final String base = goodBase.isEmpty() ? AlarmPrefs.locBase(this) : goodBase;
        if (base == null || base.isEmpty() || client == null || net == null) return;
        net.post(() -> {
            try {
                JSONObject b = new JSONObject();
                b.put("name", "GeoShare");
                b.put("message", msg);
                b.put("agent", Build.MODEL);
                Request.Builder rb = new Request.Builder().url(base + "/api/voice/log").post(RequestBody.create(JSON, b.toString()));
                String cookie = CookieManager.getInstance().getCookie(base);
                if (cookie != null && !cookie.isEmpty()) rb.header("Cookie", cookie);
                rb.header("Origin", base);
                try (Response r = client.newCall(rb.build()).execute()) { /* ignorujemy odpowiedź */ }
            } catch (Exception ignored) {}
        });
    }

    private boolean hasLocationPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || ContextCompat.checkSelfPermission(this, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null && nm.getNotificationChannel(CH_LOC) == null) {
                NotificationChannel ch = new NotificationChannel(CH_LOC, "Udostępnianie pozycji", NotificationManager.IMPORTANCE_LOW);
                ch.setDescription("Informuje, że aplikacja udostępnia pozycję GPS rodzinie.");
                ch.setShowBadge(false);
                nm.createNotificationChannel(ch);
            }
        }
    }

    private Notification buildNotification(String text) {
        Intent open = new Intent(this, MainActivity.class);
        open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        int fl = Build.VERSION.SDK_INT >= 23 ? PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT : PendingIntent.FLAG_UPDATE_CURRENT;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, fl);
        return new NotificationCompat.Builder(this, CH_LOC)
                .setSmallIcon(android.R.drawable.ic_menu_mylocation)
                .setContentTitle("SimpleHome — udostępnianie pozycji")
                .setContentText(text)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(pi)
                .build();
    }

    private void startForegroundSafe(String text) {
        Notification n = buildNotification(text);
        if (Build.VERSION.SDK_INT >= 30) {
            startForeground(NOTIF_LOC, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION);
        } else {
            startForeground(NOTIF_LOC, n);
        }
    }

    private void updateNotification(String text) {
        try {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.notify(NOTIF_LOC, buildNotification(text));
        } catch (Exception ignored) {}
    }

    @Override
    public void onDestroy() {
        running = false;
        try { if (lm != null) lm.removeUpdates(this); } catch (Exception ignored) {}
        if (main != null) main.removeCallbacks(heartbeat);
        if (netThread != null) netThread.quitSafely();
        super.onDestroy();
    }
}
