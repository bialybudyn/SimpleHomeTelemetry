package pl.simplehome.panel;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.AudioAttributes;
import android.media.AudioManager;
import android.media.MediaPlayer;
import android.media.RingtoneManager;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.VibrationEffect;
import android.os.Vibrator;
import android.util.Log;

import androidx.core.app.ServiceCompat;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * Usługa pierwszoplanowa (foreground) nasłuchująca alarmów z ntfy, nawet gdy apka jest zamknięta
 * lub telefon zablokowany. Trzyma strumień HTTP do <url>/<topic>/json (NDJSON) i na wiadomość
 * z markerem 'alarm' uruchamia GŁOŚNY, zapętlony dźwięk + wibrację ORAZ pełnoekranowy ekran alarmu.
 *
 * Dźwięk gra sama usługa (nie Activity), bo pełny ekran na Androidzie 14/15 wymaga osobnej zgody
 * USE_FULL_SCREEN_INTENT — bez niej full-screen degraduje się do zwykłego powiadomienia. Dzięki temu
 * alarm jest głośny ZAWSZE, a pełny ekran dochodzi, gdy zgoda jest przyznana.
 */
public class AlarmService extends Service {
    private static final String TAG = "AlarmService";
    static final String CH_SERVICE = "simplehome_service";
    static final String CH_ALARM = "simplehome_alarm";
    static final String CH_INFO = "simplehome_info";
    static final String ACTION_SILENCE = "pl.simplehome.panel.SILENCE";
    static final String CH_LINK = "simplehome_link";
    private static final int NOTIF_SERVICE = 1001;
    private static final int NOTIF_ALARM = 2002;
    private static final int NOTIF_LINK = 1002;
    private static final long AUTO_STOP_MS = 180_000; // alarm sam ucichnie po 3 min, jeśli nikt nie wyciszy
    private static final long LINK_LOST_MS = 6 * 60_000; // brak kontaktu z serwerem dłużej niż 6 min → ostrzeż
    private static final long LINK_CHECK_MS = 60_000;    // sprawdzaj łączność co minutę

