package pl.simplehome.panel;

import android.content.Context;
import android.content.SharedPreferences;

/** Zapamiętane dane połączenia z ntfy (adres, temat, token) dla usługi alarmowej w tle. */
final class AlarmPrefs {
    private static final String FILE = "simplehome_alarm";

    static void save(Context ctx, String url, String topic, String token) {
        SharedPreferences p = ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE);
        p.edit().putString("url", url).putString("topic", topic).putString("token", token == null ? "" : token).apply();
    }

    static String url(Context ctx) { return prefs(ctx).getString("url", ""); }
    static String topic(Context ctx) { return prefs(ctx).getString("topic", ""); }
    static String token(Context ctx) { return prefs(ctx).getString("token", ""); }
    static boolean configured(Context ctx) { return !url(ctx).isEmpty() && !topic(ctx).isEmpty(); }

    /** Czy ostrzegać lokalnie, gdy apka traci kontakt z serwerem (domyślnie tak). */
    static boolean connWatch(Context ctx) { return prefs(ctx).getBoolean("connWatch", true); }
    static void setConnWatch(Context ctx, boolean on) { prefs(ctx).edit().putBoolean("connWatch", on).apply(); }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    private AlarmPrefs() {}
}
