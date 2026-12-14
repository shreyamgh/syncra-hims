#!/usr/bin/env python3
"""Checks a hospital server's configuration before go-live (make check-prod).

Reads the resolved production configuration (docker-compose.yml with the HTTPS edge, without the
development overrides) and the .env it uses, and reports what would expose development conveniences
or patient data:

  * every service runs the production profile;
  * sign-in is the IAM service only: no development token sign-in (scripts/dev-token.py), a Secure
    refresh cookie, a strong token secret, no development accounts in the database;
  * datastores publish no ports;
  * the desks and the ABDM bridge are reached over HTTPS (the edge), with a real certificate, and
    nothing on the LAN reaches them over plain HTTP;
  * ABDM in production pins its token issuer and has an HTTPS public URL.

Exit status 1 when anything FAILs. Runs only standard-library Python plus the docker CLI.

    python3 scripts/check-production.py [--env-file .env] [--skip-database]
"""

import argparse
import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
JAVA_SERVICES = ["api-gateway", "patient-service", "billing-service", "iam-service", "pharmacy-service", "abdm-service"]
DATASTORES = ["postgres", "redis", "rabbitmq"]
LOOPBACK = {"127.0.0.1", "::1", "localhost"}


class Report:
    def __init__(self) -> None:
        self.failed = 0
        self.warned = 0

    def ok(self, text: str) -> None:
        print(f"PASS  {text}")

    def fail(self, text: str) -> None:
        self.failed += 1
        print(f"FAIL  {text}")

    def warn(self, text: str) -> None:
        self.warned += 1
        print(f"WARN  {text}")

    def check(self, condition: bool, passed: str, failed: str) -> None:
        self.ok(passed) if condition else self.fail(failed)


def read_env(path: Path) -> dict:
    values = {}
    if path.exists():
        for raw in path.read_text(encoding="utf-8").splitlines():
            line = raw.strip()
            if line and not line.startswith("#") and "=" in line:
                key, value = line.split("=", 1)
                values[key.strip()] = value.strip()
    return values


def compose_config(env_file: Path) -> dict:
    command = ["docker", "compose", "--env-file", str(env_file), "-f", str(ROOT / "docker-compose.yml"),
               "--profile", "tls", "config", "--format", "json"]
    result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        sys.exit(f"check-production: docker compose config failed:\n{result.stderr.strip()}")
    return json.loads(result.stdout)


def env_of(service: dict) -> dict:
    environment = service.get("environment") or {}
    if isinstance(environment, list):
        return dict(item.split("=", 1) if "=" in item else (item, "") for item in environment)
    return {k: "" if v is None else str(v) for k, v in environment.items()}


def published(service: dict) -> list:
    return [p for p in service.get("ports") or [] if p.get("published")]


def certificate(cert_dir: Path, report: Report, production: bool) -> None:
    fullchain, key = cert_dir / "fullchain.pem", cert_dir / "privkey.pem"
    if not fullchain.exists() or not key.exists():
        report.fail(f"HTTPS certificate missing: {fullchain} and {key} (infra/tls/README.md)")
        return
    result = subprocess.run(["openssl", "x509", "-in", str(fullchain), "-noout", "-issuer", "-enddate"],
                            capture_output=True, text=True, check=False)
    if result.returncode != 0:
        report.fail(f"{fullchain} is not a readable certificate")
        return
    issuer = next((line for line in result.stdout.splitlines() if line.startswith("issuer")), "")
    end = next((line.split("=", 1)[1] for line in result.stdout.splitlines() if line.startswith("notAfter")), "")
    if "Syncra HIMS development CA" in issuer:
        (report.fail if production else report.warn)("the HTTPS certificate is from the development CA (scripts/dev-tls.sh)")
    else:
        report.ok(f"HTTPS certificate issued by {issuer.split('=', 1)[-1].strip()}")
    try:
        expires = datetime.strptime(end.strip(), "%b %d %H:%M:%S %Y %Z").replace(tzinfo=timezone.utc)
        days = (expires - datetime.now(timezone.utc)).days
        if days < 0:
            report.fail("the HTTPS certificate has expired")
        elif days < 30:
            report.warn(f"the HTTPS certificate expires in {days} days: renew it")
        else:
            report.ok(f"the HTTPS certificate is valid for {days} more days")
    except ValueError:
        report.warn(f"could not read the certificate's expiry ({end.strip()})")


