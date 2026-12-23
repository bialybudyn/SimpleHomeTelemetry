package pl.simplehome.panel;

import android.Manifest;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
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
        registerPlugin(HotwordPlugin.class);
        super.onCreate(savedInstanceState);
        requestNotificationsPermission();
    }

    /** Od Androida 13 powiadomienia (w tym alarmowe) wymagają zgody — prosimy raz przy starcie. */
    private void requestNotificationsPermission() {
        if (Build.VERSION.SDK_INT >= 33
                && ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            ActivityCompat.requestPermissions(this, new String[]{Manifest.permission.POST_NOTIFICATIONS}, 101);
        }
    }

    /** Po przyznaniu zgody na mikrofon uruchamiamy nasłuch „hej dom" (jeśli użytkownik go włączył). */
    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        if (requestCode == HotwordPlugin.REQ_MIC && grantResults.length > 0
                && grantResults[0] == PackageManager.PERMISSION_GRANTED && AlarmPrefs.hotword(this)) {
            HotwordService.start(this);
        }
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
