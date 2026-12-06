// ProStretchPcm.java — native section decoding (Android). Does the same as the iOS side (ProStretchPcm in ProStretchFolderPlugin.swift):
// the song is never decoded whole into memory; only the page the web side wants to play is decoded; BPM measurement and waveforms also read from here section by section.
//
// Decoding uses the system's MediaExtractor + MediaCodec (MP3, AAC / m4a, FLAC, WAV, OGG…, whatever the device supports).
// One Reader = one decoder, remembering "the next sample out is which sample of the whole song":
//   · reading forwards (page after page during playback, BPM, waveforms): the decoder runs on without seeking, so pages join to the exact sample;
//   · jumping (seeking): seek to a keyframe a little before the target, decode from there and drop the extra (the decoder's first frames are inaccurate).
//     Which sample it lands on follows the timestamps reported by the decoder.
// A Source has three Readers, each with a decoder of its own, so they never disturb each other's position:
//   play (playback, by page), side (BPM measurement and stem separation) and wave (the progress waveform). A Reader opens its decoder on first use.
// When the file's sample rate differs from the sound card's it resamples here (the same windowed sinc as player/audio/chunked.js and the iOS side: 32 points, 512 steps, Blackman window):
// each output sample looks only at nearby original samples, so paged and whole-song results are identical, with no step at the seams.
package studio.stretch.prostretch;

import android.content.Context;
import android.media.AudioFormat;
import android.media.MediaCodec;
import android.media.MediaExtractor;
import android.media.MediaFormat;
import android.net.Uri;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;

final class ProStretchPcm {
    private ProStretchPcm() {}
    static final int TAPS = 32, PHASES = 512;
    private static final long PREROLL_US = 300_000;        // when jumping, start decoding this far before the target (dropping what comes before)
    private static final long TIMEOUT_US = 10_000;
    /** how many requests the playback path is decoding. Background work (waveforms, BPM) waits while it is not 0: phones have few cores, and decoding together would slow playback down */
    static final java.util.concurrent.atomic.AtomicInteger playing = new java.util.concurrent.atomic.AtomicInteger();
    private static final int MP3_PREROLL = 12, MP3_SETTLE = 10;   // MP3 jumps: decode from 12 frames before the target; the first 10 cannot borrow earlier data and are unusable

    /** The position of every MP3 frame in the file. The system seeks MP3 by estimating from the bitrate (VBR can be off by tens of ms), so frames are counted here,
     *  and a jump makes the system read from the start of a frame as if it were the start of the file, landing on the exact sample */
    static final class Mp3Index {
        long[] off = new long[4096]; int count; int spf; long end;
        private static final int[] BR1 = {0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320};
        private static final int[] BR2 = {0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160};
        private static final int[] SR = {44100, 48000, 32000};
        private static final int MASK = 0xFFFE0C00;      // sync word, version, layer, sample rate: the same for every frame in a file
        private final java.nio.channels.FileChannel ch; private final long size;
        private final ByteBuffer win = ByteBuffer.allocate(1 << 18); private long winAt = -1; private int winLen;

