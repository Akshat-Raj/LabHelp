import ast
from collections import Counter, defaultdict, namedtuple
from difflib import SequenceMatcher
import re

from pygments.lexers import get_lexer_by_name
from pygments.token import Comment, Keyword, Name, Number, Operator, Punctuation, String

Tok = namedtuple("Tok", "text line ttype")
_IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")
_C_TYPE_MODIFIERS = {
    "const", "volatile", "static", "extern", "register", "signed", "unsigned",
    "short", "long", "inline", "final", "public", "private", "protected",
    "mutable", "constexpr", "auto",
}
_C_COMPOUND_TYPES = {"struct", "union", "enum", "class"}
_C_NON_DECL_PREV = {"return", "sizeof", "typeof", "delete", "throw", "new", "case", "goto"}


def tokenize(code, language):
    """Pygments tokens with comments and whitespace removed, each with start line and token type."""
    lexer = get_lexer_by_name(language)
    toks, line = [], 1
    for ttype, value in lexer.get_tokens(code):
        is_comment = (
            ttype in Comment
            and ttype not in Comment.Preproc
            and ttype not in Comment.PreprocFile
        )
        if value.strip() and not is_comment:
            text = value if ttype in String else value.strip()
            toks.append(Tok(text, line, ttype))
        line += value.count("\n")
    return toks


def _is_plain_ident(text):
    return bool(_IDENT_RE.match(text))


def _is_all_caps(text):
    return len(text) >= 2 and text == text.upper() and any(c.isalpha() for c in text)


def _python_renameable(code):
    try:
        tree = ast.parse(code)
    except SyntaxError:
        return set(), set()

    defined, imported, funcs = set(), set(), set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.Import, ast.ImportFrom)):
            for alias in node.names:
                imported.add(alias.asname or alias.name.split(".")[0])
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if not (node.name.startswith("__") and node.name.endswith("__")):
                defined.add(node.name)
                funcs.add(node.name)
            for arg in (
                list(node.args.posonlyargs)
                + list(node.args.args)
                + list(node.args.kwonlyargs)
                + ([node.args.vararg] if node.args.vararg else [])
                + ([node.args.kwarg] if node.args.kwarg else [])
            ):
                defined.add(arg.arg)
        elif isinstance(node, ast.Lambda):
            for arg in (
                list(node.args.posonlyargs)
                + list(node.args.args)
                + list(node.args.kwonlyargs)
                + ([node.args.vararg] if node.args.vararg else [])
                + ([node.args.kwarg] if node.args.kwarg else [])
            ):
                defined.add(arg.arg)
        elif isinstance(node, ast.Name) and isinstance(node.ctx, ast.Store):
            defined.add(node.id)
        elif isinstance(node, ast.ExceptHandler) and node.name:
            defined.add(node.name)

    return defined - imported, funcs - imported


def _matching_brace(toks, open_idx):
    depth = 0
    for idx in range(open_idx, len(toks)):
        if toks[idx].text == "{":
            depth += 1
        elif toks[idx].text == "}":
            depth -= 1
            if depth == 0:
                return idx
    return len(toks) - 1


def _tcl_renameable(toks):
    names = set()
    i, n = 0, len(toks)
    while i < n:
        txt = toks[i].text
        in_cmd_pos = i == 0 or toks[i].line > toks[i - 1].line or toks[i - 1].text in (";", "[", "{")
        if txt == "set" and in_cmd_pos and i + 1 < n:
            nxt = toks[i + 1]
            if nxt.ttype not in String and _is_plain_ident(nxt.text):
                names.add(nxt.text)
        elif txt == "foreach" and in_cmd_pos and i + 1 < n:
            nxt = toks[i + 1]
            if nxt.text == "{":
                end = _matching_brace(toks, i + 1)
                for k in range(i + 2, end):
                    if toks[k].ttype not in String and _is_plain_ident(toks[k].text):
                        names.add(toks[k].text)
            elif nxt.ttype not in String and _is_plain_ident(nxt.text):
                names.add(nxt.text)
        elif (txt == "proc" and in_cmd_pos or txt == "instproc") and i + 2 < n and toks[i + 2].text == "{":
            end = _matching_brace(toks, i + 2)
            depth = 0
            took_nested = False
            for k in range(i + 2, end + 1):
                t = toks[k].text
                if t == "{":
                    depth += 1
                    took_nested = False
                elif t == "}":
                    depth -= 1
                elif depth == 1 and t != "args" and _is_plain_ident(t):
                    names.add(t)
                elif depth == 2 and not took_nested and _is_plain_ident(t):
                    names.add(t)
                    took_nested = True
        i += 1
    return names


