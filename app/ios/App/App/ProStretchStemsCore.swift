// ProStretchStemsCore.swift — the signal processing of stem separation: forward / inverse spectral transforms, cutting the whole song into sections and overlapping them back.
// The same algorithm in three places: player/stems/separate-core.js (in the web page), this file (the iOS app, with Core ML) and ProStretchStems.java (the Android app).
// All three must give matching results: change one, change the others. This file depends only on Accelerate and can be compiled on its own on a Mac to check against PyTorch's results
// (tools/separate/swift-check/main.swift).
//
// The model only takes and returns spectra; the transforms around it are done here, in one of three layouts (see ProStretchSpecCodec; n_fft, hop and section length come with the model):
//   input (1, 4, F, T): channel = audio channel×2 + (real 0 / imaginary 1); output (1, sources×4, F, T): channel = source×4 + audio channel×2 + (real / imag).
// Each layout reproduces the STFT conventions of the models it serves: scnet those of SCNet (W. Tong et al., "SCNet: Sparse Compression Network for Music Source Separation",
// ICASSP 2024; https://github.com/starrytong/SCNet), center those of the BS-RoFormer and Mel-Band RoFormer implementation (W.-T. Lu et al., ICASSP 2024;
// J.-C. Wang, W.-T. Lu, M. Won, 2023; https://github.com/lucidrains/BS-RoFormer), demucs those of HTDemucs (S. Rouard, F. Massa, A. Défossez, "Hybrid Transformers for
// Music Source Separation", ICASSP 2023; https://github.com/facebookresearch/demucs), a convention that Hybrid Demucs introduced (A. Défossez, "Hybrid Spectrogram and
// Waveform Source Separation", ISMIR 2021 Workshop on Music Source Separation). All three projects are MIT-licensed; THIRD_PARTY_NOTICES.md has their copyright lines.
import Foundation
import Accelerate

/// Three layouts (same as SpecCodec in separate-core.js):
///   scnet   rectangular window, × 1/√n_fft; the end of the section zero-padded to an even frame count, half a window mirrored at both ends; F = n_fft/2 + 1
///   center  (RoFormer) hann window, not normalised; half a window mirrored at both ends; T = chunk/hop + 1; F = n_fft/2 + 1
///   demucs  (HTDemucs) hann window, × 1/√n_fft; first mirror-pad left 3hop/2, right 3hop/2 + (le·hop − chunk), then proceed as center, dropping 2 frames at each end and the highest bin
final class ProStretchSpecCodec {
    let nfft: Int, hop: Int, chunk: Int, sources: Int
    let pre: Int, inner: Int, skip: Int, frames: Int, bins: Int, normalized: Bool
    var inSize: Int { 4 * bins * frames }
    var outSize: Int { sources * inSize }
    private let log2n: vDSP_Length
    private let setup: FFTSetup
    private var re: [Float], im: [Float], padded: [Float], ola: [Float], env: [Float], frame: [Float], win: [Float]

    /// scnet layout: the zero padding and frame count for a section length chunk (the frame count must be even; computed the same way as when the model was exported)
    static func layout(chunk: Int, hop: Int) -> (pad: Int, frames: Int) {
        var pad = hop - chunk % hop
        if ((chunk + pad) / hop) % 2 == 0 { pad += hop }
        return (pad, (chunk + pad) / hop + 1)
    }