        private Mp3Index(java.nio.channels.FileChannel ch) throws IOException { this.ch = ch; size = ch.size(); }
        private boolean fill(long at, int need) throws IOException {
            if (at < 0 || at + need > size) return false;
            if (winAt >= 0 && at >= winAt && at + need <= winAt + winLen) return true;
            win.clear(); int got = 0;
            while (win.hasRemaining()) { int r = ch.read(win, at + got); if (r <= 0) break; got += r; }
            winAt = at; winLen = got;
            return got >= need;
        }
        private int b(long at) { return win.get((int) (at - winAt)) & 0xFF; }
        private int head(long at) throws IOException { return fill(at, 4) ? (b(at) << 24) | (b(at + 1) << 16) | (b(at + 2) << 8) | b(at + 3) : 0; }
        /** how many bytes this frame header takes; 0 if it is not an MPEG Layer III header */
        private static int frameSize(int h) {
            if ((h & 0xFFE00000) != 0xFFE00000) return 0;
            int ver = (h >>> 19) & 3, layer = (h >>> 17) & 3, br = (h >>> 12) & 15, sr = (h >>> 10) & 3, pad = (h >>> 9) & 1;
            if (ver == 1 || layer != 1 || br == 0 || br == 15 || sr == 3) return 0;
            int rate = SR[sr] >> (ver == 3 ? 0 : ver == 2 ? 1 : 2), kbps = ver == 3 ? BR1[br] : BR2[br];
            return (ver == 3 ? 144000 : 72000) * kbps / rate + pad;
        }
        static Mp3Index scan(java.nio.channels.FileChannel ch) {
            try {
                Mp3Index x = new Mp3Index(ch);
                long at = 0;
                while (x.fill(at, 10) && x.b(at) == 'I' && x.b(at + 1) == 'D' && x.b(at + 2) == '3')        // a leading ID3 tag (covers and the like)
                    at += 10 + ((x.b(at + 5) & 0x10) != 0 ? 10 : 0) + ((x.b(at + 6) & 0x7F) << 21 | (x.b(at + 7) & 0x7F) << 14 | (x.b(at + 8) & 0x7F) << 7 | (x.b(at + 9) & 0x7F));
                int first = 0;
                for (long lim = at + (1 << 17); at < lim; at++) {                                           // first frame: the frame right after it must match as well
                    int h = x.head(at), n = frameSize(h);
                    if (n > 0) { int h2 = x.head(at + n); if (frameSize(h2) > 0 && (h2 & MASK) == (h & MASK)) { first = h; break; } }
                    if (at + 4 > x.size) break;
                }
                if (first == 0) return null;
                int ver = (first >>> 19) & 3;
                x.spf = ver == 3 ? 1152 : 576;
                // if the first frame is a Xing / Info / VBRI information frame (no audio inside), it does not count
                boolean mono = ((first >>> 6) & 3) == 3;
                int tag = 4 + (ver == 3 ? (mono ? 17 : 32) : (mono ? 9 : 17));
                if (x.fill(at, 48)) {
                    for (int t : new int[] { tag, 36 }) {
                        if (!x.fill(at, t + 4)) continue;
                        String w = "" + (char) x.b(at + t) + (char) x.b(at + t + 1) + (char) x.b(at + t + 2) + (char) x.b(at + t + 3);
                        if (w.equals("Xing") || w.equals("Info") || w.equals("VBRI")) { at += frameSize(first); break; }
                    }
                }
                while (true) {
                    int h = x.head(at), n = (h & MASK) == (first & MASK) ? frameSize(h) : 0;
                    if (n == 0) {                                                                           // something else in between: search a short way forward
                        long found = -1;
                        for (long a = at + 1; a < at + 8192 && a + 4 <= x.size; a++) {
                            int g = x.head(a), m = (g & MASK) == (first & MASK) ? frameSize(g) : 0;
                            if (m > 0) { int g2 = x.head(a + m); if ((g2 & MASK) == (first & MASK) && frameSize(g2) > 0) { found = a; break; } }
                        }
                        if (found < 0) break;
                        at = found; continue;
                    }
                    if (at + n > x.size) break;
                    if (x.count == x.off.length) x.off = java.util.Arrays.copyOf(x.off, x.count * 2);
                    x.off[x.count++] = at; at += n;
                }
                x.end = at;
                return x.count >= 20 ? x : null;
            } catch (Exception e) { return null; }
        }
    }

    /** one decoder: reading forwards without seeking */
    static final class Reader {
        private final Context ctx; private final Uri uri;
        private final Mp3Index idx; private android.os.ParcelFileDescriptor pfd;      // MP3: seek by frame (see Mp3Index)
        private volatile boolean dead; private long validFrom;                // what is decoded before this is unusable (the first frames right after an MP3 jump)
        private MediaExtractor ex; private MediaCodec codec;
        private int rate, channels, encoding = AudioFormat.ENCODING_PCM_16BIT;
        private long pos = -1;                 // which sample of the whole song the decoder outputs next; -1 = not known yet (just seeked)
        private boolean inputDone, outputDone;
        // the last short stretch decoded (ending at pos): when the next request reaches back a little (resampling needs a dozen or so samples before,
        // or the previous request used only the first half of a block) take it from here without seeking
        private static final int HIST = 16384;
        private final float[][] hist = new float[][] { new float[HIST], new float[HIST] };
        private int histLen;
        private float[][] blk; private long blkAt; private int blkLen;      // the block just decoded
        private short[] rawS; private float[] rawF;