def development_accounts(report: Report, env_file: Path) -> None:
    query = "SELECT count(*) FROM iam.user_account WHERE username LIKE 'dev.%' AND status = 'ACTIVE'"
    command = ["docker", "compose", "--env-file", str(env_file), "-f", str(ROOT / "docker-compose.yml"), "exec", "-T",
               "postgres", "sh", "-c", f'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -At -c "{query}"']
    result = subprocess.run(command, cwd=ROOT, capture_output=True, text=True, check=False)
    if result.returncode != 0:
        report.warn("database not reachable: could not check for development accounts (start the stack and re-run)")
        return
    count = int(result.stdout.strip() or "0")
    report.check(count == 0, "no development sign-in accounts (dev.*) in the database",
                 f"{count} development account(s) (dev.*) can sign in: disable them on the Administration desk")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--env-file", default=str(ROOT / ".env"))
    parser.add_argument("--skip-database", action="store_true", help="do not look for development accounts")
    args = parser.parse_args()
    env_file = Path(args.env_file)
    env = read_env(env_file)
    config = compose_config(env_file)
    services = config.get("services", {})
    report = Report()
    production = env.get("SYNCRA_ENVIRONMENT") == "production"

    print("== Environment")
    report.check(production, "SYNCRA_ENVIRONMENT=production",
                 f"SYNCRA_ENVIRONMENT={env.get('SYNCRA_ENVIRONMENT', '(unset)')}: set it to production on the hospital server")
    for name in JAVA_SERVICES:
        profile = env_of(services.get(name, {})).get("SPRING_PROFILES_ACTIVE")
        report.check(profile == "production", f"{name} runs the production profile", f"{name} runs profile {profile!r}")
    report.check(env_of(services.get("ai-service", {})).get("SYNCRA_AI_ENVIRONMENT") == "production",
                 "ai-service runs in production mode (no API docs)", "ai-service is not in production mode")

    print("== Sign-in (IAM)")
    iam = env_of(services.get("iam-service", {}))
    report.check(iam.get("SYNCRA_IAM_DEVELOPMENT_SIGN_IN", "false").lower() != "true",
                 "development token sign-in is off (scripts/dev-token.py tokens are not offered)",
                 "SYNCRA_IAM_DEVELOPMENT_SIGN_IN=true: the sign-in page offers development tokens")
    report.check(iam.get("SYNCRA_IAM_COOKIE_SECURE", "true").lower() == "true", "the refresh cookie is Secure",
                 "SYNCRA_IAM_COOKIE_SECURE=false: the refresh cookie may travel over plain HTTP")
    secret = env_of(services.get("api-gateway", {})).get("SYNCRA_JWT_SECRET", "")
    report.check(len(secret) >= 32 and secret != "__GENERATE__", "the token signing secret is at least 32 characters",
                 "SYNCRA_JWT_SECRET is missing or shorter than 32 characters (./scripts/init-env.sh)")
    mounts = [(name, str(v.get("source", ""))) for name, s in services.items() for v in s.get("volumes") or []]
    bad = [f"{name}: {source}" for name, source in mounts if "/scripts" in source or source.endswith("dev-token.py")
           or "/database/dev" in source]
    report.check(not bad, "no service mounts the development scripts or seeds", "development files mounted: " + ", ".join(bad))
    if args.skip_database:
        report.warn("development accounts not checked (--skip-database)")
    else:
        development_accounts(report, env_file)

    print("== Network exposure")
    for name in DATASTORES:
        ports = published(services.get(name, {}))
        report.check(not ports, f"{name} publishes no ports", f"{name} publishes {[p.get('published') for p in ports]}")
    orthanc = [str(p.get("target")) for p in published(services.get("orthanc", {}))]
    report.check(orthanc in ([], ["4242"]), "Orthanc publishes only DICOM (4242), its HTTP API stays internal",
                 f"Orthanc publishes {orthanc}")
    cors = env_of(services.get("api-gateway", {})).get("SYNCRA_CORS_ALLOWED_ORIGINS", "")
    if "localhost" in cors:
        report.warn(f"SYNCRA_CORS_ALLOWED_ORIGINS still lists localhost ({cors}); the desks need no CORS entry behind the edge")

    print("== HTTPS")
    if "edge" not in services:
        report.fail("the HTTPS edge is not configured: browsers refuse the microphone and camera without HTTPS")
    else:
        report.ok("the HTTPS edge is configured (run with --profile tls)")
        cert_dir = Path(env.get("SYNCRA_TLS_CERT_DIR", "./infra/tls")).expanduser()
        certificate(cert_dir if cert_dir.is_absolute() else ROOT / cert_dir, report, production)
        for name in ("doctor-desk", "api-gateway"):
            open_ports = [p for p in published(services.get(name, {})) if p.get("host_ip", "0.0.0.0") not in LOOPBACK]
            report.check(not open_ports, f"{name} is reachable only through the edge (bound to 127.0.0.1)",
                         f"{name} publishes plain HTTP on the network ({[p.get('published') for p in open_ports]}): "
                         f"set {'WEB_BIND' if name == 'doctor-desk' else 'GATEWAY_BIND'}=127.0.0.1")

    print("== ABDM")
    abdm = env_of(services.get("abdm-service", {}))
    if abdm.get("SYNCRA_ABDM_ENABLED", "false").lower() != "true":
        report.ok("ABDM is off (nothing to check)")
    else:
        public = abdm.get("SYNCRA_ABDM_PUBLIC_URL", "")
        report.check(public == "" or public.startswith("https://"), "the ABDM bridge's public URL is HTTPS (or unset)",
                     f"SYNCRA_ABDM_PUBLIC_URL={public} must be https://")
        if abdm.get("SYNCRA_ABDM_CM_ID") == "abdm":
            report.check(bool(abdm.get("SYNCRA_ABDM_TOKEN_ISSUER")), "ABDM's callback token issuer is pinned",
                         "SYNCRA_ABDM_TOKEN_ISSUER is empty in production: pin the issuer seen in the sandbox")
            report.check(abdm.get("SYNCRA_ABDM_GATEWAY_URL", "").startswith("https://apis.abdm.gov.in"),
                         "the ABDM gateway is the production one", "SYNCRA_ABDM_CM_ID=abdm but the gateway URL is not production")
        else:
            report.warn("ABDM is on with the sandbox consent manager (sbx)")

    print()
    print(f"{report.failed} failed, {report.warned} warning(s)")
    return 1 if report.failed else 0


if __name__ == "__main__":
    sys.exit(main())
