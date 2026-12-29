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

    /** Nasłuch słowa-klucza „hej dom" w tle (domyślnie wył. — wymaga świadomej zgody na mikrofon). */
    static boolean hotword(Context ctx) { return prefs(ctx).getBoolean("hotword", false); }
    static void setHotword(Context ctx, boolean on) { prefs(ctx).edit().putBoolean("hotword", on).apply(); }
    /** Adres panelu (base) używany przez nasłuch do WebSocketu /ws/voice. */
    static String hotwordBase(Context ctx) { return prefs(ctx).getString("hotwordBase", ""); }
    static void setHotwordBase(Context ctx, String base) { prefs(ctx).edit().putString("hotwordBase", base == null ? "" : base).apply(); }

    /** Udostępnianie pozycji GPS w tle (mapa rodziny; domyślnie wył. — wymaga świadomej zgody na lokalizację). */
    static boolean locShare(Context ctx) { return prefs(ctx).getBoolean("locShare", false); }
    static void setLocShare(Context ctx, boolean on) { prefs(ctx).edit().putBoolean("locShare", on).apply(); }
    /** Adres panelu (base) używany przez usługę pozycji do POST /api/presence/report. */
    static String locBase(Context ctx) { return prefs(ctx).getString("locBase", ""); }
    static void setLocBase(Context ctx, String base) { prefs(ctx).edit().putString("locBase", base == null ? "" : base).apply(); }

    /** Wszystkie adresy panelu (domowy i ZeroTier), po jednym w wierszu — poza domem działa inny niż w domu. */
    static String[] locBases(Context ctx) {
        String s = prefs(ctx).getString("locBases", "");
        if (s.isEmpty()) s = locBase(ctx);
        return s.isEmpty() ? new String[0] : s.split("\n");
    }
    static void setLocBases(Context ctx, String joined) { prefs(ctx).edit().putString("locBases", joined).apply(); }

    private static SharedPreferences prefs(Context ctx) {
        return ctx.getSharedPreferences(FILE, Context.MODE_PRIVATE);
    }

    private AlarmPrefs() {}
}