        boolean background;                    // background use: make way for playback
        Reader(Context ctx, Uri uri, Mp3Index idx) { this.ctx = ctx; this.uri = uri; this.idx = idx; }

        /** Open the decoder and decode the first block. The container only says what is stored; the sample rate and channel count the decoder really delivers
         *  come with its output format, ahead of the first block (HE-AAC: the container gives the core rate, the decoder delivers twice that). Every position here counts in delivered samples */
        private void open() throws IOException {
            openAt(0);
            if (!next()) { boolean closed = dead; stop(); throw new IOException(closed ? "closed" : "nothing decoded"); }
        }
        private void openAt(int k) throws IOException {
            try {
                ex = new MediaExtractor();
                if (idx != null) {
                    if (pfd == null) pfd = ctx.getContentResolver().openFileDescriptor(uri, "r");
                    if (pfd == null) throw new IOException("cannot open");
                    ex.setDataSource(pfd.getFileDescriptor(), idx.off[k], idx.end - idx.off[k]);
                } else ex.setDataSource(ctx, uri, null);
                int track = -1; MediaFormat fmt = null;
                for (int i = 0; i < ex.getTrackCount(); i++) {
                    MediaFormat f = ex.getTrackFormat(i);
                    String mime = f.getString(MediaFormat.KEY_MIME);
                    if (mime != null && mime.startsWith("audio/")) { track = i; fmt = f; break; }
                }
                if (track < 0) throw new IOException("no audio track");
                ex.selectTrack(track);
                rate = fmt.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                channels = fmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                codec = MediaCodec.createDecoderByType(fmt.getString(MediaFormat.KEY_MIME));
                codec.configure(fmt, null, null, 0);
                codec.start();
            } catch (IOException | RuntimeException e) { stop(); throw e; }       // the system cannot decode this file: give back what was opened so far
            pos = idx != null ? (long) k * idx.spf : 0; validFrom = k > 0 ? pos + (long) MP3_SETTLE * idx.spf : 0;
            inputDone = outputDone = false; histLen = 0; blkLen = 0;
        }
        private void stop() {
            try { if (codec != null) codec.stop(); } catch (Exception ignored) {}      // a decoder that never started refuses to stop: it is still released below
            try { if (codec != null) codec.release(); } catch (Exception ignored) {}
            try { if (ex != null) ex.release(); } catch (Exception ignored) {}
            codec = null; ex = null; histLen = 0; blkLen = 0; pos = -1;
        }
        void close() {
            dead = true;                                      // raise the flag first: the decode in progress sees it and stops (see next), so taking the lock below does not wait for it to finish
            synchronized (this) { stop(); closeFd(); }
        }
        private void closeFd() {
            try { if (pfd != null) pfd.close(); } catch (Exception ignored) {}
            pfd = null;
        }
        private void seekTo(long frame) throws IOException {
            if (idx != null) { stop(); openAt((int) Math.max(0, Math.min(idx.count - 1, frame / idx.spf - MP3_PREROLL))); return; }
            long us = Math.max(0, frame * 1_000_000L / rate - PREROLL_US);
            ex.seekTo(us, MediaExtractor.SEEK_TO_PREVIOUS_SYNC);
            codec.flush();
            pos = -1; inputDone = outputDone = false; histLen = 0; blkLen = 0;
        }