    private volatile boolean running = false;
    private Thread worker;
    private MediaPlayer player;
    private Vibrator vibrator;
    private final Handler handler = new Handler(Looper.getMainLooper());
    private final AtomicInteger infoId = new AtomicInteger(3000); // rolujące ID zwykłych powiadomień (3000–3999)
    private final Handler connHandler = new Handler(Looper.getMainLooper()); // osobny handler watchdoga (handler alarmu się czyści)
    private volatile long lastContact = 0;      // ostatni udany kontakt ze strumieniem ntfy
    private volatile boolean linkLost = false;  // czy wysłano już ostrzeżenie o braku łączności
    private final Runnable connCheck = new Runnable() {
        @Override public void run() {
            try { checkConnectivity(); } catch (Exception e) { Log.w(TAG, "watchdog: " + e.getMessage()); }
            if (running) connHandler.postDelayed(this, LINK_CHECK_MS);
        }
    };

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
        if (intent != null && ACTION_SILENCE.equals(intent.getAction())) {
            silence();
            return START_STICKY;
        }
        startForegroundSelf();
        if (!running) {
            running = true;
            lastContact = System.currentTimeMillis();
            worker = new Thread(this::loop, "ntfy-listen");
            worker.setDaemon(true);
            worker.start();
            connHandler.removeCallbacks(connCheck);
            connHandler.postDelayed(connCheck, LINK_CHECK_MS);
        }
        return START_STICKY;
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
                URL url = new URL(base + "/" + topic + "/json");
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(70000);
                if (!token.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + token);
                conn.connect();
                int code = conn.getResponseCode();
                if (code != 200) { Log.w(TAG, "ntfy HTTP " + code); sleep(backoff * 1000L); backoff = Math.min(backoff * 2, 60); continue; }
                backoff = 2;
                onContact();
                try (BufferedReader r = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                    String line;
                    while (running && (line = r.readLine()) != null) {
                        lastContact = System.currentTimeMillis();
                        if (!line.isEmpty()) handleLine(line);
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

    /** Udany kontakt z serwerem: odśwież znacznik i — jeśli wcześniej zgłoszono brak łączności — powiadom o powrocie. */
    private void onContact() {
        lastContact = System.currentTimeMillis();
        if (linkLost) {
            linkLost = false;
            showLinkNotification("Łączność z domem przywrócona", "Aplikacja znów ma kontakt z serwerem.", true);
        }
    }

    /** Watchdog: brak kontaktu z serwerem dłużej niż próg, mimo działającej sieci w telefonie → lokalne ostrzeżenie. */
    private void checkConnectivity() {
        if (!AlarmPrefs.connWatch(this) || !AlarmPrefs.configured(this)) return;
        long age = System.currentTimeMillis() - lastContact;
        if (!linkLost && lastContact > 0 && age >= LINK_LOST_MS && hasNetwork()) {
            linkLost = true;
            showLinkNotification("Brak łączności z domem",
                    "Aplikacja nie ma kontaktu z serwerem od " + (age / 60_000) + " min — alarmy mogą nie dotrzeć. Sprawdź dom, internet lub ZeroTier.",
                    false);
        }
    }

    /** Czy telefon ma w ogóle działającą sieć (żeby nie straszyć „brak domu", gdy to telefon jest offline). */
    private boolean hasNetwork() {
        try {
            ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm == null) return false;
            Network net = cm.getActiveNetwork();
            if (net == null) return false;
            NetworkCapabilities nc = cm.getNetworkCapabilities(net);
            return nc != null && nc.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
        } catch (Exception e) {
            return false;
        }
    }

    /** Powiadomienie o stanie łączności (bez pełnego ekranu); jedno ID, więc „powrót" zastępuje „brak". */
    private void showLinkNotification(String title, String text, boolean autoCancel) {
        Intent open = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 3, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification n = new Notification.Builder(this, CH_LINK)
                .setContentTitle(title)
                .setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text))
                .setSmallIcon(getApplicationInfo().icon)
                .setContentIntent(pi)
                .setAutoCancel(autoCancel)
                .setOnlyAlertOnce(true)
                .build();
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.notify(NOTIF_LINK, n);
    }

    private void handleLine(String line) {
        try {
            JSONObject o = new JSONObject(line);
            if (!"message".equals(o.optString("event", ""))) return;
            String title = o.optString("title", "");
            String message = o.optString("message", "");
            if (hasAlarmTag(o.optJSONArray("tags"))) {
                fireAlarm(title.isEmpty() ? "Alarm" : title, message); // pełny ekran + głośno
                return;
            }
            // Zwykłe powiadomienie (np. zdjęcie z kamery) — pokaż z ewentualną miniaturą.
            JSONObject att = o.optJSONObject("attachment");
            String attachUrl = att != null ? att.optString("url", "") : "";
            showInfoNotification(title.isEmpty() ? "SimpleHome" : title, message, attachUrl);
        } catch (Exception e) {
            Log.w(TAG, "parsowanie: " + e.getMessage());
        }
    }

    /** Zwykłe powiadomienie z domu (kamery itp.): nagłówek + treść + miniatura, dotknięcie otwiera panel. */
    private void showInfoNotification(String title, String message, String attachUrl) {
        Bitmap pic = (attachUrl != null && !attachUrl.isEmpty()) ? downloadBitmap(attachUrl) : null;
        Intent open = new Intent(this, MainActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(this, 2, open,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        Notification.Builder b = new Notification.Builder(this, CH_INFO)
                .setContentTitle(title)
                .setContentText(message)
                .setSmallIcon(getApplicationInfo().icon)
                .setContentIntent(pi)
                .setAutoCancel(true);
        if (pic != null) {
            b.setLargeIcon(pic);
            b.setStyle(new Notification.BigPictureStyle().bigPicture(pic).bigLargeIcon((Bitmap) null));
        } else if (message.length() > 40) {
            b.setStyle(new Notification.BigTextStyle().bigText(message));
        }
        int id = infoId.incrementAndGet();
        if (id > 3999) { infoId.set(3000); id = 3000; }
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.notify(id, b.build());
    }

    /**
     * Pobiera miniaturę załącznika z ntfy. Host bierzemy z adresu subskrypcji (AlarmPrefs.url) — ten sam
     * serwer ntfy, ale działa i w LAN, i przez ZeroTier (attachment.url ma na sztywno adres bazowy serwera).
     */
    private Bitmap downloadBitmap(String attachUrl) {
        HttpURLConnection conn = null;
        try {
            String path;
            try { path = new URL(attachUrl).getPath(); } catch (Exception e) { path = attachUrl; }
            String base = AlarmPrefs.url(this);
            String full = base.isEmpty() ? attachUrl : base + path;
            conn = (HttpURLConnection) new URL(full).openConnection();
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(12000);
            String token = AlarmPrefs.token(this);
            if (!token.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + token);
            if (conn.getResponseCode() != 200) return null;
            try (InputStream in = conn.getInputStream()) {
                return BitmapFactory.decodeStream(in);
            }
        } catch (Exception e) {
            Log.w(TAG, "miniatura: " + e.getMessage());
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private boolean hasAlarmTag(JSONArray tags) {
        if (tags == null) return false;
        for (int i = 0; i < tags.length(); i++) {
            if ("alarm".equals(tags.optString(i, ""))) return true;
        }
        return false;
    }

    /** Alarm: głośny zapętlony dźwięk + wibracja + powiadomienie z full-screen intent i akcją „Wycisz”. */
    private void fireAlarm(String title, String message) {
        handler.post(() -> {
            startAlarmSound();
            startVibration();
            handler.removeCallbacksAndMessages(null);
            handler.postDelayed(this::silence, AUTO_STOP_MS);
        });

        Intent full = new Intent(this, AlarmActivity.class)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP)
                .putExtra("title", title)
                .putExtra("message", message);
        int piFlags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, full, piFlags);
        PendingIntent piSilence = PendingIntent.getService(this, 1,
                new Intent(this, AlarmService.class).setAction(ACTION_SILENCE), piFlags);

        Notification n = new Notification.Builder(this, CH_ALARM)
                .setContentTitle(title)
                .setContentText(message)
                .setSmallIcon(getApplicationInfo().icon)
                .setCategory(Notification.CATEGORY_ALARM)
                .setVisibility(Notification.VISIBILITY_PUBLIC)
                .setContentIntent(pi)
                .setFullScreenIntent(pi, true)
                .setOngoing(true)
                .addAction(0, "Wycisz", piSilence)
                .build();
        NotificationManager nm = getSystemService(NotificationManager.class);
        nm.notify(NOTIF_ALARM, n);

        try { startActivity(full); } catch (Exception ignored) {}
    }

    /** Wyciszenie: zatrzymaj dźwięk i wibrację, zdejmij powiadomienie alarmu. */
    private void silence() {
        handler.removeCallbacksAndMessages(null);
        stopAlarmSound();
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(NOTIF_ALARM);
    }

    private void startAlarmSound() {
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am != null) am.setStreamVolume(AudioManager.STREAM_ALARM, am.getStreamMaxVolume(AudioManager.STREAM_ALARM), 0);
            Uri uri = RingtoneManager.getActualDefaultRingtoneUri(this, RingtoneManager.TYPE_ALARM);
            if (uri == null) uri = RingtoneManager.getActualDefaultRingtoneUri(this, RingtoneManager.TYPE_RINGTONE);
            if (uri == null) uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM);
            stopAlarmSound();
            player = new MediaPlayer();
            player.setAudioAttributes(new AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_ALARM)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build());
            player.setDataSource(this, uri);
            player.setLooping(true);
            player.prepare();
            player.start();
        } catch (Exception e) {
            Log.w(TAG, "dźwięk alarmu: " + e.getMessage());
        }
    }

    private void stopAlarmSound() {
        try { if (player != null) { player.stop(); player.release(); player = null; } } catch (Exception ignored) {}
        try { if (vibrator != null) { vibrator.cancel(); vibrator = null; } } catch (Exception ignored) {}
    }

    private void startVibration() {
        vibrator = (Vibrator) getSystemService(Context.VIBRATOR_SERVICE);
        if (vibrator == null || !vibrator.hasVibrator()) return;
        long[] pattern = {0, 700, 500};
        if (Build.VERSION.SDK_INT >= 26) vibrator.vibrate(VibrationEffect.createWaveform(pattern, 0));
        else vibrator.vibrate(pattern, 0);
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
        alarm.enableVibration(false); // wibrację prowadzi usługa (zapętloną)
        alarm.setSound(null, null);   // dźwięk prowadzi usługa (zapętlony, strumień ALARM)
        nm.createNotificationChannel(alarm);

        NotificationChannel info = new NotificationChannel(CH_INFO, "Powiadomienia z domu", NotificationManager.IMPORTANCE_HIGH);
        info.setDescription("Zdjęcia z kamer i inne powiadomienia z panelu (bez pełnego ekranu).");
        info.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        nm.createNotificationChannel(info);

        NotificationChannel link = new NotificationChannel(CH_LINK, "Łączność z domem", NotificationManager.IMPORTANCE_DEFAULT);
        link.setDescription("Ostrzeżenie, gdy aplikacja traci kontakt z serwerem (oraz powrót łączności).");
        link.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
        nm.createNotificationChannel(link);
    }

    private void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    @Override
    public void onDestroy() {
        running = false;
        if (worker != null) worker.interrupt();
        connHandler.removeCallbacksAndMessages(null);
        silence();
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) { return null; }
}
