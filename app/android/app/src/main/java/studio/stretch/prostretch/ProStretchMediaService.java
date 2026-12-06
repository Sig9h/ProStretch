// ProStretchMediaService.java — Android's "now playing": audio controls on the notification / lock screen / quick settings, and headphone and Bluetooth keys.
//
// The page plays music inside the WebView, and the system does not know anything is playing (the WebView does not post notifications for the page's Media Session; iOS's WebKit does, so that side needs none of this).
// This reports it with the system's own MediaSession + a "media style" notification:
//   page → plugin nowPlaying({ title, artist, album, duration, position, rate, playing, art }) → update()
//   play / pause / previous / next / seek pressed on the system → the prostretchmedia event on the page's window ({ action, position }); the page does the actual work
// It is a foreground service (type mediaPlayback): present while a song is loaded, gone when the app is swiped away. It makes no sound and decodes nothing; it only reports the state to the system.
// Only Android's own APIs (android.media.session / Notification.MediaStyle), no extra libraries.
package studio.stretch.prostretch;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.media.AudioManager;
import android.media.MediaMetadata;
import android.media.session.MediaSession;
import android.media.session.PlaybackState;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.SystemClock;

public class ProStretchMediaService extends Service {
    interface Sink { void send(String action, double positionSec); }

    private static final String CHANNEL = "playback";
    private static final int NOTE_ID = 41;
    private static volatile Sink sink;                        // forwards keys pressed on the system to the page that reported the state last
    private static MediaSession session;
    private static ProStretchMediaService live;
    private static boolean wanted;                            // a song is loaded (whether this notification is needed)
    private static String title = "", artist = "", album = "";
    private static long durationMs, positionMs;
    private static float rate = 1f;
    private static boolean playing;
    private static Bitmap art;
    private BroadcastReceiver noisy;
    private int lastStart = -1;                               // the latest start delivered to onStartCommand (-1: none yet)

    /** a new state reported by a page; keys pressed on the system go to that page from here on. coverGiven false: the cover is unchanged */
    static synchronized void update(Context ctx, Sink page, String t, String ar, String al, long durMs, long posMs, float r, boolean isPlaying, Bitmap cover, boolean coverGiven) {
        Context app = ctx.getApplicationContext();
        sink = page;
        title = t == null ? "" : t; artist = ar == null ? "" : ar; album = al == null ? "" : al;
        durationMs = Math.max(0, durMs); positionMs = Math.max(0, posMs); rate = r > 0 ? r : 1f; playing = isPlaying;
        if (coverGiven) art = cover;
        ensureSession(app);
        pushState();
        pushMeta();
        if (!wanted) {
            wanted = true;
            try {
                Intent i = new Intent(app, ProStretchMediaService.class);
                if (Build.VERSION.SDK_INT >= 26) app.startForegroundService(i); else app.startService(i);
            } catch (RuntimeException e) { wanted = false; }    // the system does not allow starting a foreground service while the app is in the background: start it the next time the state is reported in the foreground
        } else if (live != null) live.post();
    }
    /** no song any more: remove the notification and the session */
    static synchronized void clear(Context ctx) {
        wanted = false; playing = false;
        if (live != null) live.finish();
        if (session != null) { session.setActive(false); session.release(); session = null; }
    }
    /** this page is gone (destroyed with its UI, so it makes no sound): the notification and the session go with it, unless a newer page has reported since */
    static synchronized void detach(Context ctx, Sink page) {
        if (sink != page) return;
        sink = null;
        clear(ctx);
    }

