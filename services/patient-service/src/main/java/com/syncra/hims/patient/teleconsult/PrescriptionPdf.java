package com.syncra.hims.patient.teleconsult;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.UncheckedIOException;
import java.math.BigDecimal;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.time.format.DateTimeFormatter;
import java.util.ArrayList;
import java.util.Calendar;
import java.util.GregorianCalendar;
import java.util.List;
import java.util.Locale;
import java.util.TimeZone;
import java.util.UUID;
import org.apache.pdfbox.pdmodel.PDDocument;
import org.apache.pdfbox.pdmodel.PDDocumentInformation;
import org.apache.pdfbox.pdmodel.PDPage;
import org.apache.pdfbox.pdmodel.PDPageContentStream;
import org.apache.pdfbox.pdmodel.common.PDRectangle;
import org.apache.pdfbox.pdmodel.font.PDType1Font;
import org.apache.pdfbox.pdmodel.font.Standard14Fonts;

/**
 * The signed prescription of a teleconsultation as an A4 PDF, laid out as the Telemedicine Practice
 * Guidelines 2020 ask: the registered medical practitioner's name, qualification and registration number,
 * the patient's name, age and gender, the date, complaints, diagnosis, medicines and advice, and that it
 * was issued by teleconsultation.
 *
 * <p>The standard PDF fonts cover Latin text only; any other character prints as "?" and the document then
 * says so, pointing to the electronic record.
 */
public final class PrescriptionPdf {

    public record Item(int lineNo, String drug, String dose, String route, String frequency, String timing,
                       Integer durationDays, BigDecimal quantity, String instructions) {
    }

    public record Content(String hospitalName, String hospitalAddress, String hospitalPhone, String requestNumber,
                          UUID prescriptionId, Instant issuedAt, String doctorName, String qualification,
                          String registration, String department, String patientName, String uhid, Integer ageYears,
                          String gender, List<String> complaints, List<String> diagnoses, List<Item> items, String advice,
                          LocalDate followUp) {
    }

    private static final float MARGIN = 50;
    private static final float WIDTH = PDRectangle.A4.getWidth() - 2 * MARGIN;
    private static final DateTimeFormatter WHEN = DateTimeFormatter.ofPattern("d MMM yyyy, HH:mm", Locale.ENGLISH);
    private static final DateTimeFormatter DAY = DateTimeFormatter.ofPattern("d MMM yyyy", Locale.ENGLISH);

    private final PDType1Font regular = new PDType1Font(Standard14Fonts.FontName.HELVETICA);
    private final PDType1Font bold = new PDType1Font(Standard14Fonts.FontName.HELVETICA_BOLD);
    private final ZoneId zone;
    private PDDocument document;
    private PDPageContentStream out;
    private float y;
    private boolean replaced;

    private PrescriptionPdf(ZoneId zone) {
        this.zone = zone;
    }

    public static byte[] render(Content c, ZoneId zone) {
        return new PrescriptionPdf(zone).write(c);
    }

    private byte[] write(Content c) {
        try (PDDocument doc = new PDDocument()) {
            document = doc;
            PDDocumentInformation info = doc.getDocumentInformation();
            info.setTitle("Prescription " + c.uhid());
            info.setAuthor(c.doctorName());
            info.setCreator("Syncra HIMS");
            Calendar created = new GregorianCalendar(TimeZone.getTimeZone(zone));
            created.setTimeInMillis(c.issuedAt().toEpochMilli());
            info.setCreationDate(created);
            newPage();

            text(bold, 15, c.hospitalName());
            if (c.hospitalAddress() != null && !c.hospitalAddress().isBlank()) {
                text(regular, 9, c.hospitalAddress());
            }
            if (c.hospitalPhone() != null && !c.hospitalPhone().isBlank()) {
                text(regular, 9, "Phone: " + c.hospitalPhone());
            }
            gap(6);
            rule();
            text(bold, 12, "Prescription (teleconsultation)");
            text(regular, 9, "m-Consultation " + nz(c.requestNumber()) + "  |  " + WHEN.format(c.issuedAt().atZone(zone)) + " IST");
            gap(6);

            text(bold, 10, c.doctorName());
            List<String> credentials = new ArrayList<>();
            if (c.qualification() != null && !c.qualification().isBlank()) {
                credentials.add(c.qualification());
            }
            credentials.add("Reg. No. " + nz(c.registration()));
            if (c.department() != null) {
                credentials.add(c.department());
            }
            text(regular, 9, String.join("  |  ", credentials));
            gap(6);

            String age = c.ageYears() == null ? "age not recorded" : c.ageYears() + " years";
            text(bold, 10, "Patient: " + c.patientName());
            text(regular, 9, "UHID " + c.uhid() + "  |  " + age + "  |  " + gender(c.gender()));
            gap(4);
            rule();

            section("Complaints", c.complaints());
            section("Diagnosis", c.diagnoses());

            text(bold, 11, "Rx");
            gap(2);
            if (c.items().isEmpty()) {
                text(regular, 10, "No medicines.");
            }
            for (Item item : c.items()) {
                paragraph(bold, 10, item.lineNo() + ". " + item.drug());
                List<String> how = new ArrayList<>();
                add(how, item.dose());
                add(how, item.route() == null ? null : item.route().toLowerCase(Locale.ROOT));
                add(how, frequency(item.frequency()));
                add(how, timing(item.timing()));
                if (item.durationDays() != null) {
                    how.add("for " + item.durationDays() + (item.durationDays() == 1 ? " day" : " days"));
                }
                if (item.quantity() != null) {
                    how.add("quantity " + item.quantity().stripTrailingZeros().toPlainString());
                }
                if (!how.isEmpty()) {
                    paragraph(regular, 10, "    " + String.join(", ", how));
                }
                if (item.instructions() != null && !item.instructions().isBlank()) {
                    paragraph(regular, 9, "    " + item.instructions());
                }
                gap(3);
            }
            gap(4);
            if (c.advice() != null && !c.advice().isBlank()) {
                text(bold, 10, "Advice");
                paragraph(regular, 10, c.advice());
                gap(4);
            }
            if (c.followUp() != null) {
                text(regular, 10, "Follow up on " + DAY.format(c.followUp()));
                gap(4);
            }
            gap(10);
            rule();
            paragraph(regular, 8, "Signed electronically by " + c.doctorName() + " (Reg. No. " + nz(c.registration())
                    + ") on " + WHEN.format(c.issuedAt().atZone(zone)) + " IST. Issued by teleconsultation under the"
                    + " Telemedicine Practice Guidelines 2020. Prescription " + c.prescriptionId() + ".");
            if (replaced) {
                paragraph(bold, 8, "Some text could not be printed in this font and shows as \"?\": the electronic record"
                        + " in the hospital holds the full prescription.");
            }
            out.close();
            ByteArrayOutputStream bytes = new ByteArrayOutputStream();
            doc.save(bytes);
            return bytes.toByteArray();
        } catch (IOException e) {
            throw new UncheckedIOException("Could not render the prescription PDF", e);
        }
    }