        /**
         * Surround → stereo, the same fold-down as the page's downmixGains (player/core.js): ITU-R BS.775 (L′ = L + 0.7071·C + 0.7071·Ls, the LFE left out),
         * each side divided by the sum of its coefficients so it never peaks above the loudest channel going into it.
         * MediaCodec hands the channels out in the WAVE order: 3 = L R C, 4 = L R Ls Rs, 5 = L R C Ls Rs, 6 = 5.1, 8 = 7.1.
         * One of f (float samples) and s (16-bit samples) is given. false = no agreed layout for this channel count: the caller takes the first two channels.
         */
        private static boolean foldDown(float[] f, short[] s, int ch, int n, float[] l, float[] r) {
            final int c = ch == 3 || ch >= 5 ? 2 : -1, s1 = ch == 4 ? 2 : ch == 5 ? 3 : ch == 6 || ch == 8 ? 4 : -1, s2 = ch == 8 ? 6 : -1;
            if (ch != 3 && ch != 4 && ch != 5 && ch != 6 && ch != 8) return false;
            final float k = 0.70710678f, sum = 1 + (c >= 0 ? k : 0) + (s1 >= 0 ? k : 0) + (s2 >= 0 ? k : 0);
            final float unit = f != null ? 1f : 1f / 32768f, g0 = unit / sum, g = unit * k / sum;
            for (int i = 0, j = 0; i < n; i++, j += ch) {
                float a = g0 * (f != null ? f[j] : s[j]), b = g0 * (f != null ? f[j + 1] : s[j + 1]);
                if (c >= 0) { float x = g * (f != null ? f[j + c] : s[j + c]); a += x; b += x; }
                if (s1 >= 0) { a += g * (f != null ? f[j + s1] : s[j + s1]); b += g * (f != null ? f[j + s1 + 1] : s[j + s1 + 1]); }
                if (s2 >= 0) { a += g * (f != null ? f[j + s2] : s[j + s2]); b += g * (f != null ? f[j + s2 + 1] : s[j + s2 + 1]); }
                l[i] = a; r[i] = b;
            }
            return true;
        }
        /** decode the next block (blk / blkAt / blkLen, also recorded in hist). Returns false at the end */
        private boolean next() {
            MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
            if (background) { try { for (int w = 0; playing.get() > 0 && w < 400; w++) Thread.sleep(5); } catch (InterruptedException e) { Thread.currentThread().interrupt(); } }
            for (int guard = 0; guard < 20000 && !outputDone; guard++) {
                if (dead) return false;                       // this song was closed (song change): stop right away, do not keep the file closing waiting
                // keep feeding while there are free input slots (no waiting): the decoder decodes on its own thread while this side takes output, faster than feeding one block and waiting
                while (!inputDone) {
                    int in = codec.dequeueInputBuffer(0);
                    if (in < 0) break;
                    ByteBuffer buf = codec.getInputBuffer(in);
                    int n = buf == null ? -1 : ex.readSampleData(buf, 0);
                    if (n < 0) { codec.queueInputBuffer(in, 0, 0, 0, MediaCodec.BUFFER_FLAG_END_OF_STREAM); inputDone = true; }
                    else { codec.queueInputBuffer(in, 0, n, ex.getSampleTime(), 0); ex.advance(); }
                }
                int out = codec.dequeueOutputBuffer(info, TIMEOUT_US);
                if (out == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    MediaFormat f = codec.getOutputFormat();
                    if (f.containsKey(MediaFormat.KEY_SAMPLE_RATE)) rate = f.getInteger(MediaFormat.KEY_SAMPLE_RATE);
                    if (f.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) channels = f.getInteger(MediaFormat.KEY_CHANNEL_COUNT);
                    encoding = f.containsKey(MediaFormat.KEY_PCM_ENCODING) ? f.getInteger(MediaFormat.KEY_PCM_ENCODING) : AudioFormat.ENCODING_PCM_16BIT;
                    continue;
                }
                if (out < 0) continue;
                if ((info.flags & MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) outputDone = true;
                int n = 0;
                if (info.size > 0) {
                    ByteBuffer b = codec.getOutputBuffer(out);
                    if (b != null) {
                        b.position(info.offset); b.limit(info.offset + info.size); b.order(ByteOrder.nativeOrder());
                        boolean flt = encoding == AudioFormat.ENCODING_PCM_FLOAT;
                        int ch = Math.max(1, channels), bytes = flt ? 4 : 2;
                        n = info.size / (bytes * ch);
                        float[][] held = blk;
                        if (held == null || held[0].length < n) held = blk = new float[][] { new float[Math.max(n, 4096)], new float[Math.max(n, 4096)] };
                        // copy the whole block into an array first, then split left / right: taking samples one by one from the buffer is several times slower
                        float[] l = held[0], r = held[1];
                        if (flt) {
                            if (rawF == null || rawF.length < n * ch) rawF = new float[n * ch];
                            b.asFloatBuffer().get(rawF, 0, n * ch);
                            if (ch == 1) { System.arraycopy(rawF, 0, l, 0, n); System.arraycopy(rawF, 0, r, 0, n); }
                            else if (!foldDown(rawF, null, ch, n, l, r)) for (int i = 0, j = 0; i < n; i++, j += ch) { l[i] = rawF[j]; r[i] = rawF[j + 1]; }
                        } else {
                            if (rawS == null || rawS.length < n * ch) rawS = new short[n * ch];
                            b.asShortBuffer().get(rawS, 0, n * ch);
                            final float k = 1f / 32768f;
                            if (ch == 1) for (int i = 0; i < n; i++) l[i] = r[i] = rawS[i] * k;
                            else if (!foldDown(null, rawS, ch, n, l, r)) for (int i = 0, j = 0; i < n; i++, j += ch) { l[i] = rawS[j] * k; r[i] = rawS[j + 1] * k; }
                        }
                    }
                }
                if (pos < 0) pos = Math.round(info.presentationTimeUs * (double) rate / 1e6);     // just seeked: which sample this block starts at, from its timestamp
                codec.releaseOutputBuffer(out, false);
                if (n > 0) {
                    blkAt = pos; blkLen = n; pos += n;
                    // record in hist (keeping only the last HIST)
                    int keep = Math.min(n, HIST), drop = Math.max(0, histLen + keep - HIST);
                    for (int c = 0; c < 2; c++) {
                        if (drop > 0) System.arraycopy(hist[c], drop, hist[c], 0, histLen - drop);
                        System.arraycopy(blk[c], n - keep, hist[c], histLen - drop, keep);
                    }
                    histLen = histLen - drop + keep;
                    return true;
                }
            }
            return false;
        }

        /** samples [from, to) at the file's own sample rate, left and right (zero beyond both ends) */
        synchronized float[][] range(long from, long to) throws IOException {
            if (dead) throw new IOException("closed");
            if (codec == null) open();
            int n = (int) Math.max(0, to - from);
            float[][] out = new float[][] { new float[n], new float[n] };
            if (n == 0) return out;
            long start = Math.max(0, from);
            // read forwards if it connects: the requested start is in the stretch just decoded, or not far ahead of the decoder (under two seconds); otherwise seek
            boolean ok = pos >= 0 && start >= Math.max(pos - histLen, validFrom) && start - pos < 2L * rate;
            if (!ok) seekTo(start);
            if (histLen > 0 && pos >= 0) {
                long hs = pos - histLen, a = Math.max(start, hs), b = Math.min(to, pos);
                if (b > a) { System.arraycopy(hist[0], (int) (a - hs), out[0], (int) (a - from), (int) (b - a)); System.arraycopy(hist[1], (int) (a - hs), out[1], (int) (a - from), (int) (b - a)); }
            }
            while (pos < 0 || pos < to) {
                if (!next()) break;                           // the file has ended: leave zeros after it
                long a = Math.max(start, blkAt), b = Math.min(to, blkAt + blkLen);
                if (b > a) { System.arraycopy(blk[0], (int) (a - blkAt), out[0], (int) (a - from), (int) (b - a)); System.arraycopy(blk[1], (int) (a - blkAt), out[1], (int) (a - from), (int) (b - a)); }
            }
            return out;
        }
        synchronized int rate() throws IOException { if (dead) throw new IOException("closed"); if (codec == null) open(); return rate; }
    }

