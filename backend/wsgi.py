import os
from pathlib import Path
import sys

BACKEND_DIR = Path(__file__).resolve().parent
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

os.environ.setdefault("LAB_RECALL_ENV", "production")
os.environ.setdefault("LAB_RECALL_HTTPS", "1")

from app import app as application  # noqa: E402
