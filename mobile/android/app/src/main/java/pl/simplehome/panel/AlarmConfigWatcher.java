package pl.simplehome.panel;

import android.content.Context;
import android.util.Log;
import android.webkit.CookieManager;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;

/**
 * Pobiera dane połączenia z ntfy z panelu (/api/app/push-config) i konfiguruje usługę alarmową.
 * Uruchamiane ZE SKORUPY (gdzie most Capacitora działa), a nie ze strony panelu — tam most bywa
 * niedostępny. Do autoryzacji czyta ciasteczko sesji panelu prosto z magazynu cookies WebView,
 * więc działa też, gdy panel wymaga logowania (czeka, aż użytkownik się zaloguje).
 */
final class AlarmConfigWatcher {
    private static final String TAG = "AlarmConfigWatcher";
    private static volatile boolean running = false;

    static void start(Context ctx, String base) {
        if (running) return;
        running = true;
        new Thread(() -> {
            try {
                // Próbuj przez ~5 minut (co 5 s) — tyle, by użytkownik zdążył się zalogować w panelu.
                for (int i = 0; i < 60; i++) {
                    if (tryConfigure(ctx, base)) break;
                    Thread.sleep(5000);
                }
            } catch (InterruptedException ignored) {
            } finally {
                running = false;
            }
        }, "alarm-config").start();
    }

    private static boolean tryConfigure(Context ctx, String base) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(base + "/api/app/push-config");
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(8000);
            conn.setReadTimeout(8000);
            String cookie = CookieManager.getInstance().getCookie(base);
            if (cookie != null && !cookie.isEmpty()) conn.setRequestProperty("Cookie", cookie);
            int code = conn.getResponseCode();
            if (code != 200) return false; // 401 = jeszcze niezalogowany, spróbujemy ponownie
            StringBuilder sb = new StringBuilder();
            try (BufferedReader r = new BufferedReader(new InputStreamReader(conn.getInputStream(), StandardCharsets.UTF_8))) {
                String line;
                while ((line = r.readLine()) != null) sb.append(line);
            }
            JSONObject o = new JSONObject(sb.toString());
            if (!o.optBoolean("enabled", false)) return true; // ntfy wyłączone — nie ma czego nasłuchiwać, kończymy
            String nurl = o.optString("url", "");
            String topic = o.optString("topic", "");
            String token = o.optString("token", "");
            if (nurl.isEmpty() || topic.isEmpty()) return false;
            AlarmPrefs.save(ctx, nurl.replaceAll("/+$", ""), topic, token);
            AlarmService.start(ctx);
            Log.i(TAG, "Skonfigurowano nasłuch alarmów z panelu.");
            return true;
        } catch (Exception e) {
            Log.w(TAG, "push-config: " + e.getMessage());
            return false;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private AlarmConfigWatcher() {}
}
