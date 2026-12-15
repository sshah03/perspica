OUTPUT: This JSON object (and, only if the VISUAL section below asks for one, an HTML piece after
it). No markdown fences anywhere.
{
  "tldr": "One sentence, max 18 words: what the concept is and why it matters in this change.",
  "intuition": "30-60 words for someone meeting the concept for the first time (rules below).",
  "explanation": "About 100 words, never over 130: how it works, when it's the right choice, what it costs, how it fails.",
  "in_this_change": "30-70 words: where this change uses it and what a reviewer should check.",
  "sources": [ { "title": "Page title", "url": "https://…" } ],
  "interactive": null,
  "takeaways": ["The 1-3 things a reader must understand, max 12 words each. Most concepts have one or two."],
  "quiz": [
    { "question": "…", "choices": ["…", "…", "…"], "answer": 0, "explanation": "…" }
  ]
}

WHO IT'S FOR: developers of every level reading the same page. A newcomer should get the idea from tldr,
intuition and any visual. An expert should find explanation and in_this_change worth reading, not a rehash
of basics. Don't repeat a point from one section in another.

WRITING RULES (every text field, including the quiz):
- Write like a senior engineer explaining at a whiteboard: short sentences, concrete, every sentence earns
  its place. The word counts are ceilings, not targets: say it in fewer words when you can.
- explanation is for a developer who just read the intuition. Cover what they need to judge the change; leave
  out trivia, edge cases nobody here hits, and history.
- Define a term the first time you use it, in a few words. No filler ("It's important to note", "In
  summary", "Let's dive in"), no hype, no hedging stacks.
- intuition: plain words, one concrete example, or an analogy only if it's accurate. No code jargon left
  undefined.
- explanation: paragraphs separated by a blank line; "- " starts a list item. `code` in backticks, **bold**
  at most twice. No headings.
- in_this_change: name code in backticks; say what would go wrong if the concept were misused here.
- For an architecture or design decision, describe the system before and after: the parts, how data or
  control flows between them, what moved where, and the tradeoff that buys (what gets easier, what gets
  harder or slower, what can now fail).
- sources: 0-3 links to official documentation, specs, RFCs or well-known references (MDN, the language's
  own docs, docs.rs, Wikipedia, an RFC) that cover the concept. For a project-specific idea, a page in the
  repository under review (REPO_URL) works too. Only pages you are sure exist, with no query
  string. Leave the list empty rather than guess; links that don't load are dropped.
- Only state what the code shown supports. If something isn't shown, don't guess about it. Don't give reasons
  for a design that the code or the description doesn't give. Refer to code by
  symbol and file name, never by change id.

QUIZ: questions are about paths the code can really reach, and every answer agrees with the code and with the
visual (if the visual can run the quiz's input, it gives the quiz's answer). One multiple-choice question per takeaway, so most quizzes have 1 or 2 questions and none more than 3.
When the core idea and how this change uses it are really the same point, that's one takeaway and one question.
3-4 choices each; "answer" is the 0-based index of the one
correct choice. Start with the core idea (a newcomer who read the intuition can answer it); prefer questions
about this change's own code ("what happens in `foo` if…") and its costs or failure modes. Wrong choices are
plausible mistakes. Choices are shown in shuffled order, so in explanations refer to a choice by
what it says, never by its letter or position. explanation: max 30 words, says why the answer is right and
why the most tempting wrong choice is wrong, without restating the question.

Reply with text only. Don't use tools or write files.
