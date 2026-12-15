#!/usr/bin/env python3
"""Writes teach-me's briefs from Learn's prompts here.

Usage: scripts/teach-me-sync.py [path to the teach-me repo] [--check]

The prompts in crates/perspica-cli/prompts/learn are the source for both. Text in
[[p:...]] is only for perspica and text in [[t:...]] only for teach-me; the rest is
shared. perspica renders its own version when it starts. This renders teach-me's into
its references folder. With --check it changes nothing and exits 1 if any brief would
change.
"""
import pathlib
import re
import sys

FILES = [("outline.md", "concepts.md"), ("lesson.md", "lesson.md"), ("figure.md", "figure.md"), ("check.md", "check.md")]
SPAN = re.compile(r"\[\[([pt]):(.*?)\]\]", re.S)


def render(text, target):
    """The text for one target, "p" or "t"."""
    out = SPAN.sub(lambda m: m.group(2) if m.group(1) == target else "", text)
    if "[[" in out or "]]" in out:
        sys.exit("A [[ or ]] is left after rendering. Check the spans.")
    return out.strip() + "\n"


def main():
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    check = "--check" in sys.argv
    here = pathlib.Path(__file__).resolve().parent.parent / "crates/perspica-cli/prompts/learn"
    teach = pathlib.Path(args[0] if args else here.parents[4] / "teach-me")
    refs = teach / ".claude/skills/teach-me/references"
    if not refs.is_dir():
        sys.exit(f"No teach-me references at {refs}")
    stale = []
    for ours, theirs in FILES:
        text = render((here / ours).read_text(), "t")
        path = refs / theirs
        if path.read_text() != text:
            stale.append(theirs)
            if not check:
                path.write_text(text)
    if check and stale:
        sys.exit(f"Out of date in teach-me: {', '.join(stale)}. Run scripts/teach-me-sync.py.")
    print(("Would update: " if check else "Updated: ") + (", ".join(stale) or "nothing"))


if __name__ == "__main__":
    main()
