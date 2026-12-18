"""Answer checking for Chat: accuracy rules in every system prompt, and a review pass for Quality answers.

Small local models slip in a few repeatable ways: words put in quotation marks that nobody said,
figures with the wrong quantity or units, numbers that change between the model's thinking and its
answer (thinking "doubles every 2-3 days", answer "after 2-3 weeks"), and conclusions that drop an
objection the thinking raised. More thinking doesn't fix these, because they are already in the
thinking. Two things here do:

- RULES goes into every Chat system prompt (server.system_prompt). It costs nothing per turn.
- In Quality (and only when the account's defaults.checkAnswers isn't False), the server holds the
  final answer back instead of streaming it, then asks the same model, with a little thinking
  (review_thinking), to review the draft against the draft's own thinking (review_prompt). Measured on
  Qwen4 35B with the chat that prompted this: with thinking off the review found the plain slips (an
  overstated attribution, a figure with no setup) but missed the changed numbers and the broken
  argument; with "low" it found those too, for about 10 s more. The review is a JSON list of issues
  (parse). With none, the draft is shown as written. With some, one more call rewrites the answer with
  those fixed (revise_prompt), and that rewrite is what streams to the page. Both calls continue the
  chat's own prompt and tools (tool_choice "none"), so the model server reuses its cached prefix.

The rewrite runs with thinking off. The page shows the review as a "check_answer" step: {"summary": summary(...), "text": details(...),
"issues": n}. Steps are display only: the next turn sees the answer, not the review.

Standard library only.
"""
import json
import re

MAX_ISSUES = 6
MAX_REASONING_CHARS = 16000      # the draft's thinking, as given to the review (head and tail kept)
REVIEW_MAX_TOKENS = 4096          # thinking included
REVIEW_THINK_BUDGET = 1024        # the review's thinking, in tokens (llama-server reasoning_budget_tokens)
MIN_WORD_MATCH = 0.75             # share of an issue's quoted words that must be in the draft
KINDS = ("quote", "number", "drift", "logic", "claim")
KIND_LABELS = {"quote": "Unsupported quote", "number": "Figure", "drift": "Changed from the thinking",
               "logic": "Reasoning", "claim": "Overstated claim"}
SAMPLING = {"temperature": 0.2, "top_p": 0.9}   # review and rewrite: stay close to the draft

RULES = (
    " Accuracy: put words in quotation marks, or say a person said something in particular, only when a "
    "tool result in this conversation shows those words; otherwise describe the idea in your own words. "
    "Give figures with their units and what they assume (sizes, distances, conditions), and work out "
    "arithmetic step by step instead of recalling a result. Keep numbers, units and names in your answer "
    "the same as in your thinking. If your thinking raised a serious objection to your answer, don't drop "
    "it: deal with it in the part of the answer it bears on, in ordinary sentences, never in a separate "
    "section, heading or closing note about objections; if it raised none, don't mention objections. "
    "Don't end on a conclusion that contradicts something you said earlier. When you aren't sure of "
    "a fact, say so instead of stating it firmly.")

REVIEW = """[An automatic request from the app, not from the user.] Don't answer the user again and don't rewrite your answer. Review the answer you just wrote for these problems only:

- quote: words in quotation marks, or wording credited to a named person, book or organization, that no tool result in this conversation shows word for word.
- number: a figure with the wrong quantity or units, a figure missing what it assumes (for example a force with no masses or distance), or arithmetic that doesn't hold.
- drift: a number, unit, name or date in the answer that differs from the same thing in your thinking.
- logic: a conclusion that contradicts another sentence of the answer, or that ignores an objection raised in your thinking without answering it.
- claim: a factual claim stated much more firmly than you can support.

Don't report style, tone, length, structure or matters of opinion. Report only problems you can point to in the answer's own words. Most answers have none.
{thinking}
Reply with JSON only, no other text: a list of at most {max} objects like
{{"kind": "quote", "text": "the exact words from the answer", "problem": "one sentence", "fix": "one sentence"}}
or [] when there is nothing to fix."""

THINKING = "\nYour thinking for that answer, for comparison:\n<thinking>\n{text}\n</thinking>\n"

REVISE = """[An automatic request from the app, not from the user.] Rewrite your answer above with these problems fixed:

{issues}

Change only what these problems need and keep everything else, including the structure, Markdown and tone. When you fix a sentence, also fix any other sentence that repeats the same mistake or depends on it, so the answer doesn't contradict itself. Where a quotation can't be confirmed, describe the idea without quotation marks. Where a figure is uncertain, give what it assumes or a range, or leave it out. Don't mention this review or that the answer was changed. Reply with the complete corrected answer only."""

