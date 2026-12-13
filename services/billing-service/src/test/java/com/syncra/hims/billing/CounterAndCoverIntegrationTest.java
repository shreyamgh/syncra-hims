package com.syncra.hims.billing;

import static org.assertj.core.api.Assertions.assertThat;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.delete;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.get;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.put;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.content;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.header;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.jsonPath;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.JsonNode;
import com.syncra.hims.billing.support.BillingTestSupport;
import java.math.BigDecimal;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.hamcrest.Matchers;
import org.junit.jupiter.api.Test;
import org.springframework.http.MediaType;

/** The billing counter (OPD preview, discounts), fixed-price packages, and scheme / insurance claims. */
class CounterAndCoverIntegrationTest extends BillingTestSupport {

    private static final LocalDate TODAY = LocalDate.now(ZoneId.of("Asia/Kolkata"));

    @Test
    void theCounterPreviewsAnOpdSlipWithRegistrationValidityAndOrderedTests() throws Exception {
        UUID patient = patient("Kavya", "F");
        Visit first = opdVisit(patient, "GMED", "NEW");
        serviceOrder(first.encounterId(), patient, "LAB-CBC");
        String uhid = jdbc.sql("SELECT uhid FROM patient.patient WHERE id = :id").param("id", patient).query(String.class).single();

        perform(get("/api/v1/billing/opd-visits?q=" + uhid), RECEPTION)
                .andExpect(jsonPath("$[0].visitId").value(first.visitId().toString()))
                .andExpect(jsonPath("$[0].billNumber").doesNotExist())
                .andExpect(jsonPath("$[0].visitType").value("NEW"));

        postJson("/api/v1/billing/opd-slips/preview", Map.of("visitId", first.visitId(),
                "items", List.of(Map.of("serviceCode", "LAB-RBS", "quantity", 1))), RECEPTION)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.registration.due").value(true))
                .andExpect(jsonPath("$.registration.validityDays").value(365))
                .andExpect(jsonPath("$.lines[*].kind", Matchers.contains("REGISTRATION", "CONSULTATION", "ORDER", "EXTRA")))
                .andExpect(jsonPath("$.lines[*].serviceCode", Matchers.contains("REG-OPD", "CON-NEW", "LAB-CBC", "LAB-RBS")))
                .andExpect(jsonPath("$.total").value(730.0))
                .andExpect(jsonPath("$.alreadyBilled").doesNotExist());
        // Nothing was issued by the preview.
        assertThat(jdbc.sql("SELECT count(*) FROM billing.bill WHERE patient_id = :p").param("p", patient)
                .query(Integer.class).single()).isZero();

        JsonNode slip = body(postJson("/api/v1/billing/opd-slips", Map.of("visitId", first.visitId(),
                "items", List.of(Map.of("serviceCode", "LAB-RBS", "quantity", 1)), "payment", Map.of("mode", "CASH")), RECEPTION)
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.totals.payable").value(730.0))
                .andExpect(jsonPath("$.totals.balanceDue").value(0.0)));
        perform(get("/api/v1/billing/opd-visits?q=" + uhid), RECEPTION)
                .andExpect(jsonPath("$[0].billNumber").value(slip.get("billNumber").asText()));

        Visit followUp = opdVisit(patient, "ENT", "FOLLOW_UP");
        postJson("/api/v1/billing/opd-slips/preview", Map.of("visitId", followUp.visitId()), RECEPTION)
                .andExpect(jsonPath("$.registration.due").value(false))
                .andExpect(jsonPath("$.registration.lastPaidOn").value(TODAY.toString()))
                .andExpect(jsonPath("$.registration.validUntil").value(TODAY.plusDays(365).toString()))
                .andExpect(jsonPath("$.lines[*].serviceCode", Matchers.contains("CON-FUP")))
                .andExpect(jsonPath("$.payable").value(150.0));
        postJson("/api/v1/billing/opd-slips/preview", Map.of("visitId", first.visitId()), RECEPTION)
                .andExpect(jsonPath("$.alreadyBilled").value(slip.get("billNumber").asText()));
        perform(get("/api/v1/billing/opd-visits"), NURSE).andExpect(status().isForbidden());
    }

