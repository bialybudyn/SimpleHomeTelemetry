package pl.simplehome.panel;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Most między panelem (Angular w WebView) a natywną usługą alarmową.
 * Panel po zalogowaniu pobiera dane ntfy z /api/app/push-config i woła configure(),
 * co zapisuje dane i uruchamia usługę nasłuchującą alarmów w tle.
 */
@CapacitorPlugin(name = "AlarmPush")
public class AlarmPushPlugin extends Plugin {

    @PluginMethod
    public void configure(PluginCall call) {
        String url = call.getString("url");
        String topic = call.getString("topic");
        String token = call.getString("token", "");
        if (url == null || url.isEmpty() || topic == null || topic.isEmpty()) {
            call.reject("Brak adresu ntfy lub tematu.");
            return;
        }
        AlarmPrefs.save(getContext(), url.replaceAll("/+$", ""), topic, token);
        AlarmService.start(getContext());
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        AlarmService.stop(getContext());
        call.resolve();
    }

    @PluginMethod
    public void status(PluginCall call) {
        JSObject ret = new JSObject();
        ret.put("configured", AlarmPrefs.configured(getContext()));
        call.resolve(ret);
    }
}
