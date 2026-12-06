// alloc.h — grow-only memory allocation. A wasm instance holds a single engine and is dropped together with it, so no free is needed.
// To rebuild the engine in place, heap_reset() clears what was used and allocation starts over (see engine_recreate).
#ifndef ALLOC_H
#define ALLOC_H
#include <stddef.h>
#include <stdint.h>

extern unsigned char __heap_base;
static uintptr_t heap_top = 0;

/** Allocate bytes (16-byte aligned, zeroed: newly grown pages are already zero, and heap_reset clears the reused part). */
static void* alloc(size_t bytes) {
  if (!heap_top) heap_top = ((uintptr_t)&__heap_base + 15) & ~(uintptr_t)15;
  const uintptr_t start = heap_top, end = start + ((bytes + 15) & ~(size_t)15);
  const uintptr_t have = (uintptr_t)__builtin_wasm_memory_size(0) << 16;
  if (end > have) __builtin_wasm_memory_grow(0, (end - have + 65535) >> 16);
  heap_top = end;
  return (void*)start;
}
/** release every allocation: clear the used part; the next alloc starts again from the bottom of the heap */
static void heap_reset(void) {
  if (!heap_top) return;
  const uintptr_t base = ((uintptr_t)&__heap_base + 15) & ~(uintptr_t)15;
  __builtin_memset((void*)base, 0, heap_top - base);
  heap_top = 0;
}
#define ALLOC(type, count) ((type*)alloc(sizeof(type) * (size_t)(count)))

static inline void copy_f32(float* dst, const float* src, int n) { __builtin_memmove(dst, src, sizeof(float) * (size_t)n); }
static inline void zero_f32(float* dst, int n) { __builtin_memset(dst, 0, sizeof(float) * (size_t)n); }
#endif