    /// window / normalized default to the layout's defaults when omitted
    init?(layout: String = "scnet", nfft: Int = 4096, hop: Int = 1024, chunk: Int, sources: Int, window: String? = nil, normalized: Bool? = nil) {
        guard nfft >= 64, nfft & (nfft - 1) == 0, hop > 0, hop <= nfft, chunk >= nfft, sources > 0 else { return nil }
        self.nfft = nfft; self.hop = hop; self.chunk = chunk; self.sources = sources
        let half = nfft / 2
        var hann = true, norm = true
        switch layout {
        case "scnet": let l = Self.layout(chunk: chunk, hop: hop); pre = 0; inner = chunk + l.pad; skip = 0; frames = l.frames; bins = half + 1; hann = false
        case "center": guard chunk % hop == 0 else { return nil }; pre = 0; inner = chunk; skip = 0; frames = chunk / hop + 1; bins = half + 1; norm = false
        case "demucs": let le = (chunk + hop - 1) / hop; pre = hop / 2 * 3; inner = le * hop + 2 * (hop / 2 * 3); skip = 2; frames = le; bins = half
        default: return nil
        }
        if let w = window { hann = w == "hann" }
        self.normalized = normalized ?? norm
        log2n = vDSP_Length(Int(log2(Double(nfft)).rounded()))
        guard let s = vDSP_create_fftsetup(log2n, FFTRadix(kFFTRadix2)) else { return nil }
        setup = s
        re = [Float](repeating: 0, count: half); im = re
        padded = [Float](repeating: 0, count: inner + nfft); ola = padded; frame = [Float](repeating: 0, count: nfft)
        win = (0..<nfft).map { hann ? Float(0.5 - 0.5 * cos(2 * Double.pi * Double($0) / Double(nfft))) : 1 }
        // sum of squared windows at each sample after overlap-add (over all frames, including those not given to the model; like torch.istft)
        env = [Float](repeating: 0, count: inner + nfft)
        for t in 0..<(inner / hop + 1) { for i in 0..<nfft { env[t * hop + i] += win[i] * win[i] } }
    }
    deinit { vDSP_destroy_fftsetup(setup) }

    /// a stereo section (chunk samples each) → the model input (length 4·F·T, ordered channel, frequency, time)
    func encode(left: UnsafePointer<Float>, right: UnsafePointer<Float>, into dst: UnsafeMutablePointer<Float>) {
        let half = nfft / 2, plane = bins * frames, scale = 0.5 * (normalized ? 1 / Float(nfft).squareRoot() : 1)      // vDSP's real forward transform carries an extra factor of 2
        let at = half + pre, tail = inner - pre - chunk
        for ch in 0..<2 {
            let src = ch == 0 ? left : right
            padded.withUnsafeMutableBufferPointer { p in
                vDSP_vclr(p.baseAddress!, 1, vDSP_Length(p.count))
                (p.baseAddress! + at).update(from: src, count: chunk)
                if pre > 0 {                                                                       // demucs: first mirror-pad this section's own ends
                    for i in 1...pre { p[at - i] = p[at + i] }
                    for i in 0..<tail { p[at + chunk + i] = p[at + chunk - 2 - i] }
                }
                for i in 1...half { p[half - i] = p[half + i]; p[half + inner - 1 + i] = p[half + inner - 1 - i] }   // then mirror half a window at both ends
            }
            let reAt = ch * 2 * plane, imAt = reAt + plane
            for t in 0..<frames {
                padded.withUnsafeBufferPointer { p in
                    frame.withUnsafeMutableBufferPointer { f in win.withUnsafeBufferPointer { w in vDSP_vmul(p.baseAddress! + (t + skip) * hop, 1, w.baseAddress!, 1, f.baseAddress!, 1, vDSP_Length(nfft)) } }
                }
                frame.withUnsafeBufferPointer { f in
                    re.withUnsafeMutableBufferPointer { r in im.withUnsafeMutableBufferPointer { m in
                        var split = DSPSplitComplex(realp: r.baseAddress!, imagp: m.baseAddress!)
                        f.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: half) { vDSP_ctoz($0, 2, &split, 1, vDSP_Length(half)) }
                        vDSP_fft_zrip(setup, &split, 1, log2n, FFTDirection(FFT_FORWARD))
                        dst[reAt + t] = r[0] * scale; dst[imAt + t] = 0                          // DC
                        if bins > half { dst[reAt + half * frames + t] = m[0] * scale; dst[imAt + half * frames + t] = 0 }   // the highest bin (stored in the imaginary part's slot 0)
                        for k in 1..<half { dst[reAt + k * frames + t] = r[k] * scale; dst[imAt + k * frames + t] = m[k] * scale }
                    } }
                }
            }
        }
    }

    /// channel ch of source source in the model output (length sources·4·F·T) → chunk samples (wave = this path of the model's waveform branch, added if present)
    func decode(_ out: UnsafePointer<Float>, source: Int, channel ch: Int, wave: UnsafePointer<Float>? = nil, into dst: UnsafeMutablePointer<Float>) {
        let half = nfft / 2, plane = bins * frames, scale = (normalized ? Float(nfft).squareRoot() : 1) / Float(nfft)   // the inverse transform comes out n times larger
        let reAt = (source * 4 + ch * 2) * plane, imAt = reAt + plane, at = half + pre
        ola.withUnsafeMutableBufferPointer { vDSP_vclr($0.baseAddress!, 1, vDSP_Length($0.count)) }
        for t in 0..<frames {
            re.withUnsafeMutableBufferPointer { r in im.withUnsafeMutableBufferPointer { m in
                r[0] = out[reAt + t]; m[0] = bins > half ? out[reAt + half * frames + t] : 0
                for k in 1..<half { r[k] = out[reAt + k * frames + t]; m[k] = out[imAt + k * frames + t] }
                var split = DSPSplitComplex(realp: r.baseAddress!, imagp: m.baseAddress!)
                vDSP_fft_zrip(setup, &split, 1, log2n, FFTDirection(FFT_INVERSE))
                frame.withUnsafeMutableBufferPointer { f in
                    f.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: half) { vDSP_ztoc(&split, 1, $0, 2, vDSP_Length(half)) }
                    win.withUnsafeBufferPointer { w in vDSP_vmul(f.baseAddress!, 1, w.baseAddress!, 1, f.baseAddress!, 1, vDSP_Length(nfft)) }
                    ola.withUnsafeMutableBufferPointer { o in vDSP_vadd(o.baseAddress! + (t + skip) * hop, 1, f.baseAddress!, 1, o.baseAddress! + (t + skip) * hop, 1, vDSP_Length(nfft)) }
                }
            } }
        }
        for i in 0..<chunk { dst[i] = ola[at + i] * scale / env[at + i] + (wave?[i] ?? 0) }
    }
}

