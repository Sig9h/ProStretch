# learn_linear.py — learns "should the measured tempo be multiplied by 2", writing OCTAVE_LINEAR into analysis/tempo-octave-model.js
#   python tools/tempo/learn_linear.py <training .jsonl,...> <test> analysis/tempo-octave-model.js [external .jsonl,...]
#     <test>      .jsonl,...  a held-out set: reported, takes part in no choice
#                 cv:<dir>    nested cross-validation over the training data instead; <dir> holds the folds, one file per fold named fold…, one audio file name per line
#                 -           no test
#     [external]  one more labelled set to report on
#   (the .jsonl files come from tools/tempo/features.mjs; slices of one dataset are given separated by commas. Needs numpy and torch.)
#   Only OCTAVE_LINEAR is written: the OCTAVE_MLP that learn_mlp.py puts in the same file stays as it is.
#
# Model (matching octaveDecision in analysis/tempo-octave.js term by term): standardise features → linear → softmax, two classes = unchanged / ×2.
#   It only handles "measured too slow, should be doubled" (only songs measured below DOMAIN are looked at). Halving occurs in only a dozen or so songs in the data, too few to learn a reliable rule from, so it is not done.
# Training: cross-entropy + L2, each class weighted inversely to its sample count.
# The L2 strength and the "how sure before changing" threshold are chosen only by cross-validation on the training set; the test set is only reported and takes part in no choice.
# The threshold maximises "fixed minus broken", with broken at most a twelfth of fixed: better to change too little than to make a correct one wrong.
import sys, json, re, numpy as np, torch
torch.manual_seed(0); np.random.seed(0)
TOL = 0.04
FACTORS = (1, 2)            # the factor each class stands for
DOMAIN = 110                # only songs measured below this BPM are judged for doubling
def load(paths):
    rows = []
    for p in paths.split(","):
        for l in open(p):
            r = json.loads(l)
            if r.get("feat") and r["truth"] > 0 and r["bpm"] > 0: rows.append(r)
    return rows
def cls(r):
    q = r["truth"] / r["bpm"]
    if r["bpm"] >= DOMAIN: return -1            # not in the range being judged
    for c, k in enumerate(FACTORS):
        if abs(q / k - 1) < TOL: return c
    return -1                                   # off by something other than a factor of two (1.5×, 4/3×…): this model cannot handle it
def fit(X, y, l2, steps=300):
    K = len(FACTORS)
    w = torch.zeros(K, X.shape[1], dtype=torch.float64, requires_grad=True); b = torch.zeros(K, dtype=torch.float64, requires_grad=True)
    Xt, yt = torch.tensor(X), torch.tensor(y)
    counts = np.bincount(y, minlength=K).astype(float); cw = torch.tensor(len(y) / (K * np.maximum(counts, 1)))
    opt = torch.optim.LBFGS([w, b], max_iter=steps, line_search_fn="strong_wolfe")
    def closure():
        opt.zero_grad(); loss = torch.nn.functional.cross_entropy(Xt @ w.T + b, yt, weight=cw) + l2 * (w ** 2).sum(); loss.backward(); return loss
    opt.step(closure)
    return w.detach().numpy(), b.detach().numpy()
def proba(X, w, b):
    z = X @ w.T + b; z -= z.max(1, keepdims=True); e = np.exp(z); return e / e.sum(1, keepdims=True)
def decide(p, th):
    return np.where(p[:, 1] >= th, 1, 0)
def score(rows, d):
    """d = the decision for each song (0 unchanged / 1 ×2). Returns (right before, right after, fixed, broken)"""
    f = np.array(FACTORS)[d]; before = after = fixed = broke = 0
    for r, k in zip(rows, f):
        ok0 = abs(r["truth"] / r["bpm"] - 1) < TOL; ok1 = abs(r["truth"] / (r["bpm"] * k) - 1) < TOL
        before += ok0; after += ok1; fixed += (ok1 and not ok0); broke += (ok0 and not ok1)
    return before, after, fixed, broke

def prep(rows):
    keep = [r for r in rows if cls(r) >= 0]
    X = np.array([r["feat"] for r in keep], dtype=np.float64); y = np.array([cls(r) for r in keep])
    return keep, X, y
