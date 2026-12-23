package pl.simplehome.panel;

import android.webkit.WebSettings;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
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