/// Silence gate (same as silenceGate in separate-core.js): where the original's peak in a small cell is below −78 dBFS every stem is zeroed, above −66 dBFS untouched, linear in dB in between.
/// Where the original is silent the model produces a layer of noise of its own (measured, the stems sum to about −72 dBFS), audible at the start of songs with a quiet intro. Returns whether this block has anything other than 1
let stemGateWin = 256, stemGateLo = Float(pow(10.0, -78.0 / 20)), stemGateHi = Float(pow(10.0, -66.0 / 20))
func stemSilenceGate(_ l: [Float], _ r: [Float], _ count: Int, _ gain: inout [Float]) -> Bool {
    let W = stemGateWin, nw = max(1, (count + W - 1) / W)
    var pk = [Float](repeating: 0, count: nw), g = [Float](repeating: 1, count: nw)
    for w in 0..<nw { var m: Float = 0; for i in (w * W)..<min(count, w * W + W) { m = max(m, max(abs(l[i]), abs(r[i]))) }; pk[w] = m }
    let span = log(stemGateHi / stemGateLo)
    var any = false
    for w in 0..<nw {
        let m = max(pk[w], max(w > 0 ? pk[w - 1] : 0, w + 1 < nw ? pk[w + 1] : 0))
        g[w] = m >= stemGateHi ? 1 : m <= stemGateLo ? 0 : log(m / stemGateLo) / span
        if g[w] < 1 { any = true }
    }
    if !any { return false }
    for i in 0..<count { let x = (Float(i) + 0.5) / Float(W) - 0.5, w0 = max(0, min(nw - 1, Int(x.rounded(.down)))), w1 = min(nw - 1, w0 + 1), f = max(0, min(1, x - Float(w0))); gain[i] = g[w0] + (g[w1] - g[w0]) * f }
    return true
}