def select(rows, verbose=False):
    """choose L2 and the threshold by cross-validation, using only the songs given"""
    keep, X, y = prep(rows); mean, std = X.mean(0), X.std(0) + 1e-6; Z = (X - mean) / std
    folds = np.random.RandomState(1).permutation(len(keep)) % 5; best = None
    for l2 in (0.003, 0.01, 0.03, 0.1, 0.3):
        P = np.zeros((len(keep), len(FACTORS)))
        for k in range(5):
            tr, te = folds != k, folds == k
            w, b = fit(Z[tr], y[tr], l2); P[te] = proba(Z[te], w, b)
        for th in (0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.98):
            b0, a1, fx, bk = score(keep, decide(P, th)); gain = fx - bk
            if verbose: print(f"  l2 {l2:<5} th {th:<4}: fixed {fx:3d} broke {bk:3d}  -> accuracy {100*b0/len(keep):.1f}% -> {100*a1/len(keep):.1f}%")
            if bk * 12 <= fx and (best is None or gain > best[0] or (gain == best[0] and th > best[2])): best = (gain, l2, th)
    return (best[1], best[2]) if best else (0.1, 2.0)
def train(rows, l2):
    keep, X, y = prep(rows); mean, std = X.mean(0), X.std(0) + 1e-6
    w, b = fit((X - mean) / std, y, l2); return mean, std, w, b
def apply(model, rows, th):
    mean, std, w, b = model
    d = decide(proba((np.array([r["feat"] for r in rows], dtype=np.float64) - mean) / std, w, b), th)
    return np.where(np.array([r["bpm"] for r in rows]) < DOMAIN, d, 0)        # outside the range: left alone
def report(name, rows, d, listing=False):
    b0, a1, fx, bk = score(rows, d)
    print(f"{name} ({len(rows)}): accuracy {100*b0/len(rows):.1f}% -> {100*a1/len(rows):.1f}%  fixed {fx} broke {bk}")
    if listing:
        for r, k in zip(rows, d):
            if k and abs(r["truth"] / r["bpm"] - 1) < TOL: print(f"   broke {r['id']}: {r['bpm']:.1f} -> x{FACTORS[k]} (truth {r['truth']})")

data, second, out = load(sys.argv[1]), sys.argv[2], sys.argv[3]
keep, X, y = prep(data)
print(f"data {len(data)} (below {DOMAIN} BPM and usable: {len(keep)}: same {int((y==0).sum())}, x2 {int((y==1).sum())})")
if second.startswith("cv:"):
    # nested cross-validation: the dataset's own 10 folds. For each fold: choose parameters and train on the other 9 folds only, then judge this fold, so the reported numbers are on "unseen songs"
    import os
    fdir = second[3:]; fold_of = {}
    for i, f in enumerate(sorted(x for x in os.listdir(fdir) if x.startswith("fold"))):
        for l in open(os.path.join(fdir, f)): fold_of[l.strip().replace(".LOFI.mp3", "").replace(".mp3", "")] = i
    d = np.zeros(len(data), dtype=int); ids = np.array([fold_of.get(r["id"], -1) for r in data])
    for k in sorted(set(ids)):
        tr = [r for r, f in zip(data, ids) if f != k]; te = [r for r, f in zip(data, ids) if f == k]
        l2, th = select(tr); m = train(tr, l2); d[ids == k] = apply(m, te, th)
        print(f"  fold {k}: chose l2 {l2}, threshold {th}; " + "fixed {2} broke {3}".format(*score(te, d[ids == k])))
    report("HELD-OUT (nested cross-validation)", data, d, listing=True)
print("selecting on all data:")
l2, th = select(data, verbose=True)
print(f"chosen: l2 {l2}, threshold {th}")
model = train(data, l2)
report("fitted on these (optimistic)", data, apply(model, data, th))
if second not in ("-",) and not second.startswith("cv:"):
    report("TEST", load(second), apply(model, load(second), th), listing=True)
if len(sys.argv) > 4: report("EXTERNAL " + sys.argv[4], load(sys.argv[4]), apply(model, load(sys.argv[4]), th))
mean, std, w, b = model
r4 = lambda a: [round(float(v), 4) for v in a]
# the small-network model that tools/tempo/learn_mlp.py appends to the same file is kept as it is
try: rest = re.search(r"\n// small network model[\s\S]*$", open(out).read())
except FileNotFoundError: rest = None
open(out, "w").write("// tempo-octave-model.js — generated by tools/tempo/learn_linear.py, do not edit by hand. Standardise → linear → softmax, two classes = unchanged / ×2\n"
  + "// trained on GiantSteps Tempo with the v2 annotations by Schreiber & Müller (CC BY 4.0); data credits in analysis/tempo-octave.js\n"
  + "export const OCTAVE_LINEAR = " + json.dumps({"factors": list(FACTORS), "below": DOMAIN, "threshold": th, "mean": r4(mean), "std": r4(std), "b": r4(b), "w": [r4(v) for v in w]}) + ";\n"
  + (rest.group(0).lstrip("\n") if rest else ""))
print("wrote", out)
