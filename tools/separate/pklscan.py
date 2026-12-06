# pklscan.py <weight file>... — lists what loading a PyTorch weight file would import, without unpickling it: the pickle is only read, opcode by opcode,
#   with pickletools. Anything outside the allow-list is reported separately, and the exit status is then 1.
#   Run downloaded weights through this before loading them. It is an extra look, not the protection itself: that is loading with weights_only=True,
#   which every script in this folder does.
#
# What is read is what torch.load would unpickle:
#   a zip archive (what torch.save writes)  every .pkl entry, each entry on its own even when two carry the same name;
#   any other file                          the pickles at its head. That format is five pickles one after another (magic number, protocol version,
#                                           system info, the object, the storage keys) followed by raw tensor data.
#   Which of the two a file is, is decided the way torch.load decides it: by its first four bytes.
# What counts as an import:
#   GLOBAL, INST    the module and name written in the opcode;
#   STACK_GLOBAL    the module and name are the top two strings of the stack. The stack and the memo are followed through the whole pickle,
#                   so names put away and fetched back (PUT / MEMOIZE … GET) are seen as what they are;
#   EXT1/2/4        an entry of the extension registry: reported as unexpected, since which name it stands for is not in the file.
# Whatever cannot be read or followed (a pickle that stops early, a STACK_GLOBAL whose names are not plain strings, a file that is neither format)
# is reported as unexpected too.
import sys, zipfile, pickletools
OK = {"torch._utils _rebuild_tensor_v2", "torch._utils _rebuild_parameter", "collections OrderedDict", "torch FloatStorage", "torch HalfStorage", "torch LongStorage", "torch IntStorage", "torch DoubleStorage", "torch BoolStorage", "torch._utils _rebuild_tensor"}
ZIP_MAGIC = b"PK\x03\x04"
HEAD_PICKLES = 5
STRINGS = {"SHORT_BINUNICODE", "BINUNICODE", "BINUNICODE8", "UNICODE", "STRING", "BINSTRING", "SHORT_BINSTRING"}
MARK = pickletools.markobject

def scan(f, imps):
    """Reads one pickle from f, leaving f just after its STOP, and adds what it would import to imps.
    The stack holds a str for a string the pickle pushed, MARK for a mark, and None for anything else."""
    stack, memo = [], {}
    for op, arg, pos in pickletools.genops(f):
        name = op.name
        if name in ("GLOBAL", "INST"): imps.add(arg)
        elif name == "STACK_GLOBAL":
            pair = stack[-2:]
            imps.add(" ".join(pair) if len(pair) == 2 and all(type(s) is str for s in pair) else "!! STACK_GLOBAL whose names are not plain strings")
        elif name in ("EXT1", "EXT2", "EXT4"): imps.add(f"!! {name} {arg} (extension registry)")
        # these look at the top of the stack and leave it there
        if name in ("PUT", "BINPUT", "LONG_BINPUT", "MEMOIZE", "DUP"):
            if not stack: raise ValueError(f"{name} at byte {pos} on an empty stack")
            if name == "DUP": stack.append(stack[-1])
            else: memo[len(memo) if name == "MEMOIZE" else arg] = stack[-1]
            continue
        # every other opcode: take off what pickletools' table says it takes, put on what it says it leaves
        before, after = op.stack_before, op.stack_after
        take = len(before)
        if MARK in before or (name == "POP" and stack and stack[-1] is MARK):      # takes everything down to the topmost mark, and the mark
            if not any(s is MARK for s in stack): raise ValueError(f"{name} at byte {pos} without a mark")
            while stack.pop() is not MARK: pass
            take = before.index(MARK) if MARK in before else 0
        if len(stack) < take: raise ValueError(f"{name} at byte {pos} takes more than the stack holds")
        if take: del stack[-take:]
        if name in STRINGS: stack.append(arg)
        elif name in ("GET", "BINGET", "LONG_BINGET"): stack.append(memo.get(arg))
        else: stack.extend(MARK if a is MARK else None for a in after)

if len(sys.argv) < 2: sys.exit("usage: pklscan.py <weight file>...")
failed = False
for p in sys.argv[1:]:
    imps, count, other = set(), 0, []
    try:
        with open(p, "rb") as f: head = f.read(len(ZIP_MAGIC))
        if head == ZIP_MAGIC:
            with zipfile.ZipFile(p) as z:
                infos = z.infolist(); names = [i.filename for i in infos]
                other = sorted({n.split("/")[1] if "/" in n else n for n in names} - {"data"})
                if len(set(names)) != len(names): imps.add("!! two entries of the archive carry the same name")
                for i in infos:
                    if not i.filename.endswith(".pkl"): continue
                    count += 1
                    with z.open(i) as f: scan(f, imps)
        else:
            other = ["(not a zip archive)"]
            if zipfile.is_zipfile(p): imps.add("!! a zip archive is attached to a file that does not start as one")
            with open(p, "rb") as f:
                while count < HEAD_PICKLES and f.read(1):
                    f.seek(-1, 1); count += 1; scan(f, imps)
        if not count: imps.add("!! no pickle found")
    except Exception as e: imps.add(f"!! reading stopped: {type(e).__name__}: {e}")
    bad = sorted(imps - OK); failed = failed or bool(bad)
    print(p.split("/")[-1], "| entries:", other, "| pickles read:", count, "| imports:", sorted(imps & OK), "| UNEXPECTED:", bad or "none")
sys.exit(1 if failed else 0)