    @Test
    void aPackageCoversItsServicesWhileValidAndEverythingElseIsCharged() throws Exception {
        UUID patient = patient("Anjali", "F");
        Stay stay = admission(patient, ist("2026-10-10T10:00"));
        bedStay(stay.admissionId(), "GFW-10", ist("2026-10-10T10:00"), ist("2026-10-15T11:00"));
        order(stay.encounterId(), patient, "LAB-CBC", ist("2026-10-11T09:00"));
        order(stay.encounterId(), patient, "LAB-CBC", ist("2026-10-12T09:00"));
        String admission = "/api/v1/billing/admissions/" + stay.admissionId();
        JsonNode bill = body(postJson(admission + "/bill/refresh", Map.of(), CLERK).andExpect(status().isOk()));
        String billUrl = "/api/v1/billing/bills/" + bill.get("billId").asText();
        for (int i = 0; i < 4; i++) {
            postJson(billUrl + "/lines", Map.of("serviceCode", "VIS-IPD", "quantity", 1, "serviceDate", "2026-10-11"), CLERK)
                    .andExpect(status().isOk());
        }

        postJson(billUrl + "/packages", Map.of("packageCode", "PKG-NVD"), NURSE).andExpect(status().isForbidden());
        bill = body(postJson(billUrl + "/packages", Map.of("packageCode", "pkg-nvd"), CLERK)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.packages[0].code").value("PKG-NVD"))
                .andExpect(jsonPath("$.packages[0].startsOn").value("2026-10-10"))
                .andExpect(jsonPath("$.packages[0].endsOn").value("2026-10-12")));
        // Package 18000; ADM, bed and nursing for 10-12 Oct, 3 visits and the first CBC included;
        // beds 13-14 Oct (2 x 800), nursing (2 x 300), the 4th visit (300) and the second CBC (300) charged.
        assertThat(bill.at("/totals/payable").decimalValue()).isEqualByComparingTo("20800");
        List<String> covered = new ArrayList<>();
        bill.get("lines").forEach(l -> {
            if (l.hasNonNull("coveredBy")) {
                covered.add(l.get("description").asText());
                assertThat(l.get("lineTotal").decimalValue()).isEqualByComparingTo("0");
            }
        });
        assertThat(covered).contains("Admission Charges", "Bed charges — GFW-10, General (10 Oct – 12 Oct)",
                "Nursing charges — General (10 Oct – 12 Oct)", "Complete Blood Count");
        assertThat(bill.get("lines").findValuesAsText("description")).contains("Bed charges — GFW-10, General (13 Oct – 14 Oct)");
        assertThat(covered.stream().filter(d -> d.startsWith("Consultant Visit")).count()).isEqualTo(3);

        postJson(billUrl + "/packages", Map.of("packageCode", "PKG-NVD"), CLERK)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("PACKAGE_APPLIED"));
        // Refreshing keeps the split, and is idempotent (engine lines are rebuilt, with new ids).
        bill = body(postJson(admission + "/bill/refresh", Map.of(), CLERK).andExpect(jsonPath("$.totals.payable").value(20800.0)));

