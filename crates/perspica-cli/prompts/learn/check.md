CHECK THE DRAFT. Another engineer wrote the draft above for this concept. Before it reaches reviewers, check it
against the code, as a careful reviewer would, and fix what's wrong. Work through each point:
1. Every claim in the title, tldr, intuition, explanation, in_this_change, quiz and the visual (in every state its
   controls can reach) is true for this code and for the real runtime. Anything that only holds in a model says so briefly in the lesson text.
2. Trace each number, output and string by hand on its input, the way this code computes it. Numbers, defaults and
   labels come from this code (its own constants, conversions and default settings), not from a reference table, a
   spec or memory. Fix any that don't match. A count or badge covers every
   item drawn, unchanged ones included, and has the same scope as its sentence.
3. "Before" is the real old behavior. If something is called hypothetical, check the removed code (and any removed
   dependency) first: when the old code really did it, show it as the real before.
4. For each absolute (every, only, always, never, can't, forever, "if X then Y"), look for a counterexample in the code,
   the tests and the rest of the diff, including the visual's own cases. A claimed cost or failure (spins forever,
   leaks, can't be caught) holds only if every exit path and every other check in the code allows it. A claim copied from a code comment is checked
   too: a changelog entry or a test can contradict it. Qualify it or remove it. The tldr and title agree with every
   case the visual shows.
5. Everything the diff adds is accounted for: no "breaks", "requires" or "can't catch" when the diff has code that
   handles it.
   A claim that rests on code not shown here (a default set in another file, a library's exact output, a value only
   running the code would give) goes only as far as the code shown supports: say what it depends on, or use the
   test's own values and say they're the test's.
6. The lesson and visual together show what sets the problem up, the condition that decides the outcome, and the
   outcome a user would see for the input shown. A case that was right before and is an error now is a
   regression, not colored as a fix.
7. Highlighted code is the line that causes the behavior. A part's detail quotes that part's own code. Each state
   change is pinned to the function that makes it.
8. Quiz answers agree with the code and with the visual, ask about paths the code can reach, and every question's
   premise is true.
9. A fact you correct in one place is corrected everywhere it appears: tldr, intuition, explanation, quiz, visual.
10. The script defines everything it uses and runs inside an IIFE, and the first view draws with no click.
11. The visual reads clearly at a glance: verdicts and colors match the outcomes they label, emphasis lands on what
   matters, captions and labels agree with what's drawn, and no text overlaps other text or lines. Text that only repeats what's already drawn or said can go.

OUTPUT: if nothing needs fixing, reply with exactly NO_CHANGES and nothing else. Otherwise reply with only a list of
fixes, each one in this form, and nothing else:
===FIND===
text copied exactly from the DRAFT, long enough to appear only once
===REPLACE===
the corrected text
===END===
- FIND is copied character for character from the draft as shown, including the JSON escaping inside the JSON part
  (\" and \n), so keep it short: a sentence, a label, a line, a number with a few words around it.
- In the JSON part, REPLACE keeps the JSON valid. To change a quiz answer, fix the question, choices, "answer" and
  explanation together, with one FIND that covers all of them.
- In the HTML, change only what's wrong. Keep the elements, classes and layout, and keep a replacement about as long
  as what it replaces, so it fits where the old text was. Fix the wrong labels, values or states; don't redraw.
- Fix only what's wrong or confusing, and keep the draft about as long as it is. Correct a claim in place, or cut it,
  rather than explaining around it. Don't restyle or reword correct text, and never remove a true claim unless it
  only repeats one. When the draft leaves out something a reviewer needs (points 5 and 6), add it to the lesson text
  in a sentence, not to the figure.
