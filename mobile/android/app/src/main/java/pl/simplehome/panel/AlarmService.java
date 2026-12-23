package pl.simplehome.panel;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import androidx.core.app.ServiceCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Usługa pierwszoplanowa (foreground) nasłuchująca alarmów z ntfy, nawet gdy apka jest zamknięta
 * lub telefon zablokowany. Trzyma strumień HTTP do <url>/<topic>/json (NDJSON) i na wiadomość
 * o priorytecie 5 odpala pełnoekranowy, głośny ekran alarmu (AlarmActivity) przez full-screen intent.
 */
public class AlarmService extends Service {
    private static final String TAG = "AlarmService";
    static final String CH_SERVICE = "simplehome_service";   // ciche, stałe powiadomienie „czuwam”
    static final String CH_ALARM = "simplehome_alarm";       // głośny kanał alarmu (full-screen)
    private static final int NOTIF_SERVICE = 1001;
    private static final int NOTIF_ALARM = 2002;

    private volatile boolean running = false;
    private Thread worker;

    static void start(Context ctx) {
        Intent i = new Intent(ctx, AlarmService.class);
        if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i);
        else ctx.startService(i);
    }

    static void stop(Context ctx) {
        ctx.stopService(new Intent(ctx, AlarmService.class));
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannels();
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        startForegroundSelf();
        if (!running) {
            running = true;
            worker = new Thread(this::loop, "ntfy-listen");
            worker.setDaemon(true);
            worker.start();
        }
        return START_STICKY; // Android wznowi usługę po zabiciu
    }

    private void startForegroundSelf() {
        Notification n = new Notification.Builder(this, CH_SERVICE)
                .setContentTitle("SimpleHome czuwa")
                .setContentText("Nasłuch alarmów z domu")
                .setSmallIcon(getApplicationInfo().icon)
                .setOngoing(true)
                .build();
        int type = Build.VERSION.SDK_INT >= 34 ? ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE : 0;
        ServiceCompat.startForeground(this, NOTIF_SERVICE, n, type);
    }

    /** Pętla połączenia z ntfy z ponawianiem przy zerwaniu. */
    private void loop() {
        int backoff = 2;
        while (running) {
            HttpURLConnection conn = null;
            try {
                String base = AlarmPrefs.url(this);
                String topic = AlarmPrefs.topic(this);
                String token = AlarmPrefs.token(this);
                if (base.isEmpty() || topic.isEmpty()) { sleep(5000); continue; }
                // bez since= — tylko nowe wiadomości, żeby nie odtwarzać starych alarmów po reconnectcie
                URL url = new URL(base + "/" + topic + "/json");
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(70000); // ntfy wysyła keepalive ~co 45s; brak = zerwane
                if (!token.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.connect();
                int code = conn.getResponseCode();
                if (code != 200) { Log.w(TAG, "ntfy HTTP " + code); sleep(backoff * 1000L); backoff = Math.min(backoff * 2, 60); continue; }
                backoff = 2; // połączono — reset
                try (BufferedReader r = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while (running && (line = r.readLine()) != null) {
                        if (line.isEmpty()) continue;
                        handleLine(line);
                    }
                }
            } catch (Exception e) {
                Log.w(TAG, "połączenie ntfy: " + e.getMessage());
                sleep(backoff * 1000L);
                backoff = Math.min(backoff * 2, 60);
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
    }

    private void handleLine(String line) {
        try {
            JSONObject o = new JSONObject(line);
            String event = o.optString("event", "");
            if (!"message".equals(event)) return; // open/keepalive/poll_request pomijamy
            // Pełny ekran tylko dla prawdziwego alarmu (marker 'alarm' z panelu), nie każdego krytycznego.
            if (!hasAlarmTag(o.optJSONArray("tags"))) return;
            String title = o.optString("title", "Alarm");
            String message = o.optString("message", "");
            fireAlarm(title, message);
        } catch (Exception e) {
            Log.w(TAG, "parsowanie: " + e.getMessage());
        }
    }

    private boolean hasAlarmTag(JSONArray tags) {
        if (tags == null) return false;
        for (int i = 0; i < tags.length(); i++) {
            if ("alarm".equals(tags.optString(i, ""))) return true;
        }
        return false;
    }

    /** Pokaż pełnoekranowy alarm: notyfikacja z full-screen intent + próba bezpośredniego startu Activity. */
    private void fireAlarm(String title, String message) {
        Intent full = new Intent(this, AlarmActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP)
                .putExtra("title", title)
                .putExtra("message", message);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, full, piFlags);

        Notification n = new Notification.Builder(this, CH_ALARM)
                .setContentTitle(title)
                .setContentText(message)
                .setSmallIcon(getApplicationInfo().icon)
                .setCategory(Notification.CATEGORY_ALARM)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setContentIntent(pi)
                .setFullScreenIntent(pi, true)
                .setAutoCancel(true)
                .setOngoing(true)
                .build();
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.notify(NOTIF_ALARM, n);

        // Dodatkowo spróbuj od razu otworzyć ekran (gdy telefon odblokowany/ekran włączony)
        try { startActivity(full); } catch (Exception ignored) {}
    }

    private void createChannels() {
        if (Build.VERSION.SDK_INT < 26) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        NotificationChannel svc = new NotificationChannel(CH_SERVICE, "Nasłuch alarmów", NotificationManager.IMPORTANCE_LOW);
        svc.setDescription("Stałe powiadomienie, że apka nasłuchuje alarmów z domu.");
        svc.setShowBadge(false);
        nm.createNotificationChannel(svc);

        NotificationChannel alarm = new NotificationChannel(CH_ALARM, "Alarm", NotificationManager.IMPORTANCE_HIGH);
        alarm.setDescription("Pełnoekranowy, głośny alarm z domu.");
        alarm.setBypassDnd(true);
        alarm.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
        alarm.enableVibration(true);
        // Dźwięk gra AlarmActivity (zapętlony, strumień ALARM), więc kanał bez własnego dźwięku
        alarm.setSound(null, null);
        nm.createNotificationChannel(alarm);
    }

    private void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    @Override
    public void onDestroy() {
        running = false;
        if (worker != null) worker.interrupt();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
