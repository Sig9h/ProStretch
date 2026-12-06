#!/bin/sh
# Compile the Pro engine's C source into engine/pro-engine.wasm.
# Needs a clang with a wasm backend: here zig's bundled one (brew install zig); plain clang + wasm-ld take the same flags.
# The pro-engine.wasm in the repository is the output of zig 0.17.1, and that version reproduces it byte for byte.
# With the floating-point options below the order of a sum is the compiler's choice, so another version may give a module whose output differs
# in the last bits: `npm run test:fingerprint` tells whether it does.
set -e
cd "$(dirname "$0")"
ZIG_VERSION=0.17.1
[ "$(zig version)" = "$ZIG_VERSION" ] || echo "note: this is zig $(zig version); the pro-engine.wasm in the repository comes from $ZIG_VERSION (check with npm run test:fingerprint)" >&2
# Floating-point options: allow reassociating additions / multiplications and multiplying by reciprocals instead of dividing (so summing loops can vectorise).
# -ffinite-math-only is not enabled: the code guards against NaN with forms like !(x > 0), which that option would optimise away.
zig cc --target=wasm32-freestanding -O3 -msimd128 -mbulk-memory -mnontrapping-fptoint \
  -nostdlib -fno-math-errno -fassociative-math -fno-signed-zeros -fno-trapping-math -freciprocal-math \
  -Wall -Wextra \
  -Wl,--no-entry -Wl,--strip-all -Wl,-z,stack-size=65536 \
  -o ../pro-engine.wasm engine.c
chmod 644 ../pro-engine.wasm   # the linker marks its output executable; this is a data file
ls -l ../pro-engine.wasm
