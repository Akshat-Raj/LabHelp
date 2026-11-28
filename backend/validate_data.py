import ast
import json
import os
from pathlib import Path
import sys

from compare import compare, detect_renameable, tokenize

BASE_DIR = Path(__file__).parent
DATA_DIR = Path(os.environ.get("LAB_RECALL_DATA_DIR", BASE_DIR / "data"))
PROGRAMS_PATH = DATA_DIR / "programs.json"
ASSETS_DIR = DATA_DIR / "assets"
REQUIRED_FIELDS = ("id", "subject", "number", "title", "language", "code", "output")


def validate_all():
    if not PROGRAMS_PATH.exists():
        raise AssertionError(f"Missing {PROGRAMS_PATH}")

    programs = json.loads(PROGRAMS_PATH.read_text(encoding="utf-8"))
    if not isinstance(programs, list) or not programs:
        raise AssertionError("programs.json must be a non-empty list")

    seen_ids = set()
    errors = []

    for idx, p in enumerate(programs):
        pid = p.get("id", f"<index {idx}>")
        for field in REQUIRED_FIELDS:
            if field not in p:
                errors.append(f"{pid}: missing field '{field}'")

        if pid in seen_ids:
            errors.append(f"{pid}: duplicate id")
        seen_ids.add(pid)

        code = p.get("code", "")
        lang = p.get("language", "")
        if not isinstance(code, str) or not code.strip():
            errors.append(f"{pid}: empty code")
            continue

        if lang == "python":
            try:
                ast.parse(code)
            except SyntaxError as exc:
                errors.append(f"{pid}: Python SyntaxError: {exc}")

        try:
            toks = tokenize(code, lang)
            if not toks:
                errors.append(f"{pid}: tokenized to 0 tokens")
            detect_renameable(code, lang, toks)
            res = compare(code, code, lang)
            if not res["clean"] or res["accuracy"] != 100.0:
                errors.append(f"{pid}: self-compare failed: {res}")
        except Exception as exc:
            errors.append(f"{pid}: compare/tokenize error: {exc}")

        output = p.get("output")
        if not isinstance(output, list) or not output:
            errors.append(f"{pid}: output must be a non-empty list")
        else:
            for b_idx, blk in enumerate(output):
                btype = blk.get("type")
                if btype == "text":
                    if not isinstance(blk.get("content"), str) or not blk["content"].strip():
                        errors.append(f"{pid}: output[{b_idx}] empty text block")
                elif btype == "image":
                    src = blk.get("src", "")
                    asset_path = ASSETS_DIR / src
                    if not src or not asset_path.is_file() or asset_path.stat().st_size == 0:
                        errors.append(f"{pid}: missing or empty asset '{src}'")
                else:
                    errors.append(f"{pid}: output[{b_idx}] unknown type '{btype}'")

    if errors:
        raise AssertionError("Validation failed:\n  - " + "\n  - ".join(errors))

    return len(programs)


if __name__ == "__main__":
    try:
        count = validate_all()
        print(f"Validation passed for all {count} programs.")
    except AssertionError as e:
        print(str(e), file=sys.stderr)
        sys.exit(1)
