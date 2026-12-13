package com.syncra.hims.billing.api;

import com.syncra.hims.billing.Roles;
import com.syncra.hims.billing.api.Requests.ClaimDecisionRequest;
import com.syncra.hims.billing.api.Requests.ClaimRequest;
import com.syncra.hims.billing.api.Requests.ClaimSettlementRequest;
import com.syncra.hims.billing.api.Requests.ClaimSubmitRequest;
import com.syncra.hims.billing.api.Requests.ClaimUpdateRequest;
import com.syncra.hims.billing.api.Requests.PackagePriceRequest;
import com.syncra.hims.billing.api.Requests.PackageRequest;
import com.syncra.hims.billing.api.Requests.PayerRequest;
import com.syncra.hims.billing.api.Requests.PolicyRequest;
import com.syncra.hims.billing.insurance.InsuranceRepository.Claim;
import com.syncra.hims.billing.insurance.InsuranceRepository.Payer;
import com.syncra.hims.billing.insurance.InsuranceRepository.Policy;
import com.syncra.hims.billing.insurance.InsuranceService;
import com.syncra.hims.billing.packages.PackageRepository.Package;
import com.syncra.hims.billing.packages.PackageService;
import com.syncra.hims.common.web.ApiException;
import com.syncra.hims.common.web.ETags;
import jakarta.validation.Valid;
import java.util.List;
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
 * Packages and third-party cover (schemes, insurers, TPAs, corporates):
 * <pre>
 * GET  /api/v1/billing/packages?plan=&bedCategory=&all=      catalogue, priced under a plan
 * GET  /api/v1/billing/packages/{code}
 * POST /api/v1/billing/packages                               create (administrator)
 * PUT  /api/v1/billing/packages/{code}                        terms and covered services (administrator)
 * POST /api/v1/billing/packages/{code}/prices                 a new price from a date (administrator)
 * GET  /api/v1/billing/payers?all=                            payer master
 * POST /api/v1/billing/payers, PUT /payers/{code}             (administrator)
 * GET  /api/v1/billing/patients/{uhid}/policies               a patient's cards and policies (audited)
 * POST /api/v1/billing/patients/{uhid}/policies               capture a card
 * POST /api/v1/billing/policies/{id}/deactivate
 * GET  /api/v1/billing/claims?status=&q=                      claims worklist
 * GET  /api/v1/billing/claims/{id}, /admissions/{id}/claims
 * POST /api/v1/billing/claims                                 open (pre-authorisation)
 * PUT  /api/v1/billing/claims/{id}                            edit the draft (If-Match)
 * POST /api/v1/billing/claims/{id}/submit | /decision | /settlement
 * </pre>
 */
@RestController
@RequestMapping("/api/v1/billing")
public class CoverController {

    private final PackageService packages;
    private final InsuranceService insurance;

    public CoverController(PackageService packages, InsuranceService insurance) {
        this.packages = packages;
        this.insurance = insurance;
    }

    // ------------------------------------------------------------------ packages

    @GetMapping("/packages")
    @PreAuthorize(Roles.VIEW)
    public List<Package> packages(@RequestParam(required = false) String plan,
                                  @RequestParam(required = false) String bedCategory,
                                  @RequestParam(defaultValue = "false") boolean all) {
        return packages.catalogue(plan, bedCategory, all);
    }

    @GetMapping("/packages/{code}")
    @PreAuthorize(Roles.VIEW)
    public Package pkg(@PathVariable String code, @RequestParam(required = false) String plan,
                       @RequestParam(required = false) String bedCategory) {
        return packages.get(code, plan, bedCategory);
    }

    @PostMapping("/packages")
    @PreAuthorize(Roles.SUPERVISOR)
    public ResponseEntity<Package> createPackage(@Valid @RequestBody PackageRequest request) {
        if (request.code() == null || request.name() == null) {
            throw ApiException.unprocessable("CODE_AND_NAME", "A new package needs a code and a name");
        }
        return ResponseEntity.status(HttpStatus.CREATED).body(packages.create(definition(request)));
    }

    @PutMapping("/packages/{code}")
    @PreAuthorize(Roles.SUPERVISOR)
    public Package updatePackage(@PathVariable String code, @Valid @RequestBody PackageRequest request) {
        return packages.update(code, definition(request));
    }

    @PostMapping("/packages/{code}/prices")
    @PreAuthorize(Roles.SUPERVISOR)
    public Package reprice(@PathVariable String code, @Valid @RequestBody PackagePriceRequest request) {
        return packages.reprice(code, new PackageService.Price(request.price().planCode(), request.price().bedCategory(),
                request.price().amount()), request.validFrom());
    }

    private static PackageService.Definition definition(PackageRequest r) {
        return new PackageService.Definition(r.code(), r.name(), r.departmentCode(), r.validityDays(), r.inclusions(),
                r.exclusions(), r.services() == null ? null : r.services().stream()
                        .map(s -> new PackageService.Inclusion(s.serviceCode(), s.maxQuantity())).toList(),
                r.prices() == null ? null : r.prices().stream()
                        .map(p -> new PackageService.Price(p.planCode(), p.bedCategory(), p.amount())).toList(),
                r.active());
    }

    // ------------------------------------------------------------------ payers and policies

