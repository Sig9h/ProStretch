// engine.c — the Pro engine's wasm entry point: tempo / pitch / formant
//
// Signal path (same as the JS pro-engine.js):
//   input queue ─→ cut into frames at the analysis hop ─→ vocoder: stretch time by timeRatio·pitchRatio (pitch unchanged)
//            ─→ stereo decode ─→ resample by pitchRatio: the pitch changes and the duration returns to timeRatio ─→ output queue
//
// One wasm instance creates only one engine (memory only grows, see alloc.h). The JS wrapper is engine/pro-engine-wasm.js.
// Conventions for exported functions:
//   write input   p = engine_push_reserve(e, ch, n); write n floats at p; engine_push_commit(e, ch, n)
//   process       engine_pump(e)
//   read output   n ≤ engine_output_length(e, ch); p = engine_read(e, ch, n); the n floats at p stay valid until the next call
// Arguments are trusted here. The wrapper is where a caller's values are checked: channel index, counts, ratios, non-finite samples (see ProEngineBase in engine/pro-engine-base.js).
#ifdef __wasm_simd128__
#include <wasm_simd128.h>
#endif
#include "fastmath.h"
#include "alloc.h"

#define REAL float
#define FFT_TYPE FftF
#define FFT_NAME(x) fftf_##x
#ifdef __wasm_simd128__
#define FFT_SIMD 1
#endif
#include "fft_impl.h"
#undef REAL
#undef FFT_TYPE
#undef FFT_NAME
#undef FFT_SIMD
#define REAL double
#define FFT_TYPE FftD
#define FFT_NAME(x) fftd_##x
#include "fft_impl.h"
#undef REAL
#undef FFT_TYPE
#undef FFT_NAME

#include "vocoder.h"

#define EXPORT(name) __attribute__((export_name(#name))) name

/** Sample queue: [start, start + length) within one contiguous block. Appends only at the tail, takes from the head (can also push back to the head). */
typedef struct { float* data; int start, length, capacity; } SampleQueue;

/** make sure count more samples fit at the tail; returns the write position */
static float* queue_reserve(SampleQueue* q, int count) {
  if (q->start + q->length + count > q->capacity) {
    if (q->length + count <= q->capacity / 2) {
      copy_f32(q->data, q->data + q->start, q->length);            // enough space, only the head is empty: move the contents back
    } else {
      int capacity = q->capacity > 8192 ? q->capacity : 8192;
      while (capacity < (q->length + count) * 2) capacity *= 2;
      float* grown = ALLOC(float, capacity);
      if (q->length) copy_f32(grown, q->data + q->start, q->length);
      q->data = grown; q->capacity = capacity;
    }
    q->start = 0;
  }
  return q->data + q->start + q->length;
}
/** take the first count samples into dst */
static void queue_shift_into(SampleQueue* q, float* dst, int count) {
  copy_f32(dst, q->data + q->start, count);
  q->start += count; q->length -= count;
}
/** put samples[0..count) back at the front */
static void queue_unshift(SampleQueue* q, const float* samples, int count) {
  if (q->start < count) {
    queue_reserve(q, count);                                       // after ensuring capacity, shift the existing contents back to make room
    copy_f32(q->data + count, q->data + q->start, q->length);
    q->start = count;
  }
  q->start -= count; q->length += count;
  copy_f32(q->data + q->start, samples, count);
}

typedef struct {
  int channels;
  Vocoder vocoder;
  SampleQueue input[MAX_CHANNELS], output[MAX_CHANNELS];
  float* staged[MAX_CHANNELS];    // one-frame delay: a freshly cut block is held back and fed to the vocoder on the next frame
  int stagedInput;
  int restage;                    // the hop just changed: the next pump first re-buffers a block, then continues with frames
  double consumedIn;              // input samples fed to the vocoder (used for playback progress)
  // resampler state: 3 history samples per channel + a fractional read position
  // resampleFrom = the step at the end of the previous block: after the pitch ratio changes, the next block's step glides linearly from it to the new value, so pitch stays continuous
  double resampleStep, resampleFrom, resamplePosition[MAX_CHANNELS];
  float resampleHistory[MAX_CHANNELS][3];
  float* resampleWork;
} Engine;

Engine* EXPORT(engine_new)(int channels, double sampleRate) {
  if (channels < 1 || channels > MAX_CHANNELS) return 0;
  Engine* e = ALLOC(Engine, 1);
  e->channels = channels;
  vocoder_init(&e->vocoder, channels, sampleRate);
  for (int c = 0; c < channels; c++) e->staged[c] = ALLOC(float, e->vocoder.N);
  e->resampleStep = e->resampleFrom = 1;
  e->resampleWork = ALLOC(float, 3 + e->vocoder.N);
  return e;
}

/** Rebuild in place: clear the whole heap and call engine_new again (an instance holds only one engine; the old handle becomes invalid). Parameters must be set again */
Engine* EXPORT(engine_recreate)(int channels, double sampleRate) {
  heap_reset();
  return engine_new(channels, sampleRate);
}

