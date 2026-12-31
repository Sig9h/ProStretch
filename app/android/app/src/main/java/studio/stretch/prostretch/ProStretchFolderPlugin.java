// ProStretchFolderPlugin.java — ProStretch's native plugin (Android): picking a folder, remembering it, listing its songs, letting the page read them directly.
//
// How the web side (player/platform/native.js) uses it:
//   pickFolder()     shows the system folder picker (Storage Access Framework) → { name, token, files: [{ url, path, size, mtime }] }, and remembers the folder (persisted permission).
//                    token names this opening of the folder: the page hands it back when it reads or writes the library file, so a request meant for a previous folder does not land in this one
//   reopenFolder()   reopens the last folder, returning the same as above; if the folder is gone (deleted, moved: Storage Access Framework addresses are path-based, so a moved folder is lost) → fails with code = "GONE"
//   rescanFolder({ token })  lists the folder in use again (songs may have been added or removed) → { files }; nothing is switched and the token stays valid. A token of another opening → fails with code = "STALE"; the folder is gone → "GONE"
//   lastFolderName() the last folder's name and whether it still exists → { name, exists, remembered } (remembered = a folder was remembered; name = null when the name is unknown)
//   readLibrary({ token })  reads the library file in the folder in use (.prostretch.json) → { data: text } (no such file, or a token of another opening: data = null)
//   writeLibrary({ data, token })  writes that file (replacing it entirely); a token of another opening fails (code = "STALE"). Needs write permission (requested when the folder is picked); with read-only access it fails (code = "DENIED"), and picking the folder again fixes it
//     analysis results and the user's per-song settings live in the folder and travel with it: after the folder is moved, renamed or taken to a new phone, picking it again needs no re-analysis
//   readRange({ url, offset, length })  reads a piece (length = -1 reads to the end) → { data: base64 }, as a fallback
//
// Reading songs: the page fetches "https://localhost/_prostretch_doc/?u=<content:// address>", which this plugin intercepts and reads straight from ContentResolver,
// with Range support (partial reads, for tags). No base64 over the JS bridge, so even songs of several MB are fast.
// (Capacitor's own _capacitor_content_ address decodes the encoded / in document IDs and cannot read Storage Access Framework addresses, hence our own handler.)
package studio.stretch.prostretch;

import android.app.Activity;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.UriPermission;
import android.database.Cursor;
import android.net.Uri;
import android.provider.DocumentsContract;
import android.provider.DocumentsContract.Document;
import android.util.Base64;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import androidx.activity.result.ActivityResult;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.BridgeWebViewClient;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

@CapacitorPlugin(name = "ProStretchFolder")
public class ProStretchFolderPlugin extends Plugin {
    private static final String PREFS = "prostretch";
    private static final String KEY_TREE = "folderTree";
    private static final String KEY_NAME = "folderName";      // the name of the last folder (so the user can be told which one is missing)
    private static final String LIBRARY_FILE = ".prostretch.json";
    private Uri openTree;                                     // the folder in use
    private String openToken = "";                            // a new one every time a folder is opened: the page passes it when reading / writing the library file, so stale requests for a previous folder do not count
    private static final String DOC_PATH = "/_prostretch_doc/";
    private static final String STEMS_PATH = "/_prostretch_stems/";   // finished stem blocks (see ProStretchStems.java): fetched by the page as binary
    private static final String PCM_PATH = "/_prostretch_pcm/";       // samples from native section decoding (see ProStretchPcm.java): fetched by the page directly as binary
    private final java.util.LinkedHashMap<String, ProStretchPcm.Source> pcm = new java.util.LinkedHashMap<>();   // open songs (at most 4)
    private final java.util.concurrent.ExecutorService pcmSide = worker();   // opening / closing files: off the main thread
    private final java.util.concurrent.ExecutorService pcmWave = worker();   // waveforms: a separate low-priority thread (one request decodes a long stretch and must not hold up opening the next song)
    private static final Set<String> AUDIO = new HashSet<>(Arrays.asList("mp3", "m4a", "mp4", "aac", "flac", "wav", "aif", "aiff", "ogg", "opus", "3gp", "amr"));
    private static final Pattern RANGE = Pattern.compile("bytes=(\\d*)-(\\d*)");
    /** one background thread taking work in order. Work handed over after it was shut down (the UI is being destroyed) is dropped rather than thrown back at the caller */
    private static java.util.concurrent.ExecutorService worker() {
        return new java.util.concurrent.ThreadPoolExecutor(1, 1, 0L, java.util.concurrent.TimeUnit.MILLISECONDS, new java.util.concurrent.LinkedBlockingQueue<>(), new java.util.concurrent.ThreadPoolExecutor.DiscardPolicy());
    }

