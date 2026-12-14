package com.syncra.hims.pharmacy.ward;

import com.syncra.hims.common.config.HospitalTime;
import com.syncra.hims.common.security.CurrentUser;
import com.syncra.hims.common.web.ApiException;
import com.syncra.hims.pharmacy.PharmacyProperties;
import com.syncra.hims.pharmacy.StockRepository;
import com.syncra.hims.pharmacy.StockRepository.Allocation;
import com.syncra.hims.pharmacy.StockRepository.DrugStock;
import com.syncra.hims.pharmacy.StockRepository.Store;
import com.syncra.hims.pharmacy.ward.WardIndentRepository.Indent;
import com.syncra.hims.pharmacy.ward.WardIndentRepository.IndentLine;
import com.syncra.hims.pharmacy.ward.WardIndentRepository.Target;
import java.math.BigDecimal;
import java.time.LocalDate;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.jdbc.core.simple.JdbcClient;
import org.springframework.stereotype.Service;
import org.springframework.transaction.annotation.Transactional;

/**
 * Ward indents: a nurse asks the pharmacy for medicines and consumables from a ward (and bed),
 * the pharmacist issues them. Medicines leave the issuing store first-expiry-first-out as
 * WARD_ISSUE stock movements; consumables are not stock-tracked. Every step is audited by
 * database trigger.
 */
@Service
public class WardIndentService {

    public enum ItemType { DRUG, CONSUMABLE }

    public enum Priority { ROUTINE, URGENT, STAT }

    public record LineInput(ItemType itemType, UUID drugId, String itemText, BigDecimal quantity, String unit,
                            String remarks) {
    }

    public record IndentInput(String wardCode, String bedCode, String store, Priority priority, String remarks,
                              List<LineInput> lines) {
    }

    /** A formulary medicine as the indent picker shows it. */
    public record IndentItem(UUID drugId, String code, String name, String dosageForm, String unit,
                             BigDecimal inPharmacy, BigDecimal inMainStore) {
    }

    static final String DEFAULT_STORE = "DISPENSARY";

    private final WardIndentRepository indents;
    private final StockRepository stock;
    private final PharmacyProperties properties;
    private final HospitalTime time;
    private final CurrentUser currentUser;
    private final JdbcClient jdbc;
    private final com.syncra.hims.pharmacy.DocumentRepository documents;
    private final com.syncra.hims.common.audit.AuditService audit;

    public WardIndentService(WardIndentRepository indents, StockRepository stock, PharmacyProperties properties,
                             HospitalTime time, CurrentUser currentUser, JdbcClient jdbc,
                             com.syncra.hims.pharmacy.DocumentRepository documents,
                             com.syncra.hims.common.audit.AuditService audit) {
        this.documents = documents;
        this.audit = audit;
        this.indents = indents;
        this.stock = stock;
        this.properties = properties;
        this.time = time;
        this.currentUser = currentUser;
        this.jdbc = jdbc;
    }

    public List<Indent> list(String wardCode, List<String> statuses) {
        return indents.list(blankToNull(wardCode), statuses, 200);
    }

    public Indent get(UUID id) {
        return indents.find(id).orElseThrow(() -> ApiException.notFound("Indent", id));
    }

    public List<IndentItem> items(String query) {
        LocalDate today = time.today();
        return stock.drugs(query, today, today.plusDays(properties.nearExpiryDays())).stream()
                .map(d -> new IndentItem(d.id(), d.code(), name(d), d.dosageForm(), d.unit(), d.dispensary(), d.mainStore()))
                .toList();
    }

    @Transactional
    public Indent raise(IndentInput input, boolean submit) {
        Target target = target(input);
        Store store = store(input.store());
        UUID id = indents.insert(target, target.admissionId(), store.id(), priority(input), blankToNull(input.remarks()),
                staff(), currentUser.subject());
        writeLines(id, input.lines());
        if (submit) {
            indents.submit(id, time.now(), currentUser.subject());
        }
        return get(id);
    }

    /** Replaces a draft (header and lines), and sends it if asked; {@code expectedVersion} from its ETag. */
    @Transactional
    public Indent replaceDraft(UUID id, IndentInput input, long expectedVersion, boolean submit) {
        Map.Entry<String, Long> state = indents.lock(id).orElseThrow(() -> ApiException.notFound("Indent", id));
        requireDraft(state.getKey());
        Target target = target(input);
        Store store = store(input.store());
        if (indents.updateDraft(id, expectedVersion, target, target.admissionId(), store.id(), priority(input),
                blankToNull(input.remarks()), currentUser.subject()) == 0) {
            throw new ApiException(HttpStatus.PRECONDITION_FAILED, "STALE_VERSION",
                    "The indent was changed by someone else. Reload it and try again.");
        }
        indents.deleteLines(id);
        writeLines(id, input.lines());
        if (submit) {
            indents.submit(id, time.now(), currentUser.subject());
        }
        return get(id);
    }

