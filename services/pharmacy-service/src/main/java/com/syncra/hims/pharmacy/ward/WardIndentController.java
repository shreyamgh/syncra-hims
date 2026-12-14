package com.syncra.hims.pharmacy.ward;

import com.syncra.hims.common.web.ApiException;
import com.syncra.hims.common.web.ETags;
import com.syncra.hims.pharmacy.Roles;
import com.syncra.hims.pharmacy.ward.WardIndentRepository.Indent;
import com.syncra.hims.pharmacy.ward.WardIndentService.IndentInput;
import com.syncra.hims.pharmacy.ward.WardIndentService.IndentItem;
import com.syncra.hims.pharmacy.ward.WardIndentService.ItemType;
import com.syncra.hims.pharmacy.ward.WardIndentService.LineInput;
import com.syncra.hims.pharmacy.ward.WardIndentService.Priority;
import jakarta.validation.Valid;
import jakarta.validation.constraints.AssertTrue;
import jakarta.validation.constraints.DecimalMax;
import jakarta.validation.constraints.DecimalMin;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotEmpty;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;
import java.math.BigDecimal;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.http.HttpStatus;
import org.springframework.http.ResponseEntity;
import org.springframework.security.access.prepost.PreAuthorize;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.PutMapping;
import org.springframework.web.bind.annotation.RequestBody;
import org.springframework.web.bind.annotation.RequestHeader;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RequestParam;
import org.springframework.web.bind.annotation.RestController;

/**
 * Ward indents (requisitions from a ward to the pharmacy).
 * <pre>
 * GET  /api/v1/pharmacy/indents?ward=&status=        newest first, sent ones on top
 * GET  /api/v1/pharmacy/indents/items?q=             formulary medicines with stock, for the indent form
 * GET  /api/v1/pharmacy/indents/{id}
 * POST /api/v1/pharmacy/indents                      raise a draft ({@code submit: true} sends it at once)
 * PUT  /api/v1/pharmacy/indents/{id}                 replace a draft (If-Match)
 * POST /api/v1/pharmacy/indents/{id}/submit          send it to the pharmacy
 * POST /api/v1/pharmacy/indents/{id}/cancel          with the reason
 * POST /api/v1/pharmacy/indents/{id}/issue           quantity issued per line (FEFO for medicines)
 * </pre>
 */
@RestController
@RequestMapping("/api/v1/pharmacy/indents")
public class WardIndentController {

    public record LineRequest(@NotNull ItemType itemType, UUID drugId, @Size(max = 200) String itemText,
                              @NotNull @DecimalMin("0.01") @DecimalMax("10000") BigDecimal quantity,
                              @Size(max = 20) String unit, @Size(max = 200) String remarks) {

        @AssertTrue(message = "a medicine line names a formulary medicine; a consumable line names the item")
        public boolean isItemNamed() {
            return itemType == null || (itemType == ItemType.DRUG ? drugId != null
                    : itemText != null && !itemText.isBlank());
        }
    }

    public record IndentRequest(@NotBlank @Size(max = 8) String wardCode, @Size(max = 12) String bedCode,
                                @Size(max = 16) String store, Priority priority, @Size(max = 300) String remarks,
                                @NotEmpty @Size(max = 50) List<@Valid LineRequest> lines, boolean submit) {

        IndentInput input() {
            return new IndentInput(wardCode, bedCode, store, priority, remarks, lines.stream()
                    .map(l -> new LineInput(l.itemType(), l.drugId(), l.itemText(), l.quantity(), l.unit(), l.remarks()))
                    .toList());
        }
    }

    public record CancelRequest(@NotBlank @Size(max = 300) String reason) {
    }

    public record IssueLine(@NotNull UUID lineId, @NotNull @DecimalMin("0") @DecimalMax("10000") BigDecimal quantity) {
    }

    public record IssueRequest(@NotEmpty @Size(max = 50) List<@Valid IssueLine> lines) {
    }

    public record ReturnLine(@NotNull UUID batchId, @NotNull @DecimalMin("0.01") @DecimalMax("10000") BigDecimal quantity) {
    }