def _c_like_renameable(toks):
    funcs = {
        t.text
        for t in toks
        if t.ttype in Name.Function and t.text != "main" and _is_plain_ident(t.text)
    }
    vars_found = set()
    n = len(toks)
    i = 0

    def is_ident_tok(tok):
        return (
            (tok.ttype in Name or tok.ttype in Name.Variable)
            and tok.ttype not in Name.Builtin
            and _is_plain_ident(tok.text)
        )

    while i < n:
        at_boundary = (
            i == 0
            or toks[i - 1].ttype in Comment.Preproc
            or toks[i - 1].ttype in Comment.PreprocFile
            or toks[i - 1].text in (";", "{", "}", "(", ",", ":")
        )
        if not at_boundary or toks[i].text in _C_NON_DECL_PREV:
            i += 1
            continue

        j = i
        saw_type = False
        saw_keyword_type = False

        while j < n and toks[j].text in _C_TYPE_MODIFIERS:
            saw_type = True
            saw_keyword_type = True
            j += 1

        if j < n and toks[j].text in _C_COMPOUND_TYPES:
            j += 1
            if j < n and (toks[j].ttype in Name.Class or is_ident_tok(toks[j])):
                j += 1
                saw_type = True
                saw_keyword_type = True
        elif j < n and toks[j].ttype in Keyword.Type:
            j += 1
            saw_type = True
            saw_keyword_type = True
        elif j < n and is_ident_tok(toks[j]):
            # Custom type like `String[] args`, `Scanner sc`, `vector<int> v`, `string s`
            j += 1
            saw_type = True

        if not saw_type or j >= n:
            i += 1
            continue

        # Optional template args `<...>` or array suffix `[]` after type
        if toks[j].text == "<":
            angle = 1
            j += 1
            while j < n and angle > 0:
                if toks[j].text == "<":
                    angle += 1
                elif toks[j].text == ">":
                    angle -= 1
                j += 1
            saw_keyword_type = True
        while j + 1 < n and toks[j].text == "[" and toks[j + 1].text == "]":
            j += 2
            saw_keyword_type = True

        # Reject plain `a * b` unless a keyword/compound/generic/array type was seen
        if not saw_keyword_type and j < n and toks[j].text in ("*", "&"):
            i += 1
            continue

        # Parse comma-separated declarators on this declaration
        paren_depth, bracket_depth, brace_depth = 0, 0, 0
        expect_name = True
        while j < n:
            t = toks[j].text
            if paren_depth == 0 and bracket_depth == 0 and brace_depth == 0:
                if t in (";", ")", "{", ":"):
                    break
                if t == ",":
                    expect_name = True
                    j += 1
                    continue
                if t in ("*", "&") and expect_name:
                    j += 1
                    continue
                if expect_name and is_ident_tok(toks[j]):
                    nxt = toks[j + 1].text if j + 1 < n else ""
                    if nxt in ("=", ",", ";", "[", ")", ":"):
                        if not _is_all_caps(toks[j].text) and toks[j].text != "main":
                            vars_found.add(toks[j].text)
                        expect_name = False
                        j += 1
                        continue
                    # Could be a function declaration `foo(` -> exit variable scan
                    break
                if t == "=":
                    expect_name = False
                    j += 1
                    continue
                if expect_name:
                    break
            if t == "(":
                paren_depth += 1
            elif t == ")" and paren_depth > 0:
                paren_depth -= 1
            elif t == "[":
                bracket_depth += 1
            elif t == "]" and bracket_depth > 0:
                bracket_depth -= 1
            elif t == "{":
                brace_depth += 1
            elif t == "}" and brace_depth > 0:
                brace_depth -= 1
            j += 1

        i += 1

    return vars_found | funcs, funcs


def _awk_renameable(toks):
    names = set()
    assign_ops = {"=", "+=", "-=", "*=", "/=", "%=", "++", "--"}
    for i, tok in enumerate(toks):
        if tok.ttype in Name.Other and _is_plain_ident(tok.text) and i + 1 < len(toks):
            if toks[i + 1].text in assign_ops:
                names.add(tok.text)
    return names


def detect_renameable(code, language, toks=None):
    """Return (renameable_names, defined_function_names) detected from reference code."""
    lang = language.lower()
    if lang == "python":
        return _python_renameable(code)
    toks = toks if toks is not None else tokenize(code, language)
    if lang == "tcl":
        return _tcl_renameable(toks), set()
    if lang == "awk":
        return _awk_renameable(toks), set()
    if lang in ("c", "cpp", "java"):
        return _c_like_renameable(toks)
    return set(), set()