    @Transactional
    public Indent submit(UUID id) {
        Map.Entry<String, Long> state = indents.lock(id).orElseThrow(() -> ApiException.notFound("Indent", id));
        requireDraft(state.getKey());
        indents.submit(id, time.now(), currentUser.subject());
        return get(id);
    }

    /** Ward staff cancel drafts and sent indents; the pharmacy cancels (declines) sent ones only. */
    @Transactional
    public Indent cancel(UUID id, String reason) {
        Map.Entry<String, Long> state = indents.lock(id).orElseThrow(() -> ApiException.notFound("Indent", id));
        String status = state.getKey();
        if (!"DRAFT".equals(status) && !"SUBMITTED".equals(status)) {
            throw ApiException.conflict("INDENT_CLOSED", "This indent is " + status.toLowerCase(Locale.ROOT));
        }
        boolean wardStaff = currentUser.hasRole("NURSE") || currentUser.hasRole("ADMINISTRATOR");
        if ("DRAFT".equals(status) && !wardStaff) {
            throw new ApiException(HttpStatus.FORBIDDEN, "NOT_SENT", "The ward has not sent this indent yet");
        }
        indents.cancel(id, time.now(), reason.trim(), currentUser.subject());
        return get(id);
    }

    /**
     * Issues a sent indent: a quantity for every line (zero when it cannot be supplied, at most
     * what was asked). Medicines come from the issuing store, earliest expiry first; a medicine
     * short in date stops the issue so the pharmacist can lower the quantity knowingly.
     */
    @Transactional
    public Indent issue(UUID id, Map<UUID, BigDecimal> quantities) {
        Map.Entry<String, Long> state = indents.lock(id).orElseThrow(() -> ApiException.notFound("Indent", id));
        if (!"SUBMITTED".equals(state.getKey())) {
            throw ApiException.conflict("INDENT_NOT_SENT", "Only a sent indent can be issued (this one is "
                    + state.getKey().toLowerCase(Locale.ROOT) + ")");
        }
        Indent indent = get(id);
        Set<UUID> known = new HashSet<>();
        for (IndentLine line : indent.lines()) {
            known.add(line.id());
            BigDecimal q = quantities.get(line.id());
            if (q == null) {
                throw ApiException.unprocessable("LINE_MISSING", "Give the quantity issued for " + line.itemText()
                        + " (0 if it cannot be supplied)");
            }
            if (q.compareTo(line.requested()) > 0) {
                throw ApiException.unprocessable("MORE_THAN_ASKED", line.itemText() + ": the ward asked for "
                        + line.requested().stripTrailingZeros().toPlainString());
            }
        }
        if (!known.containsAll(quantities.keySet())) {
            throw ApiException.unprocessable("UNKNOWN_LINE", "A quantity was given for a line not on this indent");
        }
        if (quantities.values().stream().allMatch(q -> q.signum() == 0)) {
            throw ApiException.conflict("NOTHING_TO_ISSUE", "Nothing would be issued: cancel the indent with the reason instead");
        }

        Store store = store(indent.store());
        UUID staff = staff();
        LocalDate today = time.today();
        for (IndentLine line : indent.lines()) {
            BigDecimal q = quantities.get(line.id());
            if ("DRUG".equals(line.itemType()) && q.signum() > 0) {
                List<Allocation> taken = stock.allocate(store.id(), line.drugId(), q, today);
                BigDecimal found = taken.stream().map(Allocation::quantity).reduce(BigDecimal.ZERO, BigDecimal::add);
                if (found.compareTo(q) < 0) {
                    throw new ApiException(HttpStatus.CONFLICT, "INSUFFICIENT_STOCK", line.itemText() + ": only "
                            + found.stripTrailingZeros().toPlainString() + " in date at " + store.name(),
                            Map.of("lineId", line.id().toString(), "available", found));
                }
                for (Allocation a : taken) {
                    stock.change(store.id(), a.batchId(), a.quantity().negate());
                    stock.movement(store.id(), a.batchId(), a.quantity().negate(), "WARD_ISSUE", id,
                            indent.number() + " to " + indent.wardCode(), staff);
                }
            }
            indents.issued(line.id(), q);
        }
        indents.markIssued(id, time.now(), staff, currentUser.subject());
        return get(id);
    }

    /** What an issued indent sent out, batch by batch, and how much has come back. */
    public List<com.syncra.hims.pharmacy.DocumentRepository.IssuedBatch> issuedBatches(UUID id) {
        get(id);
        return documents.issuedBatches(id);
    }

