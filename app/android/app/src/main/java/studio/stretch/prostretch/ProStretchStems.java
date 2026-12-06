package studio.stretch.prostretch;

import ai.onnxruntime.OnnxTensor;
import ai.onnxruntime.OrtEnvironment;
import ai.onnxruntime.OrtSession;

import java.io.File;
import java.io.IOException;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * The native half of stem separation (Android): models run on ONNX Runtime (the same .onnx file as the web), and decoding, spectral transforms and chunk overlap-add are done here;
 * the web side only handles the UI and storing the results. The iOS side is ProStretchStems.swift / ProStretchStemsCore.swift (with Core ML), the web side player/stems/separate-core.js;
 * all three use the same algorithm, so change one and you must change the other two.
 *
 * model inputs / outputs: spec (1, 4, F, T): channel = audio channel×2 + (real 0 / imaginary 1) [+ wave (1, 2, chunk)]
 *           → out (1, sources×4, F, T): channel = source×4 + audio channel×2 + (real / imag) [+ wave_out (1, sources×2, chunk)]
 * three layouts (how the STFT is done):
 *   scnet   rectangular window, × 1/√n_fft; the end of the section zero-padded to an even frame count, half a window mirrored at both ends; F = n_fft/2 + 1
 *   center  hann window, not normalised; half a window mirrored at both ends; T = chunk/hop + 1; F = n_fft/2 + 1
 *   demucs  hann window, × 1/√n_fft; first mirror-pad left 3hop/2, right 3hop/2 + (le·hop − chunk), then proceed as center, dropping 2 frames at each end and the highest bin
 * Each layout reproduces its models' own STFT code: scnet that of SCNet (W. Tong et al., "SCNet: Sparse Compression Network for Music Source Separation",
 * ICASSP 2024; https://github.com/starrytong/SCNet), center that of the BS-RoFormer and Mel-Band RoFormer implementation (W.-T. Lu et al., ICASSP 2024;
 * J.-C. Wang, W.-T. Lu, M. Won, 2023; https://github.com/lucidrains/BS-RoFormer), demucs HTDemucs._spec / _ispec (S. Rouard, F. Massa, A. Défossez, "Hybrid
 * Transformers for Music Source Separation", ICASSP 2023; https://github.com/facebookresearch/demucs), a convention that Hybrid Demucs introduced (A. Défossez,
 * "Hybrid Spectrogram and Waveform Source Separation", ISMIR 2021 Workshop on Music Source Separation).
 */
final class ProStretchStems {
    private ProStretchStems() {}
    /** after each section, pause for "the time this section took × rest" (batch separation's "low impact"); can change at any time */
    static volatile double rest = 0;

    /** the state of a separation run (polled by the plugin) */
    static final class Job {
        String state = "running", message = "";
        int done = 0, total = 1;
        final List<int[]> pending = new ArrayList<>();          // newly finished blocks: { block number, starting sample, sample count }
        final Map<Integer, byte[]> blocks = new HashMap<>();    // block number → 16-bit little-endian bytes (deleted after the page fetches them and says "stored")
        volatile boolean stop = false;                          // asked to end: the run returns before its next section, and nothing more is delivered
        final long t0 = System.nanoTime();
    }

    interface Reader { float[][] read(int start, int count) throws IOException; }

    /** FFT of a real sequence (length a power of two): a plain complex FFT written the simplest way. A section has only one or two hundred frames, so it is fast enough */
    static final class Fft {
        final int n; private final int[] rev; private final float[] cos, sin;
        Fft(int n) {
            this.n = n; rev = new int[n]; cos = new float[n / 2]; sin = new float[n / 2];
            int bits = Integer.numberOfTrailingZeros(n);
            for (int i = 0; i < n; i++) rev[i] = Integer.reverse(i) >>> (32 - bits);
            for (int i = 0; i < n / 2; i++) { cos[i] = (float) Math.cos(2 * Math.PI * i / n); sin[i] = (float) Math.sin(2 * Math.PI * i / n); }
        }
        /** in place; inverse = true does the inverse transform (not divided by n) */
        void run(float[] re, float[] im, boolean inverse) {
            for (int i = 0; i < n; i++) { int j = rev[i]; if (j > i) { float t = re[i]; re[i] = re[j]; re[j] = t; t = im[i]; im[i] = im[j]; im[j] = t; } }
            for (int len = 2; len <= n; len <<= 1) {
                int half = len >> 1, step = n / len;
                for (int i = 0; i < n; i += len) {
                    for (int k = 0; k < half; k++) {
                        float wr = cos[k * step], wi = inverse ? sin[k * step] : -sin[k * step];
                        int a = i + k, b = a + half;
                        float xr = re[b] * wr - im[b] * wi, xi = re[b] * wi + im[b] * wr;
                        re[b] = re[a] - xr; im[b] = im[a] - xi; re[a] += xr; im[a] += xi;
                    }
                }
            }
        }
    }