    @GetMapping("/payers")
    @PreAuthorize(Roles.VIEW)
    public List<Payer> payers(@RequestParam(defaultValue = "false") boolean all) {
        return insurance.payers(all);
    }

    @PostMapping("/payers")
    @PreAuthorize(Roles.SUPERVISOR)
    public ResponseEntity<Payer> createPayer(@Valid @RequestBody PayerRequest request) {
        if (request.code() == null || request.name() == null || request.payerType() == null) {
            throw ApiException.unprocessable("PAYER_INCOMPLETE", "A new payer needs a code, a name and a type");
        }
        return ResponseEntity.status(HttpStatus.CREATED).body(insurance.createPayer(payer(request)));
    }

    @PutMapping("/payers/{code}")
    @PreAuthorize(Roles.SUPERVISOR)
    public Payer updatePayer(@PathVariable String code, @Valid @RequestBody PayerRequest request) {
        return insurance.updatePayer(code, payer(request));
    }

    private static InsuranceService.PayerInput payer(PayerRequest r) {
        return new InsuranceService.PayerInput(r.code(), r.name(), r.payerType(), r.scheme(), r.tariffPlanCode(),
                r.requiresPreauth(), r.copayPercent(), r.active());
    }

    @GetMapping("/patients/{uhid}/policies")
    @PreAuthorize(Roles.VIEW)
    public List<Policy> policies(@PathVariable String uhid) {
        return insurance.policies(uhid);
    }

    @PostMapping("/patients/{uhid}/policies")
    @PreAuthorize(Roles.POLICY)
    public ResponseEntity<Policy> addPolicy(@PathVariable String uhid, @Valid @RequestBody PolicyRequest r) {
        return ResponseEntity.status(HttpStatus.CREATED).body(insurance.addPolicy(uhid, new InsuranceService.PolicyInput(
                r.payerCode(), r.policyNumber(), r.memberId(), r.holderName(), r.relation(), r.validFrom(), r.validTo(),
                r.sumInsured())));
    }

    @PostMapping("/policies/{id}/deactivate")
    @PreAuthorize(Roles.POLICY)
    public Policy deactivate(@PathVariable UUID id) {
        return insurance.deactivatePolicy(id);
    }

    // ------------------------------------------------------------------ claims

    @GetMapping("/claims")
    @PreAuthorize(Roles.VIEW)
    public List<Claim> claims(@RequestParam(defaultValue = "DRAFT,SUBMITTED,APPROVED,PARTIAL,REJECTED,SETTLED")
                              List<String> status, @RequestParam(required = false) String q) {
        return insurance.claims(status, q);
    }

    @GetMapping("/claims/{id}")
    @PreAuthorize(Roles.VIEW)
    public ResponseEntity<Claim> claim(@PathVariable UUID id) {
        return tagged(insurance.claim(id), HttpStatus.OK);
    }

    @GetMapping("/admissions/{admissionId}/claims")
    @PreAuthorize(Roles.VIEW)
    public List<Claim> admissionClaims(@PathVariable UUID admissionId) {
        return insurance.claimsForAdmission(admissionId);
    }

    @PostMapping("/claims")
    @PreAuthorize(Roles.CLAIMS)
    public ResponseEntity<Claim> openClaim(@Valid @RequestBody ClaimRequest r) {
        return tagged(insurance.openClaim(r.admissionId(), r.policyId(), r.preauthNumber(), r.preauthAmount(), r.remarks()),
                HttpStatus.CREATED);
    }

    @PutMapping("/claims/{id}")
    @PreAuthorize(Roles.CLAIMS)
    public ResponseEntity<Claim> updateClaim(@PathVariable UUID id, @Valid @RequestBody ClaimUpdateRequest r,
                                             @RequestHeader(value = "If-Match", required = false) String ifMatch) {
        return tagged(insurance.updateDraft(id, ETags.requireVersion(ifMatch), r.preauthNumber(), r.preauthAmount(),
                r.remarks()), HttpStatus.OK);
    }

    @PostMapping("/claims/{id}/submit")
    @PreAuthorize(Roles.CLAIMS)
    public ResponseEntity<Claim> submit(@PathVariable UUID id, @Valid @RequestBody(required = false) ClaimSubmitRequest r) {
        return tagged(insurance.submit(id, r == null ? null : r.claimedAmount()), HttpStatus.OK);
    }

    @PostMapping("/claims/{id}/decision")
    @PreAuthorize(Roles.CLAIMS)
    public ResponseEntity<Claim> decide(@PathVariable UUID id, @Valid @RequestBody ClaimDecisionRequest r) {
        return tagged(insurance.decide(id, r.outcome(), r.approvedAmount(), r.payerReference(), r.reason()), HttpStatus.OK);
    }

    @PostMapping("/claims/{id}/settlement")
    @PreAuthorize(Roles.CLAIMS)
    public ResponseEntity<Claim> settle(@PathVariable UUID id, @Valid @RequestBody ClaimSettlementRequest r) {
        return tagged(insurance.settle(id, r.amount(), r.reference()), HttpStatus.OK);
    }

    private static ResponseEntity<Claim> tagged(Claim claim, HttpStatus status) {
        return ResponseEntity.status(status).eTag(ETags.of(claim.version())).body(claim);
    }
}