    /** an open song */
    static final class Source {
        final Reader play, side, wave; final Mp3Index index;          // playback; BPM measurement and stem separation; the progress waveform
        final int rate; final long frames; final double outRate, q; final int length;
        private final float[] table;      // resampling coefficient table; null when no resampling is needed

        Source(Context ctx, Uri uri, double outRate) throws IOException {
            MediaExtractor probe = new MediaExtractor();
            long durUs = 0; int r = 0; String kind = null;
            try {
                probe.setDataSource(ctx, uri, null);
                for (int i = 0; i < probe.getTrackCount(); i++) {
                    MediaFormat f = probe.getTrackFormat(i);
                    String mime = f.getString(MediaFormat.KEY_MIME);
                    if (mime != null && mime.startsWith("audio/")) { kind = mime; r = f.getInteger(MediaFormat.KEY_SAMPLE_RATE); durUs = f.containsKey(MediaFormat.KEY_DURATION) ? f.getLong(MediaFormat.KEY_DURATION) : 0; break; }
                }
            } finally { probe.release(); }
            if (r <= 0 || durUs <= 0) throw new IOException("no audio");
            Mp3Index idx = null;
            if ("audio/mpeg".equals(kind)) {
                try (android.os.ParcelFileDescriptor fd = ctx.getContentResolver().openFileDescriptor(uri, "r");
                     java.io.FileInputStream in = new java.io.FileInputStream(fd.getFileDescriptor())) { idx = Mp3Index.scan(in.getChannel()); }
                catch (Exception e) { idx = null; }
            }
            index = idx; play = new Reader(ctx, uri, idx); side = new Reader(ctx, uri, idx); wave = new Reader(ctx, uri, idx); side.background = wave.background = true;
            int delivered;
            try { delivered = play.rate(); } catch (IOException | RuntimeException e) { close(); throw e; }
            rate = delivered;                                     // the sample rate the decoder actually delivers (HE-AAC and the like differ from what the container says)
            frames = idx != null ? (long) idx.count * idx.spf : Math.round(durUs * (double) rate / 1e6);
            this.outRate = outRate; q = rate / outRate;
            length = (int) Math.floor(frames / q);
            if (Math.abs(rate - outRate) < 0.5) table = null;
            else {
                double cut = Math.min(1.0, 1.0 / q) * 0.94, half = TAPS / 2.0;
                table = new float[PHASES * TAPS];
                for (int p = 0; p < PHASES; p++) {
                    double frac = (double) p / PHASES, sum = 0;
                    for (int k = 0; k < TAPS; k++) {
                        double x = k - half + 1 - frac;
                        double w = 0.42 + 0.5 * Math.cos(Math.PI * x / half) + 0.08 * Math.cos(2 * Math.PI * x / half);
                        double s = x == 0 ? 1 : Math.sin(Math.PI * cut * x) / (Math.PI * cut * x);
                        double v = Math.abs(x) >= half ? 0 : cut * s * w;
                        table[p * TAPS + k] = (float) v; sum += v;
                    }
                    for (int k = 0; k < TAPS; k++) table[p * TAPS + k] /= (float) sum;
                }
            }
        }
        void close() { play.close(); side.close(); wave.close(); }

