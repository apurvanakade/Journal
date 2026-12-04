import io
import json
import math
import os
import re
import sqlite3
import urllib.parse
import urllib.request
import zipfile
from datetime import date, datetime, timedelta, timezone

from flask import Flask, Response, abort, g, redirect, render_template, request, send_file, url_for
from markupsafe import Markup

DB_PATH = os.environ.get("JOURNAL_DB", "dev.db")
GTD_URL = os.environ.get("GTD_URL", "http://127.0.0.1:5005")
# Names are only learned from entries on or after this day (older ones taught too many title fragments).
NAMES_SINCE = os.environ.get("JOURNAL_NAMES_SINCE", "2026-10-26")

SCHEMA = """
CREATE TABLE IF NOT EXISTS entries (
    day TEXT PRIMARY KEY,          -- YYYY-MM-DD
    body TEXT NOT NULL,
    updated_at TEXT NOT NULL       -- UTC ISO timestamp; doubles as the version for conflict checks
);
CREATE TABLE IF NOT EXISTS drawings (  -- optional scribble box under an entry; same versioning
    day TEXT PRIMARY KEY,
    body TEXT NOT NULL,            -- bare SVG <path d="M…l…Z">s, 700 units wide (see INK, ink_height)
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS transcripts (  -- typed text of a day's drawing, by scripts/transcribe.py
    day TEXT PRIMARY KEY,
    body TEXT NOT NULL,
    drawing_version TEXT NOT NULL  -- the drawings.updated_at it was read from; differs once redrawn
);
"""
# The only drawing markup accepted: it's put back into the page with innerHTML. Each path is a
# stroke's filled outline: an absolute start, then relative steps (see svgPath in ink.js).
STROKE = re.compile(r"M[-0-9. ]+(l[-0-9. ]+)?Z")
INK = re.compile(rf'(<path d="{STROKE.pattern}"></path>)*')
PATH = re.compile(r'<path d="[^"]*"></path>')


def init(path=DB_PATH):
    """Create the tables if needed and switch to WAL (both persist in the file); once per process."""
    db = sqlite3.connect(path)
    db.execute("PRAGMA journal_mode=WAL")
    db.executescript(SCHEMA)
    db.close()


def connect(path=DB_PATH):
    db = sqlite3.connect(path, timeout=5)
    # SQLite's own lower() and LIKE only fold ASCII; search uses Python's, like snippet().
    db.create_function("pylower", 1, str.lower, deterministic=True)
    return db


app = Flask(__name__)
app.config["MAX_CONTENT_LENGTH"] = 8 * 1024 * 1024


_ready = False


def get_db():
    global _ready
    if "db" not in g:
        if not _ready:  # on first use, not at import: importing app (as the importer does) touches no DB
            init()
            _ready = True
        g.db = connect()
    return g.db


@app.teardown_appcontext
def close_db(_exc):
    db = g.pop("db", None)
    if db is not None:
        db.close()


DAY = re.compile(r"\d{4}-\d{2}-\d{2}")


def parse_day(s):
    """A YYYY-MM-DD day, or 404 (fromisoformat alone also takes 20261130, 2026-W48-1, …: one URL per day)."""
    try:
        if DAY.fullmatch(s):
            return date.fromisoformat(s)
    except ValueError:
        pass
    abort(404)


def now():
    return datetime.now(timezone.utc).isoformat(timespec="microseconds")


def all_days(db):
    return [r[0] for r in db.execute("SELECT day FROM entries UNION SELECT day FROM drawings ORDER BY day")]


@app.context_processor
def page_globals():
    """What base.html needs on every page: the days with an entry or drawing (calendar dots), and the
    server's today (the search page's calendar month; the scripts' "today" is the device's clock)."""
    return {"days": all_days(get_db()), "today": date.today().isoformat()}


def fetch(db, table, day, version="updated_at"):
    row = db.execute(f"SELECT body, {version} FROM {table} WHERE day = ?", (day,)).fetchone()
    return row if row else ("", "")


def write(db, table, day, body):
    """Upsert (or delete, if blank) and return the new version ("" when there's no entry)."""
    if not body.strip():
        db.execute(f"DELETE FROM {table} WHERE day = ?", (day,))
        return ""
    version = now()
    db.execute(
        f"INSERT INTO {table} (day, body, updated_at) VALUES (?, ?, ?) "
        "ON CONFLICT(day) DO UPDATE SET body = excluded.body, updated_at = excluded.updated_at",
        (day, body, version),
    )
    return version


@app.get("/")
def today():
    return redirect(url_for("entry", day=date.today().isoformat()))


