"""BrainNet: a small pre-LN transformer over player tokens (mirrors web/js/brain/model.js op for op).

Tokens (11): own players 0-4, enemy memories 0-4, one global token. Each token type has its own input
standardisation ((x - mean) / std, constants from the training set) and a 2-layer embedding
(Linear -> GELU -> Linear) plus a learned type vector. Then `layers` pre-LN blocks:
    x = x + Wo . softmax(Q K^T / sqrt(dh) + mask) V      (on LN1(x), `heads` heads)
    x = x + W2 . GELU(W1 . LN2(x))
and a final LayerNorm. Absent slots (no player) are masked out as keys (score -1e9); every query still
runs. GELU is the tanh approximation (JS has no erf). Heads:
    per own token: intent (7) | move (49) | look (32) | survive (1)    -> one Linear(d, 89)
    global token : win (1) | enemy grid (32*32 logits)                 -> one Linear(d, 1025)
"""
from __future__ import annotations

import math

import torch
import torch.nn as nn
import torch.nn.functional as Fn

from . import constants as C


def gelu(x):
    return Fn.gelu(x, approximate="tanh")


class Embed(nn.Module):
    def __init__(self, f_in: int, d: int):
        super().__init__()
        self.l1 = nn.Linear(f_in, d)
        self.l2 = nn.Linear(d, d)

    def forward(self, x):
        return self.l2(gelu(self.l1(x)))


class Block(nn.Module):
    def __init__(self, d: int, heads: int, mlp_ratio: int, dropout: float = 0.0):
        super().__init__()
        self.heads = heads
        self.ln1 = nn.LayerNorm(d)
        self.qkv = nn.Linear(d, 3 * d)
        self.proj = nn.Linear(d, d)
        self.ln2 = nn.LayerNorm(d)
        self.fc1 = nn.Linear(d, mlp_ratio * d)
        self.fc2 = nn.Linear(mlp_ratio * d, d)
        self.drop = nn.Dropout(dropout)

    def forward(self, x, key_bias):
        B, T, D = x.shape
        h = self.heads
        dh = D // h
        q, k, v = self.qkv(self.ln1(x)).split(D, dim=-1)
        q = q.view(B, T, h, dh).transpose(1, 2)
        k = k.view(B, T, h, dh).transpose(1, 2)
        v = v.view(B, T, h, dh).transpose(1, 2)
        s = (q @ k.transpose(-1, -2)) / math.sqrt(dh) + key_bias[:, None, None, :]
        a = torch.softmax(s, dim=-1)
        y = (a @ v).transpose(1, 2).reshape(B, T, D)
        x = x + self.drop(self.proj(y))
        x = x + self.drop(self.fc2(gelu(self.fc1(self.ln2(x)))))
        return x


class BrainNet(nn.Module):
    def __init__(self, f_own: int, f_en: int, f_g: int, d: int = 128, layers: int = 4, heads: int = 4,
                 mlp_ratio: int = 4, dropout: float = 0.0, n_intent: int = len(C.INTENTS), n_move: int = C.N_MOVE,
                 n_look: int = C.N_LOOK, grid: int = C.GRID_N * C.GRID_N):
        super().__init__()
        self.cfg = dict(f_own=f_own, f_en=f_en, f_g=f_g, d=d, layers=layers, heads=heads, mlp_ratio=mlp_ratio,
                        dropout=dropout, n_intent=n_intent, n_move=n_move, n_look=n_look, grid=grid)
        for name, f in (("own", f_own), ("en", f_en), ("g", f_g)):
            self.register_buffer(f"mean_{name}", torch.zeros(f))
            self.register_buffer(f"std_{name}", torch.ones(f))
        self.emb_own = Embed(f_own, d)
        self.emb_en = Embed(f_en, d)
        self.emb_g = Embed(f_g, d)
        self.type_emb = nn.Parameter(torch.zeros(3, d))
        self.blocks = nn.ModuleList([Block(d, heads, mlp_ratio, dropout) for _ in range(layers)])
        self.ln_f = nn.LayerNorm(d)
        self.head_player = nn.Linear(d, n_intent + n_move + n_look + 1)
        self.head_team = nn.Linear(d, 1 + grid)
        nn.init.normal_(self.type_emb, std=0.02)

    def set_norm(self, stats: dict):
        for name in ("own", "en", "g"):
            getattr(self, f"mean_{name}").copy_(torch.as_tensor(stats[f"mean_{name}"], dtype=torch.float32))
            getattr(self, f"std_{name}").copy_(torch.as_tensor(stats[f"std_{name}"], dtype=torch.float32))

    def forward(self, own, enemy, glob, own_mask, enemy_mask):
        """own [B,5,Fo], enemy [B,5,Fe], glob [B,Fg], masks [B,5] bool -> dict of logits."""
        B = own.shape[0]
        xo = self.emb_own((own - self.mean_own) / self.std_own) + self.type_emb[0]
        xe = self.emb_en((enemy - self.mean_en) / self.std_en) + self.type_emb[1]
        xg = self.emb_g((glob - self.mean_g) / self.std_g)[:, None, :] + self.type_emb[2]
        x = torch.cat([xo, xe, xg], dim=1)
        keep = torch.cat([own_mask, enemy_mask, torch.ones(B, 1, dtype=torch.bool, device=own.device)], dim=1)
        key_bias = torch.zeros(keep.shape, dtype=x.dtype, device=x.device).masked_fill(~keep, -1e9)
        for blk in self.blocks:
            x = blk(x, key_bias)
        x = self.ln_f(x)
        hp = self.head_player(x[:, :5])
        ht = self.head_team(x[:, -1])
        c = self.cfg
        i0, i1, i2 = c["n_intent"], c["n_intent"] + c["n_move"], c["n_intent"] + c["n_move"] + c["n_look"]
        return dict(intent=hp[..., :i0], move=hp[..., i0:i1], look=hp[..., i1:i2], survive=hp[..., i2],
                    win=ht[:, 0], grid=ht[:, 1:])


def n_params(m: nn.Module) -> int:
    return sum(p.numel() for p in m.parameters())


def from_checkpoint(path, map_location="cpu") -> tuple[BrainNet, dict]:
    ck = torch.load(path, map_location=map_location, weights_only=False)
    m = BrainNet(**ck["model_cfg"])
    m.load_state_dict(ck["state_dict"])
    m.eval()
    return m, ck


@torch.no_grad()
def calibrate_intent(model: BrainNet, intent_weights) -> BrainNet:
    """Undo the class weighting of the intent loss: a model trained with weighted cross-entropy estimates
    p_w(c|x) ~ w_c p(c|x), so subtracting log w_c from the intent logits restores pro frequencies.
    Folded into the head bias (export and evaluation use the calibrated model)."""
    w = torch.as_tensor(intent_weights, dtype=torch.float32)
    n = model.cfg["n_intent"]
    model.head_player.bias[:n] -= torch.log(w.clamp(min=1e-6))
    return model
