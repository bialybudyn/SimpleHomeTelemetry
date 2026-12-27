package pl.simplehome.panel;

import android.Manifest;
import android.content.ComponentName;
import android.content.Context;
import android.content.pm.PackageManager;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Most między skorupą (WebView) a natywnym nasłuchem słowa-klucza „hej dom".
 * Skorupa po połączeniu woła configure({base, enabled}); gdy włączone i jest zgoda na mikrofon,
 * startuje usługę. Gdy brak zgody — prosi o nią (usługa wystartuje po jej przyznaniu w MainActivity).
 */
@CapacitorPlugin(name = "Hotword")
public class HotwordPlugin extends Plugin {

    static final int REQ_MIC = 102;

    @PluginMethod
    public void configure(PluginCall call) {
        Context ctx = getContext();
        String base = call.getString("base");
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        if (base != null && !base.isEmpty()) AlarmPrefs.setHotwordBase(ctx, base.replaceAll("/+$", ""));
        AlarmPrefs.setHotword(ctx, enabled);
        if (enabled) {
            if (micGranted(ctx)) {
                HotwordService.start(ctx);
            } else if (getActivity() != null) {
                // Usługa ruszy z MainActivity.onRequestPermissionsResult po przyznaniu zgody.
                ActivityCompat.requestPermissions(getActivity(), new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
            }
        } else {
            HotwordService.stop(ctx);
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        AlarmPrefs.setHotword(getContext(), false);
        HotwordService.stop(getContext());
        call.resolve();
    }

    /**
     * Tryb „naciśnij i mów": zapisuje przełącznik i pokazuje/ukrywa osobną ikonę „SimpleHome — Mów"
     * (alias .VoiceLauncher), którą użytkownik mapuje w systemie na dwukrotne naciśnięcie przycisku.
     * Nie uruchamia żadnej usługi w tle — mikrofon działa tylko w VoiceActivity, na żądanie.
     */
    @PluginMethod
    public void configurePushToTalk(PluginCall call) {
        Context ctx = getContext();
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        String base = call.getString("base");
        if (base != null && !base.isEmpty()) AlarmPrefs.setHotwordBase(ctx, base.replaceAll("/+$", ""));
        AlarmPrefs.setPushToTalk(ctx, enabled);
        setLauncherEnabled(ctx, enabled);
        // Poproś o mikrofon z wyprzedzeniem, by pierwsze użycie przyciskiem było płynne.
        if (enabled && !micGranted(ctx) && getActivity() != null) {
            ActivityCompat.requestPermissions(getActivity(), new String[]{Manifest.permission.RECORD_AUDIO}, REQ_MIC);
        }
        call.resolve();
    }

    @PluginMethod
    public void status(PluginCall call) {
        Context ctx = getContext();
        JSObject r = new JSObject();
        r.put("enabled", AlarmPrefs.hotword(ctx));
        r.put("pushToTalk", AlarmPrefs.pushToTalk(ctx));
        r.put("micGranted", micGranted(ctx));
        call.resolve(r);
    }

    /** Włącza/wyłącza osobną ikonę startową „SimpleHome — Mów" (alias .VoiceLauncher). */
    private static void setLauncherEnabled(Context ctx, boolean on) {
        try {
            ComponentName c = new ComponentName(ctx, "pl.simplehome.panel.VoiceLauncher");
            ctx.getPackageManager().setComponentEnabledSetting(c,
                    on ? PackageManager.COMPONENT_ENABLED_STATE_ENABLED : PackageManager.COMPONENT_ENABLED_STATE_DISABLED,
                    PackageManager.DONT_KILL_APP);
        } catch (Exception ignored) {}
    }

    private static boolean micGranted(Context ctx) {
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }
}