    /**
     * Unused medicines the ward sends back: at most what the indent issued of each batch, into the
     * store that issued them, as RETURN movements against the indent. Expired stock is written off.
     */
    @Transactional
    public List<com.syncra.hims.pharmacy.DocumentRepository.IssuedBatch> returnToStock(UUID id, Map<UUID, BigDecimal> byBatch,
                                                                                    String reason) {
        Map.Entry<String, Long> state = indents.lock(id).orElseThrow(() -> ApiException.notFound("Indent", id));
        if (!"ISSUED".equals(state.getKey())) {
            throw ApiException.conflict("INDENT_NOT_ISSUED", "Only medicines issued on an indent come back against it");
        }
        Indent indent = get(id);
        Map<UUID, com.syncra.hims.pharmacy.DocumentRepository.IssuedBatch> issued = new java.util.HashMap<>();
        documents.issuedBatches(id).forEach(b -> issued.put(b.batchId(), b));
        LocalDate today = time.today();
        Store store = store(indent.store());
        UUID staff = staff();
        for (Map.Entry<UUID, BigDecimal> e : byBatch.entrySet()) {
            var batch = issued.get(e.getKey());
            if (batch == null) {
                throw ApiException.unprocessable("NOT_ISSUED", "That batch was not issued on " + indent.number());
            }
            BigDecimal left = batch.issued().subtract(batch.returned());
            if (e.getValue().compareTo(left) > 0) {
                throw ApiException.unprocessable("MORE_THAN_ISSUED", batch.brandName() + " batch " + batch.batchNumber()
                        + ": only " + left.stripTrailingZeros().toPlainString() + " can come back on this indent");
            }
            if (batch.expiryDate().isBefore(today)) {
                throw ApiException.unprocessable("EXPIRED_RETURN", batch.brandName() + " batch " + batch.batchNumber()
                        + " has expired: it is written off, not returned to stock");
            }
            stock.change(store.id(), e.getKey(), e.getValue());
            stock.movement(store.id(), e.getKey(), e.getValue(), "RETURN", id,
                    blankToNull(reason) == null ? "Returned from " + indent.wardCode() : reason.trim(), staff);
        }
        audit.record(com.syncra.hims.common.audit.AuditService.Action.UPDATE, "ward_indent", id, null,
                Map.of("action", "return_to_stock", "number", indent.number(), "batches", byBatch.size()));
        return documents.issuedBatches(id);
    }

    // ------------------------------------------------------------------ helpers

    private Target target(IndentInput input) {
        String ward = input.wardCode().trim().toUpperCase(Locale.ROOT);
        String bed = input.bedCode() == null || input.bedCode().isBlank() ? null
                : input.bedCode().trim().toUpperCase(Locale.ROOT);
        Target target = indents.target(ward, bed).orElseThrow(() -> ApiException.notFound("Ward", ward));
        if (bed != null && target.bedId() == null) {
            throw ApiException.unprocessable("BED_NOT_IN_WARD", "Bed " + bed + " is not in ward " + ward);
        }
        return target;
    }

    private void writeLines(UUID indentId, List<LineInput> lines) {
        Set<UUID> drugs = new HashSet<>();
        LocalDate today = time.today();
        int n = 1;
        for (LineInput line : lines) {
            String text;
            String unit = blankToNull(line.unit());
            if (line.itemType() == ItemType.DRUG) {
                if (!drugs.add(line.drugId())) {
                    throw ApiException.unprocessable("DUPLICATE_LINE", "A medicine appears twice in the indent");
                }
                DrugStock drug = stock.drug(line.drugId(), today, today.plusDays(properties.nearExpiryDays()))
                        .orElseThrow(() -> ApiException.notFound("Medicine", line.drugId()));
                text = name(drug);
                unit = unit == null ? drug.unit() : unit;
            } else {
                text = line.itemText().trim();
            }
            indents.insertLine(indentId, n++, line.itemType().name(), line.itemType() == ItemType.DRUG ? line.drugId() : null,
                    text, unit, line.quantity(), blankToNull(line.remarks()));
        }
    }

    /** "Mox 500 mg"; a brand that already carries its strength ("Dolo 650") is left as it is. */
    static String name(DrugStock drug) {
        String strength = drug.strength() == null ? "" : drug.strength().trim();
        String amount = strength.replaceAll("[^0-9.]", "");
        boolean named = !amount.isEmpty() && drug.brandName().matches(".*\\b" + java.util.regex.Pattern.quote(amount) + "\\b.*");
        return strength.isEmpty() || named ? drug.brandName() : drug.brandName() + " " + strength;
    }

    private static String priority(IndentInput input) {
        return (input.priority() == null ? Priority.ROUTINE : input.priority()).name();
    }

    private static void requireDraft(String status) {
        if (!"DRAFT".equals(status)) {
            throw ApiException.conflict("INDENT_SENT", "This indent is " + status.toLowerCase(Locale.ROOT)
                    + "; only a draft can be changed or sent");
        }
    }

    private Store store(String code) {
        String c = code == null || code.isBlank() ? DEFAULT_STORE : code.trim().toUpperCase(Locale.ROOT);
        return stock.store(c).orElseThrow(() -> ApiException.notFound("Store", c));
    }

    private UUID staff() {
        return jdbc.sql("SELECT id FROM core.staff WHERE iam_subject = :s AND is_active").param("s", currentUser.subject())
                .query(UUID.class).optional().orElseThrow(() -> ApiException.unprocessable("STAFF_RECORD_REQUIRED",
                        "Your login is not linked to a staff record; ask the administrator to link it"));
    }

    private static String blankToNull(String value) {
        return value == null || value.isBlank() ? null : value.trim();
    }
}
