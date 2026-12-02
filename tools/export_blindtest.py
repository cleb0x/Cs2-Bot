"""Build web/data/blindtest/ for the "Pro or bot?" tab from web/data/replays (pro) and web/data/sim_replays (bot).

    python tools/export_blindtest.py [--seed N] [--bucket-kb 64]

Why: the tab must not reveal the source before the guess. Both sources are served from one folder under opaque ids,
so the request URL says nothing, and the clip files are normalised so that the content says as little as possible:
  - index.json     [{id, file, duration}], no source, no seed, no split, no match id; shuffled order.
  - cNNNN.json     replay format v1 without match_id/round_idx/start_tick/winner/reason/places/place (the tab uses none of
                   them); same key order and number format for both sources; whitespace-padded to a multiple of --bucket-kb,
                   so the file size does not separate the sources.
  - answers.json   {id: {src, match_id, round_idx, winner, reason, duration, seed}}, fetched by the tab only after a guess.
The two sources are balanced (same number of clips each, a seeded random subset of the larger one), so a uniform pick over
index.json is a fair coin. Rerunnable: it wipes the folder and rebuilds it, ids are re-drawn each run unless --seed is given.
Remaining tells (documented in docs/SCORECARD.md): the round length (n), play style, and anyone who fetches answers.json by hand.
"""
import argparse, json, os, random
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = ROOT / 'web/data/blindtest'


def load(dirname):
    d = ROOT / 'web/data' / dirname
    idx = json.loads((d / 'index.json').read_text())
    return [(m, json.loads((d / m['file']).read_text())) for m in idx]


def norm(v):
    if isinstance(v, float):
        return int(v) if v == int(v) else round(v, 1)
    if isinstance(v, list):
        return [norm(x) for x in v]
    if isinstance(v, dict):
        return {k: norm(v[k]) for k in sorted(v)}
    return v


def clean(r):
    r = {k: r[k] for k in ('version', 'map', 'hz', 'n', 'tracks', 'events')}
    r['tracks'] = [{k: v for k, v in t.items() if k != 'place'} for t in r['tracks']]
    return norm(r)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--seed', type=int, default=None)
    ap.add_argument('--bucket-kb', type=int, default=64)
    a = ap.parse_args()
    rnd = random.Random(a.seed if a.seed is not None else int.from_bytes(os.urandom(8), 'big'))
    pro, sim = load('replays'), load('sim_replays')
    n = min(len(pro), len(sim))
    if n == 0:
        raise SystemExit('need both web/data/replays and web/data/sim_replays')
    picked = [('pro', m, r) for m, r in rnd.sample(pro, n)] + [('sim', m, r) for m, r in rnd.sample(sim, n)]
    rnd.shuffle(picked)
    OUT.mkdir(parents=True, exist_ok=True)
    for f in OUT.glob('*.json'):
        f.unlink()
    bucket = a.bucket_kb * 1024
    index, answers = [], {}
    for i, (src, m, r) in enumerate(picked):
        cid = f'c{i:04d}'
        body = json.dumps(clean(r), separators=(',', ':'))
        body += ' ' * (-len(body.encode()) % bucket)
        (OUT / f'{cid}.json').write_text(body)
        index.append({'id': cid, 'file': f'{cid}.json', 'duration': m['duration']})
        answers[cid] = {k: m[k] for k in ('match_id', 'round_idx', 'winner', 'reason', 'duration')} | {'src': src}
        if 'seed' in m:
            answers[cid]['seed'] = m['seed']
    (OUT / 'index.json').write_text(json.dumps(index, separators=(',', ':')))
    (OUT / 'answers.json').write_text(json.dumps(answers, separators=(',', ':')))
    print(f'{len(picked)} clips ({n} pro + {n} bot) -> {OUT.relative_to(ROOT)}')


main()