    public record ReturnRequest(@NotEmpty @Size(max = 50) List<@Valid ReturnLine> lines, @Size(max = 200) String reason) {
    }

    private final WardIndentService indents;

    public WardIndentController(WardIndentService indents) {
        this.indents = indents;
    }

    @GetMapping
    @PreAuthorize(Roles.INDENT_VIEW)
    public List<Indent> list(@RequestParam(required = false) String ward,
                             @RequestParam(defaultValue = "DRAFT,SUBMITTED,ISSUED,CANCELLED") List<String> status) {
        return indents.list(ward, status);
    }

    @GetMapping("/items")
    @PreAuthorize(Roles.INDENT_VIEW)
    public List<IndentItem> items(@RequestParam(required = false) String q) {
        return indents.items(q);
    }

    @GetMapping("/{id}")
    @PreAuthorize(Roles.INDENT_VIEW)
    public ResponseEntity<Indent> get(@PathVariable UUID id) {
        return tagged(indents.get(id), HttpStatus.OK);
    }

    @PostMapping
    @PreAuthorize(Roles.INDENT_RAISE)
    public ResponseEntity<Indent> raise(@Valid @RequestBody IndentRequest request) {
        return tagged(indents.raise(request.input(), request.submit()), HttpStatus.CREATED);
    }

    @PutMapping("/{id}")
    @PreAuthorize(Roles.INDENT_RAISE)
    public ResponseEntity<Indent> replace(@PathVariable UUID id, @Valid @RequestBody IndentRequest request,
                                          @RequestHeader(value = "If-Match", required = false) String ifMatch) {
        return tagged(indents.replaceDraft(id, request.input(), ETags.requireVersion(ifMatch), request.submit()),
                HttpStatus.OK);
    }

    @PostMapping("/{id}/submit")
    @PreAuthorize(Roles.INDENT_RAISE)
    public ResponseEntity<Indent> submit(@PathVariable UUID id) {
        return tagged(indents.submit(id), HttpStatus.OK);
    }

    @PostMapping("/{id}/cancel")
    @PreAuthorize(Roles.INDENT_CANCEL)
    public ResponseEntity<Indent> cancel(@PathVariable UUID id, @Valid @RequestBody CancelRequest request) {
        return tagged(indents.cancel(id, request.reason()), HttpStatus.OK);
    }

    @PostMapping("/{id}/issue")
    @PreAuthorize(Roles.PHARMACIST)
    public ResponseEntity<Indent> issue(@PathVariable UUID id, @Valid @RequestBody IssueRequest request) {
        Map<UUID, BigDecimal> quantities = new LinkedHashMap<>();
        for (IssueLine line : request.lines()) {
            if (quantities.put(line.lineId(), line.quantity()) != null) {
                throw ApiException.unprocessable("DUPLICATE_LINE", "A line appears twice");
            }
        }
        return tagged(indents.issue(id, quantities), HttpStatus.OK);
    }

    @GetMapping("/{id}/batches")
    @PreAuthorize(Roles.INDENT_VIEW)
    public List<com.syncra.hims.pharmacy.DocumentRepository.IssuedBatch> issuedBatches(@PathVariable UUID id) {
        return indents.issuedBatches(id);
    }

    /** Unused medicines received back from the ward (the pharmacist checks them in). */
    @PostMapping("/{id}/returns")
    @PreAuthorize(Roles.PHARMACIST)
    public List<com.syncra.hims.pharmacy.DocumentRepository.IssuedBatch> returnToStock(@PathVariable UUID id,
                                                                                    @Valid @RequestBody ReturnRequest request) {
        Map<UUID, BigDecimal> byBatch = new LinkedHashMap<>();
        for (ReturnLine line : request.lines()) {
            if (byBatch.put(line.batchId(), line.quantity()) != null) {
                throw ApiException.unprocessable("DUPLICATE_LINE", "A batch appears twice");
            }
        }
        return indents.returnToStock(id, byBatch, request.reason());
    }

    private static ResponseEntity<Indent> tagged(Indent indent, HttpStatus status) {
        return ResponseEntity.status(status).eTag(ETags.of(indent.version())).body(indent);
    }
}
