package com.syncra.hims.patient.mis;

/** The ICD-10 chapter a three-character category belongs to (WHO ICD-10, 2019). */
final class Icd10Chapters {

    private record Chapter(String from, String to, String name) {
    }

    private static final Chapter[] CHAPTERS = {
        new Chapter("A00", "B99", "Infectious and parasitic diseases"),
        new Chapter("C00", "D48", "Neoplasms"),
        new Chapter("D50", "D89", "Blood and immune disorders"),
        new Chapter("E00", "E90", "Endocrine, nutritional and metabolic"),
        new Chapter("F00", "F99", "Mental and behavioural disorders"),
        new Chapter("G00", "G99", "Nervous system"),
        new Chapter("H00", "H59", "Eye and adnexa"),
        new Chapter("H60", "H95", "Ear and mastoid"),
        new Chapter("I00", "I99", "Circulatory system"),
        new Chapter("J00", "J99", "Respiratory system"),
        new Chapter("K00", "K93", "Digestive system"),
        new Chapter("L00", "L99", "Skin and subcutaneous tissue"),
        new Chapter("M00", "M99", "Musculoskeletal and connective tissue"),
        new Chapter("N00", "N99", "Genitourinary system"),
        new Chapter("O00", "O99", "Pregnancy, childbirth and the puerperium"),
        new Chapter("P00", "P96", "Perinatal conditions"),
        new Chapter("Q00", "Q99", "Congenital malformations"),
        new Chapter("R00", "R99", "Symptoms and abnormal findings"),
        new Chapter("S00", "T98", "Injury, poisoning and external causes"),
        new Chapter("V01", "Y98", "External causes of morbidity"),
        new Chapter("Z00", "Z99", "Factors influencing health status"),
        new Chapter("U00", "U99", "Codes for special purposes"),
    };

    private Icd10Chapters() {
    }

    static String of(String category) {
        if (category == null || category.length() < 3) {
            return "Unclassified";
        }
        String c = category.substring(0, 3).toUpperCase();
        for (Chapter chapter : CHAPTERS) {
            if (c.compareTo(chapter.from()) >= 0 && c.compareTo(chapter.to()) <= 0) {
                return chapter.name();
            }
        }
        return "Unclassified";
    }
}