        // Discounts: an administrator's, on a charged line; never on engine or included lines.
        String packageLine = lineId(bill, "PACKAGE");
        String coveredCbc = null;
        String engineLine = null;
        for (JsonNode l : bill.get("lines")) {
            if ("LAB-CBC".equals(l.get("serviceCode").asText()) && l.hasNonNull("coveredBy")) {
                coveredCbc = l.get("lineId").asText();
            }
            if (l.get("automatic").asBoolean()) {
                engineLine = l.get("lineId").asText();
            }
        }
        postJson(billUrl + "/lines/" + packageLine + "/discount", Map.of("amount", 1000), CLERK).andExpect(status().isForbidden());
        postJson(billUrl + "/lines/" + coveredCbc + "/discount", Map.of("amount", 10), ADMIN)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("IN_PACKAGE"));
        postJson(billUrl + "/lines/" + engineLine + "/discount", Map.of("amount", 10), ADMIN)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("AUTOMATIC_CHARGE"));
        postJson(billUrl + "/lines/" + packageLine + "/discount", Map.of("amount", 1000), ADMIN)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.totals.payable").value(19800.0))
                .andExpect(jsonPath("$.lines[?(@.source == 'PACKAGE')].discountApprovedBy").value(Matchers.hasItem("test.admin")));

        // Taking the package off charges everything again: ADM 500 + 5 x 800 + 5 x 300 + 4 x 300 + 2 x 300.
        String applied = bill.at("/packages/0/billPackageId").asText();
        perform(delete(billUrl + "/packages/" + applied), CLERK)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.packages").isEmpty())
                .andExpect(jsonPath("$.totals.payable").value(7800.0))
                .andExpect(jsonPath("$.lines[?(@.coveredBy)]").isEmpty());

        // Once the bill is final its packages are locked.
        postJson(billUrl + "/packages", Map.of("packageCode", "PKG-NVD", "startsOn", "2026-10-13"), CLERK)
                .andExpect(jsonPath("$.totals.payable").value(Matchers.greaterThan(18000.0)));
        discharge(stay.admissionId(), ist("2026-10-15T11:00"));
        postJson(admission + "/bill/finalize", Map.of(), CLERK).andExpect(status().isOk());
        perform(delete(billUrl + "/packages/" + applied), CLERK).andExpect(status().isConflict());
        perform(get(billUrl + "/print"), CLERK).andExpect(content().string(Matchers.containsString("Included in Normal Delivery Package")));
    }

    @Test
    void aSchemeClaimSplitsTheBillBetweenThePayerAndThePatient() throws Exception {
        UUID patient = patient("Suresh", "M");
        String uhid = jdbc.sql("SELECT uhid FROM patient.patient WHERE id = :id").param("id", patient).query(String.class).single();
        Stay stay = admission(patient, ist("2026-09-01T10:00"));
        jdbc.sql("UPDATE ipd.admission SET tariff_plan_id = (SELECT id FROM billing.tariff_plan WHERE code = 'PMJAY') WHERE id = :id")
                .param("id", stay.admissionId()).update();
        bedStay(stay.admissionId(), "GMW-11", ist("2026-09-01T10:00"), ist("2026-09-04T11:00"));

        String policies = "/api/v1/billing/patients/" + uhid + "/policies";
        postJson(policies, Map.of("payerCode", "PMJAY", "policyNumber", "1234 5678 9012"), RECEPTION)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("AADHAAR_NOT_ALLOWED"));
        JsonNode card = body(postJson(policies, Map.of("payerCode", "PMJAY", "policyNumber", "PMJ7XK2Q9",
                "validFrom", "2026-01-01", "validTo", "2027-12-31"), RECEPTION)
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.payer.scheme").value("PMJAY")));
        postJson(policies, Map.of("payerCode", "PMJAY", "policyNumber", "PMJ7XK2Q9"), RECEPTION)
                .andExpect(status().isConflict());
        perform(get(policies), CLERK).andExpect(jsonPath("$[0].policyNumber").value("PMJ7XK2Q9"));

        Map<String, Object> open = Map.of("admissionId", stay.admissionId(), "policyId", card.get("id").asText(),
                "preauthAmount", 4000);
        postJson("/api/v1/billing/claims", open, RECEPTION).andExpect(status().isForbidden());
        JsonNode claim = body(postJson("/api/v1/billing/claims", open, CLERK)
                .andExpect(status().isCreated())
                .andExpect(header().string("ETag", "\"0\""))
                .andExpect(jsonPath("$.claimNumber").value(Matchers.matchesPattern("^CLM/\\d{2}-\\d{2}/\\d{6}$")))
                .andExpect(jsonPath("$.status").value("DRAFT")));
        String claimUrl = "/api/v1/billing/claims/" + claim.get("id").asText();

        // PM-JAY needs the pre-authorisation number, and the claim goes on the final bill.
        String admission = "/api/v1/billing/admissions/" + stay.admissionId();
        postJson(admission + "/bill/refresh", Map.of(), CLERK)
                .andExpect(jsonPath("$.tariffPlan").value("PM-JAY (Ayushman Bharat)"))
                .andExpect(jsonPath("$.insurance.status").value("DRAFT"))
                .andExpect(jsonPath("$.insurance.payerShare").value(2660.0));
        postJson(claimUrl + "/submit", Map.of(), CLERK)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("BILL_NOT_FINAL"));
        perform(put(claimUrl).header("If-Match", "\"0\"").contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("preauthNumber", "PA-2026-881", "preauthAmount", 4000))), CLERK)
                .andExpect(status().isOk()).andExpect(header().string("ETag", "\"1\""));
        perform(put(claimUrl).header("If-Match", "\"0\"").contentType(MediaType.APPLICATION_JSON)
                .content(json.writeValueAsBytes(Map.of("preauthNumber", "PA-X"))), CLERK)
                .andExpect(status().isPreconditionFailed());

        discharge(stay.admissionId(), ist("2026-09-04T11:00"));
        JsonNode bill = body(postJson(admission + "/bill/finalize", Map.of(), CLERK).andExpect(status().isOk()));
        // PM-JAY rates (70% of general): ADM 350 + 3 x 560 bed + 3 x 210 nursing = 2660
        BigDecimal payable = bill.at("/totals/payable").decimalValue();
        assertThat(payable).isEqualByComparingTo("2660");
        String billUrl = "/api/v1/billing/bills/" + bill.get("billId").asText();

        postJson(claimUrl + "/submit", Map.of("claimedAmount", 9999), CLERK)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("MORE_THAN_BILL"));
        postJson(claimUrl + "/submit", Map.of(), CLERK)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("SUBMITTED"))
                .andExpect(jsonPath("$.claimedAmount").value(2660.0))
                .andExpect(jsonPath("$.billNumber").value(bill.get("billNumber").asText()));
        // While the claim is with the payer, nothing is due from the patient.
        postJson(billUrl + "/payments", Map.of("type", "SETTLEMENT", "payment", Map.of("mode", "CASH")), CLERK)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("PAYER_SHARE"));

        postJson(claimUrl + "/decision", Map.of("outcome", "PARTIAL", "approvedAmount", 2660), CLERK)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("PARTIAL_AMOUNT"));
        postJson(claimUrl + "/decision", Map.of("outcome", "PARTIAL", "approvedAmount", 2400, "payerReference", "TID-55"), CLERK)
                .andExpect(status().isOk()).andExpect(jsonPath("$.status").value("PARTIAL"));
        perform(get(billUrl), CLERK)
                .andExpect(jsonPath("$.insurance.payerShare").value(2400.0))
                .andExpect(jsonPath("$.insurance.patientShare").value(260.0))
                .andExpect(jsonPath("$.insurance.patientDue").value(260.0));

        postJson(billUrl + "/payments", Map.of("type", "SETTLEMENT", "payment", Map.of("mode", "CASH", "amount", 300)), CLERK)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("PAYER_SHARE"));
        postJson(billUrl + "/payments", Map.of("type", "SETTLEMENT", "payment", Map.of("mode", "CASH")), CLERK)
                .andExpect(status().isCreated()).andExpect(jsonPath("$.totals.balanceDue").value(2400.0));

        postJson(claimUrl + "/settlement", Map.of("amount", 2500, "reference", "UTR-1"), CLERK)
                .andExpect(status().isUnprocessableEntity()).andExpect(jsonPath("$.code").value("SETTLEMENT_AMOUNT"));
        postJson(claimUrl + "/settlement", Map.of("reference", "UTR-NHA-0091"), CLERK)
                .andExpect(status().isOk())
                .andExpect(jsonPath("$.status").value("SETTLED"))
                .andExpect(jsonPath("$.settledAmount").value(2400.0))
                .andExpect(jsonPath("$.receiptNumber").value(Matchers.startsWith("RCT/")));
        perform(get(billUrl), CLERK)
                .andExpect(jsonPath("$.totals.balanceDue").value(0.0))
                .andExpect(jsonPath("$.receipts[?(@.mode == 'GOVT_SCHEME')].reference").value(Matchers.hasItem("UTR-NHA-0091")))
                .andExpect(jsonPath("$.insurance.status").value("SETTLED"));
        perform(get(billUrl + "/print"), CLERK)
                .andExpect(content().string(Matchers.containsString("Payable by the patient")));

        postJson(billUrl + "/cancel", Map.of("reason", "test"), ADMIN)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("CLAIM_ON_BILL"));
        perform(get("/api/v1/billing/claims?status=SETTLED&q=" + uhid), CLERK)
                .andExpect(jsonPath("$[0].claimNumber").value(claim.get("claimNumber").asText()));
        List<String> trail = jdbc.sql("""
                SELECT coalesce(details->>'from', '') || '>' || (details->>'status') FROM audit.event_log
                WHERE entity_type = 'claim' AND entity_id = :n AND patient_id = :p ORDER BY id
                """).param("n", claim.get("claimNumber").asText()).param("p", patient).query(String.class).list();
        assertThat(trail).containsExactly(">DRAFT", ">DRAFT", "DRAFT>SUBMITTED", "SUBMITTED>PARTIAL", "PARTIAL>SETTLED");
    }

    @Test
    void administratorsKeepThePackageAndPayerMasters() throws Exception {
        Map<String, Object> pkg = Map.of("code", "PKG-TKR", "name", "Total Knee Replacement Package", "departmentCode", "ORTH",
                "validityDays", 5, "inclusions", "Surgery, implant (standard), 5 days ward stay",
                "services", List.of(Map.of("serviceCode", "BED-DAY"), Map.of("serviceCode", "VIS-IPD", "maxQuantity", 5)),
                "prices", List.of(Map.of("planCode", "GENERAL", "amount", 180000), Map.of("planCode", "CGHS", "amount", 150000)));
        postJson("/api/v1/billing/packages", pkg, CLERK).andExpect(status().isForbidden());
        postJson("/api/v1/billing/packages", pkg, ADMIN)
                .andExpect(status().isCreated())
                .andExpect(jsonPath("$.price").value(180000.0))
                .andExpect(jsonPath("$.services[*].serviceCode", Matchers.contains("BED-DAY", "VIS-IPD")));
        perform(get("/api/v1/billing/packages?plan=CGHS"), RECEPTION)
                .andExpect(jsonPath("$[?(@.code == 'PKG-TKR')].price").value(Matchers.hasItem(150000.0)))
                .andExpect(jsonPath("$[?(@.code == 'PKG-NVD')].validityDays").value(Matchers.hasItem(3)));
        postJson("/api/v1/billing/packages/PKG-TKR/prices", Map.of("price", Map.of("planCode", "GENERAL", "amount", 175000)), ADMIN)
                .andExpect(status().isConflict()).andExpect(jsonPath("$.code").value("PRICE_EXISTS"));
        postJson("/api/v1/billing/packages/PKG-TKR/prices", Map.of("price", Map.of("planCode", "GENERAL", "amount", 175000),
                "validFrom", TODAY.plusDays(1).toString()), ADMIN).andExpect(status().isOk());
        perform(get("/api/v1/billing/packages/PKG-TKR"), CLERK).andExpect(jsonPath("$.price").value(180000.0));

        postJson("/api/v1/billing/payers", Map.of("code", "DEMO_TPA", "name", "Demo Health TPA", "payerType", "TPA",
                "tariffPlanCode", "GENERAL", "copayPercent", 10), ADMIN)
                .andExpect(status().isCreated()).andExpect(jsonPath("$.paymentMode").value("INSURANCE"));
        postJson("/api/v1/billing/payers", Map.of("code", "BAD", "name", "Bad", "payerType", "TPA", "scheme", "CGHS",
                "tariffPlanCode", "GENERAL"), ADMIN)
                .andExpect(status().isUnprocessableEntity());
        perform(get("/api/v1/billing/payers"), RECEPTION)
                .andExpect(jsonPath("$[*].code", Matchers.hasItems("CGHS", "PMJAY", "DEMO_TPA")));
    }

    // ------------------------------------------------------------------ helpers

    private void order(UUID encounterId, UUID patientId, String serviceCode, Instant at) {
        jdbc.sql("""
                INSERT INTO clinical.service_order (encounter_id, patient_id, service_id, order_type, ordered_by, ordered_at)
                SELECT :encounter, :patient, s.id, 'LABORATORY', :doctor, :at FROM billing.service s WHERE s.code = :code
                """).param("encounter", encounterId).param("patient", patientId).param("doctor", doctor())
                .param("code", serviceCode).param("at", utc(at)).update();
    }

    private static String lineId(JsonNode bill, String source) {
        for (JsonNode l : bill.get("lines")) {
            if (source.equals(l.path("source").asText())) {
                return l.get("lineId").asText();
            }
        }
        throw new AssertionError("no " + source + " line");
    }
}