    private static void ensureSession(Context app) {
        if (session != null) return;
        session = new MediaSession(app, "ProStretch");
        session.setCallback(new MediaSession.Callback() {
            @Override public void onPlay() { emit("play", -1); }
            @Override public void onPause() { emit("pause", -1); }
            @Override public void onSkipToNext() { emit("next", -1); }
            @Override public void onSkipToPrevious() { emit("prev", -1); }
            @Override public void onSeekTo(long pos) { emit("seek", pos / 1000.0); }
            @Override public void onStop() { emit("pause", -1); }
        }, new Handler(Looper.getMainLooper()));              // on the main thread: the thread that reports the state belongs to one UI and ends with it
        Intent open = app.getPackageManager().getLaunchIntentForPackage(app.getPackageName());
        if (open != null) session.setSessionActivity(PendingIntent.getActivity(app, 0, open, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
        session.setActive(true);
    }
    private static void emit(String action, double pos) { Sink s = sink; if (s != null) s.send(action, pos); }
    private static void pushState() {
        if (session == null) return;
        long actions = PlaybackState.ACTION_PLAY | PlaybackState.ACTION_PAUSE | PlaybackState.ACTION_PLAY_PAUSE
            | PlaybackState.ACTION_SKIP_TO_NEXT | PlaybackState.ACTION_SKIP_TO_PREVIOUS | PlaybackState.ACTION_SEEK_TO;
        session.setPlaybackState(new PlaybackState.Builder().setActions(actions)
            .setState(playing ? PlaybackState.STATE_PLAYING : PlaybackState.STATE_PAUSED, positionMs, playing ? rate : 0f, SystemClock.elapsedRealtime()).build());
    }
    private static void pushMeta() {
        if (session == null) return;
        MediaMetadata.Builder b = new MediaMetadata.Builder()
            .putString(MediaMetadata.METADATA_KEY_TITLE, title).putString(MediaMetadata.METADATA_KEY_ARTIST, artist).putString(MediaMetadata.METADATA_KEY_ALBUM, album)
            .putLong(MediaMetadata.METADATA_KEY_DURATION, durationMs > 0 ? durationMs : -1);
        if (art != null) b.putBitmap(MediaMetadata.METADATA_KEY_ALBUM_ART, art);
        session.setMetadata(b.build());
    }

    // ---------------------------------------------------------------- the service itself
    @Override public IBinder onBind(Intent intent) { return null; }
    @Override public void onCreate() {
        super.onCreate();
        live = this;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel(CHANNEL, getString(R.string.playback_channel), NotificationManager.IMPORTANCE_LOW);
            ch.setShowBadge(false); ch.setSound(null, null);
            ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).createNotificationChannel(ch);
        }
        // headphones unplugged / Bluetooth disconnected: stop as the system convention expects (otherwise it would play from the speaker)
        noisy = new BroadcastReceiver() { @Override public void onReceive(Context c, Intent i) { if (playing) emit("pause", -1); } };
        registerReceiver(noisy, new IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY));
    }
    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        String a = intent == null ? null : intent.getAction();
        if (a != null) emit(a, -1);                           // buttons on the notification (Android 12 and earlier; from 13 the system draws them itself from the session's state)
        synchronized (ProStretchMediaService.class) {
            lastStart = startId;
            if (!wanted || session == null) {
                // the song went away while this start was on its way. A service started with startForegroundService must enter the foreground before it may stop, so enter it for a moment
                try { enter(placeholder()); } catch (RuntimeException e) { /* not allowed into the foreground: then the system does not expect it either */ }
                finish();
                return START_NOT_STICKY;
            }
            post();
        }
        return START_NOT_STICKY;
    }
    /** Leave the foreground and stop. Before the first start has arrived this does nothing (onStartCommand ends the service itself once it has entered the foreground);
     *  with a newer start still on its way the service stays for it */
    private void finish() {
        if (lastStart < 0) return;
        stopForeground(STOP_FOREGROUND_REMOVE);
        stopSelfResult(lastStart);
    }
    private void enter(Notification n) {
        if (Build.VERSION.SDK_INT >= 29) startForeground(NOTE_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK); else startForeground(NOTE_ID, n);
    }
    private Notification.Builder builder() { return Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, CHANNEL) : new Notification.Builder(this); }
    /** a notification with nothing to show: only for entering the foreground on the way out */
    private Notification placeholder() { return builder().setSmallIcon(R.drawable.ic_stat_music).setContentTitle(getString(R.string.app_name)).setOnlyAlertOnce(true).setShowWhen(false).build(); }
    @Override public void onTaskRemoved(Intent rootIntent) { clear(this); super.onTaskRemoved(rootIntent); }
    @Override public void onDestroy() {
        if (noisy != null) { try { unregisterReceiver(noisy); } catch (RuntimeException e) { /* was not registered */ } noisy = null; }
        if (live == this) live = null;
        super.onDestroy();
    }
    private PendingIntent button(String action, int code) {
        return PendingIntent.getService(this, code, new Intent(this, ProStretchMediaService.class).setAction(action), PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
    /** post / update the notification */
    private void post() {
        if (session == null) return;
        Notification.Builder b = builder();
        b.setSmallIcon(R.drawable.ic_stat_music).setContentTitle(title).setContentText(artist).setSubText(album.isEmpty() ? null : album)
            .setLargeIcon(art).setOnlyAlertOnce(true).setShowWhen(false).setOngoing(playing).setVisibility(Notification.VISIBILITY_PUBLIC)
            .setContentIntent(session.getController().getSessionActivity())
            .addAction(new Notification.Action.Builder(android.R.drawable.ic_media_previous, getString(R.string.media_prev), button("prev", 1)).build())
            .addAction(playing ? new Notification.Action.Builder(android.R.drawable.ic_media_pause, getString(R.string.media_pause), button("pause", 2)).build()
                               : new Notification.Action.Builder(android.R.drawable.ic_media_play, getString(R.string.media_play), button("play", 3)).build())
            .addAction(new Notification.Action.Builder(android.R.drawable.ic_media_next, getString(R.string.media_next), button("next", 4)).build())
            .setStyle(new Notification.MediaStyle().setMediaSession(session.getSessionToken()).setShowActionsInCompactView(0, 1, 2));
        Notification n = b.build();
        try {
            enter(n);
        } catch (RuntimeException e) {
            // in the background the system does not allow re-entering the foreground: update the notification anyway (it stays shown while the service exists)
            try { ((NotificationManager) getSystemService(NOTIFICATION_SERVICE)).notify(NOTE_ID, n); } catch (RuntimeException e2) { /* no notification permission: the controls come from the session, so this one can go unposted */ }
        }
    }
}
