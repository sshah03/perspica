#!/usr/bin/env python3
"""Shows where teach-me's briefs differ from Learn's prompts here.

Usage: scripts/teach-me-drift.py [path to the teach-me repo]

Learn's prompts in crates/perspica-cli/prompts/learn are the source. teach-me's
references say the same things in a skill's words, so this compares sentences, not
lines. Sentences only in perspica may need porting to teach-me. Sentences only in
teach-me are either about how a skill works or worth bringing back here.
"""
import pathlib
import re
import sys

PAIRS = [("outline.md", "concepts.md"), ("lesson.md", "lesson.md"), ("figure.md", "figure.md"), ("check.md", "check.md")]


def sentences(text):
    text = re.sub(r"\s+", " ", text)
    return [s.strip() for s in re.split(r"(?<=[.!?])\s", text) if len(s.strip()) > 20]


def main():
    here = pathlib.Path(__file__).resolve().parent.parent / "crates/perspica-cli/prompts/learn"
    teach = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else here.parents[4] / "teach-me")
    refs = teach / ".claude/skills/teach-me/references"
    if not refs.is_dir():
        sys.exit(f"No teach-me references at {refs}")
    for ours, theirs in PAIRS:
        a, b = sentences((here / ours).read_text()), sentences((refs / theirs).read_text())
        only_a = [s for s in a if s not in b]
        only_b = [s for s in b if s not in a]
        print(f"== {ours} vs {theirs}: {len(a) - len(only_a)} of {len(a)} sentences shared")
        for s in only_a:
            print(f"  perspica: {s}")
        for s in only_b:
            print(f"  teach-me: {s}")
        print()


if __name__ == "__main__":
    main()