    static final class Codec {
        final int nfft, hop, chunk, sources, pre, inner, skip, frames, bins; final boolean normalized;
        final int inSize, outSize;
        private final Fft fft; private final float[] win, env, padded, ola, re, im;

        /** window / normalized as null = the layout's defaults */
        Codec(String layout, int nfft, int hop, int chunk, int sources, String window, Boolean normalized) {
            if (nfft < 64 || (nfft & (nfft - 1)) != 0 || hop <= 0 || hop > nfft || chunk < nfft || sources <= 0 || sources > 8) throw new IllegalArgumentException("bad codec");
            this.nfft = nfft; this.hop = hop; this.chunk = chunk; this.sources = sources;
            int half = nfft / 2; boolean hann = true, norm = true;
            switch (layout == null ? "scnet" : layout) {
                case "scnet": { int pad = hop - chunk % hop; if (((chunk + pad) / hop) % 2 == 0) pad += hop; pre = 0; inner = chunk + pad; skip = 0; frames = inner / hop + 1; bins = half + 1; hann = false; break; }
                case "center": { if (chunk % hop != 0) throw new IllegalArgumentException("chunk % hop"); pre = 0; inner = chunk; skip = 0; frames = chunk / hop + 1; bins = half + 1; norm = false; break; }
                case "demucs": { int le = (chunk + hop - 1) / hop; pre = hop / 2 * 3; inner = le * hop + 2 * pre; skip = 2; frames = le; bins = half; break; }
                default: throw new IllegalArgumentException("layout");
            }
            if (window != null) hann = "hann".equals(window);
            this.normalized = normalized != null ? normalized : norm;
            fft = new Fft(nfft); win = new float[nfft];
            for (int i = 0; i < nfft; i++) win[i] = hann ? (float) (0.5 - 0.5 * Math.cos(2 * Math.PI * i / nfft)) : 1f;
            env = new float[inner + nfft]; padded = new float[inner + nfft]; ola = new float[inner + nfft]; re = new float[nfft]; im = new float[nfft];
            for (int t = 0, all = inner / hop + 1; t < all; t++) for (int i = 0; i < nfft; i++) env[t * hop + i] += win[i] * win[i];
            inSize = 4 * bins * frames; outSize = sources * inSize;
        }

        /** a stereo section (chunk samples each) → dst (length inSize, ordered channel, frequency, time) */
        void encode(float[] left, float[] right, float[] dst) {
            int half = nfft / 2, plane = bins * frames, at = half + pre, tail = inner - pre - chunk;
            float scale = normalized ? (float) (1 / Math.sqrt(nfft)) : 1f;
            for (int ch = 0; ch < 2; ch++) {
                float[] src = ch == 0 ? left : right;
                java.util.Arrays.fill(padded, 0f);
                System.arraycopy(src, 0, padded, at, Math.min(src.length, chunk));
                if (pre > 0) { for (int i = 1; i <= pre; i++) padded[at - i] = padded[at + i]; for (int i = 0; i < tail; i++) padded[at + chunk + i] = padded[at + chunk - 2 - i]; }
                for (int i = 1; i <= half; i++) { padded[half - i] = padded[half + i]; padded[half + inner - 1 + i] = padded[half + inner - 1 - i]; }
                int reAt = ch * 2 * plane, imAt = reAt + plane;
                for (int t = 0; t < frames; t++) {
                    int o = (t + skip) * hop;
                    for (int i = 0; i < nfft; i++) { re[i] = padded[o + i] * win[i]; im[i] = 0f; }
                    fft.run(re, im, false);
                    for (int k = 0; k < bins; k++) { dst[reAt + k * frames + t] = re[k] * scale; dst[imAt + k * frames + t] = im[k] * scale; }
                }
            }
        }