        /** samples [n0, n1) at the requested sample rate */
        float[][] span(Reader rd, int n0, int n1) throws IOException {
            int n = Math.max(0, n1 - n0);
            if (table == null) return rd.range(n0, n1);
            int half = TAPS / 2;
            long s0 = (long) Math.floor(n0 * q) - half, s1 = (long) Math.ceil(n1 * q) + half + 1;
            float[][] src = rd.range(s0, s1), out = new float[][] { new float[n], new float[n] };
            final float[] sl = src[0], sr = src[1], ol = out[0], or = out[1], tab = table;
            for (int j = 0; j < n; j++) {
                double x = (n0 + j) * q, i = Math.floor(x);
                int p = Math.min(PHASES - 1, (int) Math.round((x - i) * PHASES)), base = (int) ((long) i - s0) - half + 1, tb = p * TAPS;
                float a = 0, b = 0;
                for (int k = 0; k < TAPS; k++) { float t = tab[tb + k]; a += sl[base + k] * t; b += sr[base + k] * t; }
                ol[j] = a; or[j] = b;
            }
            return out;
        }

        /** Waveform progress bar: the whole song in bins bins, the loudness (RMS) of each of bins [from, from + count) (left / right averaged, one sample in 16, like PeakStream in player/core.js) */
        double[] peaks(int bins, int from, int count) throws IOException {
            // read in small pieces (at most 260,000 samples at a time): for an hour-long mix one request of 64 bins = four minutes of audio, and reading it in one go would take 80 MB
            double per = (double) frames / bins;
            double[] out = new double[count];
            for (int k = 0; k < count; ) {
                long a = Math.round(Math.min(bins, from + k) * per);
                int k2 = k + 1;
                while (k2 < count && Math.round(Math.min(bins, from + k2 + 1) * per) - a <= 262_144) k2++;
                float[][] ch = wave.range(a, Math.max(a, Math.round(Math.min(bins, from + k2) * per)));
                int n = ch[0].length;
                for (int kk = k; kk < k2; kk++) {
                    int s = (int) Math.max(0, Math.round(Math.min(bins, from + kk) * per) - a), e = (int) Math.min(n, Math.round(Math.min(bins, from + kk + 1) * per) - a);
                    double sum = 0; int m = 0;
                    for (int i = s; i < e; i += 16) { double v = (ch[0][i] + ch[1][i]) * 0.5; sum += v * v; m++; }
                    out[kk] = m > 0 ? Math.sqrt(sum / m) : 0;
                }
                k = k2;
            }
            return out;
        }

