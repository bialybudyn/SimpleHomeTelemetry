package pl.simplehome.panel;

import android.Manifest;
import android.app.Activity;
import android.content.Context;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.media.AudioDeviceInfo;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.MediaPlayer;
import android.media.MediaRecorder;
import android.media.ToneGenerator;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.util.Base64;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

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
 * Tryb „naciśnij i mów": pełnoekranowy, lekki ekran głosu uruchamiany przyciskiem (np. dwukrotne
 * naciśnięcie przycisku bocznego na Samsungu, mapowane w systemie na tę ikonę „SimpleHome — Mów").
 * Łączy się z panelem (/ws/voice) w trybie {@code mode:"command"} — mówisz polecenie OD RAZU, bez
 * „hej dom". Mikrofon chodzi tylko przez chwilę, na żądanie, więc nie koliduje z muzyką przez Bluetooth
 * jak ciągły nasłuch. To SERWER (Vosk) rozpoznaje i wykonuje polecenie oraz odsyła odpowiedź głosem (TTS).
 * Autoryzacja: ciasteczko sesji panelu z CookieManagera WebView (jak w {@link HotwordService}).
 */
public class VoiceActivity extends Activity {
    private static final String TAG = "VoiceActivity";
    private static final int SAMPLE_RATE = 16000;
    private static final int REQ_MIC = 201;
    private static final long TIMEOUT_MS = 15000;

    private final Handler main = new Handler();
    private OkHttpClient client;
    private WebSocket ws;
    private AudioRecord recorder;
    private Thread recThread;
    private MediaPlayer player;
    private volatile boolean recording = false;
    private volatile boolean finishing = false;

    private TextView statusText;
    private TextView heardText;
    private TextView replyText;

