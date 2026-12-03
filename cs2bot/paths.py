"""Single place where local (outside git) data locations are resolved.

Environment variables (all optional):

    CS2BOT_DATA     root for everything that does not live in git. Default: ~/cs2-data
    CS2_HF_DIR      raw dataset download.            Default: $CS2BOT_DATA/hf
    CS2_PROCESSED   pipeline outputs.                Default: $CS2BOT_DATA/processed
    CS2_BRAIN_DIR   brain features and runs.         Default: $CS2_PROCESSED/brain
    AWPY_DATA_DIR   awpy map data (release 2000951). Default: $CS2BOT_DATA/awpy-data
    CS2_STATS_CACHE per-match caches of the stats builders (cs2bot/stats). Default: $CS2_PROCESSED/stats
"""
import os
from pathlib import Path


def _p(env, default):
    v = os.environ.get(env)
    return Path(v).expanduser() if v else Path(default)


DATA_ROOT = _p("CS2BOT_DATA", Path.home() / "cs2-data")
HF_DIR = _p("CS2_HF_DIR", DATA_ROOT / "hf")
HF_SAMPLE_DIR = DATA_ROOT / "hf-sample"
PROCESSED = _p("CS2_PROCESSED", DATA_ROOT / "processed")
BRAIN_DIR = _p("CS2_BRAIN_DIR", PROCESSED / "brain")
AWPY_DIR = _p("AWPY_DATA_DIR", DATA_ROOT / "awpy-data")
STATS_CACHE = _p("CS2_STATS_CACHE", PROCESSED / "stats")
GT_DIR = DATA_ROOT / "gt"
LOS_CASES = _p("LOS_CASES", DATA_ROOT / "los_cases.json")


def set_awpy_env():
    """Make awpy find its data (call before importing awpy)."""
    os.environ.setdefault("AWPY_DATA_DIR", str(AWPY_DIR))