    // ------------------------------------------------------------------ layout

    private void newPage() throws IOException {
        if (out != null) {
            out.close();
        }
        PDPage page = new PDPage(PDRectangle.A4);
        document.addPage(page);
        out = new PDPageContentStream(document, page);
        y = PDRectangle.A4.getHeight() - MARGIN;
    }

    private void ensure(float height) throws IOException {
        if (y - height < MARGIN) {
            newPage();
        }
    }

    private void text(PDType1Font font, float size, String value) throws IOException {
        paragraph(font, size, value);
    }

    /** Writes text wrapped to the page width. */
    private void paragraph(PDType1Font font, float size, String value) throws IOException {
        for (String line : wrap(font, size, printable(font, value))) {
            ensure(size + 4);
            y -= size + 3;
            out.beginText();
            out.setFont(font, size);
            out.newLineAtOffset(MARGIN, y);
            out.showText(line);
            out.endText();
        }
    }

    private void section(String title, List<String> lines) throws IOException {
        if (lines.isEmpty()) {
            return;
        }
        text(bold, 10, title);
        for (String line : lines) {
            paragraph(regular, 10, "- " + line);
        }
        gap(6);
    }

    private void rule() throws IOException {
        ensure(8);
        y -= 4;
        out.moveTo(MARGIN, y);
        out.lineTo(MARGIN + WIDTH, y);
        out.setLineWidth(0.5f);
        out.stroke();
        y -= 4;
    }

    private void gap(float points) {
        y -= points;
    }

    private List<String> wrap(PDType1Font font, float size, String value) throws IOException {
        List<String> lines = new ArrayList<>();
        for (String paragraph : value.split("\\R")) {
            StringBuilder line = new StringBuilder();
            for (String word : paragraph.split(" ")) {
                String candidate = line.isEmpty() ? word : line + " " + word;
                if (font.getStringWidth(candidate) / 1000 * size <= WIDTH || line.isEmpty()) {
                    line.setLength(0);
                    line.append(candidate);
                } else {
                    lines.add(line.toString());
                    line.setLength(0);
                    line.append(word);
                }
            }
            lines.add(line.toString());
        }
        return lines;
    }

    /** Replaces what the font cannot encode (non-Latin scripts) with "?", remembering that it did. */
    private String printable(PDType1Font font, String value) {
        if (value == null) {
            return "";
        }
        StringBuilder printable = new StringBuilder(value.length());
        value.codePoints().forEach(cp -> {
            String ch = new String(Character.toChars(cp));
            if (cp == '\n' || cp == '\r') {
                printable.append(ch);
                return;
            }
            if (cp == '\t') {
                printable.append(' ');
                return;
            }
            try {
                font.encode(ch);
                printable.append(ch);
            } catch (IOException | IllegalArgumentException e) {
                printable.append('?');
                replaced = true;
            }
        });
        return printable.toString();
    }

    // ------------------------------------------------------------------ wording

    private static void add(List<String> parts, String value) {
        if (value != null && !value.isBlank()) {
            parts.add(value);
        }
    }

    private static String nz(String value) {
        return value == null || value.isBlank() ? "-" : value;
    }

    private static String gender(String code) {
        return switch (code == null ? "" : code) {
            case "M" -> "Male";
            case "F" -> "Female";
            case "O" -> "Other";
            default -> "Gender not recorded";
        };
    }

    private static String frequency(String code) {
        if (code == null) {
            return null;
        }
        return switch (code) {
            case "OD" -> "once a day";
            case "BD" -> "twice a day";
            case "TDS" -> "three times a day";
            case "QID" -> "four times a day";
            case "HS" -> "at bedtime";
            case "SOS" -> "when needed";
            case "STAT" -> "at once";
            case "Q4H" -> "every 4 hours";
            case "Q6H" -> "every 6 hours";
            case "Q8H" -> "every 8 hours";
            case "WEEKLY" -> "once a week";
            case "ALT_DAYS" -> "on alternate days";
            default -> null;
        };
    }

    private static String timing(String code) {
        if (code == null) {
            return null;
        }
        return switch (code) {
            case "BEFORE_FOOD" -> "before food";
            case "AFTER_FOOD" -> "after food";
            case "WITH_FOOD" -> "with food";
            case "EMPTY_STOMACH" -> "on an empty stomach";
            case "BEDTIME" -> "at bedtime";
            default -> null;
        };
    }
}