    @Override
    public void load() {
        // self-test, debug builds only: adb shell am start -n studio.stretch.prostretch/.MainActivity --es pcmtest <file in the app's own folder> (see ProStretchPcm.selfTest)
        try {
            boolean debuggable = (getContext().getApplicationInfo().flags & android.content.pm.ApplicationInfo.FLAG_DEBUGGABLE) != 0;
            String test = !debuggable || getActivity().getIntent() == null ? null : getActivity().getIntent().getStringExtra("pcmtest");
            if (test != null) new Thread(() -> ProStretchPcm.selfTest(getContext(), Uri.fromFile(new java.io.File(test)), getActivity().getIntent().getIntExtra("pcmrate", 48000))).start();
        } catch (Exception ignored) {}
        ProStretchLog.install(getContext());        // diagnostic log: uncaught exceptions, how the process ended last time (see ProStretchLog.java)
        releaseOtherFolders();
        bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
            // the web process died: record whether it crashed or was killed by the system, then rebuild the whole UI (a WebView whose process is gone cannot be used again; unhandled, the app would be killed with it)
            @Override
            public boolean onRenderProcessGone(WebView view, android.webkit.RenderProcessGoneDetail detail) {
                boolean crashed = android.os.Build.VERSION.SDK_INT >= 26 && detail != null && detail.didCrash();
                String why = crashed ? "web process crashed" : "the system killed the web process (most likely low memory)";
                ProStretchLog.pageGone = why;
                ProStretchLog.add("app  " + why + " · UI rebuilt");
                try { getActivity().runOnUiThread(() -> getActivity().recreate()); } catch (RuntimeException e) { return false; }
                return true;
            }
            // intercept https://localhost/_prostretch_doc/?u=content://… (the page fetches songs directly), and likewise decoded samples and finished stem blocks
            @Override
            public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                Uri u = request.getUrl();
                if (u != null && u.getPath() != null && u.getPath().startsWith(DOC_PATH)) return serveDocument(u.getQueryParameter("u"), request.getRequestHeaders());
                if (u != null && u.getPath() != null && u.getPath().startsWith(PCM_PATH)) return servePcm(u);
                if (u != null && u.getPath() != null && u.getPath().startsWith(STEMS_PATH)) return serveStems(u);
                return super.shouldInterceptRequest(view, request);
            }
        });
    }

    /** The UI is being destroyed (finished, or rebuilt after its web process died), and the page with it: end what was running for that page.
     *  A UI built afterwards has a plugin of its own */
    @Override
    protected void handleOnDestroy() {
        ProStretchMediaService.detach(getContext(), mediaSink);
        stemsAbandon();
        stemsWork.shutdownNow();
        java.util.List<Install> installs;
        synchronized (stemsInstalling) { installs = new java.util.ArrayList<>(stemsInstalling.values()); }
        for (Install i : installs) stemsStop(i);
        stemsFetch.shutdownNow();
        pcmWave.shutdownNow();
        pcmSide.execute(() -> {                     // after the opens already queued: every song they opened is closed too
            java.util.List<ProStretchPcm.Source> open;
            synchronized (pcm) { open = new java.util.ArrayList<>(pcm.values()); pcm.clear(); }
            for (ProStretchPcm.Source o : open) o.close();
        });
        pcmSide.shutdown();
        if (saveOut != null) { try { saveOut.close(); } catch (IOException ignored) { /* an export left unfinished: discarded */ } saveOut = null; }
    }

    /** Capacitor's SystemBars plugin sets the bar icons back to the system's theme on every configuration change (rotation, window size…): put the page's choice back once every plugin has had its turn */
    @Override
    protected void handleOnConfigurationChanged(android.content.res.Configuration newConfig) {
        super.handleOnConfigurationChanged(newConfig);
        Activity a = getActivity();
        if (a != null && appearanceDark != null) a.getWindow().getDecorView().post(this::applyAppearance);
    }

    private ContentResolver resolver() { return getContext().getContentResolver(); }
    private SharedPreferences prefs() { return getContext().getSharedPreferences(PREFS, Activity.MODE_PRIVATE); }
    /** a message for the user (it reaches the page's status line) in the system's language: res/values/strings.xml (English), res/values-zh/strings.xml */
    private String msg(int id, Object... args) { return getContext().getString(id, args); }

    // ------------------------------------------------------------ picking a folder

    @PluginMethod
    public void pickFolder(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "onFolderPicked");
    }

    @ActivityCallback
    private void onFolderPicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) { call.reject(msg(R.string.err_cancelled), "CANCELLED"); return; }
        Uri tree = data.getData();
        // read + write (write: putting the library file into the folder). Some file managers refuse write access, so fall back to read-only; some refuse even persisted permission: it still works this time but must be picked again next time
        try { resolver().takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION); }
        catch (SecurityException e) { try { resolver().takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION); } catch (SecurityException ignored) { } }
        listAsync(call, tree);
    }

    // ------------------------------------------------------------ the last folder

    /** Only the remembered folder keeps its permission: those of folders picked before it are handed back. Done when the UI starts, as no song from them is open then
     *  (while a folder is being replaced, the song playing may still come from the previous one) */
    private void releaseOtherFolders() {
        try {
            String keep = prefs().getString(KEY_TREE, null);
            for (UriPermission p : resolver().getPersistedUriPermissions()) {
                if (p.getUri().toString().equals(keep)) continue;
                int modes = (p.isReadPermission() ? Intent.FLAG_GRANT_READ_URI_PERMISSION : 0) | (p.isWritePermission() ? Intent.FLAG_GRANT_WRITE_URI_PERMISSION : 0);
                try { resolver().releasePersistableUriPermission(p.getUri(), modes); } catch (RuntimeException ignored) { /* already gone */ }
            }
        } catch (RuntimeException ignored) { /* the list cannot be read: nothing to hand back */ }
    }

    private Uri rememberedTree() {
        String s = prefs().getString(KEY_TREE, null);
        if (s == null) return null;
        Uri tree = Uri.parse(s);
        for (UriPermission p : resolver().getPersistedUriPermissions()) if (p.getUri().equals(tree) && p.isReadPermission()) return tree;
        return null;
    }

    @PluginMethod
    public void reopenFolder(PluginCall call) {
        Uri tree = rememberedTree();
        if (tree == null) {
            if (prefs().getString(KEY_TREE, null) != null) call.reject(msg(R.string.err_folder_gone), "GONE");     // remembered, but the permission is gone (the folder was deleted, the system revoked it)
            else call.reject(msg(R.string.err_no_remembered_folder), "NONE");
            return;
        }
        new Thread(() -> {
            if (!treeExists(tree)) { call.reject(msg(R.string.err_folder_gone), "GONE"); return; }
            listAsync(call, tree);
        }).start();
    }

    @PluginMethod
    public void lastFolderName(PluginCall call) {
        new Thread(() -> {
            JSObject r = new JSObject();
            String saved = prefs().getString(KEY_NAME, null);
            Uri tree = rememberedTree();
            if (tree != null && treeExists(tree)) {
                String name = null;
                try { name = displayName(DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))); } catch (Exception ignored) { }
                r.put("name", name != null ? name : saved != null ? saved : JSObject.NULL);
                r.put("exists", true);
                r.put("remembered", true);
            } else {
                boolean had = prefs().getString(KEY_TREE, null) != null;
                r.put("name", had && saved != null ? saved : JSObject.NULL);
                r.put("exists", false);
                r.put("remembered", had);
            }
            call.resolve(r);
        }).start();
    }

    /** whether the folder still exists: query its own entry (deleted or moved folders return nothing, or throw) */
    private boolean treeExists(Uri tree) {
        try (Cursor c = resolver().query(DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree)), new String[] { Document.COLUMN_DOCUMENT_ID }, null, null, null)) {
            return c != null && c.moveToFirst();
        } catch (Exception e) { return false; }
    }

    // ------------------------------------------------------------ listing songs

    private void listAsync(PluginCall call, Uri tree) {
        new Thread(() -> {
            try {
                if (!treeExists(tree)) { call.reject(msg(R.string.err_folder_not_found), "GONE"); return; }
                String rootId = DocumentsContract.getTreeDocumentId(tree);
                String name = displayName(DocumentsContract.buildDocumentUriUsingTree(tree, rootId));
                JSArray files = new JSArray();
                walk(tree, rootId, name, files, 0);
                JSObject r = new JSObject();
                r.put("name", name);
                r.put("files", files);
                // no songs in it while another folder is in use: the page keeps the list it has, so that folder stays the one in use and the one remembered
                if (files.length() > 0 || openTree == null) {
                    String token = java.util.UUID.randomUUID().toString();
                    openTree = tree;
                    openToken = token;
                    prefs().edit().putString(KEY_TREE, tree.toString()).putString(KEY_NAME, name).apply();
                    r.put("token", token);
                }
                call.resolve(r);
            } catch (Exception e) {
                call.reject(msg(R.string.err_read_folder, e.getMessage()), "READ", e);
            }
        }).start();
    }

    @PluginMethod
    public void rescanFolder(PluginCall call) {
        Uri tree = openTree;
        if (tree == null || !openToken.equals(call.getString("token"))) { call.reject(msg(R.string.err_folder_changed), "STALE"); return; }
        new Thread(() -> {
            try {
                if (!treeExists(tree)) { call.reject(msg(R.string.err_folder_not_found), "GONE"); return; }
                String rootId = DocumentsContract.getTreeDocumentId(tree);
                JSArray files = new JSArray();
                boolean whole = walk(tree, rootId, displayName(DocumentsContract.buildDocumentUriUsingTree(tree, rootId)), files, 0);
                JSObject r = new JSObject();
                r.put("files", files);
                r.put("partial", !whole);
                call.resolve(r);
            } catch (Exception e) {
                call.reject(msg(R.string.err_read_folder, e.getMessage()), "READ", e);
            }
        }).start();
    }

    private String displayName(Uri doc) {
        try (Cursor c = resolver().query(doc, new String[] { Document.COLUMN_DISPLAY_NAME }, null, null, null)) {
            if (c != null && c.moveToFirst() && c.getString(0) != null) return c.getString(0);
        } catch (Exception ignored) { }
        String last = doc.getLastPathSegment();
        if (last == null) return "Music";
        int i = Math.max(last.lastIndexOf('/'), last.lastIndexOf(':'));
        return i >= 0 && i < last.length() - 1 ? last.substring(i + 1) : last;
    }

    /** adds the songs in this folder and those below it to out; false = some of them could not be listed */
    private boolean walk(Uri tree, String docId, String prefix, JSArray out, int depth) {
        if (depth > 16) return true;
        boolean whole = true;
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
        String[] cols = { Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED };
        try (Cursor c = resolver().query(children, cols, null, null, null)) {
            if (c == null) return false;
            while (c.moveToNext()) {
                String id = c.getString(0), name = c.getString(1), mime = c.getString(2);
                if (id == null || name == null || name.startsWith(".")) continue;
                String path = prefix + "/" + name;
                if (Document.MIME_TYPE_DIR.equals(mime)) { whole &= walk(tree, id, path, out, depth + 1); continue; }
                int dot = name.lastIndexOf('.');
                String ext = dot < 0 ? "" : name.substring(dot + 1).toLowerCase(Locale.ROOT);
                if (!AUDIO.contains(ext) && (mime == null || !mime.startsWith("audio/"))) continue;
                JSObject f = new JSObject();
                f.put("url", DocumentsContract.buildDocumentUriUsingTree(tree, id).toString());
                f.put("path", path);
                f.put("size", c.isNull(3) ? 0 : c.getLong(3));
                f.put("mtime", c.isNull(4) ? 0 : c.getLong(4));
                out.put(f);
            }
        }
        return whole;
    }

    // ------------------------------------------------------------ the library file in the folder

    /** the library file at the folder's root (null if none) */
    private Uri libraryDoc(Uri tree) {
        String rootId = DocumentsContract.getTreeDocumentId(tree);
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, rootId);
        try (Cursor c = resolver().query(children, new String[] { Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME }, null, null, null)) {
            while (c != null && c.moveToNext()) if (LIBRARY_FILE.equals(c.getString(1))) return DocumentsContract.buildDocumentUriUsingTree(tree, c.getString(0));
        }
        return null;
    }

    @PluginMethod
    public void readLibrary(PluginCall call) {
        Uri tree = openTree;
        String want = call.getString("token");
        if (tree == null || (want != null && !want.equals(openToken))) { JSObject r = new JSObject(); r.put("data", JSObject.NULL); call.resolve(r); return; }
        new Thread(() -> {
            try {
                Uri doc = libraryDoc(tree);
                JSObject r = new JSObject();
                if (doc == null) { r.put("data", JSObject.NULL); call.resolve(r); return; }
                try (InputStream in = resolver().openInputStream(doc)) {
                    if (in == null) throw new IOException(msg(R.string.err_cannot_open));
                    ByteArrayOutputStream buf = new ByteArrayOutputStream();
                    byte[] chunk = new byte[65536];
                    for (int n; (n = in.read(chunk)) > 0; ) buf.write(chunk, 0, n);
                    r.put("data", buf.toString("UTF-8"));
                }
                call.resolve(r);
            } catch (Exception e) {
                call.reject(msg(R.string.err_read_library, e.getMessage()), "READ", e);      // the file exists but cannot be read: the web side then skips writing it this time, so nothing is overwritten
            }
        }).start();
    }

    @PluginMethod
    public void writeLibrary(PluginCall call) {
        Uri tree = openTree;
        String text = call.getString("data");
        if (tree == null) { call.reject(msg(R.string.err_no_open_folder), "NOFOLDER"); return; }
        String want = call.getString("token");
        if (want != null && !want.equals(openToken)) { call.reject(msg(R.string.err_folder_changed), "STALE"); return; }
        if (text == null) { call.reject(msg(R.string.err_no_content), "ARG"); return; }
        new Thread(() -> {
            try {
                Uri doc = libraryDoc(tree);
                if (doc == null) doc = DocumentsContract.createDocument(resolver(), DocumentsContract.buildDocumentUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree)), "application/json", LIBRARY_FILE);
                if (doc == null) throw new IOException(msg(R.string.err_create_file));
                try (java.io.OutputStream out = resolver().openOutputStream(doc, "wt")) {
                    if (out == null) throw new IOException(msg(R.string.err_cannot_open));
                    out.write(text.getBytes("UTF-8"));
                }
                call.resolve();
            } catch (SecurityException e) {
                call.reject(msg(R.string.err_write_denied), "DENIED", e);
            } catch (Exception e) {
                call.reject(msg(R.string.err_write_library, e.getMessage()), "WRITE", e);
            }
        }).start();
    }

    // ------------------------------------------------------------ reading songs

    /** an address fetched by the page → read from ContentResolver; with Range, only that part (206) */
    private WebResourceResponse serveDocument(String uri, Map<String, String> headers) {
        Map<String, String> out = new HashMap<>();
        out.put("Access-Control-Allow-Origin", "*");
        out.put("Accept-Ranges", "bytes");
        out.put("Cache-Control", "no-store");
        InputStream in = null;
        try {
            if (uri == null || !uri.startsWith("content://")) return new WebResourceResponse("text/plain", "utf-8", 400, "Bad Request", out, null);
            Uri doc = Uri.parse(uri);
            long size = -1;
            try (Cursor c = resolver().query(doc, new String[] { Document.COLUMN_SIZE }, null, null, null)) { if (c != null && c.moveToFirst() && !c.isNull(0)) size = c.getLong(0); }
            String mime = resolver().getType(doc);
            if (mime == null) mime = "application/octet-stream";
            in = resolver().openInputStream(doc);
            if (in == null) return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", out, null);
            String range = null;
            for (Map.Entry<String, String> h : headers.entrySet()) if ("range".equalsIgnoreCase(h.getKey())) range = h.getValue();
            Matcher m = range == null ? null : RANGE.matcher(range.trim());
            if (m != null && m.matches() && size > 0 && !(m.group(1).isEmpty() && m.group(2).isEmpty())) {
                long start, end;
                if (m.group(1).isEmpty()) { start = Math.max(0, size - Long.parseLong(m.group(2))); end = size - 1; }
                else { start = Long.parseLong(m.group(1)); end = m.group(2).isEmpty() ? size - 1 : Math.min(size - 1, Long.parseLong(m.group(2))); }
                if (start >= size || end < start) { in.close(); out.put("Content-Range", "bytes */" + size); return new WebResourceResponse(mime, null, 416, "Range Not Satisfiable", out, null); }
                skipFully(in, start);
                out.put("Content-Range", "bytes " + start + "-" + end + "/" + size);
                out.put("Content-Length", String.valueOf(end - start + 1));
                return new WebResourceResponse(mime, null, 206, "Partial Content", out, new Limited(in, end - start + 1));
            }
            if (size >= 0) out.put("Content-Length", String.valueOf(size));
            return new WebResourceResponse(mime, null, 200, "OK", out, in);
        } catch (Exception e) {
            if (in != null) { try { in.close(); } catch (IOException ignored) { /* nothing was handed to the page: the stream ends here either way */ } }
            return new WebResourceResponse("text/plain", "utf-8", 500, "Error", out, null);
        }
    }

    private static void skipFully(InputStream in, long n) throws IOException {
        while (n > 0) {
            long k = in.skip(n);
            if (k <= 0) { if (in.read() < 0) return; k = 1; }
            n -= k;
        }
    }

    /** read only the first n bytes */
    private static final class Limited extends FilterInputStream {
        private long left;
        Limited(InputStream in, long n) { super(in); left = n; }
        @Override public int read() throws IOException { if (left <= 0) return -1; int b = super.read(); if (b >= 0) left--; return b; }
        @Override public int read(byte[] b, int off, int len) throws IOException {
            if (left <= 0) return -1;
            int k = super.read(b, off, (int) Math.min(len, left));
            if (k > 0) left -= k;
            return k;
        }
    }

    @PluginMethod
    public void readRange(PluginCall call) {
        String url = call.getString("url");
        long offset = Math.max(0, call.getLong("offset", 0L));
        int length = call.getInt("length", -1);
        new Thread(() -> {
            try (InputStream in = resolver().openInputStream(Uri.parse(url))) {
                if (in == null) throw new IOException(msg(R.string.err_cannot_open));
                skipFully(in, offset);
                ByteArrayOutputStream buf = new ByteArrayOutputStream();
                byte[] chunk = new byte[64 * 1024];
                long left = length < 0 ? Long.MAX_VALUE : length;
                int k;
                while (left > 0 && (k = in.read(chunk, 0, (int) Math.min(chunk.length, left))) > 0) { buf.write(chunk, 0, k); left -= k; }
                JSObject r = new JSObject();
                r.put("data", Base64.encodeToString(buf.toByteArray(), Base64.NO_WRAP));
                call.resolve(r);
            } catch (Exception e) {
                call.reject(msg(R.string.err_read_file, e.getMessage()), "READ", e);
            }
        }).start();
    }

    // ------------------------------------------------------------ saving exported files
    // A WAV of tens of MB cannot cross the JS bridge in one go: saveBegin opens a temp file, saveChunk writes it piece by piece (base64),
    // saveEnd shows the system "save where" dialog and copies the temp file there once chosen → { cancelled }

    private java.io.File saveFile;
    private java.io.OutputStream saveOut;
    private String saveType;

    @PluginMethod
    public void saveBegin(PluginCall call) {
        try {
            if (saveOut != null) { try { saveOut.close(); } catch (IOException ignored) { /* left unfinished last time: discard */ } saveOut = null; }
            java.io.File dir = new java.io.File(getContext().getCacheDir(), "prostretch-export");
            java.io.File[] old = dir.listFiles();
            if (old != null) for (java.io.File f : old) f.delete();
            dir.mkdirs();
            String name = call.getString("name", "export.wav").replace('/', '_');
            saveFile = new java.io.File(dir, name);
            saveOut = new java.io.BufferedOutputStream(new java.io.FileOutputStream(saveFile));
            saveType = call.getString("type", "audio/wav");
            call.resolve();
        } catch (IOException e) {
            call.reject(msg(R.string.err_write_temp, e.getMessage()), "WRITE", e);
        }
    }

    @PluginMethod
    public void saveChunk(PluginCall call) {
        String data = call.getString("data");
        if (saveOut == null || data == null) { call.reject(msg(R.string.err_no_save), "STATE"); return; }
        try {
            saveOut.write(android.util.Base64.decode(data, android.util.Base64.DEFAULT));
            call.resolve();
        } catch (IOException | IllegalArgumentException e) {
            call.reject(msg(R.string.err_write, e.getMessage()), "WRITE", e);
        }
    }

    @PluginMethod
    public void saveEnd(PluginCall call) {
        if (saveFile == null) { call.reject(msg(R.string.err_no_save), "STATE"); return; }
        try { if (saveOut != null) saveOut.close(); } catch (IOException ignored) { /* cannot close it: the copy below will report the error */ }
        saveOut = null;
        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("audio/wav".equals(saveType) ? "audio/x-wav" : (saveType != null ? saveType : "application/octet-stream"));
        intent.putExtra(Intent.EXTRA_TITLE, saveFile.getName());
        startActivityForResult(call, intent, "onSaveTarget");
    }

    @ActivityCallback
    private void onSaveTarget(PluginCall call, ActivityResult result) {
        if (call == null) return;
        final java.io.File src = saveFile;
        saveFile = null;
        Intent data = result.getData();
        if (src == null || result.getResultCode() != Activity.RESULT_OK || data == null || data.getData() == null) {
            if (src != null) src.delete();
            JSObject r = new JSObject();
            r.put("cancelled", true);
            call.resolve(r);
            return;
        }
        final Uri target = data.getData();
        new Thread(() -> {
            try (InputStream in = new java.io.FileInputStream(src); java.io.OutputStream out = resolver().openOutputStream(target)) {
                if (out == null) throw new IOException(msg(R.string.err_open_save_location));
                byte[] buf = new byte[1 << 16];
                int n;
                while ((n = in.read(buf)) > 0) out.write(buf, 0, n);
                JSObject r = new JSObject();
                r.put("cancelled", false);
                call.resolve(r);
            } catch (Exception e) {
                call.reject(msg(R.string.err_save_failed, e.getMessage()), "WRITE", e);
            } finally {
                src.delete();
            }
        }).start();
    }

    /**
     * The corner radius of the screen's (window's) two bottom corners, in the page's pixels (dp) → { radius }. Asked from the system rather than guessed by model: Android 12 has a public API
     * (WindowInsets.getRoundedCorner). Older systems and square screens return no radius, and the page uses its own estimate.
     * Safe areas are not provided here: env(safe-area-inset-*) is accurate in Android's WebView.
     */
    @PluginMethod
    public void safeArea(PluginCall call) {
        getActivity().runOnUiThread(() -> {
            JSObject out = new JSObject();
            try {
                if (android.os.Build.VERSION.SDK_INT >= 31) {
                    android.view.WindowInsets insets = getActivity().getWindow().getDecorView().getRootWindowInsets();
                    if (insets != null) {
                        float density = getContext().getResources().getDisplayMetrics().density;
                        int r = 0;
                        for (int pos : new int[] { android.view.RoundedCorner.POSITION_BOTTOM_LEFT, android.view.RoundedCorner.POSITION_BOTTOM_RIGHT }) {
                            android.view.RoundedCorner c = insets.getRoundedCorner(pos);
                            if (c != null) r = Math.max(r, c.getRadius());
                        }
                        if (density > 0) out.put("radius", r / density);
                    }
                }
            } catch (Exception e) { /* not returned if it cannot be measured */ }
            call.resolve(out);
        });
    }

    /**
     * Haptics: the system's haptic constants (following the "touch feedback" switch in system settings, with strength set by the system and the device), rather than vibrating for some milliseconds ourselves.
     * kind is decided by the web side (haptics.js) using Apple's categories: selection / light / medium / heavy / rigid / soft / success / warning / error,
     * mapped here to the closest Android equivalent.
     */
    @PluginMethod
    public void haptic(PluginCall call) {
        String kind = call.getString("kind", "light");
        final int sdk = android.os.Build.VERSION.SDK_INT;
        final int c;
        switch (kind == null ? "light" : kind) {
            case "selection": c = sdk >= 34 ? HapticFeedbackConstants.SEGMENT_FREQUENT_TICK : HapticFeedbackConstants.CLOCK_TICK; break;
            case "soft": c = sdk >= 27 ? HapticFeedbackConstants.TEXT_HANDLE_MOVE : HapticFeedbackConstants.CLOCK_TICK; break;
            case "rigid": c = HapticFeedbackConstants.CONTEXT_CLICK; break;
            case "medium": c = HapticFeedbackConstants.VIRTUAL_KEY; break;
            case "heavy": c = HapticFeedbackConstants.LONG_PRESS; break;
            case "success": c = sdk >= 30 ? HapticFeedbackConstants.CONFIRM : HapticFeedbackConstants.CONTEXT_CLICK; break;
            case "warning":
            case "error": c = sdk >= 30 ? HapticFeedbackConstants.REJECT : HapticFeedbackConstants.LONG_PRESS; break;
            default: c = HapticFeedbackConstants.KEYBOARD_TAP; break;
        }
        getActivity().runOnUiThread(() -> { View v = getBridge() != null ? getBridge().getWebView() : null; if (v != null) v.performHapticFeedback(c); });
        call.resolve();
    }

    // ------------------------------------------------------------ native section decoding (ProStretchPcm.java)
    // pcmOpen({ url, rate }) → { id, length, rate, fileRate, frames }
    // pcmRead({ id, from, count, native, background }) → { url, frames }: nothing is decoded here, only an address is given; when the page fetches it,
    //   the samples are decoded on the WebView's loading thread (servePcm) and returned directly as binary, with no JS bridge and no temp file
    // pcmPeaks({ id, bins, from, count }) → { rms: [...] }; pcmClose({ id })
    private ProStretchPcm.Source pcmGet(String id) { synchronized (pcm) { return id == null ? null : pcm.get(id); } }

    @PluginMethod
    public void pcmOpen(PluginCall call) {
        String url = call.getString("url");
        double rate = call.getDouble("rate", 48000.0);
        if (url == null) { call.reject("BAD_URL"); return; }
        pcmSide.execute(() -> {
            try {
                ProStretchPcm.Source src = new ProStretchPcm.Source(getContext(), Uri.parse(url), rate);
                String id = java.util.UUID.randomUUID().toString();
                java.util.List<ProStretchPcm.Source> old = new java.util.ArrayList<>();
                synchronized (pcm) {
                    pcm.put(id, src);
                    while (pcm.size() > 4) { String first = pcm.keySet().iterator().next(); old.add(pcm.remove(first)); }
                }
                for (ProStretchPcm.Source o : old) o.close();
                JSObject r = new JSObject();
                r.put("id", id); r.put("length", src.length); r.put("rate", rate); r.put("fileRate", src.rate); r.put("frames", src.frames);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("DECODE", e);                      // the system cannot decode it: the web side falls back to whole-song decoding
            }
        });
    }

    @PluginMethod
    public void pcmRead(PluginCall call) {
        String id = call.getString("id");
        if (pcmGet(id) == null) { call.reject("CLOSED"); return; }
        long from = Math.round(call.getDouble("from", 0.0));
        int count = (int) Math.round(call.getDouble("count", 0.0));
        JSObject r = new JSObject();
        r.put("url", "https://localhost" + PCM_PATH + "?id=" + id + "&from=" + from + "&count=" + count
            + "&native=" + (Boolean.TRUE.equals(call.getBoolean("native", false)) ? 1 : 0) + "&bg=" + (Boolean.TRUE.equals(call.getBoolean("background", false)) ? 1 : 0));
        r.put("frames", count);
        call.resolve(r);
    }

    /** how much more the app may still allocate: its memory limit minus what is in use */
    private static long freeHeap() { Runtime rt = Runtime.getRuntime(); return rt.maxMemory() - (rt.totalMemory() - rt.freeMemory()); }

    private WebResourceResponse servePcm(Uri u) {
        Map<String, String> out = new HashMap<>();
        out.put("Access-Control-Allow-Origin", "*");
        out.put("Cache-Control", "no-store");
        try {
            ProStretchPcm.Source src = pcmGet(u.getQueryParameter("id"));
            if (src == null) return new WebResourceResponse("text/plain", "utf-8", 410, "Gone", out, null);
            long from = Long.parseLong(u.getQueryParameter("from"));
            int count = Integer.parseInt(u.getQueryParameter("count"));
            if (count <= 0 || count > 48000 * 600) return new WebResourceResponse("text/plain", "utf-8", 400, "Bad Request", out, null);
            boolean bg = "1".equals(u.getQueryParameter("bg")), fileRate = "1".equals(u.getQueryParameter("native"));
            // the samples are held as floats until the page has read them (8 bytes a frame, plus the stretch of the file they are resampled from): one request may take half of the memory
            // still free and no more, so that everything else running keeps room (a long stretch is best asked for in several requests)
            long need = 8L * count + (fileRate ? 0 : (long) (8.0 * count * src.q));
            if (need > freeHeap() / 2) {
                System.gc();                                         // what earlier requests left behind may not have been collected yet
                if (need > freeHeap() / 2) return new WebResourceResponse("text/plain", "utf-8", 503, "Out Of Memory", out, null);
            }
            ProStretchPcm.Reader rd = bg ? src.side : src.play;      // background work (BPM) uses another decoder, so the playback one's position is not disturbed
            float[][] ch;
            if (!bg) ProStretchPcm.playing.incrementAndGet();        // playback is decoding: background work makes way first (see ProStretchPcm.playing)
            try { ch = fileRate ? rd.range(from, from + count) : src.span(rd, (int) from, (int) from + count); }
            finally { if (!bg) ProStretchPcm.playing.decrementAndGet(); }
            out.put("Content-Length", String.valueOf(8L * ch[0].length));
            return new WebResourceResponse("application/octet-stream", null, 200, "OK", out, ProStretchPcm.Source.stream(ch));
        } catch (OutOfMemoryError e) {
            return new WebResourceResponse("text/plain", "utf-8", 503, "Out Of Memory", out, null);      // thrown here it would leave through the WebView's loading thread and end the app
        } catch (Exception e) {
            return new WebResourceResponse("text/plain", "utf-8", 500, "Error", out, null);
        }
    }

    @PluginMethod
    public void pcmPeaks(PluginCall call) {
        ProStretchPcm.Source src = pcmGet(call.getString("id"));
        if (src == null) { call.reject("CLOSED"); return; }
        int bins = Math.max(1, call.getInt("bins", 1024)), from = Math.max(0, call.getInt("from", 0)), count = Math.max(0, call.getInt("count", 0));
        pcmWave.execute(() -> {
            try {
                try { android.os.Process.setThreadPriority(android.os.Process.THREAD_PRIORITY_BACKGROUND); } catch (Exception ignored) {}
                double[] rms = src.peaks(bins, from, count);
                JSArray arr = new JSArray();
                for (double v : rms) arr.put(v);
                JSObject r = new JSObject(); r.put("rms", arr);
                call.resolve(r);
            } catch (Exception e) { call.reject("DECODE", e); }
        });
    }

    @PluginMethod
    public void pcmClose(PluginCall call) {
        String id = call.getString("id");
        ProStretchPcm.Source src;
        synchronized (pcm) { src = id == null ? null : pcm.remove(id); }
        if (src != null) pcmSide.execute(src::close);
        call.resolve();
    }

    private volatile Boolean appearanceDark;                  // what the page asked for last (null: nothing yet)
    /** the appearance from the page's settings (auto / light / dark): dark = whether it is actually dark now. Only the brightness of the status bar and navigation bar icons changes (the UI is not rebuilt, so a playing song is not interrupted) */
    @PluginMethod
    public void setAppearance(PluginCall call) {
        appearanceDark = Boolean.TRUE.equals(call.getBoolean("dark", false));
        Activity a = getActivity();
        if (a == null) { call.resolve(); return; }
        a.runOnUiThread(() -> { applyAppearance(); call.resolve(); });
    }
    private void applyAppearance() {
        Boolean dark = appearanceDark; Activity a = getActivity();
        if (dark == null || a == null) return;
        WindowInsetsControllerCompat c = WindowCompat.getInsetsController(a.getWindow(), a.getWindow().getDecorView());
        c.setAppearanceLightStatusBars(!dark);
        c.setAppearanceLightNavigationBars(!dark);
    }

    // ------------------------------------------------------------ stem separation (see ProStretchStems.java; methods correspond one to one with iOS's ProStretchStems.swift)
    // stemsModels() → { ids }; stemsInstall({ id, files: [{ path, url, size, sha256 }] }) (Android only takes the one with path = "model.onnx");
    //   it fails with a code: "SIZE" / "CHECKSUM" (the file is not the expected one; the message says "… mismatch", as the web's own download does), "CANCELLED", "HTTP_<status>", "BAD_FILE", "INSTALL";
    // stemsInstallState({ id }) → { got, total }; stemsInstallCancel({ id }); stemsRemoveModel({ id });
    // stemsRun({ model, url, rate, chunk, nfft, hop, sources, layout?, window?, normalized?, wave?, residual? }) → { length, block };
    // stemsPoll() → { state, message, done, total, sec, blocks: [{ index, start, count, url }] }; stemsDrop({ urls }); stemsCancel()
    private final java.util.concurrent.ExecutorService stemsWork = worker();
    private final java.util.concurrent.ExecutorService stemsFetch = worker();      // installing models: a thread of its own (tens of MB each: neither waveforms nor opening songs queue behind it)
    private volatile ProStretchStems.Job stemsJob;
    /** one model being installed: its progress, the calls that end with it, and what stops it */
    private static final class Install {
        final java.util.List<PluginCall> calls = new java.util.ArrayList<>();
        volatile long got, total; volatile boolean stop; volatile java.net.HttpURLConnection conn;
    }
    private final Map<String, Install> stemsInstalling = new HashMap<>();
    private static boolean stemsOkId(String id) { return id != null && id.matches("[A-Za-z0-9_][A-Za-z0-9._-]{0,63}"); }
    private java.io.File stemsDir() { java.io.File d = new java.io.File(getContext().getFilesDir(), "stems-models"); d.mkdirs(); return d; }
    private java.io.File stemsModel(String id) { return new java.io.File(stemsDir(), id + ".onnx"); }

    @PluginMethod
    public void stemsModels(PluginCall call) {
        JSArray ids = new JSArray();
        String[] names = stemsDir().list();
        if (names != null) for (String n : names) if (n.endsWith(".onnx")) ids.put(n.substring(0, n.length() - 5));
        JSObject r = new JSObject(); r.put("ids", ids); call.resolve(r);
    }

    @PluginMethod
    public void stemsInstallState(PluginCall call) {
        Install v; synchronized (stemsInstalling) { v = stemsInstalling.get(call.getString("id", "")); }
        JSObject r = new JSObject(); r.put("got", v == null ? 0 : v.got); r.put("total", v == null ? 0 : v.total); call.resolve(r);
    }

    @PluginMethod
    public void stemsRemoveModel(PluginCall call) {
        String id = call.getString("id");
        if (!stemsOkId(id)) { call.reject("BAD_ID"); return; }
        stemsModel(id).delete(); call.resolve();
    }

    @PluginMethod
    public void stemsInstall(PluginCall call) {
        String id = call.getString("id"); JSArray files = call.getArray("files");
        if (!stemsOkId(id) || files == null || files.length() == 0) { call.reject("BAD_ARGS"); return; }
        final Install job;
        synchronized (stemsInstalling) {
            Install cur = stemsInstalling.get(id);
            if (cur != null) { cur.calls.add(call); return; }      // this model is already on its way: the call ends with that install
            job = new Install(); job.calls.add(call); stemsInstalling.put(id, job);
        }
        stemsFetch.execute(() -> {
            String err; Exception cause = null;
            try { err = stemsFetchModel(id, files, job); } catch (Exception e) { err = job.stop ? "CANCELLED" : "INSTALL"; cause = e; }
            java.util.List<PluginCall> calls;
            synchronized (stemsInstalling) { stemsInstalling.remove(id); calls = new java.util.ArrayList<>(job.calls); }
            // the message for a file that is not the expected one reads like the web's own download ("size mismatch" / "checksum mismatch"): the page tells this case from a failed download by it
            String text = "SIZE".equals(err) ? "size mismatch" : "CHECKSUM".equals(err) ? "checksum mismatch" : err;
            for (PluginCall c : calls) { if (err == null) c.resolve(); else c.reject(text, err, cause); }
        });
    }

    /** put the "model.onnx" of files in place as model id, checking its size and SHA-256 → null, or the code of what went wrong */
    private String stemsFetchModel(String id, JSArray files, Install job) throws Exception {
        java.io.File tmp = new java.io.File(getContext().getCacheDir(), "stems-install-" + id + ".part");
        java.net.HttpURLConnection c = null;
        try {
            org.json.JSONObject f = null;
            for (int i = 0; i < files.length(); i++) { org.json.JSONObject x = files.getJSONObject(i); if ("model.onnx".equals(x.optString("path"))) f = x; }
            if (f == null) return "BAD_FILE";
            Uri u = Uri.parse(f.getString("url")); long want = f.optLong("size", 0); String sum = f.optString("sha256", "");
            job.total = want;
            java.io.InputStream in;
            // https downloads as usual; https://localhost/… is a file shipped inside the app (the bundled model), read straight from the package
            if ("https".equals(u.getScheme()) && "localhost".equals(u.getHost())) { String path = u.getPath(); if (path == null || path.contains("..")) return "BAD_FILE"; in = getContext().getAssets().open("public" + path); }
            else if ("https".equals(u.getScheme())) {
                c = (java.net.HttpURLConnection) new java.net.URL(u.toString()).openConnection(); c.setConnectTimeout(20000); c.setReadTimeout(30000);
                job.conn = c;
                if (job.stop) return "CANCELLED";
                if (c.getResponseCode() != 200) return "HTTP_" + c.getResponseCode();
                in = c.getInputStream();
            }
            else return "BAD_FILE";
            java.security.MessageDigest md = java.security.MessageDigest.getInstance("SHA-256"); long got = 0;
            try (java.io.InputStream src = in; java.io.FileOutputStream out = new java.io.FileOutputStream(tmp)) {
                byte[] buf = new byte[1 << 16];
                for (int n; !job.stop && (n = src.read(buf)) > 0; ) { out.write(buf, 0, n); md.update(buf, 0, n); got += n; job.got = got; if (want > 0 && got > want + 1024) return "SIZE"; }
            }
            if (job.stop) return "CANCELLED";
            if (want > 0 && got != want) return "SIZE";
            if (!sum.isEmpty()) { StringBuilder hex = new StringBuilder(); for (byte b : md.digest()) hex.append(String.format("%02x", b)); if (!hex.toString().equalsIgnoreCase(sum)) return "CHECKSUM"; }
            java.io.File dst = stemsModel(id); dst.delete();
            return tmp.renameTo(dst) ? null : "INSTALL";
        } finally { tmp.delete(); if (c != null) c.disconnect(); }
    }

    /** stemsInstallCancel({ id }): give up installing this model; its stemsInstall then fails with code "CANCELLED" */
    @PluginMethod
    public void stemsInstallCancel(PluginCall call) {
        Install job; synchronized (stemsInstalling) { job = stemsInstalling.get(call.getString("id", "")); }
        if (job != null) stemsStop(job);
        call.resolve();
    }
    /** the copy loop sees the flag at its next piece; a download waiting on the network is woken by closing its connection (on a thread that may touch the network) */
    private static void stemsStop(Install job) {
        job.stop = true;
        final java.net.HttpURLConnection c = job.conn;
        if (c != null) new Thread(c::disconnect).start();
    }

    @PluginMethod
    public void stemsRun(PluginCall call) {
        String id = call.getString("model"), url = call.getString("url");
        if (!stemsOkId(id) || url == null || !stemsModel(id).exists()) { call.reject("BAD_ARGS"); return; }
        ProStretchStems.Job cur = stemsJob;
        if (cur != null && "running".equals(cur.state)) { call.reject("BUSY"); return; }
        final ProStretchStems.Codec codec;
        try { codec = new ProStretchStems.Codec(call.getString("layout", "scnet"), call.getInt("nfft", 4096), call.getInt("hop", 1024), call.getInt("chunk", 0), call.getInt("sources", 0), call.getString("window"), call.getBoolean("normalized")); }
        catch (Exception e) { call.reject("BAD_MODEL"); return; }
        final boolean wave = Boolean.TRUE.equals(call.getBoolean("wave", false)), residual = Boolean.TRUE.equals(call.getBoolean("residual", false));
        final double rate = call.getDouble("rate", 44100.0);
        final float headroom = (float) Math.max(1.0, Math.min(8.0, call.getDouble("headroom", 1.0)));      // headroom when storing stems; how much was used is reported back in the result (scale)
        final ProStretchStems.Job job = new ProStretchStems.Job(); stemsJob = job;
        ProStretchStems.rest = Math.max(0, call.getDouble("rest", 0.0));
        stemsWork.execute(() -> {
            ProStretchPcm.Source src = null;
            try {
                src = new ProStretchPcm.Source(getContext(), Uri.parse(url), rate);
                if (src.length <= 0) throw new java.io.IOException("EMPTY");
                JSObject r = new JSObject(); r.put("length", src.length); r.put("block", codec.chunk / 2); r.put("scale", (double) headroom); call.resolve(r);
                final ProStretchPcm.Source s = src;
                boolean ok = ProStretchStems.separate(stemsModel(id), src.length, codec, wave, residual, headroom, (st, n) -> s.span(s.side, st, st + n), job);
                synchronized (job) { job.state = ok ? "done" : "stopped"; }
            } catch (Throwable e) {
                synchronized (job) { boolean first = "running".equals(job.state) && job.done == 0 && job.pending.isEmpty(); job.state = "error"; job.message = String.valueOf(e.getMessage()); if (first) { try { call.reject("DECODE", new Exception(e)); } catch (Exception ignored) {} } }
            } finally { if (src != null) src.close(); }
        });
    }

    /** nobody is left to collect this separation (its page is gone): stop it and let go of the blocks it has finished */
    private void stemsAbandon() {
        ProStretchStems.Job j = stemsJob;
        if (j == null) return;
        j.stop = true;
        synchronized (j) { j.blocks.clear(); j.pending.clear(); }
    }

    @PluginMethod
    public void stemsPoll(PluginCall call) {
        ProStretchStems.Job j = stemsJob; JSObject r = new JSObject(); JSArray blocks = new JSArray();
        if (j == null) { r.put("state", "idle"); r.put("blocks", blocks); call.resolve(r); return; }
        synchronized (j) {
            for (int[] b : j.pending) { JSObject o = new JSObject(); o.put("index", b[0]); o.put("start", b[1]); o.put("count", b[2]); o.put("url", "https://localhost" + STEMS_PATH + b[0]); blocks.put(o); }
            j.pending.clear();
            r.put("state", j.state); r.put("message", j.message); r.put("done", j.done); r.put("total", j.total); r.put("sec", (System.nanoTime() - j.t0) / 1e9); r.put("blocks", blocks);
        }
        call.resolve(r);
    }

    private WebResourceResponse serveStems(Uri u) {
        Map<String, String> out = new HashMap<>();
        out.put("Access-Control-Allow-Origin", "*"); out.put("Cache-Control", "no-store");
        try {
            ProStretchStems.Job j = stemsJob; byte[] bytes = null;
            int k = Integer.parseInt(u.getLastPathSegment());
            if (j != null) synchronized (j) { bytes = j.blocks.get(k); }
            if (bytes == null) return new WebResourceResponse("text/plain", "utf-8", 410, "Gone", out, null);
            out.put("Content-Length", String.valueOf(bytes.length));
            return new WebResourceResponse("application/octet-stream", null, 200, "OK", out, new java.io.ByteArrayInputStream(bytes));
        } catch (Exception e) { return new WebResourceResponse("text/plain", "utf-8", 500, "Error", out, null); }
    }

    @PluginMethod
    public void stemsDrop(PluginCall call) {
        ProStretchStems.Job j = stemsJob; JSArray urls = call.getArray("urls");
        if (j != null && urls != null) synchronized (j) { for (int i = 0; i < urls.length(); i++) { try { j.blocks.remove(Integer.parseInt(Uri.parse(urls.getString(i)).getLastPathSegment())); } catch (Exception ignored) {} } }
        call.resolve();
    }

    // ---------------------------------------------------------------- audio controls on the notification / lock screen (ProStretchMediaService.java)
    private String lastArtId = "";
    /** keys pressed on the system → this UI's page */
    private final ProStretchMediaService.Sink mediaSink = (action, pos) -> { try { bridge.triggerWindowJSEvent("prostretchmedia", "{\"action\":\"" + action + "\",\"position\":" + pos + "}"); } catch (RuntimeException e) { /* the page is gone */ } };
    /** nowPlaying({ title, artist, album, duration, position, rate, playing, artId, art }): art is the cover as a data: URL, only included when artId changes */
    @PluginMethod
    public void nowPlaying(PluginCall call) {
        android.graphics.Bitmap cover = null; boolean given = false;
        String artId = call.getString("artId", ""), art = call.getString("art", null);
        if (!artId.equals(lastArtId)) {
            given = true; lastArtId = artId;
            if (art != null) {
                try {
                    int comma = art.indexOf(',');
                    byte[] raw = Base64.decode(comma >= 0 ? art.substring(comma + 1) : art, Base64.DEFAULT);
                    cover = android.graphics.BitmapFactory.decodeByteArray(raw, 0, raw.length);
                } catch (RuntimeException e) { cover = null; }
            }
        }
        ProStretchMediaService.update(getContext(), mediaSink, call.getString("title", ""), call.getString("artist", ""), call.getString("album", ""),
            Math.round(call.getDouble("duration", 0.0) * 1000), Math.round(call.getDouble("position", 0.0) * 1000), call.getDouble("rate", 1.0).floatValue(),
            Boolean.TRUE.equals(call.getBoolean("playing", false)), cover, given);
        call.resolve();
    }
    @PluginMethod
    public void nowPlayingStop(PluginCall call) { lastArtId = ""; ProStretchMediaService.clear(getContext()); call.resolve(); }

    // ---------------------------------------------------------------- diagnostic log (ProStretchLog.java)
    @PluginMethod
    public void logAdd(PluginCall call) { ProStretchLog.add("web  " + call.getString("text", "")); call.resolve(); }
    @PluginMethod
    public void logRead(PluginCall call) { JSObject r = new JSObject(); r.put("text", ProStretchLog.read()); call.resolve(r); }
    @PluginMethod
    public void logClear(PluginCall call) { ProStretchLog.clear(); call.resolve(); }
    /** logSession({ state: "start" | "hide" }): start returns { abnormal: "page" | "app" | null, background, reason }.
     *  background is always false here: an app reclaimed while off screen is not reported as abnormal in the first place (see ProStretchLog.install) */
    @PluginMethod
    public void logSession(PluginCall call) {
        JSObject r = new JSObject();
        if ("start".equals(call.getString("state", "start"))) {
            String page = ProStretchLog.pageGone, app = ProStretchLog.appGone;
            ProStretchLog.pageGone = null; ProStretchLog.appGone = null;
            r.put("abnormal", page != null ? "page" : app != null ? "app" : JSObject.NULL);
            r.put("background", false);
            r.put("reason", page != null ? page : app != null ? app : "");
        }
        call.resolve(r);
    }

    /** where playback was last (a small piece of JSON from the web side): kept only in the app process's memory. After the web process dies and the UI is rebuilt, the new page asks for it */
    private static volatile String playSession;
    @PluginMethod
    public void sessionPut(PluginCall call) { String j = call.getString("json", null); playSession = j != null && j.length() < 4096 ? j : null; call.resolve(); }
    @PluginMethod
    public void sessionTake(PluginCall call) { JSObject r = new JSObject(); String j = playSession; r.put("json", j != null ? j : JSObject.NULL); call.resolve(r); }

    @PluginMethod
    public void stemsRest(PluginCall call) { ProStretchStems.rest = Math.max(0, call.getDouble("factor", 0.0)); call.resolve(); }

    @PluginMethod
    public void stemsCancel(PluginCall call) { ProStretchStems.Job j = stemsJob; if (j != null) j.stop = true; call.resolve(); }
}