        /** channel ch of source source in the model output → dst (chunk samples). If wave is not null, add this path of the waveform branch (starting at waveAt) */
        void decode(FloatBuffer out, int source, int ch, FloatBuffer wave, int waveAt, float[] dst) {
            int half = nfft / 2, plane = bins * frames, reAt = (source * 4 + ch * 2) * plane, imAt = reAt + plane, at = half + pre;
            float scale = (normalized ? (float) Math.sqrt(nfft) : 1f) / nfft;
            java.util.Arrays.fill(ola, 0f);
            for (int t = 0; t < frames; t++) {
                for (int k = 0; k < bins; k++) { re[k] = out.get(reAt + k * frames + t); im[k] = out.get(imAt + k * frames + t); }
                for (int k = bins; k <= half; k++) { re[k] = 0f; im[k] = 0f; }
                im[0] = 0f; im[half] = 0f;
                for (int k = 1; k < half; k++) { re[nfft - k] = re[k]; im[nfft - k] = -im[k]; }       // the spectrum of a real signal is conjugate symmetric
                fft.run(re, im, true);
                int o = (t + skip) * hop;
                for (int i = 0; i < nfft; i++) ola[o + i] += re[i] * win[i];
            }
            for (int i = 0; i < chunk; i++) dst[i] = ola[at + i] * scale / env[at + i] + (wave != null ? wave.get(waveAt + i) : 0f);
        }
    }

    /**
     * Separate a whole song: neighbouring sections overlap by half and are blended with a triangular window; after each section the finished half goes into job.blocks (same as separateSong in separate-core.js).
     * residual = one extra stem (last) = the original minus the model's sources. Returns true = done.
     */
    /** Silence gate (same as silenceGate in separate-core.js): where the original's peak in a small cell is below −78 dBFS every stem is zeroed, above −66 dBFS untouched, linear in dB in between.
     *  Where the original is silent the model produces a layer of noise of its own (measured, the stems sum to about −72 dBFS), audible at the start of songs with a quiet intro. Returns whether this block has anything other than 1 */
    static final int GATE_WIN = 256;
    static final float GATE_LO = (float) Math.pow(10, -78 / 20.0), GATE_HI = (float) Math.pow(10, -66 / 20.0);
    static boolean silenceGate(float[] l, float[] r, int count, float[] gain) {
        int W = GATE_WIN, nw = Math.max(1, (count + W - 1) / W);
        float[] pk = new float[nw], g = new float[nw];
        for (int w = 0; w < nw; w++) { float m = 0; for (int i = w * W, e = Math.min(count, i + W); i < e; i++) { float x = Math.abs(l[i]), y = Math.abs(r[i]); if (x > m) m = x; if (y > m) m = y; } pk[w] = m; }
        double span = Math.log(GATE_HI / GATE_LO);
        boolean any = false;
        for (int w = 0; w < nw; w++) {
            float m = Math.max(pk[w], Math.max(w > 0 ? pk[w - 1] : 0, w + 1 < nw ? pk[w + 1] : 0));
            g[w] = m >= GATE_HI ? 1f : m <= GATE_LO ? 0f : (float) (Math.log(m / GATE_LO) / span);
            if (g[w] < 1f) any = true;
        }
        if (!any) return false;
        for (int i = 0; i < count; i++) { float x = (i + 0.5f) / W - 0.5f; int w0 = Math.max(0, Math.min(nw - 1, (int) Math.floor(x))), w1 = Math.min(nw - 1, w0 + 1); float f = Math.max(0f, Math.min(1f, x - w0)); gain[i] = g[w0] + (g[w1] - g[w0]) * f; }
        return true;
    }

