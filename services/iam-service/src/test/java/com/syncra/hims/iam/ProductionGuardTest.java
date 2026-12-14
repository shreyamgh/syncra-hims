package com.syncra.hims.iam;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

import java.time.Duration;
import org.junit.jupiter.api.Test;
import org.springframework.mock.env.MockEnvironment;

class ProductionGuardTest {

    private static IamProperties properties(boolean cookieSecure, boolean developmentSignIn) {
        return new IamProperties(Duration.ofMinutes(30), Duration.ofHours(12), 5, Duration.ofMinutes(15), cookieSecure,
                developmentSignIn);
    }

    @Test
    void productionRefusesDevelopmentSignInAndInsecureCookies() {
        MockEnvironment production = new MockEnvironment();
        production.setActiveProfiles("production");
        assertThatThrownBy(() -> new ProductionGuard(properties(true, true), production))
                .isInstanceOf(IllegalStateException.class).hasMessageContaining("SYNCRA_IAM_DEVELOPMENT_SIGN_IN");
        assertThatThrownBy(() -> new ProductionGuard(properties(false, false), production))
                .hasMessageContaining("SYNCRA_IAM_COOKIE_SECURE");
        new ProductionGuard(properties(true, false), production);
    }

    @Test
    void developmentMayUseBoth() {
        MockEnvironment development = new MockEnvironment();
        development.setActiveProfiles("development");
        new ProductionGuard(properties(false, true), development);
        assertThat(ProductionGuard.problems(properties(false, true), "development")).isEmpty();
    }
}