@app.get("/<day>")
def entry(day):
    d = parse_day(day)
    db = get_db()
    body, version = fetch(db, "entries", d.isoformat())
    ink, ink_version = fetch(db, "drawings", d.isoformat())
    transcript, transcript_version = fetch(db, "transcripts", d.isoformat(), "drawing_version")
    return render_template(
        "index.html",
        day=d,
        body=body,
        version=version,
        ink=ink,
        ink_version=ink_version,
        transcript=transcript,
        stale=transcript_version != ink_version,
        ink_words=transcript_words(transcript) if ink else 0,
        prev=(d - timedelta(days=1)).isoformat(),
        next=(d + timedelta(days=1)).isoformat(),
    )


# Transcripts of drawings that still exist: one erased since stays in the table until the nightly job.
TRANSCRIPTS = "(SELECT day, body FROM transcripts WHERE day IN (SELECT day FROM drawings))"


def transcript_words(text):
    """Words in a transcription, counted like the editor's count(): runs of non-space holding a letter
    or digit, after dropping its bracketed notes ("[sketch of a graph]", "[?]") but not [illegible]."""
    text = re.sub(r"\[(?!illegible\])[^\]]*\]", " ", text)
    return sum(1 for w in text.split() if any(c.isalnum() for c in w))


@app.get("/api/<any(entries, drawings):table>/<day>")
def load(table, day):
    body, version = fetch(get_db(), table, parse_day(day).isoformat())
    return {"body": body, "version": version}


def versioned(table, day, change):
    """Save change(old body, current) inside one transaction, where current says whether the client's
    X-Base-Version (absent = no check) is the stored version; change returns the new body, or None
    for a conflict, answered with a 409 and the server's body for the client to resolve."""
    base = request.headers.get("X-Base-Version")
    db = get_db()
    db.execute("BEGIN IMMEDIATE")
    try:
        old, version = fetch(db, table, day)
        body = change(old, base is None or base == version)
        if body is None:
            db.rollback()
            return {"body": old, "version": version}, 409  # someone else saved first; the client asks
        if body != old:
            version = write(db, table, day, body)
        db.commit()
    except BaseException:
        db.rollback()
        raise
    return {"version": version}


@app.put("/api/entries/<day>")
def save(day):
    body = request.get_data(as_text=True)
    # A body identical to the stored one (a duplicate save) needs no check.
    return versioned("entries", parse_day(day).isoformat(), lambda old, current: body if current or body == old else None)


@app.patch("/api/drawings/<day>")
def save_drawing(day):
    """A drawing's change since the client's version: {"remove": [indices of its strokes], "add": [path data]}."""
    change = request.get_json(silent=True)
    remove, add = (change or {}).get("remove"), (change or {}).get("add")
    if not (isinstance(remove, list) and all(type(i) is int for i in remove)
            and isinstance(add, list) and all(isinstance(d, str) and STROKE.fullmatch(d) for d in add)):
        abort(400)

    def apply(old, current):
        if not current:
            return None  # the indices are into the client's version
        paths = PATH.findall(old)
        if any(not 0 <= i < len(paths) for i in remove):
            abort(400)
        gone = set(remove)
        return "".join([p for i, p in enumerate(paths) if i not in gone] + [f'<path d="{d}"></path>' for d in add])

    return versioned("drawings", parse_day(day).isoformat(), apply)