    static boolean separate(File modelFile, int length, Codec codec, boolean needWave, boolean residual, float headroom, Reader reader, Job job) throws Exception {
        OrtEnvironment env = OrtEnvironment.getEnvironment();
        try { env.setTelemetry(false); } catch (Throwable ignored) {}      // no usage data sent out (the telemetry component is also removed in the manifest)
        OrtSession.SessionOptions so = new OrtSession.SessionOptions();
        so.setIntraOpNumThreads(Math.max(1, Math.min(4, Runtime.getRuntime().availableProcessors() - 1)));
        try (OrtSession session = env.createSession(modelFile.getAbsolutePath(), so)) {
            String inSpec = session.getInputNames().contains("spec") ? "spec" : session.getInputNames().iterator().next();
            String outSpec = session.getOutputNames().contains("out") ? "out" : session.getOutputNames().iterator().next();
            if (needWave && (!session.getInputNames().contains("wave") || !session.getOutputNames().contains("wave_out"))) throw new IOException("MODEL_WAVE");
            int cs = codec.chunk, step = cs / 2, ns = codec.sources + (residual ? 1 : 0), total = Math.max(1, (int) Math.ceil(length / (double) step)) + 1;      // + 1: the half section before the song starts (see below)
            float[] win = new float[cs];
            for (int i = 0; i < cs; i++) win[i] = Math.max(1e-3f, i < step ? i / (float) step : (cs - i) / (float) (cs - step));
            float[][] acc = new float[ns * 2][cs]; float[] wsum = new float[cs], spec = new float[codec.inSize], part = new float[cs]; float[][] rest = new float[2][cs];
            long[] shape = { 1, 4, codec.bins, codec.frames };
            // the first section starts half a section before the song (padded with silence): otherwise the song's first half-section would be covered by only one section, at its least accurate edge (same as separate-core.js)
            float[] gate = new float[cs];
            final float unit = 32767f / Math.max(1f, headroom);      // headroom: stored value = sound ÷ headroom × 32767 (see STEM_HEADROOM in separate-core.js)
            int k = 0, done = 0;
            for (int st = -step; st < length; st += step) {
                if (job.stop) return false;
                int m = Math.min(cs, length - st);
                float[][] pcm = reader.read(Math.max(0, st), cs);
                if (st < 0) { int lead = -st; float[][] sh = new float[2][cs]; System.arraycopy(pcm[0], 0, sh[0], lead, cs - lead); System.arraycopy(pcm[1], 0, sh[1], lead, cs - lead); pcm = sh; }
                codec.encode(pcm[0], pcm[1], spec);
                Map<String, OnnxTensor> feed = new HashMap<>();
                OnnxTensor tSpec = OnnxTensor.createTensor(env, FloatBuffer.wrap(spec), shape), tWave = null;
                feed.put(inSpec, tSpec);
                if (needWave) { float[] w = new float[2 * cs]; System.arraycopy(pcm[0], 0, w, 0, cs); System.arraycopy(pcm[1], 0, w, cs, cs); tWave = OnnxTensor.createTensor(env, FloatBuffer.wrap(w), new long[] { 1, 2, cs }); feed.put("wave", tWave); }
                long t1 = System.nanoTime();
                try (OrtSession.Result res = session.run(feed)) {
                    FloatBuffer out = ((OnnxTensor) res.get(outSpec).get()).getFloatBuffer();
                    if (out.remaining() != codec.outSize) throw new IOException("MODEL_SHAPE");
                    FloatBuffer wave = needWave ? ((OnnxTensor) res.get("wave_out").get()).getFloatBuffer() : null;
                    if (wave != null && wave.remaining() != codec.sources * 2 * cs) throw new IOException("MODEL_SHAPE");
                    if (residual) { System.arraycopy(pcm[0], 0, rest[0], 0, cs); System.arraycopy(pcm[1], 0, rest[1], 0, cs); }
                    for (int s = 0; s < codec.sources; s++) for (int ch = 0; ch < 2; ch++) {
                        codec.decode(out, s, ch, wave, (s * 2 + ch) * cs, part);
                        float[] a = acc[s * 2 + ch];
                        for (int i = 0; i < m; i++) a[i] += part[i] * win[i];
                        if (residual) { float[] r = rest[ch]; for (int i = 0; i < m; i++) r[i] -= part[i]; }
                    }
                    if (residual) for (int ch = 0; ch < 2; ch++) { float[] a = acc[codec.sources * 2 + ch], r = rest[ch]; for (int i = 0; i < m; i++) a[i] += r[i] * win[i]; }
                } finally { tSpec.close(); if (tWave != null) tWave.close(); }
                double pause = ProStretchStems.rest;      // (this method also has a local variable named rest: the remaining stems)
                if (pause > 0) { try { Thread.sleep((long) Math.min(5000, (System.nanoTime() - t1) / 1e6 * pause)); } catch (InterruptedException ignored) {} }
                for (int i = 0; i < m; i++) wsum[i] += win[i];
                boolean last = st + step >= length; int count = last ? m : step;
                if (st >= 0) {            // the half before the song starts is not delivered
                    boolean gated = silenceGate(pcm[0], pcm[1], count, gate);
                    ByteBuffer bb = ByteBuffer.allocate(ns * 2 * count * 2).order(ByteOrder.LITTLE_ENDIAN);
                    for (int c = 0; c < ns * 2; c++) {
                        float[] a = acc[c];
                        for (int i = 0; i < count; i++) { float f = a[i] / wsum[i]; if (gated) f *= gate[i]; int v = Math.round(f * unit); bb.putShort((short) Math.max(-32768, Math.min(32767, v))); }
                    }
                    synchronized (job) { if (job.stop) return false; job.blocks.put(k, bb.array()); job.pending.add(new int[] { k, st, count }); }
                    k++;
                }
                for (int c = 0; c < ns * 2; c++) { float[] a = acc[c]; System.arraycopy(a, step, a, 0, cs - step); java.util.Arrays.fill(a, cs - step, cs, 0f); }
                System.arraycopy(wsum, step, wsum, 0, cs - step); java.util.Arrays.fill(wsum, cs - step, cs, 0f);
                done++;
                synchronized (job) { job.done = done; job.total = total; }
                if (last) break;
            }
            return true;
        } finally { so.close(); }
    }
}
