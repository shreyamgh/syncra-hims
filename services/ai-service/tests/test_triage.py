import pytest

from app.clinical.triage import screen


@pytest.mark.parametrize(
    ("text", "code", "severity"),
    [
        ("Fever for 3 days, now breathless on walking", "BREATHLESS", "URGENT"),
        ("shortness of breath since morning", "BREATHLESS", "URGENT"),
        ("bukhar aur saans lene mein takleef", "BREATHLESS", "URGENT"),
        ("तीन दिन से बुखार, सांस लेने में तकलीफ", "BREATHLESS", "URGENT"),
        ("Chest pain radiating to the left arm, sweating", "CHEST_PAIN", "EMERGENCY"),
        ("seene mein dard ho raha hai", "CHEST_PAIN", "EMERGENCY"),
        ("सीने में दर्द", "CHEST_PAIN", "EMERGENCY"),
        ("Fainted in the field, drowsy since", "UNCONSCIOUS", "EMERGENCY"),
        ("baccha behosh ho gaya", "UNCONSCIOUS", "EMERGENCY"),
        ("slurred speech and right sided weakness since an hour", "STROKE_SIGNS", "EMERGENCY"),
        ("lakwa jaisa lag raha hai", "STROKE_SIGNS", "EMERGENCY"),
        ("Child had fits twice today", "SEIZURE", "EMERGENCY"),
        ("vomiting blood since night", "BLEEDING", "EMERGENCY"),
        ("bleeding in pregnancy, 7 months", "BLEEDING", "EMERGENCY"),
        ("khoon ki ulti", "BLEEDING", "EMERGENCY"),
        ("sudden severe abdominal pain", "SEVERE_PAIN", "URGENT"),
        ("bahut tez pet dard", "SEVERE_PAIN", "URGENT"),
    ],
)
def test_red_flags_are_found_in_english_hindi_and_hinglish(text, code, severity):
    result = screen(text)
    assert code in [flag.code for flag in result.red_flags]
    flag = next(f for f in result.red_flags if f.code == code)
    assert flag.severity == severity
    assert flag.phrase  # says what triggered it
    assert result.suggested_severity in (severity, "EMERGENCY")


@pytest.mark.parametrize(
    "text",
    [
        "Fever and cough for 3 days, no chest pain, no breathlessness",
        "denies fainting",
        "saans ki takleef nahi, halka bukhar",
        "सीने में दर्द नहीं",
        "Itching rash on both legs for a week",
        "Knee pain while climbing stairs, profits from rest",
    ],
)
def test_routine_complaints_and_negated_mentions_raise_nothing(text):
    result = screen(text)
    assert result.red_flags == []
    assert result.suggested_severity == "ROUTINE"


def test_the_highest_severity_wins_and_each_flag_is_reported_once():
    result = screen("Breathless and chest pain, breathless again at night")
    assert [f.code for f in result.red_flags] == ["BREATHLESS", "CHEST_PAIN"]
    assert result.suggested_severity == "EMERGENCY"


def test_screen_endpoint(client):
    response = client.post("/api/v1/ai/triage/screen", json={"text": "seizure 10 minutes ago"})
    assert response.status_code == 200
    body = response.json()
    assert body["suggested_severity"] == "EMERGENCY"
    assert body["red_flags"][0]["code"] == "SEIZURE"
    assert client.post("/api/v1/ai/triage/screen", json={"text": "x" * 2001}).status_code == 422
