"""Vectorised point -> nav place (callout) lookup with the simulator's own definition.

web/js/sim/nav.js placeAt(x, y, z): the nav area (web/assets/de_dust2/nav.json) that contains (x, y) and whose floor
is closest to z, preferring floors at or slightly below the feet (dz = 2 (h - z) if h > z + 8, else z - h), and its
place name. Here the areas are rasterised on an 8 u grid (cell centres), each area's floor is the least-squares plane
through its polygon corners, and a point takes the best area among those that cover its cell. Points on no area get
the place of the nearest cell that has one (within 64 u), else ''. Used so that pro place sequences and the bots'
places share one definition (cs2bot/stats/build_tplans.py).
"""
from __future__ import annotations

import json

import numpy as np
from matplotlib.path import Path as MPath

from .common import ASSETS

CELL = 8.0
MAXK = 4


class NavPlaces:
    def __init__(self):
        nav = json.loads((ASSETS / "de_dust2" / "nav.json").read_text())
        areas = nav["areas"]
        names = sorted({a["place"] for a in areas if a.get("place")})
        self.names = [""] + names
        code = {n: i for i, n in enumerate(self.names)}
        xs = np.concatenate([np.asarray(a["poly"])[:, 0] for a in areas])
        ys = np.concatenate([np.asarray(a["poly"])[:, 1] for a in areas])
        self.x0, self.y0 = float(xs.min()) - CELL, float(ys.min()) - CELL
        self.nx = int((xs.max() - self.x0) / CELL) + 3
        self.ny = int((ys.max() - self.y0) / CELL) + 3
        cand = np.full((self.ny, self.nx, MAXK), -1, np.int32)
        ncand = np.zeros((self.ny, self.nx), np.int8)
        self.plane = np.zeros((len(areas), 3))          # z = a x + b y + c
        self.code = np.zeros(len(areas), np.int16)
        for i, a in enumerate(areas):
            P = np.asarray(a["poly"], float)
            A = np.c_[P[:, 0], P[:, 1], np.ones(len(P))]
            self.plane[i] = np.linalg.lstsq(A, P[:, 2], rcond=None)[0]
            self.code[i] = code.get(a.get("place") or "", 0)
            i0, i1 = int((P[:, 0].min() - self.x0) / CELL), int((P[:, 0].max() - self.x0) / CELL) + 1
            j0, j1 = int((P[:, 1].min() - self.y0) / CELL), int((P[:, 1].max() - self.y0) / CELL) + 1
            gi, gj = np.meshgrid(np.arange(i0, i1 + 1), np.arange(j0, j1 + 1))
            cx, cy = self.x0 + (gi + 0.5) * CELL, self.y0 + (gj + 0.5) * CELL
            inside = MPath(P[:, :2]).contains_points(np.c_[cx.ravel(), cy.ravel()], radius=1e-6).reshape(cx.shape)
            if not inside.any():   # thin area: take the cell of its centre
                inside = np.zeros_like(inside)
                inside[(min(inside.shape[0] - 1, int((np.mean(P[:, 1]) - self.y0) / CELL) - j0)),
                       (min(inside.shape[1] - 1, int((np.mean(P[:, 0]) - self.x0) / CELL) - i0))] = True
            for jj, ii in zip(gj[inside], gi[inside]):
                k = ncand[jj, ii]
                if k < MAXK:
                    cand[jj, ii, k] = i
                    ncand[jj, ii] = k + 1
        self.cand, self.ncand = cand, ncand

    def codes(self, x, y, z):
        """place codes (index into self.names) of points (arrays)."""
        x, y, z = (np.asarray(v, float) for v in (x, y, z))
        ii = np.clip(((x - self.x0) / CELL).astype(int), 0, self.nx - 1)
        jj = np.clip(((y - self.y0) / CELL).astype(int), 0, self.ny - 1)
        c = self.cand[jj, ii]                                     # [n, K]
        best = np.full(len(x), np.inf)
        out = np.zeros(len(x), np.int16)
        for k in range(MAXK):
            ai = c[:, k]
            ok = ai >= 0
            if not ok.any():
                continue
            pl = self.plane[np.where(ok, ai, 0)]
            h = pl[:, 0] * x + pl[:, 1] * y + pl[:, 2]
            dz = np.where(h > z + 8, (h - z) * 2, z - h)
            dz = np.where(ok, dz, np.inf)
            better = dz < best
            best = np.where(better, dz, best)
            out = np.where(better, self.code[np.where(ok, ai, 0)], out)
        miss = ~np.isfinite(best) | (out == 0)
        if miss.any():
            # nearest covered cell within 64 u (8 cells), same floor rule on its first candidate
            mi = np.flatnonzero(miss)
            for r in range(1, 9):
                if not len(mi):
                    break
                found = np.zeros(len(mi), bool)
                for dj in range(-r, r + 1):
                    for di in (-r, r) if abs(dj) < r else range(-r, r + 1):
                        j2 = np.clip(jj[mi] + dj, 0, self.ny - 1)
                        i2 = np.clip(ii[mi] + di, 0, self.nx - 1)
                        a0 = self.cand[j2, i2, 0]
                        take = (a0 >= 0) & ~found
                        if take.any():
                            cd = self.code[a0[take]]
                            good = cd > 0
                            idx = np.flatnonzero(take)[good]
                            out[mi[idx]] = cd[good]
                            found[idx] = True
                mi = mi[~found]
        return out

    def name(self, code: int) -> str:
        return self.names[int(code)]
