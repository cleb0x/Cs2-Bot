# Resolve the awpy data location once, before any module imports awpy (see cs2bot/paths.py).
# This also makes the fallback default inside cs2bot/brain/knowledge.py a no-op.
from . import paths as _paths

_paths.set_awpy_env()
