package com.syncra.hims.iam;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.springframework.core.env.Environment;
import org.springframework.stereotype.Component;

/**
 * Refuses to start a production sign-in service with development conveniences switched on: the
 * development token sign-in (tokens minted with {@code scripts/dev-token.py}) or a refresh cookie that
 * may travel over plain HTTP. Production is the {@code production} Spring profile, which
 * docker-compose.yml sets unless {@code SYNCRA_ENVIRONMENT} says otherwise.
 */
@Component
public class ProductionGuard {

    public ProductionGuard(IamProperties properties, Environment environment) {
        List<String> problems = problems(properties, environment.getActiveProfiles());
        if (!problems.isEmpty()) {
            throw new IllegalStateException("Refusing to start in production: " + String.join("; ", problems));
        }
    }

    static List<String> problems(IamProperties properties, String... activeProfiles) {
        List<String> problems = new ArrayList<>();
        if (Arrays.asList(activeProfiles).contains("production")) {
            if (properties.developmentSignIn()) {
                problems.add("SYNCRA_IAM_DEVELOPMENT_SIGN_IN must be false (development tokens are for development only)");
            }
            if (!properties.cookieSecure()) {
                problems.add("SYNCRA_IAM_COOKIE_SECURE must be true (serve the desks over HTTPS)");
            }
        }
        return problems;
    }
}
