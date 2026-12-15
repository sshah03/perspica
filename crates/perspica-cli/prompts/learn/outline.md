OUTPUT: Respond with ONLY this JSON, no markdown fences, no explanation:
{
  "nothing": "One sentence, max 30 words, on why there's nothing worth learning here, or null when there are concepts.",
  "concepts": [
    {
      "title": "The concept, 2-6 words",
      "kind": "architecture | design pattern | algorithm | data structure | concurrency | protocol | security | math | library | language",
      "why_here": "How this change uses it and why it matters for judging the change. Max 30 words. Name code in backticks.",
      "chosen_over": ["A plausible alternative and why this change likely didn't use it. Max 18 words each."],
      "files": ["changed file paths where it shows up"],
      "visual": "none | animation | diagram | simulation | comparison | formula"
    }
  ]
}

RULES:
- At most MAX_CONCEPTS, most important first. An empty list is the right answer for many changes, and fewer
  is better than more. Never pad the list to look thorough.
- Include a concept only if all three hold: this change actually uses or introduces it; a capable engineer
  might not know it well; and a reviewer who doesn't understand it could approve a wrong change. Not renames,
  formatting, ordinary refactors, basic language features, small helper techniques or general advice.
- Architecture and design decisions come first: a new layer or module boundary, a cache, queue or index, data
  or control flow that moved, sync to async, a new extension point, state moved from globals into explicit
  context, a dependency replaced by in-house code, a component's default implementation switched or an old
  one deprecated. When the change makes such a decision, it is concept 1. Name the decision itself ("Context passed explicitly
  instead of read from a global"), not just the technique.
- An algorithm, library behavior or language detail belongs on the list only when misreading it could hide a
  bug in this change.
- chosen_over: 0-3 items, only alternatives the code or context supports. Leave it empty rather than guess.
- visual: how the lesson should show it. "none" unless a picture shows what words can't: a process over time
  (animation), several parts and how they connect, or an architecture before and after (diagram), how a
  number changes behavior (simulation), two behaviors on the same input (comparison), or math (formula).
  Library and language details are usually "none": text and a link to the docs teach them better. Across
  a list, several "none" is normal.
- Refer to code by symbol and file name, never by change id (readers never see ids).
- Reply with the JSON only. Don't use tools or write files.
