package pl.simplehome.panel;

import android.Manifest;
import android.app.NotificationManager;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.provider.Settings;
import android.webkit.WebSettings;
import android.webkit.WebView;
import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Rejestracja lokalnych wtyczek przed startem mostka Capacitora.
        registerPlugin(AppUpdatePlugin.class);
        registerPlugin(AlarmPushPlugin.class);
        super.onCreate(savedInstanceState);
        requestNotificationsPermission();
        requestFullScreenAlarmPermission();
    }

    /** Od Androida 13 powiadomienia (w tym alarmowe) wymagają zgody — prosimy raz przy starcie. */
    private void requestNotificationsPermission() {
        if (Build.VERSION.SDK_INT >= 33
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.POST_NOTIFICATIONS}, 101);
        }
    }

    /**
     * Android 14+ nie przyznaje aplikacjom (spoza „dialer/budzik") zgody na pełnoekranowe powiadomienia
     * — bez niej alarm pokazuje się jako zwykłe powiadomienie, a nie pełny ekran. Raz kierujemy
     * użytkownika do ustawień, gdzie może ją włączyć. Głośny dźwięk gra niezależnie od tej zgody.
     */
    private void requestFullScreenAlarmPermission() {
        if (Build.VERSION.SDK_INT < 34) return;
        NotificationManager nm = getSystemService(NotificationManager.class);
        if (nm == null || nm.canUseFullScreenIntent() || AlarmPrefs.fsiAsked(this)) return;
        AlarmPrefs.setFsiAsked(this);
        try {
            startActivity(new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT,
                    Uri.parse("package:" + getPackageName())));
        } catch (Exception ignored) {}
    }

    @Override
    public void onStart() {
        super.onStart();
        // Panel to responsywna strona. Android powiększa czcionkę WebView wg systemowej skali
        // (duże fonty renderowały panel na zoomie — karty i tekst za duże). Wymuszamy 100%,
        // czyli natywny rozmiar panelu, taki jak w przeglądarce mobilnej.
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            WebSettings settings = webView.getSettings();
            settings.setTextZoom(100);
        }
    }
}
