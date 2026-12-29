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
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.util.Base64;
import android.util.Log;
import android.webkit.CookieManager;

import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;

import org.json.JSONObject;

import java.io.File;
import java.io.FileOutputStream;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;
import okio.ByteString;

/**
 * Nasłuch słowa-klucza „hej dom” w tle. Mikrofon (AudioRecord 16 kHz mono PCM16) jest streamowany
 * WebSocketem do panelu (/ws/voice) — to SERWER (Vosk) wykrywa „hej dom”, rozpoznaje i wykonuje
 * polecenie oraz odsyła odpowiedź głosową (TTS mp3). Na telefonie nie ma Vosk. Autoryzacja:
 * ciasteczko sesji panelu czytane z CookieManagera WebView (jak w AlarmConfigWatcher).
 */
public class HotwordService extends Service {
    private static final String TAG = "HotwordService";
    private static final String CH_HOTWORD = "simplehome_hotword";
    private static final int NOTIF_HOTWORD = 1003;
    private static final int SAMPLE_RATE = 16000;

    private volatile boolean running = false;
    private volatile boolean wsOpen = false;
    private Thread worker;
    private AudioRecord recorder;
    private WebSocket ws;
    private OkHttpClient client;
    private MediaPlayer player;
    private int backoff = 2;

    /** Startuje usługę tylko gdy nasłuch jest włączony w ustawieniach. */
    static void start(Context ctx) {
        if (!AlarmPrefs.hotword(ctx)) return;
        try {
            ContextCompat.startForegroundService(ctx, new Intent(ctx, HotwordService.class));
        } catch (Exception e) {
            Log.w(TAG, "start: " + e.getMessage());
        }
    }

