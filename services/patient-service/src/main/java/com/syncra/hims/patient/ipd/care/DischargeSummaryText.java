package com.syncra.hims.patient.ipd.care;

import com.syncra.hims.patient.ipd.care.CareViews.AdmissionBrief;
import com.syncra.hims.patient.ipd.care.CareViews.DischargeMedication;
import com.syncra.hims.patient.ipd.care.CareViews.FinalDiagnosis;
import com.syncra.hims.patient.ipd.care.CareViews.Procedure;
import com.syncra.hims.patient.ipd.care.CareViews.Sections;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;

/**
 * Renders a structured discharge summary as the note's text: what is printed, signed and sent
 * to ABDM as the document. The structure stays on the note beside it.
 */
final class DischargeSummaryText {

    private static final DateTimeFormatter DATE = DateTimeFormatter.ofPattern("d MMM yyyy", Locale.ENGLISH);

    private DischargeSummaryText() {
    }

    static String render(AdmissionBrief a, Sections s, ZoneId zone) {
        StringBuilder out = new StringBuilder("DISCHARGE SUMMARY\n\n");
        out.append("Patient: ").append(a.patientName()).append(" (").append(a.uhid()).append(')');
        if (a.ageYears() != null || a.gender() != null) {
            List<String> facts = new ArrayList<>();
            if (a.ageYears() != null) {
                facts.add(a.ageYears() + " y");
            }
            if (a.gender() != null) {
                facts.add(a.gender());
            }
            out.append(", ").append(String.join(" / ", facts));
        }
        out.append('\n');
        out.append("Admission: ").append(a.admissionNumber()).append(", ").append(a.departmentName())
                .append("; admitted ").append(DATE.format(a.admittedAt().atZone(zone)));
        if (a.dischargedAt() != null) {
            out.append(", discharged ").append(DATE.format(a.dischargedAt().atZone(zone)));
        }
        out.append('\n');
        out.append("Admitting doctor: ").append(a.admittingDoctor()).append('\n');

        section(out, "Final diagnoses");
        int n = 1;
        for (FinalDiagnosis d : s.finalDiagnoses()) {
            out.append(n++).append(". ").append(d.description());
            if (d.icd10Code() != null) {
                out.append(" (ICD-10 ").append(d.icd10Code()).append(')');
            }
            if (d.primary()) {
                out.append(" - primary");
            }
            out.append('\n');
        }
        if (s.finalDiagnoses().isEmpty()) {
            out.append("Not recorded\n");
        }

        section(out, "Hospital course");
        out.append(s.hospitalCourse() == null ? "Not recorded" : s.hospitalCourse()).append('\n');

        if (!s.procedures().isEmpty()) {
            section(out, "Procedures");
            for (Procedure p : s.procedures()) {
                out.append("- ").append(p.name());
                if (p.performedOn() != null) {
                    out.append(" (").append(DATE.format(p.performedOn())).append(')');
                }
                if (p.notes() != null) {
                    out.append(": ").append(p.notes());
                }
                out.append('\n');
            }
        }

        if (s.conditionAtDischarge() != null) {
            section(out, "Condition at discharge");
            out.append(s.conditionAtDischarge()).append('\n');
        }

        section(out, "Discharge medications");
        n = 1;
        for (DischargeMedication m : s.dischargeMedications()) {
            out.append(n++).append(". ").append(medicationLine(m)).append('\n');
        }
        if (s.dischargeMedications().isEmpty()) {
            out.append("None\n");
        }

        section(out, "Follow-up");
        out.append(s.followUpAdvice() == null ? "Not recorded" : s.followUpAdvice()).append('\n');
        if (s.followUpDate() != null) {
            out.append("Review on ").append(DATE.format(s.followUpDate())).append('\n');
        }
        return out.toString().stripTrailing();
    }

    static String medicationLine(DischargeMedication m) {
        List<String> parts = new ArrayList<>();
        if (m.dose() != null) {
            parts.add(m.dose());
        }
        if (m.route() != null) {
            parts.add(m.route().name().toLowerCase(Locale.ROOT));
        }
        if (m.frequency() != null) {
            parts.add(m.frequency().name());
        }
        if (m.durationDays() != null) {
            parts.add(m.durationDays() + (m.durationDays() == 1 ? " day" : " days"));
        }
        StringBuilder line = new StringBuilder(m.drugText());
        if (!parts.isEmpty()) {
            line.append(" - ").append(String.join(", ", parts));
        }
        if (m.instructions() != null) {
            line.append(". ").append(m.instructions());
        }
        return line.toString();
    }

    private static void section(StringBuilder out, String title) {
        out.append('\n').append(title).append('\n');
    }
}
