package pl.simplehome.panel;

import android.Manifest;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.app.ActivityCompat;
import androidx.core.content.ContextCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Most między skorupą (WebView) a natywnym udostępnianiem pozycji GPS (mapa rodziny).
 * Skorupa po połączeniu woła configure({base, enabled}); gdy włączone i jest zgoda na lokalizację,
 * startuje usługę. Bez zgody — prosi o nią (usługa ruszy po przyznaniu w MainActivity).
 */
@CapacitorPlugin(name = "GeoShare")
public class GeoSharePlugin extends Plugin {

    static final int REQ_LOC = 103;
    static final int REQ_LOC_BG = 104;

    @PluginMethod
    public void configure(PluginCall call) {
        Context ctx = getContext();
        String base = call.getString("base");
        boolean enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        if (base != null && !base.isEmpty()) AlarmPrefs.setLocBase(ctx, base.replaceAll("/+$", ""));
        java.util.LinkedHashSet<String> bases = new java.util.LinkedHashSet<>();
        if (base != null && !base.isEmpty()) bases.add(base.replaceAll("/+$", ""));
        com.getcapacitor.JSArray extra = call.getArray("bases");
        for (int i = 0; extra != null && i < extra.length(); i++) {
            String b = extra.optString(i, "").replaceAll("/+$", "");
            if (!b.isEmpty()) bases.add(b);
        }
        if (!bases.isEmpty()) AlarmPrefs.setLocBases(ctx, String.join("\n", bases));
        AlarmPrefs.setLocShare(ctx, enabled);
        if (enabled) {
            if (granted(ctx)) {
                LocationService.start(ctx);
            } else if (getActivity() != null) {
                // Usługa ruszy z MainActivity.onRequestPermissionsResult po przyznaniu zgody.
                ActivityCompat.requestPermissions(getActivity(),
                        new String[]{ Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }, REQ_LOC);
            }
        } else {
            LocationService.stop(ctx);
        }
        call.resolve();
    }

    @PluginMethod
    public void stop(PluginCall call) {
        AlarmPrefs.setLocShare(getContext(), false);
        LocationService.stop(getContext());
        call.resolve();
    }

    @PluginMethod
    public void status(PluginCall call) {
        Context ctx = getContext();
        JSObject r = new JSObject();
        r.put("enabled", AlarmPrefs.locShare(ctx));
        r.put("granted", granted(ctx));
        r.put("background", backgroundGranted(ctx));
        call.resolve(r);
    }

    /** Jawna prośba o zgodę (przycisk w skorupie) — gdy automatyczna przy włączaniu nie zadziałała. */
    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (getActivity() != null && !granted(getContext())) {
            ActivityCompat.requestPermissions(getActivity(),
                    new String[]{ Manifest.permission.ACCESS_FINE_LOCATION, Manifest.permission.ACCESS_COARSE_LOCATION }, REQ_LOC);
        } else if (getActivity() != null && Build.VERSION.SDK_INT >= 29 && !backgroundGranted(getContext())) {
            ActivityCompat.requestPermissions(getActivity(),
                    new String[]{ Manifest.permission.ACCESS_BACKGROUND_LOCATION }, REQ_LOC_BG);
        }
        call.resolve();
    }

    /** Otwórz ekran ustawień aplikacji — pewna droga do nadania zgody na lokalizację „zawsze". */
    @PluginMethod
    public void openSettings(PluginCall call) {
        Context ctx = getContext();
        try {
            Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.getPackageName()));
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            ctx.startActivity(i);
        } catch (Exception e) {
            try {
                Intent i = new Intent(Settings.ACTION_LOCATION_SOURCE_SETTINGS);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                ctx.startActivity(i);
            } catch (Exception ignored) {}
        }
        call.resolve();
    }

    static boolean granted(Context ctx) {
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_FINE_LOCATION) == PackageManager.PERMISSION_GRANTED
                || ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_COARSE_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }

    static boolean backgroundGranted(Context ctx) {
        if (Build.VERSION.SDK_INT < 29) return true;
        return ContextCompat.checkSelfPermission(ctx, Manifest.permission.ACCESS_BACKGROUND_LOCATION) == PackageManager.PERMISSION_GRANTED;
    }
}