/// Separate a whole song: neighbouring sections overlap by half and are blended with a triangular window; after each section the finished half is delivered (same as separateSong in separate-core.js).
/// - read(start, count): samples [start, start+count) of the song, left and right (zero-padded where short)
/// - run(spec, wave): the model. spec = codec.inSize numbers; wave = this section's waveform (L then R, chunk each; only when needWave).
///   returns (out: codec.outSize numbers, wave: the waveform branch's output, sources·2·chunk, or nil); nil = error
/// - residual: deliver one extra stem (last) = the original minus the model's sources
/// - headroom: headroom when storing (stored value = sound ÷ headroom × 32767)
/// - emit(start, count, pcm): a finished block, 16-bit, [stem][channel] one after another
/// returns true = done; false = stopped or failed
func stemSeparate(length n: Int, codec: ProStretchSpecCodec, needWave: Bool = false, residual: Bool = false, headroom: Float = 1, read: (Int, Int) -> [[Float]]?, run: ([Float], [Float]?) -> (out: [Float], wave: [Float]?)?,
                  emit: (Int, Int, [Int16]) -> Void, progress: (Int, Int) -> Void, stopped: () -> Bool) -> Bool {
    let cs = codec.chunk, step = cs / 2, total = max(1, Int((Double(n) / Double(step)).rounded(.up))) + 1      // + 1: the half section before the song starts (see below)
    var win = [Float](repeating: 0, count: cs)
    for i in 0..<cs { win[i] = max(1e-3, i < step ? Float(i) / Float(step) : Float(cs - i) / Float(cs - step)) }
    let ns = codec.sources + (residual ? 1 : 0)
    var acc = [[Float]](repeating: [Float](repeating: 0, count: cs), count: ns * 2)
    var rest = [[Float]](repeating: [Float](repeating: 0, count: cs), count: 2)
    var wsum = [Float](repeating: 0, count: cs), spec = [Float](repeating: 0, count: codec.inSize), part = [Float](repeating: 0, count: cs)
    // the first section starts half a section before the song (padded with silence): otherwise the song's first half-section would be covered by only one section, at its least accurate edge (same as separate-core.js)
    var gate = [Float](repeating: 1, count: cs)
    let unit = 32767 / max(1, headroom)       // headroom: stored value = sound ÷ headroom × 32767 (in loud songs a single stem exceeds full scale, see STEM_HEADROOM in separate-core.js)
    var k = 0, st = -step
    while st < n {
        if stopped() { return false }
        let m = min(cs, n - st)
        guard var pcm = read(max(0, st), cs), pcm.count == 2, pcm[0].count >= cs, pcm[1].count >= cs else { return false }
        if st < 0 { let lead = -st; for c in 0..<2 { pcm[c] = [Float](repeating: 0, count: lead) + Array(pcm[c][0..<(cs - lead)]) } }
        pcm[0].withUnsafeBufferPointer { l in pcm[1].withUnsafeBufferPointer { r in spec.withUnsafeMutableBufferPointer { codec.encode(left: l.baseAddress!, right: r.baseAddress!, into: $0.baseAddress!) } } }
        guard let res = run(spec, needWave ? Array(pcm[0][0..<cs]) + Array(pcm[1][0..<cs]) : nil), res.out.count == codec.outSize else { return false }
        if needWave, (res.wave?.count ?? 0) != codec.sources * 2 * cs { return false }
        if residual { rest[0] = Array(pcm[0][0..<cs]); rest[1] = Array(pcm[1][0..<cs]) }
        res.out.withUnsafeBufferPointer { o in
            for s in 0..<codec.sources { for ch in 0..<2 {
                part.withUnsafeMutableBufferPointer { p in
                    if let w = res.wave { w.withUnsafeBufferPointer { codec.decode(o.baseAddress!, source: s, channel: ch, wave: $0.baseAddress! + (s * 2 + ch) * cs, into: p.baseAddress!) } }
                    else { codec.decode(o.baseAddress!, source: s, channel: ch, into: p.baseAddress!) }
                }
                for i in 0..<m { acc[s * 2 + ch][i] += part[i] * win[i] }
                if residual { for i in 0..<m { rest[ch][i] -= part[i] } }
            } }
        }
        if residual { for ch in 0..<2 { for i in 0..<m { acc[codec.sources * 2 + ch][i] += rest[ch][i] * win[i] } } }
        for i in 0..<m { wsum[i] += win[i] }
        let last = st + step >= n, count = last ? m : step
        if st >= 0 {              // the half before the song starts is not delivered
            let gated = stemSilenceGate(pcm[0], pcm[1], count, &gate)
            var block = [Int16](repeating: 0, count: ns * 2 * count)
            for c in 0..<(ns * 2) {
                for i in 0..<count { let v = (acc[c][i] / wsum[i]) * (gated ? gate[i] : 1) * unit; block[c * count + i] = Int16(max(-32768, min(32767, v.rounded()))) }
            }
            emit(st, count, block)
        }
        for c in 0..<(ns * 2) { acc[c].replaceSubrange(0..<(cs - step), with: acc[c][step..<cs]); for i in (cs - step)..<cs { acc[c][i] = 0 } }
        wsum.replaceSubrange(0..<(cs - step), with: wsum[step..<cs]); for i in (cs - step)..<cs { wsum[i] = 0 }
        k += 1; progress(k, total)
        if last { break }
        st += step
    }
    return true
}
