package pl.simplehome.panel;

import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.PowerManager;
import android.provider.Settings;

import androidx.core.app.NotificationManagerCompat;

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

    /**
     * Wywoływane ze skorupy (most Capacitora działa tam zawsze) z adresem panelu. Natywny obserwator
     * sam pobierze dane ntfy z /api/app/push-config (autoryzacja ciasteczkiem sesji z WebView) i
     * uruchomi usługę nasłuchu alarmów — bez polegania na moście na stronie panelu.
     */
    @PluginMethod
    public void watchLogin(PluginCall call) {
        String base = call.getString("base");
        if (base == null || base.isEmpty()) {
            call.reject("Brak adresu panelu.");
            return;
        }
        AlarmConfigWatcher.start(getContext(), base.replaceAll("/+$", ""));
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

    /** Stan wszystkich zgód istotnych dla niezawodnych alarmów + producent (do podpowiedzi w UI). */
    @PluginMethod
    public void permissionStatus(PluginCall call) {
        Context ctx = getContext();
        JSObject r = new JSObject();
        r.put("sdk", Build.VERSION.SDK_INT);
        r.put("manufacturer", Build.MANUFACTURER == null ? "" : Build.MANUFACTURER.toLowerCase());

        r.put("notifications", NotificationManagerCompat.from(ctx).areNotificationsEnabled());

        boolean fullScreen = true;
        if (Build.VERSION.SDK_INT >= 34) {
            NotificationManager nm = ctx.getSystemService(NotificationManager.class);
            fullScreen = nm != null && nm.canUseFullScreenIntent();
        }
        r.put("fullScreen", fullScreen);

        PowerManager pm = (PowerManager) ctx.getSystemService(Context.POWER_SERVICE);
        r.put("battery", pm != null && pm.isIgnoringBatteryOptimizations(ctx.getPackageName()));

        r.put("overlay", Settings.canDrawOverlays(ctx));
        call.resolve(r);
    }

    /** Otwiera właściwy ekran ustawień dla danej zgody; przy błędzie — szczegóły aplikacji. */
    @PluginMethod
    public void openSetting(PluginCall call) {
        Context ctx = getContext();
        String pkg = ctx.getPackageName();
        String which = call.getString("which", "");
        Uri pkgUri = Uri.parse("package:" + pkg);
        Intent i = null;
        switch (which) {
            case "notifications":
                i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                        .putExtra(Settings.EXTRA_APP_PACKAGE, pkg);
                break;
            case "fullScreen":
                if (Build.VERSION.SDK_INT >= 34) {
                    i = new Intent(Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT, pkgUri);
                }
                break;
            case "battery":
                i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, pkgUri);
                break;
            case "overlay":
                i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, pkgUri);
                break;
            case "autostart":
                i = autostartIntent(ctx);
                break;
            case "appDetails":
            default:
                i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkgUri);
                break;
        }
        if (i == null) i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkgUri);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        try {
            ctx.startActivity(i);
            call.resolve();
        } catch (Exception e) {
            try {
                ctx.startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, pkgUri)
                        .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
                call.resolve();
            } catch (Exception e2) {
                call.reject("Nie można otworzyć ustawień: " + e2.getMessage());
            }
        }
    }

    /** Ekran autostartu dla nakładek producenta (MIUI/HyperOS, Oppo/Realme, Vivo, Letv). Null, gdy brak. */
    private Intent autostartIntent(Context ctx) {
        String[][] candidates = {
                {"com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity"},
                {"com.coloros.safecenter", "com.coloros.safecenter.permission.startup.StartupAppListActivity"},
                {"com.coloros.safecenter", "com.coloros.safecenter.startupapp.StartupAppListActivity"},
                {"com.oppo.safe", "com.oppo.safe.permission.startup.StartupAppListActivity"},
                {"com.vivo.permissionmanager", "com.vivo.permissionmanager.activity.BgStartUpManagerActivity"},
                {"com.iqoo.secure", "com.iqoo.secure.ui.phoneoptimize.AddWhiteListActivity"},
                {"com.letv.android.letvsafe", "com.letv.android.letvsafe.AutobootManageActivity"},
        };
        PackageManager pm = ctx.getPackageManager();
        for (String[] c : candidates) {
            Intent intent = new Intent().setComponent(new ComponentName(c[0], c[1]));
            if (pm.resolveActivity(intent, 0) != null) return intent;
        }
        return null;
    }
}