    static void stop(Context ctx) {
        try { ctx.stopService(new Intent(ctx, HotwordService.class)); } catch (Exception ignored) {}
    }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannel();
        boolean mic = hasMicPermission();
        try {
            startForegroundSafe(mic ? "Nasłuch „hej dom”…" : "Brak zgody na mikrofon");
        } catch (Exception e) {
            // Na Androidzie 14+ start usługi typu „microphone" bez zgody RECORD_AUDIO rzuca wyjątkiem.
            Log.w(TAG, "startForeground: " + e.getMessage());
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!mic) {
            updateNotification("Włącz zgodę na mikrofon w ustawieniach aplikacji, aby działał nasłuch „hej dom”.");
            stopSelf();
            return START_NOT_STICKY;
        }
        if (!running) {
            running = true;
            worker = new Thread(this::loop, "hotword-ws");
            worker.start();
        }
        return START_STICKY;
    }

    /** Pętla połączeń: łączy, streamuje mikrofon, a po zerwaniu próbuje ponownie z narastającym odstępem. */
    private void loop() {
        String base = AlarmPrefs.hotwordBase(this);
        if (base == null || base.isEmpty()) { updateNotification("Brak adresu panelu — otwórz aplikację."); return; }
        final String saved = base.replaceAll("/+$", "");
        client = new OkHttpClient.Builder()
                .pingInterval(20, TimeUnit.SECONDS)
                .connectTimeout(12, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS) // strumień bez limitu bezczynności
                .build();
        while (running) {
            try {
                // Adres wybieramy przy każdym łączeniu: w domu lokalny, poza domem ZeroTier
                String now = PanelAddress.pick(this, saved);
                if (!running) break;
                connectAndStream(now, now + "/ws/voice");
            } catch (Exception e) {
                Log.w(TAG, "pętla: " + e.getMessage());
            }
            if (!running) break;
            try { Thread.sleep(Math.min(backoff, 60) * 1000L); } catch (InterruptedException e) { break; }
            backoff = Math.min(backoff * 2, 60);
        }
    }

    private void connectAndStream(String base, String wsUrl) throws InterruptedException {
        wsOpen = false;
        final boolean[] done = { false };
        Request.Builder rb = new Request.Builder().url(wsUrl);
        String cookie = PanelAddress.cookie(this, base);
        if (!cookie.isEmpty()) rb.header("Cookie", cookie);
        rb.header("Origin", base); // panel traktuje nasłuch jak połączenie z tego samego źródła
        WebSocket sock = client.newWebSocket(rb.build(), new WebSocketListener() {
            @Override public void onOpen(WebSocket w, Response r) {
                wsOpen = true;
                backoff = 2;
                try {
                    w.send(new JSONObject().put("type", "start").put("name", deviceName()).put("speak", true).toString());
                } catch (Exception ignored) {}
                updateNotification("Słucham — powiedz „hej dom”.");
            }
            @Override public void onMessage(WebSocket w, String text) { handleMessage(text); }
            @Override public void onClosing(WebSocket w, int code, String reason) { wsOpen = false; done[0] = true; w.close(1000, null); }
            @Override public void onClosed(WebSocket w, int code, String reason) { wsOpen = false; done[0] = true; }
            @Override public void onFailure(WebSocket w, Throwable t, Response r) {
                wsOpen = false; done[0] = true;
                Log.w(TAG, "ws: " + (t == null ? "" : t.getMessage()));
            }
        });
        this.ws = sock;
        long deadline = System.currentTimeMillis() + 13000;
        while (!wsOpen && !done[0] && running && System.currentTimeMillis() < deadline) Thread.sleep(100);
        if (!wsOpen) { sock.cancel(); return; }
        streamMic(sock);
        try { sock.close(1000, null); } catch (Exception ignored) {}
    }

    /**
     * Streamuje mikrofon (PCM s16le 16 kHz mono) do panelu, ale USTĘPUJE AKCESORIOM BLUETOOTH: gdy
     * podłączone jest wyjście audio BT, nie nagrywa w ogóle (patrz {@link #btAudioConnected()}), żeby
     * muzyka grała czysto na BT bez wypychania dźwięku na głośnik telefonu. Nasłuch wraca po
     * rozłączeniu Bluetootha. Warunek jest stabilny (stan połączenia BT), więc nie ma migotania A2DP.
     */
    private void streamMic(WebSocket sock) {
        byte[] buf = new byte[3200]; // 100 ms
        boolean paused = false;
        try {
            while (running && wsOpen) {
                // Gdy podłączone jest akcesorium audio Bluetooth, NIE nagrywamy. Na tym telefonie
                // aktywne nagrywanie wypycha dźwięk z BT (A2DP) na głośnik telefonu, a przełączanie
                // nagrywania w zależności od muzyki potrafiło zawiesić wyjście BT. Bez nagrywania muzyka
                // gra normalnie na BT; nasłuch „hej dom” wraca automatycznie po rozłączeniu Bluetootha.
                boolean yield = btAudioConnected();
                if (yield) {
                    releaseRecorder();
                    if (!paused) {
                        paused = true;
                        updateNotification("Wstrzymano — podłączone audio Bluetooth. Nasłuch wróci po rozłączeniu.");
                    }
                    try { Thread.sleep(1500); } catch (InterruptedException e) { break; }
                    continue;
                }
                if (recorder == null) {
                    if (!openRecorder()) return; // nie udało się otworzyć mikrofonu
                    if (paused) {
                        paused = false;
                        updateNotification("Słucham — powiedz „hej dom”.");
                    }
                }
                AudioRecord rec = recorder;
                if (rec == null) break;
                int n = rec.read(buf, 0, buf.length);
                if (n > 0) {
                    if (!sock.send(ByteString.of(buf, 0, n))) break; // bufor wyjściowy pełny / zamknięte
                } else if (n < 0) {
                    break;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "mic: " + e.getMessage());
        } finally {
            releaseRecorder();
        }
    }

    /** Czy podłączone jest akcesorium audio Bluetooth (A2DP/SCO/LE) jako wyjście dźwięku. */
    private boolean btAudioConnected() {
        if (Build.VERSION.SDK_INT < 23) return false;
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return false;
            for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                int t = d.getType();
                if (t == AudioDeviceInfo.TYPE_BLUETOOTH_A2DP || t == AudioDeviceInfo.TYPE_BLUETOOTH_SCO) return true;
                if (Build.VERSION.SDK_INT >= 31 && (t == AudioDeviceInfo.TYPE_BLE_HEADSET || t == AudioDeviceInfo.TYPE_BLE_SPEAKER)) return true;
            }
        } catch (Exception e) {
            Log.w(TAG, "bt check: " + e.getMessage());
        }
        return false;
    }

    /** Otwiera i uruchamia AudioRecord (przypięty do wbudowanego mikrofonu). false = błąd. */
    private boolean openRecorder() {
        int min = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
        if (min <= 0) min = SAMPLE_RATE;
        int bufSize = Math.max(min, SAMPLE_RATE); // ~0,5 s zapasu
        AudioRecord rec;
        try {
            rec = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, SAMPLE_RATE,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufSize);
        } catch (Exception e) {
            updateNotification("Nie mogę otworzyć mikrofonu: " + e.getMessage());
            return false;
        }
        if (rec.getState() != AudioRecord.STATE_INITIALIZED) {
            rec.release();
            updateNotification("Mikrofon jest niedostępny (zajęty przez inną aplikację?).");
            return false;
        }
        // Przypnij wejście do WBUDOWANEGO mikrofonu telefonu — bez tego Android przy podłączonym
        // akcesorium Bluetooth z mikrofonem przełącza je na profil telefoniczny (SCO, mono).
        pinToBuiltInMic(rec);
        try {
            rec.startRecording();
        } catch (Exception e) {
            rec.release();
            updateNotification("Nie mogę uruchomić nagrywania: " + e.getMessage());
            return false;
        }
        this.recorder = rec;
        return true;
    }

    /** Zatrzymuje i zwalnia mikrofon (jeśli otwarty). */
    private void releaseRecorder() {
        AudioRecord rec = this.recorder;
        this.recorder = null;
        if (rec == null) return;
        try { rec.stop(); } catch (Exception ignored) {}
        try { rec.release(); } catch (Exception ignored) {}
    }

    private void handleMessage(String text) {
        try {
            JSONObject o = new JSONObject(text);
            switch (o.optString("type", "")) {
                case "ready":
                    updateNotification("Słucham — powiedz „hej dom”.");
                    break;
                case "wake":
                    beep();
                    updateNotification("Słucham polecenie…");
                    break;
                case "result": {
                    String audio = o.optString("audio", "");
                    if (!audio.isEmpty()) playAudio(audio); else beep();
                    String reply = o.optString("reply", "");
                    final String rest = "Słucham — powiedz „hej dom”.";
                    updateNotification(reply.isEmpty() ? rest : reply);
                    // po chwili wróć do stanu nasłuchu
                    new Handler(getMainLooper()).postDelayed(() -> { if (running && wsOpen) updateNotification(rest); }, 6000);
                    break;
                }
                case "error":
                    Log.w(TAG, "serwer: " + o.optString("message", ""));
                    break;
                default:
                    break;
            }
        } catch (Exception ignored) {}
    }

    private void beep() {
        try {
            final ToneGenerator tg = new ToneGenerator(AudioManager.STREAM_MUSIC, 90);
            tg.startTone(ToneGenerator.TONE_PROP_BEEP, 150);
            new Handler(getMainLooper()).postDelayed(tg::release, 400);
        } catch (Exception ignored) {}
    }

    /** Odtwarza odpowiedź głosową (TTS mp3 w base64) zwróconą przez serwer. */
    private void playAudio(String b64) {
        try {
            byte[] data = Base64.decode(b64, Base64.DEFAULT);
            File f = new File(getCacheDir(), "hotword-reply.mp3");
            try (FileOutputStream out = new FileOutputStream(f)) { out.write(data); }
            if (player != null) { try { player.release(); } catch (Exception ignored) {} }
            MediaPlayer mp = new MediaPlayer();
            player = mp;
            mp.setOnCompletionListener(p -> { try { p.release(); } catch (Exception ignored) {} if (player == p) player = null; });
            mp.setOnErrorListener((p, what, extra) -> { try { p.release(); } catch (Exception ignored) {} if (player == p) player = null; return true; });
            mp.setDataSource(f.getAbsolutePath());
            mp.prepare();
            mp.start();
        } catch (Exception e) {
            Log.w(TAG, "audio: " + e.getMessage());
        }
    }

    /** Wymusza nagrywanie z wbudowanego mikrofonu telefonu (nie z akcesorium BT) — chroni muzykę A2DP. */
    private void pinToBuiltInMic(AudioRecord rec) {
        if (Build.VERSION.SDK_INT < 23) return;
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_MIC) {
                    rec.setPreferredDevice(d);
                    break;
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "pin mic: " + e.getMessage());
        }
    }

    private boolean hasMicPermission() {
        return ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    private static String deviceName() {
        String m = Build.MODEL;
        return (m == null || m.isEmpty()) ? "Telefon" : m;
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null && nm.getNotificationChannel(CH_HOTWORD) == null) {
                NotificationChannel ch = new NotificationChannel(CH_HOTWORD, "Nasłuch „hej dom”", NotificationManager.IMPORTANCE_LOW);
                ch.setDescription("Informuje, że aplikacja nasłuchuje słowa „hej dom” w tle.");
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
        return new NotificationCompat.Builder(this, CH_HOTWORD)
                .setSmallIcon(android.R.drawable.ic_btn_speak_now)
                .setContentTitle("SimpleHome — nasłuch „hej dom”")
                .setContentText(text)
                .setStyle(new NotificationCompat.BigTextStyle().bigText(text))
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setContentIntent(pi)
                .build();
    }

    private void startForegroundSafe(String text) {
        Notification n = buildNotification(text);
        if (Build.VERSION.SDK_INT >= 30) {
            startForeground(NOTIF_HOTWORD, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
        } else {
            startForeground(NOTIF_HOTWORD, n);
        }
    }

    private void updateNotification(String text) {
        try {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.notify(NOTIF_HOTWORD, buildNotification(text));
        } catch (Exception ignored) {}
    }

    @Override
    public void onDestroy() {
        running = false;
        wsOpen = false;
        if (worker != null) worker.interrupt();
        try { if (ws != null) ws.close(1000, null); } catch (Exception ignored) {}
        try { if (recorder != null) recorder.release(); } catch (Exception ignored) {}
        try { if (player != null) player.release(); } catch (Exception ignored) {}
        recorder = null;
        player = null;
        super.onDestroy();
    }
}