def snippet(body, terms, width=90):
    lower = body.lower()
    i = min((lower.find(t) for t in terms if t in lower), default=0)
    start = max(0, i - width // 3)
    text = body[start : start + width].replace("\n", " ")
    text = ("…" if start else "") + text + ("…" if start + width < len(body) else "")
    # Split on the terms before escaping (so a term can't match inside an entity); odd parts are hits.
    parts = re.split("(" + "|".join(re.escape(t) for t in terms) + ")", text, flags=re.IGNORECASE)
    return Markup("").join(Markup("<mark>%s</mark>") % p if n % 2 else p for n, p in enumerate(parts))


@app.get("/search")
def search():
    q = request.args.get("q", "").strip()
    terms = [t.lower() for t in q.split()]
    db = get_db()
    results = []
    if terms:
        where = " AND ".join(["instr(pylower(body), ?)"] * len(terms))
        # A day's typed entry and its drawing's transcript are searched as one text.
        rows = db.execute(
            "SELECT day, body FROM (SELECT day, "
            "trim(coalesce(e.body, '') || char(10, 10) || coalesce(t.body, ''), char(10)) AS body "
            f"FROM (SELECT day FROM entries UNION SELECT day FROM {TRANSCRIPTS}) "
            f"LEFT JOIN entries e USING (day) LEFT JOIN {TRANSCRIPTS} t USING (day)) WHERE {where} ORDER BY day DESC",
            terms,
        )
        results = [(date.fromisoformat(day), snippet(body, terms)) for day, body in rows]
    return render_template("search.html", q=q, results=results)


# Typing assists (desktop): a vocabulary for word completion, and the words you always capitalize
# mid-sentence (names, places) on at least two days, learned from the entries (names only from
# NAMES_SINCE on). Cached, as JSON, until any entry changes; the browser revalidates by ETag.
LINE_PREFIX = re.compile(r"^(#{1,6} |\s*(?:[-*+]|\d+[.)]) (?:\[[ xX]\] )?|>+ ?)")
NOISE = re.compile(r"`[^`]*`|\S*://\S*|\]\([^)]*\)|\[\[[^\]]*\]\]")
TOKEN = re.compile(r"[^\W\d_]+(?:['’][^\W\d_]+)*")
_words = (None, None)


def vocabulary(db):
    counts, lower, caps, caps_days = {}, {}, {}, {}
    fence = False
    for day, body in db.execute("SELECT day, body FROM entries"):
        for line in body.split("\n"):
            if re.match(r"\s*(```|~~~)", line):
                fence = not fence
            if fence or line.lstrip().startswith(("```", "~~~")):
                continue
            # Headings and table rows are Title Case, not evidence of a name.
            titled = re.match(r"\s*(#|\|)", line) or re.search(r"\S {3,}\S", line)
            line = NOISE.sub(" ", LINE_PREFIX.sub("", line))
            end = None
            for m in TOKEN.finditer(line):
                start = end is None or re.search(r"[.!?]", line[end : m.start()])
                end = m.end()
                w = re.sub(r"['’]s$", "", m.group())
                low = w.lower()
                if len(low) < 2 or low == "i" or low.startswith(("i'", "i’")):
                    continue
                counts[low] = counts.get(low, 0) + 1
                if w == low:
                    lower[low] = lower.get(low, 0) + 1
                elif day >= NAMES_SINCE and not start and not titled and w[0].isupper():
                    caps.setdefault(low, {})
                    caps[low][w] = caps[low].get(w, 0) + 1
                    caps_days.setdefault(low, set()).add(day)
        fence = False
    proper = {}
    for low, forms in caps.items():
        n = sum(forms.values())
        if len(caps_days[low]) >= 2 and lower.get(low, 0) * 10 < n:
            proper[low] = max(forms, key=forms.get)
    words = sorted((w for w, n in counts.items() if n >= 2 and len(w) >= 5), key=lambda w: -counts[w])
    return {"words": words[:20000], "proper": proper}


@app.get("/api/words")
def words():
    global _words
    db = get_db()
    key = db.execute("SELECT count(*), max(updated_at) FROM entries").fetchone()
    if _words[0] != key:
        _words = (key, json.dumps(vocabulary(db), ensure_ascii=False))
    resp = Response(_words[1], mimetype="application/json")
    resp.set_etag(f"{key[0]}-{key[1]}-{NAMES_SINCE}")
    resp.cache_control.no_cache = True
    return resp.make_conditional(request)


SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 700 %d" fill="#2b2a28">%s</svg>\n'


def outlines(body):
    """Each stroke's outline as absolute (x, y) points: the start, then the relative steps summed,
    rounded to tenths each step like shape() in ink.js."""
    for d in re.findall(r'd="([^"]*)"', body):
        n = [float(v) for v in re.findall(r"-?[\d.]+", d)]
        x, y, pts = 0, 0, []
        for dx, dy in zip(n[::2], n[1::2]):
            x, y = round(x + dx, 1), round(y + dy, 1)
            pts.append((x, y))
        yield pts


def ink_height(body):
    """The box height ink.js's fit() gives a drawing: 36-unit rows, 6 spare below the lowest stroke."""
    low = max((y for pts in outlines(body) for _, y in pts), default=0)
    return max(11, math.ceil(low / 36) + 6) * 36


@app.get("/export.zip")
def export():
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for day, body in get_db().execute("SELECT day, body FROM entries ORDER BY day"):
            z.writestr(f"journal/{day}.md", body)
        for day, body in get_db().execute("SELECT day, body FROM drawings ORDER BY day"):
            z.writestr(f"journal/{day}.svg", SVG % (ink_height(body), body))
        for day, body in get_db().execute(f"SELECT day, body FROM {TRANSCRIPTS} ORDER BY day"):
            z.writestr(f"journal/{day}.transcript.md", body)
    buf.seek(0)
    return send_file(buf, mimetype="application/zip", as_attachment=True,
                     download_name=f"journal-{date.today().isoformat()}.zip")


@app.post("/api/inbox")
def inbox():
    # A custom header can't be sent cross-site without a CORS preflight, which we never grant,
    # so other sites can't post here (PUTs are preflighted anyway).
    if "X-Requested-With" not in request.headers:
        abort(403)
    title = request.get_data(as_text=True).strip()
    if not title:
        abort(400)
    data = urllib.parse.urlencode({"title": title}).encode()
    try:
        with urllib.request.urlopen(GTD_URL + "/capture", data, timeout=5):
            pass
    except OSError:
        abort(502)
    return "", 204
