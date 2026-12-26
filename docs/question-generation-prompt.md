# Question generation prompt

> **PLACEHOLDER, NOT FINAL.** Daniel's exact prompt goes here. Until he
> supplies it, this file only fixes the contract around the prompt: the
> inputs it receives, the JSON it must return, and the quality rules every
> generated batch is reviewed against. Do not treat the wording below as
> approved, and do not generate production batches from it.

## Where the output goes

Generated questions are imported only as drafts through the admin MCP tool
`testflow_create_question_draft_batch` (scope `questions:draft`). They land
with `status: 'draft'`, `isActive: false`, a dedupe hash and source
tracking, and publish only after human review. The prompt must never be
wired to a publish path.

## Inputs the prompt receives

| Input | Meaning |
| --- | --- |
| `subjectCode` | Course code, e.g. `MTH101`. Must already exist; MCP never auto-creates subjects. |
| `sourceName` | Human name of the source material (book/slides title). |
| `sourceBookId` | Optional library `Book` id the material came from. |
| `sourceChecksum` | Optional checksum of the source file, for provenance. |
| `pageRange` | Pages covered by this batch, e.g. `12-18`. |
| `sourceText` | Extracted text of those pages. The only factual source allowed. |
| `questionCount` | How many questions to produce for this batch. |
| `topics` | Allowed topic labels for the course, if a controlled list exists. |

## Output JSON schema (must match the draft-batch tool)

Return one JSON object, no prose around it:

```json
{
  "subjectCode": "MTH101",
  "sourceName": "MTH 101 lecture slides, week 3",
  "pageRange": "12-18",
  "questions": [
    {
      "stem": "Question text, self-contained, no reference to 'the passage above'.",
      "options": ["Option A", "Option B", "Option C", "Option D"],
      "correctIndex": 0,
      "explanation": "Worked reason the correct option is right and the common trap is wrong.",
      "topic": "Limits",
      "subtopic": "Limits at infinity",
      "difficulty": "medium",
      "sourcePages": "14"
    }
  ]
}
```

Field rules enforced by the tool (a batch that breaks them is rejected):

- `questions`: 1 to 200 items.
- `stem`: 1 to 2000 characters.
- `options`: 2 to 6 distinct, non-empty strings, each at most 2000 chars.
- `correctIndex`: integer pointing at an existing option.
- `explanation`: required, 1 to 2000 characters. No explanation, no import.
- `topic`: required, at most 160 characters. `subtopic` optional, 160 max.
- `difficulty`: `easy`, `medium` or `hard`.
- `sourcePages`: optional, at most 80 characters; set it per question when
  the batch spans pages.
- No extra fields. The schema is strict.

## Quality rules for review

1. Grounded: every question must be answerable from `sourceText` alone.
   Nothing invented, no facts from outside the pages given.
2. One correct answer: distractors are plausible mistakes, never also
   correct, never joke options, never "all of the above".
3. Self-contained stems: a student who never saw the source can still
   attempt the question. No "as shown in the diagram" unless the diagram
   content is in the stem.
4. Explanation teaches: worked steps, the trap each wrong option represents,
   and the rule to remember. "The answer is B" is not an explanation.
5. Nigerian university context: notation, units and examples as taught in
   the course; plain English.
6. No duplicates or near-duplicates within the batch or against the bank
   (the dedupe hash catches exact stems; reviewers catch rewordings).
7. Difficulty is honest: recall is `easy`, multi-step application is
   `hard`. A batch is mostly `medium` unless Daniel asks otherwise.
8. Maths/science notation must survive plain text: write it so it reads
   correctly without rendering, and keep numbers/units unambiguous.

## Awaiting from Daniel

- [ ] The exact prompt text (replace this placeholder).
- [ ] Default batch size and difficulty mix per course level.
- [ ] Whether generated questions may use past-question style or only
      source-grounded originals.