void EXPORT(engine_set_ratios)(Engine* e, double timeRatio, double pitchRatio) {
  const int previousHop = e->vocoder.analysisHop;
  vocoder_set_ratios(&e->vocoder, timeRatio, pitchRatio);
  e->resampleStep = pitchRatio;
  if (e->consumedIn == 0) e->resampleFrom = pitchRatio;      // nothing has sounded yet (just created / rebuilt): nothing to join, use the new values directly
  if (e->vocoder.analysisHop != previousHop && e->stagedInput > 0) {
    // the hop changed: the buffered block was cut with the old hop; push it back so the next pump re-cuts it with the new hop
    for (int c = 0; c < e->channels; c++) queue_unshift(&e->input[c], e->staged[c], e->stagedInput);
    e->stagedInput = 0;
    e->restage = 1;
  }
}
/** gain compensation for transient frames: computed by JS (transientGainFor in pro-engine-base.js) from the two hops and passed in after every engine_set_ratios */
void EXPORT(engine_set_transient_gain)(Engine* e, double gain) { e->vocoder.transientGain = gain; }
/** a = envelope read-point multiplier (pitch ratio / formant ratio), val = pitch ratio; at a = 1 the formant stage is bypassed */
void EXPORT(engine_set_formant_warp)(Engine* e, double a, double val) { formant_set_warp(&e->vocoder.formant, a, val); }
void EXPORT(engine_set_formant_strength)(Engine* e, double strength) { formant_set_strength(&e->vocoder.formant, strength); }

float* EXPORT(engine_push_reserve)(Engine* e, int channel, int count) { return queue_reserve(&e->input[channel], count); }
void EXPORT(engine_push_commit)(Engine* e, int channel, int count) { e->input[channel].length += count; }

/**
 * Pitch: read with step pitchRatio (four-point cubic Hermite interpolation), results go to the output queue.
 * Content above Nyquist/pitchRatio has already been removed by the vocoder, so no anti-aliasing filter is needed here.
 */
static void resample(Engine* e, int channel, const float* block, int count) {
  const double from = e->resampleFrom, step = e->resampleStep, slope = (step - from) / count;
  float *history = e->resampleHistory[channel], *s = e->resampleWork;
  s[0] = history[0]; s[1] = history[1]; s[2] = history[2];
  copy_f32(s + 3, block, count);
  SampleQueue* out = &e->output[channel];
  float* write = queue_reserve(out, (int)__builtin_ceil(count / (from < step ? from : step)) + 2);
  double position = e->resamplePosition[channel];
  int written = 0;
  for (int p = (int)position; p < count; p = (int)position) {
    const double u = position - p, u2 = u * u, u3 = u2 * u;
    const double h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u;      // Hermite basis functions
    const double h01 = 3 * u2 - 2 * u3, h11 = u3 - u2;
    const double s0 = s[p], s1 = s[p + 1], s2 = s[p + 2], s3 = s[p + 3];
    const double slope1 = 0.5 * (s2 - s0), slope2 = 0.5 * (s3 - s1);    // slopes at both ends from central differences (Catmull-Rom)
    write[written++] = (float)(s1 * h00 + slope1 * h10 + s2 * h01 + slope2 * h11);
    position += slope == 0 ? step : from + slope * (position < count ? position : count);
  }
  out->length += written;
  e->resamplePosition[channel] = position - count;
  history[0] = s[count]; history[1] = s[count + 1]; history[2] = s[count + 2];
}

/** process every whole frame in the input queue; results go to the output queue */
void EXPORT(engine_pump)(Engine* e) {
  Vocoder* v = &e->vocoder;
  const int channels = e->channels;
  for (;;) {
    const int hop = v->analysisHop;
    for (int c = 0; c < channels; c++) if (e->input[c].length < hop) return;
    if (e->restage) {
      // only refill the buffer, no frame processing: the vocoder's input stays continuous.
      for (int c = 0; c < channels; c++) queue_shift_into(&e->input[c], e->staged[c], hop);
      e->stagedInput = hop;
      e->restage = 0;
      continue;
    }
    for (int c = 0; c < channels; c++) {
      copy_f32(v->inputBlock[c], e->staged[c], hop);
      queue_shift_into(&e->input[c], e->staged[c], hop);
    }
    e->stagedInput = hop;
    vocoder_frame(v);
    e->consumedIn += hop;

    const int produced = v->outputHop;         // how much this frame actually produced (synthesisHop or one more, see vocoder.h)
    if (channels == 2) {
      // the vocoder works on 0.6L+0.4R / 0.6L−0.4R; decode back to left / right here
      float* restrict a = v->outputBlock[0];
      float* restrict b = v->outputBlock[1];
      for (int i = 0; i < produced; i++) {
        const float mid = a[i], side = b[i];
        a[i] = (mid + side) * (1 / 1.2f);
        b[i] = (mid - side) * (1 / 0.8f);
      }
    }
    for (int c = 0; c < channels; c++) resample(e, c, v->outputBlock[c], produced);
    e->resampleFrom = e->resampleStep;
  }
}

int EXPORT(engine_output_length)(Engine* e, int channel) { return e->output[channel].length; }
/** take channel's first count output samples (count must not exceed engine_output_length) and return their address */
float* EXPORT(engine_read)(Engine* e, int channel, int count) {
  SampleQueue* q = &e->output[channel];
  float* at = q->data + q->start;
  q->start += count; q->length -= count;
  return at;
}

int EXPORT(engine_frame_size)(Engine* e) { return e->vocoder.N; }
int EXPORT(engine_analysis_hop)(Engine* e) { return e->vocoder.analysisHop; }
int EXPORT(engine_synthesis_hop)(Engine* e) { return e->vocoder.synthesisHop; }
int EXPORT(engine_frames_processed)(Engine* e) { return e->vocoder.frameCount; }
int EXPORT(engine_queued_input)(Engine* e) { return e->input[0].length; }
int EXPORT(engine_staged_input)(Engine* e) { return e->stagedInput; }
double EXPORT(engine_consumed_input)(Engine* e) { return e->consumedIn; }