        /** Two float channels read as bytes (the whole left channel first, then the right; little-endian): the page uses them directly as a Float32Array.
         *  Converted a piece at a time as the page reads, so the samples are never held a second time as bytes. The length is ch[0].length × 8 */
        static java.io.InputStream stream(float[][] ch) {
            final int n = ch[0].length;
            return new java.io.InputStream() {
                private final byte[] piece = new byte[1 << 16];
                private int have, used;       // bytes converted into piece, and how many of them have been read
                private long at;              // floats converted so far, out of 2n
                private boolean fill() {
                    if (at >= 2L * n) return false;
                    int c = at < n ? 0 : 1, from = (int) (at - (long) c * n), k = Math.min(piece.length / 4, n - from);
                    ByteBuffer.wrap(piece).order(ByteOrder.LITTLE_ENDIAN).asFloatBuffer().put(ch[c], from, k);
                    have = k * 4; used = 0; at += k;
                    return true;
                }
                @Override public int read() { return used < have || fill() ? piece[used++] & 0xFF : -1; }
                @Override public int read(byte[] b, int off, int len) {
                    if (len == 0) return 0;
                    if (used >= have && !fill()) return -1;
                    int k = Math.min(len, have - used);
                    System.arraycopy(piece, used, b, off, k);
                    used += k;
                    return k;
                }
                @Override public int available() { return have - used; }
            };
        }
    }

