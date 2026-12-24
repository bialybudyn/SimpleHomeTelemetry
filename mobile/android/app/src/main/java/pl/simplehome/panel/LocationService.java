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
import android.util.Log;
import android.webkit.CookieManager;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONObject;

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
    private static final long MIN_INTERVAL_MS = 90_000;  // najczęściej co ~1,5 min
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
                    .connectTimeout(12, TimeUnit.SECONDS)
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
            if (lm.isProviderEnabled(LocationManager.GPS_PROVIDER)) {
                lm.requestLocationUpdates(LocationManager.GPS_PROVIDER, MIN_INTERVAL_MS, MIN_DISTANCE_M, this, Looper.getMainLooper());
            }
            if (lm.isProviderEnabled(LocationManager.NETWORK_PROVIDER)) {
                lm.requestLocationUpdates(LocationManager.NETWORK_PROVIDER, MIN_INTERVAL_MS, MIN_DISTANCE_M, this, Looper.getMainLooper());
            }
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

    /** Wyślij pozycję do panelu (wątek sieciowy — nie blokuj głównego). */
    private void send(Location loc) {
        final String base = AlarmPrefs.locBase(this);
        if (base == null || base.isEmpty() || client == null || net == null) return;
        final double lat = loc.getLatitude();
        final double lon = loc.getLongitude();
        final float acc = loc.hasAccuracy() ? loc.getAccuracy() : -1f;
        net.post(() -> {
            try {
                JSONObject body = new JSONObject();
                body.put("sharing", true);
                body.put("lat", lat);
                body.put("lon", lon);
                if (acc >= 0) body.put("accuracyM", Math.round(acc));
                Request.Builder rb = new Request.Builder()
                        .url(base + "/api/presence/report")
                        .post(RequestBody.create(JSON, body.toString()));
                String cookie = CookieManager.getInstance().getCookie(base);
                if (cookie != null && !cookie.isEmpty()) rb.header("Cookie", cookie);
                rb.header("Origin", base); // panel traktuje raport jak żądanie z tego samego źródła
                try (Response r = client.newCall(rb.build()).execute()) {
                    if (r.isSuccessful()) {
                        updateNotification("Udostępniam pozycję rodzinie.");
                    } else if (r.code() == 401) {
                        updateNotification("Zaloguj się w panelu, aby udostępniać pozycję.");
                    }
                    if (firstSend) { firstSend = false; diag("pierwszy POST pozycji: " + r.code()); }
                }
            } catch (Exception e) {
                Log.w(TAG, "send: " + e.getMessage());
                if (firstSend) { firstSend = false; diag("pierwszy POST pozycji — błąd: " + e.getMessage()); }
            }
        });
    }

    /** Diagnostyka do dziennika serwera (/api/voice/log, trasa publiczna) — żeby dało się sprawdzić, co robi telefon. */
    private void diag(String msg) {
        final String base = AlarmPrefs.locBase(this);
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
