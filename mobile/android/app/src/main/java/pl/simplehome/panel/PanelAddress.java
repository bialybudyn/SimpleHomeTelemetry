package pl.simplehome.panel;

import android.content.Context;
import android.webkit.CookieManager;

import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;

/** Wybór adresu panelu, który teraz odpowiada (domowy albo ZeroTier) — pyta wszystkie naraz. */
final class PanelAddress {
    private static final int TIMEOUT_MS = 3000;

    /** Pierwszy odpowiadający adres; gdy żaden — `fallback`. Blokuje do 3 s, więc nie wołać z wątku UI. */
    static String pick(Context ctx, String fallback) {
        String[] bases = AlarmPrefs.locBases(ctx);
        if (bases.length < 2) return fallback;
        OkHttpClient client = new OkHttpClient.Builder().callTimeout(TIMEOUT_MS, TimeUnit.MILLISECONDS).build();
        AtomicReference<String> hit = new AtomicReference<>();
        CountDownLatch done = new CountDownLatch(1);
        CountDownLatch all = new CountDownLatch(bases.length);
        for (String base : bases) {
            new Thread(() -> {
                try (Response r = client.newCall(new Request.Builder().url(base + "/api/health").build()).execute()) {
                    if (r.isSuccessful() && hit.compareAndSet(null, base)) done.countDown();
                } catch (Exception ignored) {
                    // ten adres teraz nie odpowiada
                } finally {
                    all.countDown();
                    if (all.getCount() == 0) done.countDown();
                }
            }, "panel-probe").start();
        }
        try {
            done.await(TIMEOUT_MS + 500, TimeUnit.MILLISECONDS);
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
        }
        return hit.get() != null ? hit.get() : fallback;
    }

    /** Sesja panelu: zapisana pod adresem, przez który się logowano — to ten sam panel, więc pasuje do obu. */
    static String cookie(Context ctx, String base) {
        String c = CookieManager.getInstance().getCookie(base);
        if (c != null && !c.isEmpty()) return c;
        for (String b : AlarmPrefs.locBases(ctx)) {
            c = CookieManager.getInstance().getCookie(b);
            if (c != null && !c.isEmpty()) return c;
        }
        return "";
    }

    private PanelAddress() {}
}