    /**
     * Self-test (for development): only runs when adb starts the app with --es pcmtest <file path> (see ProStretchFolderPlugin.load), writing results to logcat (tag ProStretchPcmTest).
     * It checks three things: how fast; whether jumping reads the same samples as reading forwards; whether the seams of paged resampling line up.
     */
    static void selfTest(Context ctx, Uri uri, double outRate) {
        final String T = "ProStretchPcmTest";
        try {
            long t0 = System.nanoTime();
            Source s = new Source(ctx, uri, outRate);
            android.util.Log.i(T, String.format("open %.1f ms · rate %d · frames %d (%.1f s) · out length %d", (System.nanoTime() - t0) / 1e6, s.rate, s.frames, s.frames / (double) s.rate, s.length));
            int PAGE = 1 << 19;
            t0 = System.nanoTime(); s.span(s.play, 0, Math.min(PAGE, s.length));
            android.util.Log.i(T, String.format("first page %.1f ms", (System.nanoTime() - t0) / 1e6));
            t0 = System.nanoTime(); int pages = 1;
            for (int n0 = PAGE; n0 < s.length; n0 += PAGE, pages++) s.span(s.play, n0, Math.min(s.length, n0 + PAGE));
            double all = (System.nanoTime() - t0) / 1e6;
            android.util.Log.i(T, String.format("%d pages in %.0f ms (%.1f ms/page, %.0fx realtime)", pages, all, all / Math.max(1, pages - 1), (s.length - PAGE) / outRate * 1000 / Math.max(1, all)));
            {
                long step = (long) (PAGE * s.q), at = 0; long t1 = System.nanoTime(); int m = 0;
                for (; m < 6 && at + step < s.frames; m++, at += step) s.side.range(at, at + step);
                android.util.Log.i(T, String.format("decode only: %.1f ms/page (first of them included)", (System.nanoTime() - t1) / 1e6 / Math.max(1, m)));
                t1 = System.nanoTime(); s.side.range(at, at + step);
                android.util.Log.i(T, String.format("decode only, warm: %.1f ms/page", (System.nanoTime() - t1) / 1e6));
            }
            {
                Source s2 = new Source(ctx, uri, outRate);
                long t1 = System.nanoTime(); s2.span(s2.play, 5 * PAGE, 6 * PAGE);
                android.util.Log.i(T, String.format("second source, first page (a seek): %.1f ms", (System.nanoTime() - t1) / 1e6));
                s2.close();
            }
            // read forwards once (at most 90 s) as the reference
            long N = Math.min(s.frames, 90L * s.rate);
            Reader seq = new Reader(ctx, uri, s.index);
            float[][] whole = seq.range(0, N);
            seq.close();
            // jumping: 12 positions, 60000 samples each
            long seed = 12345; double worst = 0; int worstShift = 0;
            Reader rnd = new Reader(ctx, uri, s.index);
            for (int k = 0; k < 12; k++) {
                seed = seed * 6364136223846793005L + 1442695040888963407L;
                long a = Math.floorMod(seed >>> 33, Math.max(1, N - 100000));
                int n = 60000;
                float[][] part = rnd.range(a, a + n);
                double d = 0; for (int i = 0; i < n; i++) d = Math.max(d, Math.abs(part[0][i] - whole[0][(int) a + i]));
                {
                    double best0 = 1e9; int bs0 = 0;
                    for (int sh = -3000; sh <= 3000; sh++) { double e = 0; for (int i = 20000; i < 24000; i += 7) { long j = a + i + sh; if (j < 0 || j >= N) { e = 1e9; break; } e += Math.abs(part[0][i] - whole[0][(int) j]); } if (e < best0) { best0 = e; bs0 = sh; } }
                    double res = 0; for (int i = 20000; i < 50000; i++) { long j = a + i + bs0; if (j >= 0 && j < N) res = Math.max(res, Math.abs(part[0][i] - whole[0][(int) j])); }
                    if (bs0 != 0 || res > 1e-6) android.util.Log.i(T, String.format("  seek to %d: shift %d samples, residual after shift %.2e (first 20000 skipped)", a, bs0, res));
                }
                if (d > worst) {
                    worst = d;
                    // if it does not match, check whether it is shifted by a few samples overall
                    double best = 1e9; int bs = 0;
                    for (int sh = -3000; sh <= 3000; sh++) { double e = 0; for (int i = 4000; i < 8000; i += 7) { long j = a + i + sh; if (j < 0 || j >= N) { e = 1e9; break; } e += Math.abs(part[0][i] - whole[0][(int) j]); } if (e < best) { best = e; bs = sh; } }
                    worstShift = bs;
                }
            }
            rnd.close();
            android.util.Log.i(T, String.format("random seek vs sequential: max diff %.2e (best shift of the worst case: %d samples)", worst, worstShift));
            // the seams of paged resampling
            int a = 5 * (int) outRate + 777;
            Source s2 = new Source(ctx, uri, outRate);
            float[][] one = s2.span(s2.play, a, a + 40000);
            Source s3 = new Source(ctx, uri, outRate);
            float[][] p1 = s3.span(s3.play, a, a + 17001), p2 = s3.span(s3.play, a + 17001, a + 40000);
            double seam = 0; for (int i = 0; i < 40000; i++) seam = Math.max(seam, Math.abs(one[0][i] - (i < 17001 ? p1[0][i] : p2[0][i - 17001])));
            android.util.Log.i(T, String.format("page seam: max diff %.2e", seam));
            // write out the first 10 s (to compare alignment with ffmpeg's decode on a computer)
            Reader first = new Reader(ctx, uri, s.index);
            float[][] head = first.range(0, 10L * s.rate);
            first.close();
            java.io.File f = new java.io.File(ctx.getFilesDir(), "pcmtest-head.f32");
            try (java.io.FileOutputStream o = new java.io.FileOutputStream(f)) { ByteBuffer b = ByteBuffer.allocate(head[0].length * 4).order(ByteOrder.LITTLE_ENDIAN); b.asFloatBuffer().put(head[0]); o.write(b.array()); }
            s.close(); s2.close(); s3.close();
            android.util.Log.i(T, "DONE");
        } catch (Throwable e) { android.util.Log.e(T, "FAILED " + e, e); }
    }
}