_FENCE = re.compile(r"^```[a-z]*\s*|\s*```$", re.I)


def wanted(mode, defaults):
    """True when this turn's answer is reviewed: Quality mode, unless the account turned it off."""
    return mode == "quality" and (defaults or {}).get("checkAnswers") is not False


def review_thinking(levels, thinks=True):
    """The review's reasoning fields: "low" where the template renders it (levels from llama-server
    /props), else "high"; either way capped at REVIEW_THINK_BUDGET tokens, since after a long draft even
    "low" thinking can use up REVIEW_MAX_TOKENS and leave no verdict. Off on a model that can't think."""
    if not thinks:
        return {"reasoning_effort": "off"}
    level = "low" if levels and "low" in levels else "high"
    return {"reasoning_effort": level, "reasoning_budget_tokens": REVIEW_THINK_BUDGET}


def _clip(text, limit):
    if len(text) <= limit:
        return text
    half = limit // 2
    return text[:half] + "\n[…]\n" + text[-half:]


def review_prompt(reasoning):
    thinking = THINKING.format(text=_clip(reasoning.strip(), MAX_REASONING_CHARS)) if (reasoning or "").strip() else ""
    return REVIEW.format(thinking=thinking, max=MAX_ISSUES)


def _norm(s):
    return re.sub(r"\s+", " ", re.sub(r"[“”\"'‘’*_`]", "", s or "")).strip().lower()


def _words(s):
    return re.findall(r"\w+", _norm(s))


def in_draft(words, draft):
    """Whether the words an issue quotes come from the draft. The review often quotes loosely
    ("weather-system scales" for "weather-scale"), so most of the words being there is enough."""
    q = _words(words)
    if not q:
        return False
    if _norm(words) in _norm(draft):
        return True
    have = set(_words(draft))
    return len(q) >= 3 and sum(w in have for w in q) / len(q) >= MIN_WORD_MATCH


def parse(text, draft=None):
    """The review's issues, from its reply: [{"kind", "text", "problem", "fix"}], at most MAX_ISSUES.
    None when the reply isn't the JSON asked for (the draft is then shown unchecked). With draft, an
    issue whose quoted words aren't in the draft (in_draft) is dropped: it must point at the answer."""
    raw = _FENCE.sub("", (text or "").strip())
    start = raw.find("[")
    obj = None
    if start >= 0:
        try:
            obj, _ = json.JSONDecoder().raw_decode(raw[start:])
        except ValueError:
            obj = None
    if obj is None:   # {"issues": [...]}
        brace = raw.find("{")
        try:
            got, _ = json.JSONDecoder().raw_decode(raw[brace:]) if brace >= 0 else (None, 0)
        except ValueError:
            got = None
        if isinstance(got, dict) and isinstance(got.get("issues"), list):
            obj = got["issues"]
    if not isinstance(obj, list):
        return None
    out, seen = [], set()
    for it in obj:
        if not isinstance(it, dict):
            continue
        kind = str(it.get("kind") or "").strip().lower()
        words = str(it.get("text") or "").strip()
        problem = str(it.get("problem") or "").strip()
        fix = str(it.get("fix") or "").strip()
        if kind not in KINDS or not problem:
            continue
        if draft is not None and not in_draft(words, draft):
            continue
        key = (kind, _norm(words))
        if key in seen:
            continue
        seen.add(key)
        out.append({"kind": kind, "text": words[:300], "problem": problem[:400], "fix": fix[:400]})
        if len(out) >= MAX_ISSUES:
            break
    return out


def revise_prompt(issues):
    lines = []
    for i, it in enumerate(issues, 1):
        line = f'{i}. ({it["kind"]}) "{it["text"]}": {it["problem"]}'
        if it.get("fix"):
            line += f" Fix: {it['fix']}"
        lines.append(line)
    return REVISE.format(issues="\n".join(lines))


def summary(issues, revised):
    """The step's one-line result."""
    if issues is None:
        return "Couldn't check"
    if not issues:
        return "No problems found"
    n = len(issues)
    noun = "problem" if n == 1 else "problems"
    return f"Fixed {n} {noun}" if revised else f"Found {n} {noun}"


def details(issues):
    """Markdown for the step's body: what the review found, quoting the draft."""
    if not issues:
        return ""
    rows = []
    for it in issues:
        head = KIND_LABELS.get(it["kind"], it["kind"])
        quote = it["text"].replace("\n", " ")
        rows.append(f"- **{head}:** “{quote}” {it['problem']}")
    return "\n".join(rows)