def _ident_parts(tok, language):
    """Extract (form, base_name) for an identifier-like token, or None if not an identifier."""
    if (
        tok.ttype in String
        or tok.ttype in Keyword
        or tok.ttype in Number
        or tok.ttype in Punctuation
        or tok.ttype in Operator
        or tok.ttype in Comment
        or tok.ttype in Name.Builtin
    ):
        return None
    text = tok.text
    if language.lower() == "tcl":
        if text.startswith("${") and text.endswith("}") and _is_plain_ident(text[2:-1]):
            return ("braced", text[2:-1])
        if text.startswith("$") and _is_plain_ident(text[1:]):
            return ("dollar", text[1:])
        if _is_plain_ident(text):
            return ("bare", text)
        return None
    return ("bare", text) if _is_plain_ident(text) else None


def _is_member_access(toks, idx, language):
    if idx == 0:
        return False
    prev = toks[idx - 1].text
    if language.lower() == "tcl":
        return prev == "-"
    if prev in (".", "->", "::"):
        return True
    if prev == ">" and idx >= 2 and toks[idx - 2].text == "-":
        return True
    return False


def _is_renameable_pos(toks, idx, renameable, defined_funcs, explicit_renames, language):
    parts = _ident_parts(toks[idx], language)
    if not parts:
        return False
    _, name = parts
    if name not in renameable:
        return False
    if _is_member_access(toks, idx, language):
        return False
    if language.lower() in ("c", "cpp", "java"):
        if name not in explicit_renames and _is_all_caps(name):
            return False
        if idx + 1 < len(toks) and toks[idx + 1].text == "(" and name not in defined_funcs and name not in explicit_renames:
            return False
    return True


def _format_with_form(name, form):
    if form == "dollar":
        return f"${name}"
    if form == "braced":
        return f"${{{name}}}"
    return name


def _reconcile_renames(ref, att, opcodes, renameable, defined_funcs, explicit_renames, language):
    fixed_ref_idents = set()
    for idx, tok in enumerate(ref):
        parts = _ident_parts(tok, language)
        if parts and not _is_renameable_pos(ref, idx, renameable, defined_funcs, explicit_renames, language):
            fixed_ref_idents.add(parts[1])
    disallowed_targets = fixed_ref_idents - renameable

    # Pass 1: collect all aligned identifier observations.
    observations = []  # (rp, ap, form, rname, aname, valid_sub)
    for op, i1, i2, j1, j2 in opcodes:
        if op == "equal" or (op == "replace" and (i2 - i1) == (j2 - j1)):
            for k in range(i2 - i1):
                rp, ap = i1 + k, j1 + k
                if not _is_renameable_pos(ref, rp, renameable, defined_funcs, explicit_renames, language):
                    continue
                r_form, rname = _ident_parts(ref[rp], language)
                a_parts = _ident_parts(att[ap], language)
                valid_sub = (
                    a_parts is not None
                    and a_parts[0] == r_form
                    and (a_parts[1] == rname or a_parts[1] not in disallowed_targets)
                )
                aname = a_parts[1] if a_parts is not None else None
                observations.append((rp, ap, r_form, rname, aname, valid_sub))

    obs_by_ref = defaultdict(list)
    first_pos = {}
    for rp, ap, r_form, rname, aname, valid_sub in observations:
        if valid_sub:
            obs_by_ref[rname].append((rp, ap, r_form, aname))
            first_pos.setdefault(rname, rp)

    # Pick preferred target for each reference name, then enforce 1-to-1 bijection.
    preferred = {}
    target_counts = {}
    for rname, entries in obs_by_ref.items():
        counts = Counter(e[3] for e in entries)
        target_counts[rname] = counts
        best_target = min(
            counts.keys(),
            key=lambda tgt: (-counts[tgt], 0 if tgt == rname else 1, next(e[0] for e in entries if e[3] == tgt)),
        )
        preferred[rname] = best_target

    owners = defaultdict(list)
    for rname, tgt in preferred.items():
        owners[tgt].append(rname)

    accepted = {}
    claimed_targets = {}
    for tgt, rnames in owners.items():
        winner = min(
            rnames,
            key=lambda rn: (0 if rn == tgt else 1, -target_counts[rn][tgt], first_pos[rn]),
        )
        accepted[winner] = tgt
        claimed_targets[tgt] = winner

    # Map aligned positions to accepted / rejected decisions.
    decisions = {}  # (rp, ap) -> ("ok" | "rename" | "conflict", note_or_expected)
    for rp, ap, r_form, rname, aname, valid_sub in observations:
        if not valid_sub:
            continue
        if accepted.get(rname) == aname:
            decisions[(rp, ap)] = ("ok" if rname == aname else "rename", (rname, aname))
        elif rname in accepted:
            exp_name = accepted[rname]
            decisions[(rp, ap)] = (
                "conflict",
                (
                    _format_with_form(exp_name, r_form),
                    f"Inconsistent rename: `{rname}` mapped to `{exp_name}` elsewhere",
                ),
            )
        else:
            # rname lost its preferred target to another ref variable (collision)
            claimed_by = claimed_targets.get(aname)
            note = (
                f"`{aname}` is already used for `{claimed_by}`"
                if claimed_by and claimed_by != rname
                else f"Inconsistent rename for `{rname}`"
            )
            decisions[(rp, ap)] = ("conflict", (_format_with_form(rname, r_form), note))

    return decisions


