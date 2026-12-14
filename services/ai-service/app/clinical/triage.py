"""Red-flag screening of an m-Consultation complaint, as typed by a health worker.

The intake form asks the screening questions explicitly; this check reads the free-text complaint
(English, Hindi in Devanagari, or Hinglish) and points out red-flag symptoms it mentions, so the
health worker can tick the matching question and flag the request URGENT or EMERGENCY. It only
advises: the severity rule is enforced by the patient service from the answers given.

Rule-based and deterministic, like the CDSS: every finding names the phrase that triggered it.
Negated mentions ("no chest pain", "saans ki takleef nahi", "बेहोशी नहीं") are not flagged.
"""

import re
from typing import Literal

from pydantic import BaseModel

Severity = Literal["ROUTINE", "URGENT", "EMERGENCY"]

_I = re.IGNORECASE

# Screening question code -> (label, severity it suggests, phrases)
_FLAGS: dict[str, tuple[str, Severity, list[str]]] = {
    "BREATHLESS": (
        "Difficulty in breathing",
        "URGENT",
        [
            r"breath(?:less|lessness)?",
            r"short(?:ness)? of breath",
            r"difficulty (?:in )?breathing",
            r"can(?:not|'t) breathe",
            r"gasping",
            r"saa?ns?\s*(?:lene\s*)?(?:me|mein)?\s*(?:takleef|taklif|dikkat|pareshani|phool)",
            r"saa?ns?\s*phool",
            r"दम\s*फूल",
            r"सांस\s*(?:लेने\s*)?(?:में\s*)?(?:तकलीफ|दिक्कत|परेशानी)",
            r"साँस\s*(?:लेने\s*)?(?:में\s*)?(?:तकलीफ|दिक्कत|परेशानी)",
        ],
    ),
    "CHEST_PAIN": (
        "Chest pain",
        "EMERGENCY",
        [
            r"chest\s*(?:pain|tightness|pressure|heaviness)",
            r"pain\s*in\s*(?:the\s*)?chest",
            r"(?:seene|sine|chhati|chhaati)\s*(?:me|mein)?\s*(?:dard|dabav|bhaaripan)",
            r"(?:सीने|छाती)\s*(?:में\s*)?(?:दर्द|दबाव|भारीपन)",
        ],
    ),
    "UNCONSCIOUS": (
        "Fainting, drowsiness or unconsciousness",
        "EMERGENCY",
        [
            r"unconscious(?:ness)?",
            r"faint(?:ed|ing)?",
            r"pass(?:ed)? out",
            r"unresponsive",
            r"not responding",
            r"confus(?:ed|ion)",
            r"(?:very |unusually )?drows(?:y|iness)",
            r"behosh(?:i)?",
            r"chakkar\s*(?:aakar|aa\s*kar)\s*gir",
            r"बेहोश(?:ी)?",
        ],
    ),
    "STROKE_SIGNS": (
        "Weakness of face, arm or leg, or slurred speech",
        "EMERGENCY",
        [
            r"slurred speech",
            r"(?:face|facial)\s*(?:droop|deviation|weakness)",
            r"weakness\s*(?:of|in)\s*(?:the\s*)?(?:left|right|one)?\s*(?:side|arm|leg|hand|half)",
            r"(?:left|right|one)[- ]sided weakness",
            r"paraly(?:sis|sed|tic)",
            r"lakwa",
            r"(?:muh|munh)\s*tedha",
            r"लकवा",
        ],
    ),
    "SEIZURE": (
        "Fits (seizure)",
        "EMERGENCY",
        [
            r"seizures?",
            r"convulsions?",
            r"\bfits?\b",
            r"mirgi",
            r"दौरा\s*(?:पड़ा|आया)",
            r"मिर्गी",
        ],
    ),
    "BLEEDING": (
        "Heavy bleeding",
        "EMERGENCY",
        [
            r"vomit(?:ing|ed)?\s*(?:of\s*)?blood",
            r"blood\s*in\s*vomit",
            r"black(?:,)?\s*(?:tarry\s*)?stools?",
            r"(?:heavy|severe|profuse)\s*bleeding",
            r"bleeding\s*(?:in|during)\s*pregnancy",
            r"haematemesis|hematemesis|malaena|melena",
            r"khoon\s*(?:ki\s*)?(?:ulti|ultee)",
            r"(?:zyada|jyada|bahut)\s*khoon",
            r"खून\s*(?:की\s*)?उल्टी",
        ],
    ),
    "SEVERE_PAIN": (
        "Sudden severe pain",
        "URGENT",
        [
            r"(?:severe|sudden|unbearable|excruciating|worst)\s*(?:abdominal\s*|stomach\s*|belly\s*|head\s*)?(?:pain|ache|headache)",
            r"(?:tez|bahut\s*tez|asahniya)\s*(?:pet|sir)?\s*dard",
            r"(?:तेज|असहनीय)\s*(?:पेट\s*|सिर\s*)?दर्द",
        ],
    ),
}

# A negation just before ("no chest pain", "denies fainting") or just after ("dard nahi") a mention.
_NEGATION_BEFORE = re.compile(r"(?:\bno\b|\bnot\b|\bdenies\b|\bwithout\b|\bnil\b|\bnever\b|\bkoi\b\s*\bnahi)[^.,;]{0,20}$", _I)
_NEGATION_AFTER = re.compile(r"^[^.,;]{0,12}(?:\bnahi\b|\bnahin\b|\bnahee\b|\bna\b|नहीं|नही)", _I)

_PATTERNS = {code: re.compile("(?:" + "|".join(phrases) + ")", _I) for code, (_, _, phrases) in _FLAGS.items()}
_RANK: dict[str, int] = {"ROUTINE": 0, "URGENT": 1, "EMERGENCY": 2}


class RedFlag(BaseModel):
    code: str
    label: str
    severity: Severity
    phrase: str


class ScreeningResult(BaseModel):
    red_flags: list[RedFlag]
    suggested_severity: Severity


def screen(text: str) -> ScreeningResult:
    """Red-flag symptoms mentioned (and not negated) in the complaint, with the severity they suggest."""
    flags: list[RedFlag] = []
    for code, pattern in _PATTERNS.items():
        for match in pattern.finditer(text):
            before = text[max(0, match.start() - 30) : match.start()]
            after = text[match.end() : match.end() + 20]
            if _NEGATION_BEFORE.search(before) or _NEGATION_AFTER.search(after):
                continue
            label, severity, _ = _FLAGS[code]
            flags.append(RedFlag(code=code, label=label, severity=severity, phrase=match.group(0).strip()))
            break
    suggested: Severity = "ROUTINE"
    for flag in flags:
        if _RANK[flag.severity] > _RANK[suggested]:
            suggested = flag.severity
    return ScreeningResult(red_flags=flags, suggested_severity=suggested)
