package pl.simplehome.panel;

import android.os.Bundle;
import android.webkit.WebSettings;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        // Rejestracja lokalnej wtyczki samo-aktualizacji przed startem mostka Capacitora.
        registerPlugin(AppUpdatePlugin.class);
        super.onCreate(savedInstanceState);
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
