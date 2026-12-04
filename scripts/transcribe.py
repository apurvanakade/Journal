"""Transcribe handwriting: the typed text of each drawing, shown under it and searched with the entry.

Run nightly (cron / systemd timer). Each past day (before today, server-local) whose drawing changed
since its last transcription is rendered to PNG and read by Claude; today's drawing waits until it's
done. A day redrawn later is transcribed again on the next run, once. Transcripts of drawings since
erased are deleted. Needs ANTHROPIC_API_KEY (or another credential the Anthropic SDK finds).

    uv run python scripts/transcribe.py [--dry-run] [--day YYYY-MM-DD] [--png DIR] [--model ID] [--print]

--dry-run lists what would be sent; --day limits the run to one day (today included, for testing);
--png also writes the page images there (to check what Claude sees); --model overrides MODEL;
--print prints each transcription instead of storing it (to compare models).
"""

import argparse
import base64
import sys
from datetime import date
from pathlib import Path

import anthropic
import resvg_py

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
from app import DB_PATH, connect, init, outlines, vocabulary  # noqa: E402

MODEL = "claude-sonnet-5-5"  # matched Opus on a real page; Haiku misread a name
ROW, W = 36, 700      # ink.js's row height and page width, in units
TILE_ROWS = 16        # rows per image, so a long page isn't shrunk to illegibility in one image
SCALE = 1.6           # pixels per unit: a ruled row is ~58 px, a tile at most 1120 x ~1000 px
PAD = 6               # units of margin around a tile's strokes

SYSTEM = """You transcribe pages of handwriting from a personal journal into typed text.

The images are consecutive slices of one page, top to bottom, written with a stylus on ruled lines.
Return only the transcription: no preamble, notes or commentary.

- Keep the writer's words, spelling, punctuation and capitalization as written; don't correct or rephrase.
- Join the lines of a paragraph into one line; start a new line where the writer started a new paragraph,
  list item or heading. Write lists as Markdown lists ("- " or "1. ").
- Leave out crossed-out words and scribbles. Describe a drawing or diagram briefly in square brackets,
  e.g. [sketch of a graph].
- A word you can't read becomes [illegible]; a word you're unsure of gets [?] after it.
- If the page has no writing at all, return nothing."""


def tiles(body):
    """The page as SVG slices of up to TILE_ROWS rows: each stroke goes in the slice holding its middle
    row, so no stroke is cut or shown twice."""
    rows = {}
    for pts in outlines(body):
        if not pts:
            continue
        xs, ys = [p[0] for p in pts], [p[1] for p in pts]
        rows.setdefault(int((min(ys) + max(ys)) / 2 // ROW) // TILE_ROWS, []).append((pts, min(ys), max(ys)))
    for _, strokes in sorted(rows.items()):
        top = max(0, min(s[1] for s in strokes) - PAD)
        bottom = max(s[2] for s in strokes) + PAD
        paths = "".join(
            '<path d="M' + " L".join(f"{x} {y}" for x, y in pts) + 'Z"/>' for pts, _, _ in strokes
        )
        yield (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 {top} {W} {bottom - top}" '
               f'width="{W}" height="{bottom - top}"><rect x="0" y="{top}" width="{W}" '
               f'height="{bottom - top}" fill="#fff"/><g fill="#000">{paths}</g></svg>')


def png(svg):
    return bytes(resvg_py.svg_to_bytes(svg_string=svg, zoom=SCALE, skip_system_fonts=True))


def transcribe(client, images, entry, names, model=MODEL):
    context = []
    if entry.strip():
        context.append(f"The same day's typed journal entry, for context (don't transcribe it):\n<entry>\n{entry}\n</entry>")
    if names:
        context.append("Names that appear in this journal, as the writer spells them: " + ", ".join(names))
    content = [{"type": "image", "source": {"type": "base64", "media_type": "image/png",
                                            "data": base64.standard_b64encode(i).decode()}} for i in images]
    content.append({"type": "text", "text": "\n\n".join(context + ["Transcribe the handwriting in these images."])})
    # A safety-classifier refusal is retried on another model in the same call (Haiku has no fallback).
    fallback = {} if "haiku" in model else {"betas": ["server-side-fallback-2026-07-01"], "fallbacks": "default"}
    response = client.beta.messages.create(
        model=model,
        max_tokens=16000,
        system=SYSTEM,
        output_config={"effort": "high"},
        messages=[{"role": "user", "content": content}],
        **fallback,
    )
    if response.stop_reason != "end_turn":
        raise RuntimeError(f"stopped with {response.stop_reason} (request {response._request_id})")
    return "".join(b.text for b in response.content if b.type == "text").strip()


def main():
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--day")
    ap.add_argument("--png", type=Path)
    ap.add_argument("--model", default=MODEL)
    ap.add_argument("--print", action="store_true")
    args = ap.parse_args()

    init(DB_PATH)
    db = connect(DB_PATH)
    orphans = "FROM transcripts WHERE day NOT IN (SELECT day FROM drawings)"
    if args.dry_run:
        gone = db.execute(f"SELECT count(*) {orphans}").fetchone()[0]
    else:
        gone = db.execute(f"DELETE {orphans}").rowcount
        db.commit()
    where, params = ("d.day = ?", [args.day]) if args.day else ("d.day < ?", [date.today().isoformat()])
    if not args.print:  # printing (a comparison) reads a day again even if its transcript is current
        where += " AND t.drawing_version IS NOT d.updated_at"
    todo = db.execute(
        "SELECT d.day, d.body, d.updated_at, coalesce(e.body, '') FROM drawings d "
        "LEFT JOIN transcripts t USING (day) LEFT JOIN entries e USING (day) "
        f"WHERE {where} ORDER BY d.day",
        params,
    ).fetchall()
    print(f"{len(todo)} to transcribe, {gone} transcripts of erased drawings deleted")
    if not todo:
        return
    names = sorted(set(vocabulary(db)["proper"].values()))
    client = None if args.dry_run else anthropic.Anthropic()
    failed = 0
    for day, body, version, entry in todo:
        images = [png(svg) for svg in tiles(body)]
        if args.png:
            args.png.mkdir(parents=True, exist_ok=True)
            for i, data in enumerate(images):
                (args.png / f"{day}-{i + 1}.png").write_bytes(data)
        print(f"{day}: {len(images)} image(s), {sum(map(len, images)) // 1024} KB", end="", flush=True)
        if args.dry_run:
            print()
            continue
        try:
            text = transcribe(client, images, entry, names, args.model)
        except (anthropic.APIError, RuntimeError) as e:  # the next run tries again
            failed += 1
            print(f": failed: {e}")
            continue
        if args.print:
            print(f" ({args.model}):\n{text}\n")
            continue
        # Kept only if the drawing is still the one read; a newer one is transcribed next run.
        cur = db.execute(
            "INSERT INTO transcripts (day, body, drawing_version) SELECT ?, ?, ? "
            "WHERE EXISTS (SELECT 1 FROM drawings WHERE day = ? AND updated_at = ?) "
            "ON CONFLICT(day) DO UPDATE SET body = excluded.body, drawing_version = excluded.drawing_version",
            (day, text, version, day, version),
        )
        db.commit()
        print(f": {len(text.split())} words" if cur.rowcount else ": redrawn meanwhile, next run")
    sys.exit(1 if failed else 0)


if __name__ == "__main__":
    main()