def _issue_entry(kind, expected, got, line, ref_line, ref_lines, note=None):
    entry = {
        "kind": kind,
        "expected": expected,
        "got": got,
        "line": line,
        "ref_line": ref_line,
        "ref_text": ref_lines[ref_line - 1].strip() if 0 < ref_line <= len(ref_lines) else "",
    }
    if note:
        entry["note"] = note
    return entry


def compare(reference, attempt, language, *, allow_renames=True, fixed_names=None, renamable=None):
    ref, att = tokenize(reference, language), tokenize(attempt, language)
    a, b = [t.text for t in ref], [t.text for t in att]
    ref_lines = reference.splitlines()
    sm = SequenceMatcher(None, a, b, autojunk=False)
    opcodes = sm.get_opcodes()

    decisions = {}
    if allow_renames:
        auto_names, defined_funcs = detect_renameable(reference, language, ref)
        explicit_renames = set(renamable or ())
        all_renameable = (auto_names | explicit_renames) - set(fixed_names or ())
        if all_renameable:
            decisions = _reconcile_renames(
                ref, att, opcodes, all_renameable, defined_funcs, explicit_renames, language
            )

    issues, matched = [], 0
    rename_counts = Counter()
    rename_order = {}

    for op, i1, i2, j1, j2 in opcodes:
        if op == "equal":
            for k in range(i2 - i1):
                rp, ap = i1 + k, j1 + k
                dec = decisions.get((rp, ap))
                if dec and dec[0] == "conflict":
                    exp_text, note = dec[1]
                    issues.append(
                        _issue_entry("wrong", exp_text, att[ap].text, att[ap].line, ref[rp].line, ref_lines, note)
                    )
                else:
                    matched += 1
            continue

        if op == "replace" and (i2 - i1) == (j2 - j1) and decisions:
            bad_indices = []

            def flush_bad():
                if not bad_indices:
                    return
                first_rp, first_ap = bad_indices[0]
                exp = " ".join(a[rp] for rp, _ in bad_indices)
                got = " ".join(b[ap] for _, ap in bad_indices)
                issues.append(
                    _issue_entry("wrong", exp, got, att[first_ap].line, ref[first_rp].line, ref_lines)
                )
                bad_indices.clear()

            for k in range(i2 - i1):
                rp, ap = i1 + k, j1 + k
                dec = decisions.get((rp, ap))
                if dec and dec[0] == "rename":
                    flush_bad()
                    rname, aname = dec[1]
                    matched += 1
                    rename_counts[(rname, aname)] += 1
                    rename_order.setdefault((rname, aname), rp)
                elif dec and dec[0] == "ok":
                    flush_bad()
                    matched += 1
                elif dec and dec[0] == "conflict":
                    flush_bad()
                    exp_text, note = dec[1]
                    issues.append(
                        _issue_entry("wrong", exp_text, att[ap].text, att[ap].line, ref[rp].line, ref_lines, note)
                    )
                elif a[rp] == b[ap]:
                    flush_bad()
                    matched += 1
                else:
                    bad_indices.append((rp, ap))
            flush_bad()
            continue

        kind = {"delete": "missing", "insert": "extra", "replace": "wrong"}[op]
        ref_line = ref[i1].line if i1 < i2 else (ref[i1 - 1].line if i1 > 0 else 1)
        line = (att[j1 - 1].line if j1 > 0 else 1) if kind == "missing" else att[j1].line
        issues.append(
            _issue_entry(kind, " ".join(a[i1:i2]), " ".join(b[j1:j2]), line, ref_line, ref_lines)
        )

    # A chunk that is both missing and extra was typed in the wrong place.
    missing_by_text = {i["expected"]: i for i in issues if i["kind"] == "missing"}
    dropped = set()
    for i in issues:
        if i["kind"] == "extra" and i["got"] in missing_by_text:
            m = missing_by_text.pop(i["got"])
            i["kind"], i["expected"] = "moved", i["got"]
            i["ref_line"], i["ref_text"] = m["ref_line"], m["ref_text"]
            dropped.add(id(m))
    issues = [i for i in issues if id(i) not in dropped]

    renames = [
        {"from": rname, "to": aname, "count": rename_counts[(rname, aname)]}
        for (rname, aname) in sorted(rename_counts, key=lambda pair: rename_order[pair])
    ]

    return {
        "accuracy": round(100 * matched / len(a), 1) if a else 100.0,
        "clean": not issues,
        "issues": issues,
        "renames": renames,
    }
