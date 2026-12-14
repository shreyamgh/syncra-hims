package com.syncra.hims.abdm.fhir;

import ca.uhn.fhir.context.FhirContext;
import ca.uhn.fhir.context.support.DefaultProfileValidationSupport;
import ca.uhn.fhir.validation.FhirValidator;
import ca.uhn.fhir.validation.ResultSeverityEnum;
import ca.uhn.fhir.validation.SingleValidationMessage;
import java.util.List;
import org.hl7.fhir.common.hapi.validation.support.CommonCodeSystemsTerminologyService;
import org.hl7.fhir.common.hapi.validation.support.InMemoryTerminologyServerValidationSupport;
import org.hl7.fhir.common.hapi.validation.support.SnapshotGeneratingValidationSupport;
import org.hl7.fhir.common.hapi.validation.support.ValidationSupportChain;
import org.hl7.fhir.common.hapi.validation.validator.FhirInstanceValidator;
import org.hl7.fhir.r4.model.Bundle;
import org.springframework.stereotype.Component;

/**
 * HAPI's FHIR R4 instance validator (base specification; NRCES profiles are not loaded, so unknown
 * profiles are not errors). Built on first use, as loading the specification takes a few seconds.
 * Validation messages are returned to the caller only: never logged, as they can quote the record.
 */
@Component
public class FhirValidation {

    /** At most this many issues are kept per record. */
    public static final int MAX_ISSUES = 20;

    public record Issue(String severity, String location, String message) {
    }

    public record Result(int errors, int warnings, List<Issue> issues) {

        public boolean valid() {
            return errors == 0;
        }
    }

    private final FhirContext context;
    private volatile FhirValidator validator;

    public FhirValidation(FhirJson fhir) {
        this.context = fhir.context();
    }

    public Result validate(Bundle bundle) {
        List<SingleValidationMessage> messages = validator().validateWithResult(bundle).getMessages();
        int errors = (int) messages.stream().filter(m -> m.getSeverity().ordinal() >= ResultSeverityEnum.ERROR.ordinal()).count();
        int warnings = (int) messages.stream().filter(m -> m.getSeverity() == ResultSeverityEnum.WARNING).count();
        List<Issue> issues = messages.stream()
                .filter(m -> m.getSeverity().ordinal() >= ResultSeverityEnum.WARNING.ordinal())
                .sorted((a, b) -> b.getSeverity().ordinal() - a.getSeverity().ordinal())
                .limit(MAX_ISSUES)
                .map(m -> new Issue(m.getSeverity().name(), truncate(m.getLocationString(), 200), truncate(m.getMessage(), 300)))
                .toList();
        return new Result(errors, warnings, issues);
    }

    private FhirValidator validator() {
        FhirValidator current = validator;
        if (current == null) {
            synchronized (this) {
                if (validator == null) {
                    ValidationSupportChain support = new ValidationSupportChain(
                            new DefaultProfileValidationSupport(context),
                            new CommonCodeSystemsTerminologyService(context),
                            new InMemoryTerminologyServerValidationSupport(context),
                            new SnapshotGeneratingValidationSupport(context));
                    FhirInstanceValidator module = new FhirInstanceValidator(support);
                    module.setErrorForUnknownProfiles(false);
                    module.setNoTerminologyChecks(false);
                    validator = context.newValidator().registerValidatorModule(module);
                }
                current = validator;
            }
        }
        return current;
    }

    private static String truncate(String value, int max) {
        if (value == null) {
            return null;
        }
        return value.length() <= max ? value : value.substring(0, max - 1) + "…";
    }
}