    private final Runnable timeout = () -> {
        setStatus("Nie dosłyszałem polecenia. Spróbuj ponownie.");
        doneSoon(2200);
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        showOverLockScreen();
        buildUi();

        // Przełącznik trybu musi być włączony (ikona i tak znika, gdy wyłączony, ale to zabezpieczenie).
        if (!AlarmPrefs.pushToTalk(this)) {
            Toast.makeText(this, "Tryb „naciśnij i mów” jest wyłączony — włącz go w aplikacji.", Toast.LENGTH_LONG).show();
            finish();
            return;
        }
        String base = AlarmPrefs.hotwordBase(this);
        if (base == null || base.isEmpty()) {
            setStatus("Najpierw połącz się z panelem w aplikacji.");
            doneSoon(2600);
            return;
        }
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            return;
        }
        connect(base);
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode != REQ_MIC) return;
        if (grantResults.length > 0 && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
            connect(AlarmPrefs.hotwordBase(this));
        } else {
            setStatus("Brak zgody na mikrofon.");
            doneSoon(2200);
        }
    }

    /** Pokaż nad ekranem blokady i wybudź ekran (uruchamiane przyciskiem, także gdy telefon śpi). */
    private void showOverLockScreen() {
        if (Build.VERSION.SDK_INT >= 27) {
            setShowWhenLocked(true);
            setTurnScreenOn(true);
        } else {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
        }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    }

    private void buildUi() {
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER);
        root.setBackgroundColor(Color.parseColor("#0b1220"));
        int pad = dp(28);
        root.setPadding(pad, pad, pad, pad);
        root.setOnClickListener(v -> finish()); // dotknięcie = zamknij

        TextView title = new TextView(this);
        title.setText("🎙️  Mów do domu");
        title.setTextColor(Color.parseColor("#e2e8f0"));
        title.setTextSize(TypedValue.COMPLEX_UNIT_SP, 22);
        title.setGravity(Gravity.CENTER);
        root.addView(title);

        statusText = new TextView(this);
        statusText.setText("Łączę z panelem…");
        statusText.setTextColor(Color.parseColor("#93c5fd"));
        statusText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 16);
        statusText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp.topMargin = dp(18);
        root.addView(statusText, lp);

        heardText = new TextView(this);
        heardText.setTextColor(Color.parseColor("#cbd5e1"));
        heardText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        heardText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams lp2 = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp2.topMargin = dp(16);
        root.addView(heardText, lp2);

        replyText = new TextView(this);
        replyText.setTextColor(Color.parseColor("#6ee7b7"));
        replyText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 17);
        replyText.setGravity(Gravity.CENTER);
        LinearLayout.LayoutParams lp3 = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        lp3.topMargin = dp(10);
        root.addView(replyText, lp3);

        setContentView(root);
    }

    private void connect(String base) {
        if (base == null || base.isEmpty()) { setStatus("Brak adresu panelu."); doneSoon(2200); return; }
        base = base.replaceAll("/+$", "");
        final String origin = base;
        String wsUrl = base + "/ws/voice";
        client = new OkHttpClient.Builder()
                .pingInterval(20, TimeUnit.SECONDS)
                .connectTimeout(12, TimeUnit.SECONDS)
                .readTimeout(0, TimeUnit.MILLISECONDS)
                .build();
        Request.Builder rb = new Request.Builder().url(wsUrl);
        String cookie = CookieManager.getInstance().getCookie(origin);
        if (cookie != null && !cookie.isEmpty()) rb.header("Cookie", cookie);
        rb.header("Origin", origin);
        main.postDelayed(timeout, TIMEOUT_MS);
        ws = client.newWebSocket(rb.build(), new WebSocketListener() {
            @Override public void onOpen(WebSocket w, Response r) {
                try {
                    w.send(new JSONObject().put("type", "start").put("name", deviceName()).put("speak", true).put("mode", "command").toString());
                } catch (Exception ignored) {}
                setStatus("Ładuję rozpoznawanie…");
            }
            @Override public void onMessage(WebSocket w, String text) { handleServer(text); }
            @Override public void onClosing(WebSocket w, int code, String reason) { w.close(1000, null); }
            @Override public void onClosed(WebSocket w, int code, String reason) { if (!finishing) { setStatus("Rozłączono."); doneSoon(1500); } }
            @Override public void onFailure(WebSocket w, Throwable t, Response r) {
                Log.w(TAG, "ws: " + (t == null ? "" : t.getMessage()));
                if (!finishing) { setStatus("Nie mogę połączyć z panelem. Zaloguj się w aplikacji."); doneSoon(2600); }
            }
        });
    }

    private void handleServer(String text) {
        try {
            JSONObject o = new JSONObject(text);
            switch (o.optString("type", "")) {
                case "ready":
                    beep();
                    setStatus("Słucham — mów polecenie…");
                    startRecording();
                    break;
                case "result": {
                    recording = false;
                    main.removeCallbacks(timeout);
                    String heard = o.optString("heard", "");
                    String reply = o.optString("reply", "");
                    runOnUiThread(() -> {
                        statusText.setText(o.optBoolean("ok", false) ? "Gotowe" : "Nie udało się");
                        if (!heard.isEmpty()) heardText.setText("„" + heard + "”");
                        if (!reply.isEmpty()) replyText.setText(reply);
                    });
                    String audio = o.optString("audio", "");
                    if (!audio.isEmpty()) playAudio(audio); else { beep(); doneSoon(2400); }
                    break;
                }
                case "error":
                    setStatus(o.optString("message", "Błąd rozpoznawania."));
                    doneSoon(2600);
                    break;
                default:
                    break;
            }
        } catch (Exception ignored) {}
    }

    /** Nagrywa z wbudowanego mikrofonu telefonu i streamuje PCM s16le 16 kHz mono do panelu. */
    private void startRecording() {
        if (recording) return;
        recording = true;
        recThread = new Thread(() -> {
            AudioRecord rec = null;
            try {
                int min = AudioRecord.getMinBufferSize(SAMPLE_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
                if (min <= 0) min = SAMPLE_RATE;
                rec = new AudioRecord(MediaRecorder.AudioSource.VOICE_RECOGNITION, SAMPLE_RATE,
                        AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, Math.max(min, SAMPLE_RATE));
                if (rec.getState() != AudioRecord.STATE_INITIALIZED) { rec.release(); setStatus("Mikrofon niedostępny."); doneSoon(2200); return; }
                pinToBuiltInMic(rec);
                this.recorder = rec;
                rec.startRecording();
                byte[] buf = new byte[3200]; // 100 ms
                WebSocket sock = ws;
                while (recording && sock != null) {
                    int n = rec.read(buf, 0, buf.length);
                    if (n > 0) { if (!sock.send(ByteString.of(buf, 0, n))) break; }
                    else if (n < 0) break;
                }
            } catch (Exception e) {
                Log.w(TAG, "mic: " + e.getMessage());
            } finally {
                if (rec != null) { try { rec.stop(); } catch (Exception ignored) {} try { rec.release(); } catch (Exception ignored) {} }
                if (this.recorder == rec) this.recorder = null;
            }
        }, "voice-rec");
        recThread.start();
    }

    /** Wymusza nagrywanie z wbudowanego mikrofonu telefonu (nie z akcesorium BT). */
    private void pinToBuiltInMic(AudioRecord rec) {
        try {
            AudioManager am = (AudioManager) getSystemService(Context.AUDIO_SERVICE);
            if (am == null) return;
            for (AudioDeviceInfo d : am.getDevices(AudioManager.GET_DEVICES_INPUTS)) {
                if (d.getType() == AudioDeviceInfo.TYPE_BUILTIN_MIC) { rec.setPreferredDevice(d); break; }
            }
        } catch (Exception e) {
            Log.w(TAG, "pin mic: " + e.getMessage());
        }
    }

    private void beep() {
        try {
            final ToneGenerator tg = new ToneGenerator(AudioManager.STREAM_MUSIC, 90);
            tg.startTone(ToneGenerator.TONE_PROP_BEEP, 150);
            main.postDelayed(tg::release, 400);
        } catch (Exception ignored) {}
    }

    /** Odtwarza odpowiedź głosową (TTS mp3 w base64), po czym zamyka ekran. */
    private void playAudio(String b64) {
        try {
            byte[] data = Base64.decode(b64, Base64.DEFAULT);
            File f = new File(getCacheDir(), "voice-reply.mp3");
            try (FileOutputStream out = new FileOutputStream(f)) { out.write(data); }
            if (player != null) { try { player.release(); } catch (Exception ignored) {} }
            MediaPlayer mp = new MediaPlayer();
            player = mp;
            mp.setOnCompletionListener(p -> { try { p.release(); } catch (Exception ignored) {} if (player == p) player = null; doneSoon(900); });
            mp.setOnErrorListener((p, what, extra) -> { try { p.release(); } catch (Exception ignored) {} if (player == p) player = null; doneSoon(900); return true; });
            mp.setDataSource(f.getAbsolutePath());
            mp.prepare();
            mp.start();
        } catch (Exception e) {
            Log.w(TAG, "audio: " + e.getMessage());
            doneSoon(1500);
        }
    }

    private void setStatus(String text) {
        runOnUiThread(() -> { if (statusText != null) statusText.setText(text); });
    }

    /** Zamknij ekran po chwili (żeby użytkownik zdążył zobaczyć/usłyszeć odpowiedź). */
    private void doneSoon(long delayMs) {
        finishing = true;
        main.postDelayed(() -> { if (!isFinishing()) finish(); }, delayMs);
    }

    private static String deviceName() {
        String m = Build.MODEL;
        return (m == null || m.isEmpty()) ? "Telefon" : m;
    }

    private int dp(int v) {
        return Math.round(v * getResources().getDisplayMetrics().density);
    }

    @Override
    protected void onDestroy() {
        finishing = true;
        recording = false;
        main.removeCallbacksAndMessages(null);
        if (recThread != null) recThread.interrupt();
        try { if (ws != null) ws.close(1000, null); } catch (Exception ignored) {}
        try { if (recorder != null) recorder.release(); } catch (Exception ignored) {}
        try { if (player != null) player.release(); } catch (Exception ignored) {}
        recorder = null;
        player = null;
        super.onDestroy();
    }
}
