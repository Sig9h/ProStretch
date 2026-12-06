// ProStretchLog.java — the diagnostic log (Android): a record of what happened, written to a text file in the app's own folder (at most 256 KB; the first half is dropped when exceeded).
// What it can know:
//   · the web process died (WebView's onRenderProcessGone: whether it crashed or was killed by the system, usually for lack of memory)
//   · how the app process ended last time (recorded by the system since Android 11: crash, native crash, ANR, killed for low memory…).
//     Only an ending the user could have met counts as "did not exit normally": being reclaimed for memory while off screen is the system's routine and is just logged
//   · exceptions the app did not catch (class name, message, call stack)
// The file stays on this phone; the user views it under Settings → Diagnostic Log and decides whether to send it.
package studio.stretch.prostretch;

import android.app.ActivityManager;
import android.app.ApplicationExitInfo;
import android.content.Context;
import android.os.Build;
import java.io.File;
import java.io.FileOutputStream;
import java.io.RandomAccessFile;
import java.nio.charset.StandardCharsets;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;

final class ProStretchLog {
    private static final int LIMIT = 256 * 1024;
    private static File file;
    private static boolean installed;
    static volatile String pageGone;                          // why the web process died (handed to the page the next time it starts, then cleared)
    static volatile String appGone;                           // why the app did not exit normally last time
    private ProStretchLog() {}

    static synchronized void add(String text) {
        if (file == null) return;
        try {
            String line = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS", Locale.US).format(new Date()) + "  " + (text.length() > 2000 ? text.substring(0, 2000) : text).replace("\n", " ⏎ ") + "\n";
            try (FileOutputStream out = new FileOutputStream(file, true)) { out.write(line.getBytes(StandardCharsets.UTF_8)); }
            if (file.length() > LIMIT) {
                byte[] all = new byte[(int) file.length()];
                try (RandomAccessFile in = new RandomAccessFile(file, "r")) { in.readFully(all); }
                int from = all.length - LIMIT / 2;
                while (from < all.length && all[from] != '\n') from++;      // from the start of a whole line
                try (FileOutputStream out = new FileOutputStream(file, false)) { out.write(all, Math.min(all.length, from + 1), Math.max(0, all.length - from - 1)); }
            }
        } catch (Exception e) { /* if it cannot be logged, never mind: logging must never crash the app */ }
    }
    static synchronized String read() {
        if (file == null || !file.exists()) return "";
        try (RandomAccessFile in = new RandomAccessFile(file, "r")) { byte[] all = new byte[(int) in.length()]; in.readFully(all); return new String(all, StandardCharsets.UTF_8); }
        catch (Exception e) { return ""; }
    }
    static synchronized void clear() { if (file != null) file.delete(); }

    /** called once when the app starts */
    static synchronized void install(Context ctx) {
        if (installed) return;
        installed = true;
        file = new File(ctx.getFilesDir(), "prostretch-log.txt");
        String version = "?";
        try { version = ctx.getPackageManager().getPackageInfo(ctx.getPackageName(), 0).versionName; } catch (Exception e) { /* unreadable */ }
        add("app  launch " + version + " · Android " + Build.VERSION.RELEASE + " · " + Build.MODEL);
        // how this app's process ended last time (recorded by the system since Android 11)
        if (Build.VERSION.SDK_INT >= 30) {
            try {
                ActivityManager am = (ActivityManager) ctx.getSystemService(Context.ACTIVITY_SERVICE);
                List<ApplicationExitInfo> list = am.getHistoricalProcessExitReasons(ctx.getPackageName(), 0, 1);
                if (!list.isEmpty()) {
                    ApplicationExitInfo x = list.get(0);
                    String why = reason(x.getReason());
                    int r = x.getReason(), imp = x.getImportance();
                    boolean onScreen = imp == ActivityManager.RunningAppProcessInfo.IMPORTANCE_FOREGROUND || imp == ActivityManager.RunningAppProcessInfo.IMPORTANCE_VISIBLE;
                    add("app  last process exit: " + why + (x.getDescription() == null ? "" : " (" + x.getDescription() + ")") + " · " + (onScreen ? "on screen" : "off screen") + " · memory in use then " + x.getPss() / 1024 + " MB");
                    // killed for low memory while off screen: the system's ordinary way of freeing memory, not something that went wrong
                    if (r == ApplicationExitInfo.REASON_CRASH || r == ApplicationExitInfo.REASON_CRASH_NATIVE || r == ApplicationExitInfo.REASON_ANR || (r == ApplicationExitInfo.REASON_LOW_MEMORY && onScreen) || r == ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE)
                        appGone = "the app did not exit normally last time: " + why;
                }
            } catch (Exception e) { /* cannot be queried */ }
        }
        // exceptions the app did not catch: log them, then hand them back to the system's original handler (the process crashes as usual)
        final Thread.UncaughtExceptionHandler before = Thread.getDefaultUncaughtExceptionHandler();
        Thread.setDefaultUncaughtExceptionHandler((thread, e) -> {
            StringBuilder sb = new StringBuilder("app  uncaught exception (thread " + thread.getName() + ") " + e);
            StackTraceElement[] st = e.getStackTrace();
            for (int i = 0; i < Math.min(14, st.length); i++) sb.append(" ⏎ ").append(st[i]);
            if (e.getCause() != null) sb.append(" ⏎ caused by ").append(e.getCause());
            add(sb.toString());
            if (before != null) before.uncaughtException(thread, e);
        });
    }
    private static String reason(int r) {
        switch (r) {
            case ApplicationExitInfo.REASON_CRASH: return "crash (Java exception)";
            case ApplicationExitInfo.REASON_CRASH_NATIVE: return "native crash";
            case ApplicationExitInfo.REASON_ANR: return "not responding (ANR)";
            case ApplicationExitInfo.REASON_LOW_MEMORY: return "killed by the system for low memory";
            case ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE: return "killed by the system for excessive resource use";
            case ApplicationExitInfo.REASON_USER_REQUESTED: return "closed by the user";
            case ApplicationExitInfo.REASON_USER_STOPPED: return "force-stopped by the user";
            case ApplicationExitInfo.REASON_EXIT_SELF: return "exited by itself";
            case ApplicationExitInfo.REASON_SIGNALED: return "terminated by a signal";
            default: return "other (" + r + ")";
        }
    }
}
