# Syncra HIMS

An ABDM-compliant Hospital Information Management System for a 50-bed hospital,
modelled on C-DAC's e-Sushrut architecture.

## Build plan status

| Step | Scope | Status |
|------|-------|--------|
| 1 | Docker Compose runtime (PostgreSQL 16, Redis, RabbitMQ, Orthanc, API Gateway, AI service) | **Done** |
| 2 | Database schema `database/init-schema.sql` and its initialisation | **Done** |
| 3 | Patient Service: UHID `SYNC-YYYYMMDD-XXXX`, OPD token queue, IPD 50-bed wards | **Done** |
| 4 | Doctor Desk EMR with WebSocket dictation (Shrutlekhan) | **Done** |
| 5 | Billing & tariff engine (OPD slips, IPD discharge bills) | **Done** |
| 6 | ABDM Milestones 1 & 2 (ABHA verification, HIP FHIR bundles) | **Done** (verified against a simulated ABDM; sandbox run needs the hospital's credentials) |
| 7 | Single sign-on (IAM Service), administration desk, front office (registration, OPD and IPD billing, admissions, bed board) | **Done** |
| 8 | Laboratory and imaging desks, critical-result call log, in-browser DICOM viewer (OHIF), vaccinations on the Doctor Desk | **Done** |
| 9 | Pharmacy: stores, goods receipt, requisitions, FEFO dispensing, GST invoices, Schedule H1 register | **Done** |
| 10 | ABDM Milestone 3 (this hospital as HIU) and all eight ABDM record types, with coded lab results | **Done** (simulated ABDM) |
| 11 | Nursing station: 50-bed ward board and housekeeping, bedside charting and MAR, structured discharge summary, ward indents to the pharmacy | **Done** |
| 12 | Billing & cash counter desk; fixed-price packages; CGHS / PM-JAY / insurance policies and claims; payer split in the FHIR Invoice | **Done** |
| 13 | Operation theatre (slots, PAC gate, anaesthesia and intra-operative records, consumables on the IPD bill); emergency & casualty with triage and the MLC register; inpatient medicines on the IPD bill, stock adjustments and returns; MIS dashboards | **Done** |
| 14 | m-Consultation (telemedicine, e-Sushrut flows): health-worker and tele-desk intake with provisional registration and red-flag screening, the doctors' queue with video, the signed prescription filed as a PDF; ABDM HIU records validated against FHIR R4 in an External Records drawer; ABDM sandbox checklist; Spring Boot 3.5; HTTPS edge; production configuration check | **Done** |

**In the specification but not built yet:** a DICOM Modality Worklist for the scanners
and Camunda workflows. ABHA creation by biometric or demographic authentication is not
built (OTP only), and patients cannot yet request an m-Consultation from their own
phone (a health worker or the tele-desk raises it for them).

## Quick start

You only need Docker on the workstation. JDK, Maven and Python run inside containers.

```bash
./scripts/init-env.sh            # once: writes .env with random 256-bit secrets (mode 600)
docker compose up -d --build     # dev: also publishes datastore ports on 127.0.0.1
docker compose ps                # wait until all twelve services are "healthy"
make seed-dev                    # development only: sample staff and their sign-in accounts
make seed-demo                   # development only: a demo OPD morning, lab and imaging work, a stocked pharmacy
open http://localhost:3000       # sign in, e.g. as dev.doctor, dev.reception, dev.pharmacist, dev.admin
```

The development accounts share one password, written at the top of
`database/dev/seed-dev-staff.sql`. It is for development only: `make seed-dev` and
`make seed-demo` refuse to run when `.env` says `SYNCRA_ENVIRONMENT=production`. On a
hospital server, the administrator creates accounts on the Administration desk.

On a hospital server, leave out the dev overrides and run the HTTPS edge (browsers give the
microphone for dictation and the camera for m-Consultation video only to HTTPS pages):

```bash
docker compose -f docker-compose.yml --profile tls up -d --build   # or: make up-tls
make check-prod                                                     # what is still not production-ready
```

The certificate goes in `infra/tls/` (hospital CA or Let's Encrypt: see
[`infra/tls/README.md`](infra/tls/README.md); `./scripts/dev-tls.sh` makes one for development and
pilots). Desks are then opened at `https://<SYNCRA_TLS_SERVER_NAME>/`.

`make help` lists the shortcuts (`make test`, `make token`, `make logs`, …).

## Architecture

```
   Browsers (desks), ABDM, other hospitals                    CT / CR / USG modalities
                               │ HTTPS/WSS :443                       │ DICOM C-STORE :4242
                        edge (TLS, profile tls) ─► doctor-desk (nginx: desks + same-origin API)
                               ▼                                      ▼
  ┌──────────────── app network ─────────────────────────────────────────────────────┐
  │  api-gateway  ── JWT ─┬─► patient-service (Step 3)   /api/v1/patients|opd|ipd/** │
  │  (Spring Cloud GW)    ├─► billing-service (Step 5)   /api/v1/billing/**           │
  │                       ├─► iam-service                /api/v1/auth|iam/**          │
  │                       ├─► pharmacy-service           /api/v1/pharmacy/**          │
  │                       ├─► abdm-service (Step 6)      /api/v1/abdm/**              │
  │                       ├─► patient-service            /api/v1/teleconsult/**       │
  │  ABDM gateway ─ ABDM JWT ─► abdm-service             /api/v3/** (callbacks)       │
  │  Other HIPs ─ URL secret ─► abdm-service             /hiu/v3/data/push/*          │
  │                       ├─► ai-service (FastAPI)       /api/v1/ai/**, /ws/ai/**     │
  │                       └─► orthanc (PACS)             /pacs/dicom-web/**           │
  └───────┬──────────────────────────┬───────────────────────────┬───────────────────┘
          │                          │                           │
  ┌───────▼──────────── data network (internal, no internet egress) ─────────────────┐
  │   redis (rate limits, cache)   postgres 16 (syncra_hims + orthanc DBs)   rabbitmq │
  └──────────────────────────────────────────────────────────────────────────────────┘
```

| Service | Image | Host exposure (prod) | Dev-only loopback |
|---------|-------|----------------------|-------------------|
| api-gateway | built from `services/api-gateway` | `:8080` | — |
| patient-service | built from `services/patient-service` | none | — |
| billing-service | built from `services/billing-service` | none | — |
| abdm-service | built from `services/abdm-service` | none (reached via the gateway) | — |
| iam-service | built from `services/iam-service` | none (reached via the gateway) | — |
| pharmacy-service | built from `services/pharmacy-service` | none (reached via the gateway) | — |
| doctor-desk | built from `frontend/doctor-desk` (nginx) | `:3000` (bind to 127.0.0.1 behind the edge) | — |
| edge (profile `tls`) | `nginxinc/nginx-unprivileged:1.30-alpine`, `infra/edge` | `:443`, `:80` (redirect) | — |
| ai-service | built from `services/ai-service` | none | `127.0.0.1:8000` |
| orthanc | `orthancteam/orthanc:26.9.1` | DICOM `:4242` | HTTP `127.0.0.1:8042` |
| postgres | `postgres:16-alpine` | none | `127.0.0.1:5432` |
| redis | `redis:8.10-alpine` | none | `127.0.0.1:6379` |
| rabbitmq | `rabbitmq:4.3-management-alpine` | none | `127.0.0.1:5672`, UI `:15672` |

Class diagrams of the domain model (every area, from the schema) and of the main service
classes are in [`docs/class-diagram.md`](docs/class-diagram.md).

## Database schema (Step 2)

`database/init-schema.sql` defines 97 tables and 16 views in 15 schemas, one per
area of the hospital:

| Schema | Contents |
|--------|----------|
| `core` | departments, staff, financial-year document numbering |
| `patient` | master patient index; the UHID `SYNC-YYYYMMDD-XXXX` is assigned by the database |
| `clinical` | encounters, vitals, complaints, diagnoses, notes, allergies, prescriptions, investigation orders, CDSS alerts, dictation provenance |
| `opd` | daily token queue per department (`v_queue_today`) |
| `ipd` | 7 wards, 50 beds, admissions, bed assignments (`v_bed_board`) |
| `pharmacy` | formulary, batches, stock per store, the append-only stock ledger, goods receipts, requisitions, dispenses, ward indents |
| `ot` | the two theatre suites, bookings, pre-anaesthesia check-ups, anaesthesia and intra-operative records, amendments, consumables |
| `emergency` | casualty visits, triage history, the medico-legal case register with injuries and amendments |
| `mis` | read-only views for the dashboards (no patient identifiers) and the IDSP notifiable-condition list |
| `teleconsult` | m-Consultation requests, the pre-consultation screening and its answers, video signalling (deleted when the call ends) |
| `billing` | service catalogue, tariff plans and rates, bills, receipts (`v_bill_balance`) |
| `imaging` | index of Orthanc studies, kept current from Orthanc's change log |
| `abdm` | ABHA verifications, care contexts, consents, health-information transfers |
| `audit` | append-only access trail |

The database itself enforces the rules that must never break, whichever service writes:

- UHIDs, OPD tokens, admission numbers, bill numbers and receipt numbers are
  issued without gaps or duplicates. Bill and receipt numbers follow the 16-character
  GST format, for example `OPB/26-27/000001`.
- A bed can't be double-booked. A patient can't hold two beds or two active admissions.
  Ward gender restrictions are checked, and a patient can't be discharged while
  still holding a bed.
- Signed notes, issued prescriptions, final bills, receipts, bed history and the
  audit log can't be edited. Corrections are made by amendment, cancellation or voiding.
- Bill totals are calculated from line items. Discounts need an approver.
- Aadhaar numbers can't be stored. Identity goes through ABHA.
- Expired stock is never dispensed, issued to a ward, transferred or counted back in;
  it is only written off or returned to its supplier.
- OT slots don't overlap in a theatre, for a surgeon or for a patient; surgery starts
  only on a valid pre-anaesthesia clearance and closes only on the signed
  intra-operative record.
- A signed medico-legal case is immutable (amendments only) and every step of it is
  written to the audit log by the database.
- An m-Consultation with a red-flag screening answer is never ROUTINE; only an active
  doctor takes one; what was reported at intake never changes; Schedule X drugs are
  never prescribed by teleconsultation (Telemedicine Practice Guidelines 2020); the
  signed prescription is filed once as a PDF whose SHA-256 the database checks.

When a rule is broken, the database raises one of four custom error codes, which
services map to HTTP responses: `SYN01` record is locked, `SYN02` numbering is
exhausted, `SYN03` bed or OT slot unavailable (`BED_UNAVAILABLE` or `SLOT_UNAVAILABLE`),
`SYN04` workflow step out of order.

The seed data includes 13 departments, the 50-bed layout and a self-pay tariff with
**indicative** prices. Review the ward layout and prices before go-live.

The lab test parameters (`clinical.lab_analyte`) come with **starter adult reference
ranges and critical limits**. These are typical published values, not this laboratory's.
The laboratory must replace them with its own validated, method-specific ranges
(NABL / ISO 15189) before go-live, the same caution as the drug-safety knowledge base.
The laboratory director's sign-off is recorded in `clinical.lab_range_signoff`
(append-only, audited). The database stamps each sign-off with a fingerprint of every
active range and critical limit, so changing any of them re-opens the sign-off (see
**Go-live readiness**).

Reported lab values are rows of `clinical.lab_observation`, one per parameter: the
value (numeric or text), unit, the interval applied to this patient, the flag and where
it came from (`RANGE` computed by the server, `RAISED` by the technician above the
computed one, `MANUAL` where no range applies). A trigger accepts them only for a lab
order whose sample is collected, for that order's patient and test, and never changes
or removes them once written.

`make test-db` runs 96 checks of these rules as the application's database user
and rolls everything back afterwards.

### How initialisation runs

On the **first** boot of an empty `pgdata` volume, PostgreSQL runs:

1. `infra/postgres/initdb/00-bootstrap.sh` creates the `pgcrypto` and `pg_trgm`
   extensions, the least-privilege `syncra_app` role (DML only; default privileges
   cover every table that `init-schema.sql` creates), and an isolated `orthanc`
   database. Neither role can connect to the other's database.
2. `infra/postgres/initdb/10-apply-schema.sh` runs `database/init-schema.sql` with `ON_ERROR_STOP`.
3. `infra/postgres/initdb/99-mark-initialized.sh` writes a completion marker.

`infra/postgres/entrypoint-preflight.sh` refuses to start PostgreSQL when the
schema file is missing on first boot, or when an earlier first boot failed
partway. Without it, an automatic restart would bring up a database with no schema.
If initialisation fails, fix the cause and recreate the volume:

```bash
docker compose rm -sf postgres && docker volume rm syncra-hims_pgdata && docker compose up -d
```

Application services connect as `SYNCRA_APP_DB_USER`, never as the superuser.
PostgreSQL is configured with `log_parameter_max_length=0` so that bound values
(patient names, identifiers) never reach the server logs.

## Security model

- **Single entry point.** Only the gateway (and Orthanc's DICOM port, for modalities)
  is published. Datastores sit on an internal network with no internet egress.
- **HTTPS.** On a hospital server the `edge` container (`--profile tls`) terminates TLS
  1.2/1.3 for the desks and the ABDM bridge, redirects HTTP and sends HSTS; the desk
  and gateway ports are then bound to the server itself. `make check-prod` fails while
  they are reachable over plain HTTP, the certificate is the development one, or any
  development setting is on.
- **JWT (HS256).** Every routed path requires a token with a valid signature,
  `iss`, `aud`, `sub`, and an `exp`. The `roles` claim maps to `ROLE_*` authorities.
  The original `Authorization` header goes to services unchanged so each one
  re-validates it. Tokens come from the IAM Service (see *Sign-in*); `make token`
  still mints a development token for scripts.
- **WebSockets.** Browsers can't set headers on a WebSocket handshake, so only
  `/ws/**` accepts `?access_token=`. The gateway strips that parameter before
  proxying, so the token never reaches upstream logs. This was checked end to end.
- **PACS.** `/pacs/dicom-web/**` is JWT-protected. The gateway replaces the caller's
  token with Orthanc service credentials, so Orthanc's HTTP API is never exposed. The
  browser's cookies are not forwarded, Orthanc's `WWW-Authenticate` and `Set-Cookie`
  never reach the browser, and an Orthanc 401/403 (its credentials refused) becomes a
  502, so staff are never prompted for the PACS password.
- **Desk routes.** The gateway also checks roles at the edge for the newer desks:
  `/api/v1/ot/**` doctors, nurses and administrators; `/api/v1/emergency/**` doctors,
  nurses, receptionists, administrators and the MRD; `/api/v1/mis/**` administrators and
  the MRD; `/api/v1/teleconsult/**` health workers, receptionists, nurses, doctors,
  administrators and the MRD. The Patient Service checks each action again.
- **Rate limiting.** Redis token bucket, 25 req/s with a burst of 50 per user. It
  fails open if Redis is down. The PACS route isn't rate-limited because viewers
  fetch frames in bursts.
- **ABDM callbacks.** `POST /api/v3/**` is the one route the gateway lets through
  without a Syncra JWT, because ABDM signs its calls with its own key. The ABDM
  Service verifies that token (signature against ABDM's published keys, expiry) on
  every call, and a Syncra staff token is refused there, just as ABDM's token is
  refused on the staff API.
- **Records pushed by other hospitals.** `POST /hiu/v3/data/push/*` is also let through
  without a Syncra JWT: ABDM's data push carries no credential. Each data request gets
  its own push URL with a 256-bit secret (only its SHA-256 is stored) and its own
  one-time Curve25519 key, so only the hospital ABDM sent the request to can deliver,
  and only data encrypted for that key is accepted. Pages are capped at 10 MB.
- **Correlation.** `X-Request-Id` is generated or validated at the edge, forwarded
  upstream, and echoed on every response, including 401 and 429.
- **Containers.** Gateway and AI service run as non-root on a read-only root
  filesystem, with all Linux capabilities dropped and `no-new-privileges` set.

## Patient Service (Step 3)

Spring Boot 3.2, Java 21 with virtual threads, and JPA. It connects to the database
as the limited `syncra_app` user, and Hibernate checks its mappings against the real
schema at startup. It re-checks every token the gateway forwards, enforces roles per
endpoint, and writes the audit trail.

| Endpoint | Who | Purpose |
|----------|-----|---------|
| `POST /api/v1/patients` | reception, nurse, doctor, MRD, admin | Register; the database issues the UHID. Returns 409 `POSSIBLE_DUPLICATE` with existing UHIDs unless `?confirmNotDuplicate=true` |
| `GET /api/v1/patients/{uhid}` | all staff | Full record, with an `ETag` (audited) |
| `PUT /api/v1/patients/{uhid}` | as for registration | Update demographics; needs `If-Match` (428 if missing, 412 if stale) |
| `GET /api/v1/patients?q=` | all staff | Search by UHID, mobile, ABHA number/address or fuzzy name; mobiles are masked |
| `GET /api/v1/opd/departments[/{code}/doctors]` | all staff | Pick-lists for the desk |
| `POST /api/v1/opd/visits` | OPD desk | Issue a token. Priority defaults by age (60+ senior citizen, under 5) |
| `GET /api/v1/opd/queue?department=` | OPD desk, billing | Queue board in priority-then-token order, with counts |
| `POST /api/v1/opd/queue/{dept}/call-next` | OPD desk | Next patient. `SKIP LOCKED` stops two doctors getting the same one |
| `POST /api/v1/opd/visits/{id}/call\|start\|complete\|hold\|requeue\|no-show\|cancel` | desk; start and complete are doctors only | Queue state machine; illegal moves return 409 |
| `GET /api/v1/ipd/wards`, `/beds`, `/beds/available?gender=&category=` | IPD view | Ward census, bed board, bed finder |
| `PUT /api/v1/ipd/beds/{code}/status` | nurse, admin | Housekeeping (CLEANING → AVAILABLE, maintenance, block, reserve) |
| `POST /api/v1/ipd/admissions` | admission desk | Admit, with an optional bed; issues `ADM/YY-YY/NNNNNN` |
| `POST /api/v1/ipd/admissions/{id}/bed` | nurse, doctor, desk | Allocate a bed or transfer |
| `POST /api/v1/ipd/admissions/{id}/discharge-initiation`, `/discharge` | nurse, doctor, admin | Discharge: releases the bed (to cleaning) and then closes the stay; the database refuses to close a stay that still holds a bed. `EXPIRED` (with the time of death) marks the patient deceased |
| `GET /api/v1/ipd/admissions/{id}/mar?date=` | doctor, nurse | Medication administration record for a day (IST): each issued inpatient prescription line with its charted doses (audited read) |
| `POST /api/v1/ipd/admissions/{id}/mar[?confirmRepeat=true]` | doctor, nurse | Chart a dose: given, held, refused, missed or not available (a reason unless given). Refused: a stay that has ended, a line that has stopped, a time in the future or before the order. A dose within an hour of the last one needs `confirmRepeat` (409 `REPEAT_DOSE`) |
| `POST …/mar/{administrationId}/entered-in-error` | doctor, nurse | Withdraw a wrong entry with the reason. Charted doses are never edited or deleted |
| `GET` / `PUT …/discharge-summary` (`If-Match`), `POST …/discharge-summary/sign` (`If-Match`) | read: doctor, nurse; write: doctor | Structured discharge summary: final diagnoses (ICD-10, one primary), hospital course, procedures, condition at discharge, discharge medicines, follow-up. Signed as a `DISCHARGE_SUMMARY` note that never changes; a correction is a signed amendment. Signing records the final diagnoses on the encounter |
| `GET /api/v1/emr/vaccines` | doctor, nurse | Vaccine catalogue (UIP schedule and others) for the pick-list |
| `POST /api/v1/emr/encounters/{id}/immunizations` | doctor, nurse | Record a vaccination, or an earlier dose transcribed from the patient's card (`primarySource: false`, `reportOrigin`), or a dose not given (`status: NOT_DONE`, with the reason). Refused: an expired vial or one without batch and expiry, a dose outside the visit or beyond the vaccine's series, or a dose already on record. Allowed up to 24 h after the visit ends |
| `POST …/immunizations/{immunizationId}/entered-in-error` | doctor, nurse | Withdraw a wrong entry. Vaccinations are never edited or deleted |
| `GET /api/v1/emr/patients/{uhid}/immunizations` | doctor, nurse | Vaccination history with next due dates (audited) |
| `POST /api/v1/emr/encounters/{id}/diagnoses` | doctor | Coded diagnosis (ICD-10, optional SNOMED CT), provisional / differential / final. One primary final diagnosis per encounter |
| `POST …/diagnoses/{id}/entered-in-error` | doctor | Withdraw a wrong diagnosis |
| `GET` / `POST /api/v1/emr/patients/{uhid}/allergies` | doctor, nurse | Allergies (drug, drug class, food, environment), recorded once while active |
| `PUT …/allergies/{id}/status` | doctor, nurse | Inactive, resolved or refuted: allergies are never deleted |
| `POST /api/v1/emr/encounters/{id}/notes` | doctor, nurse | Clinical notes. History, examination, procedure, advice and discharge-summary notes are doctors only. `sign: true` signs at once; `amendsNoteId` corrects a signed note |
| `PUT …/notes/{id}` (`If-Match`), `POST …/sign`, `…/entered-in-error` | the note's author | Edit a draft, sign it, withdraw it. A signed note can't be edited |
| `GET /api/v1/emr/orderables?q=&type=` | doctor, nurse | Search the orderable catalogue (laboratory, radiology and procedure services only) by name or code |
| `GET /api/v1/emr/me` | any staff | The caller's staff record (`linked: false` if the login has none): notes and orders are attributed to it |
| `POST /api/v1/emr/encounters/{id}/orders` | doctor | Order an investigation or procedure from the service catalogue. Radiology orders get a DICOM accession number (`RAD/26-27/000001`). Allowed up to 24 h after the visit ends |
| `POST /api/v1/emr/orders/{id}/sample` · `/result` · `/cancel` | nurse / lab technician · lab technician, doctor · doctor | Sample collected → result (summary plus structured values such as `CREAT`; final once reported) → cancel (not once billed or reported). The server sets each value's flag (L, H, C) from the test's parameters, as described below |
| `GET /api/v1/emr/orders/{id}/analytes` | worklist roles | The test's parameters with this patient's reference ranges (by sex; adults only), for the result form |
| `GET /api/v1/emr/worklist?type=LABORATORY\|RADIOLOGY\|PROCEDURE&status=&since=` | lab, radiography, radiology, nursing, doctors | Orders by status, STAT first. `since` limits closed lists (e.g. reported in the last 24 h) |
| `GET /api/v1/emr/imaging/studies?reportStatus=&matched=&reportedSince=` | as above | Radiology worklist from the PACS index, STAT first, with each study's clinical indication, current report and DICOMweb path |
| `POST /api/v1/emr/imaging/studies/{id}/match` · `/report` | radiographer, radiologist · radiologist | Match a study that arrived without an accession number. The report is a signed note; reporting again adds an addendum |

**PACS index.** Every 30 s the Patient Service reads Orthanc's change log from its last
position, and for each newly stable study records:

- the Study Instance UID, accession number, modality, description, and series and image counts;
- the patient (DICOM PatientID = UHID);
- the radiology order, matched by accession number. That order becomes `COMPLETED`, ready for reporting.

Images stay in Orthanc. Studies whose PatientID isn't a UHID here are counted and skipped.

Errors are RFC 7807 problem documents with a stable `code`. Database rule failures
(for example a bed of the wrong gender, or a bed that is taken) come back as 409/422
with a message staff can read. The Postgres driver runs with `logServerErrorDetail=false`
so patient values never reach exception messages or logs.

## Doctor Desk and Shrutlekhan dictation (Step 4)

**Doctor Desk** (`frontend/doctor-desk`): React 18, TypeScript and Tailwind, served by
unprivileged nginx on `:3000`. nginx also proxies `/api` and `/ws` to the gateway, so
the browser only ever talks to one origin. The layout follows the brief: dense tables
and few clicks.

- The left column is today's department queue: token, priority badge, patient, status
  and waiting time. **Call next** (`Alt+N`) serves emergencies first, then priority
  patients.
- The right column is the selected patient's workspace: a header with allergies, then
  six tabs (`Alt+1` to `Alt+6`):
  - **Consultation**: the dictation bar, vitals, complaints, diagnoses (ICD-10 search)
    and the prescription table, signed together.
  - **Orders & results**: order a test or scan from the catalogue (keyboard search;
    the primary diagnosis is offered as the clinical indication, which imaging
    requires). Follow each order through to its result. Values out of range are
    flagged, and critical ones are red and counted on the tab. An open order can be
    cancelled with a reason.
  - **Notes**: write a note and sign it, or keep it as a draft. Drafts are edited
    under a version check (`If-Match`). A signed note is corrected only by a signed
    amendment, and the original stays visible as *amended*. Authors can mark their
    own notes entered in error. Doctors get doctor note types and nurses get nursing,
    progress and other notes. Radiology reports appear here read-only.
  - **Allergies**: the patient's full list across visits. Record an allergy (a drug
    class needs the class named), or end it as inactive, resolved or refuted. Changes
    reach the header and the drug-safety check straight away. An empty list is shown
    as "not recorded", never as "no known allergies".
  - **Vaccinations**: the patient's doses across visits and the next ones due. A dose is
    recorded as given here (batch and expiry required), transcribed from the patient's
    card, or not given with a reason; a wrong entry is withdrawn with a reason, never
    deleted.
  - **Other hospitals**: the patient's records held elsewhere, through ABDM (see
    *Milestone 3*). Doctors only.
  - Unsaved note text counts as unsigned work when switching patients, and `Ctrl+Enter`
    signs only from the Consultation tab.
- **Drug safety (CDSS).** As the prescription is written, the AI service checks it
  against the patient's allergies, age, sex, weight and latest creatinine.
  - Red banners (contraindicated, major) need a reason before signing; amber is
    moderate; grey is minor.
  - Signing re-runs the same check on the server. A serious alert without a reason is
    refused (`422 CDSS_OVERRIDE_REQUIRED`). Every alert is stored with its resolution
    and the knowledge-base version.
  - If the server-side check cannot run, signing goes ahead unchecked and the audit
    entry records `cdssChecked: false`. A CDSS that rejects the request (HTTP 4xx) is
    logged as an error, because that is a defect, not an outage. Set
    `SYNCRA_CDSS_REQUIRED=true` to refuse signing instead (`503 CDSS_UNAVAILABLE`).
- Press the mic (`Alt+M`) and speak. The transcript appears after each pause, and the
  form fills in live. Every value that came from dictation has a violet outline and a
  mic marker.
- **Dictation never overwrites the doctor.** A value typed or edited by hand becomes
  the doctor's own, and later dictation leaves it alone.
- If the transcript is wrong, correct it and press **Re-extract**.
- **Sign & complete visit** (`Ctrl+Enter`) saves the vitals, complaints, issued
  prescription and dictation provenance in one transaction, then closes the OPD visit.
- Nurses see the consultation read-only, and can write nursing notes and record allergies. Dictation is limited to doctors and nurses at the gateway.

**Speech-to-text** runs Whisper (`faster-whisper`, CTranslate2 int8 on CPU) **inside the
hospital**, so audio never leaves the network.

- The default model is `small`, which handles Indian English and Hindi well. It
  downloads once (about 480 MB) into the `ai-models` volume on first start, and the AI
  service reports not-ready until it has loaded. For sites with no internet access,
  copy the model in ahead of time and set `SYNCRA_AI_WHISPER_MODEL` to its path.
- The stream is split into utterances at pauses, analysed in 20 ms frames, so how the
  browser chunks the audio doesn't matter. Pure silence is never sent to the model,
  which avoids invented text.
- Each utterance is primed with clinical vocabulary ("BP 130/80", "1-0-1", "Tab", "TDS"…).

**Clinical extraction** (`app/clinical/extraction.py`) is rule-based, so it's
deterministic and auditable. It turns Indian OPD phrasing into the database's own codes:

- vitals (BP "130 by 80", temperature in °F converted to °C, SpO₂, pulse, RR, weight,
  height, sugar);
- complaints with durations;
- diagnoses ("diagnosis …", "impression …", "final diagnosis …"), each with a suggested
  ICD-10 code from a table of common OPD diagnoses (`app/clinical/icd10.py`) for the
  doctor to confirm;
- prescription lines with form, strength, dose, `1-0-1`/OD/BD/TDS/QID/HS/SOS frequency,
  timing, route and days.

Values outside safe ranges are dropped with a warning rather than guessed. It's also
available as `POST /api/v1/ai/extract`.

**Saved record:** `POST /api/v1/emr/encounters/{id}/consultation` (doctors only).
Dictated rows are stored as `source = DICTATION` and linked to a `clinical.dictation_session`
row, which records the engine, language, audio length and doctor. Audio itself is never stored.

**WebSocket contract** (`services/ai-service/app/dictation/protocol.py`):
1. The client sends `start`.
2. The client streams PCM16 mono 16 kHz binary frames (at most 64 KiB each), then sends `stop`.
3. The server sends `ready`, then a `partial` after each utterance (the full transcript
   so far plus its extraction), then `final`. On failure it sends `error` and closes with
   1008, 1009, or 1013 if the model is still loading.

**CDSS** (`services/ai-service/app/cdss`, `POST /api/v1/ai/cdss/check`). It is
deterministic and stateless, and it checks:

- drug–drug interactions;
- duplicate therapy (the same drug twice, or two NSAIDs or SSRIs…);
- allergies, both direct and cross-reactive (penicillin → cephalosporins, NSAIDs);
- daily dose against adult, paediatric (mg/kg/day) and older-adult limits;
- older-adult cautions (Beers criteria);
- a renal guard: Cockcroft–Gault creatinine clearance from the latest structured lab
  result, checked against renal rules.

Drugs are recognised by generic name or by common Indian brand (Dolo, Combiflam,
Augmentin, Ecosprin…). When a check can't run, for example with no weight for a child
or an unclear frequency, it says so instead of guessing.

> **The knowledge base is a starter set** (`app/cdss/knowledge.json`, version
> `2026.11-starter`): about 30 well-established interactions plus the allergy, dose and
> renal rules, each citing its reference (BNF, Stockley's, NFI, Beers, EMA/FDA). It is
> marked `reviewed: false`, and the Doctor Desk shows "Rules pending pharmacist review"
> until the hospital's pharmacist and drug & therapeutics committee sign off a version.
> A reviewed file can be mounted with `SYNCRA_AI_CDSS_KNOWLEDGE_PATH`. Loading fails fast
> if a rule names an unknown drug or class.

> **HTTPS is required in production.** Browsers only allow microphone access on HTTPS
> or `localhost`. Terminate TLS in the `doctor-desk` nginx, or in front of it, before
> rolling out to OPD computers.

## Laboratory and imaging desks

The same web app (`:3000`) opens the right desk for each sign-in: doctors get the Doctor
Desk; lab technicians the **Laboratory**; radiographers and radiologists **Imaging**;
receptionists and billing clerks the **Front office** and the **Billing counter**;
pharmacists the **Pharmacy**; administrators the **Administration** desk (and the front
office and billing counter). Nurses, doctors and
administrators also get the **Nursing station**. Nurses get the Doctor Desk and the
Laboratory too, where they collect samples, and switch between desks in the header. Each list refreshes on its own every 20–30 s.

**Laboratory** (LIS worklist):

- **To collect**, **To report** and **Reported (24 h)**, STAT first, searchable by patient,
  UHID or test.
- **Enter result** builds the form from the test's parameters, with units and this
  patient's reference range. `Enter` moves down the column.
- The flag previews as you type. The server sets the stored flag itself, from the
  parameter ranges: L/H outside the range, C (critical) beyond a critical limit. A
  technician can raise a flag (for example to critical) but never lower the computed one.
- Values in another unit than the parameter's, and results for children, keep the flag
  entered by hand. Adult ranges don't apply to children, and the form says so.
- Reporting a critical value asks for confirmation, naming the value and the ordering
  doctor, and the confirmation reminds the technician to inform that doctor.
- Creatinine is reported as `CREAT` in mg/dL, so it feeds the drug-safety renal check
  (read from the stored observations; µmol/L is converted).
- Each value is stored as its own observation (`clinical.lab_observation`) with the
  interval applied, alongside the free-text summary. The ABDM record sends one coded
  FHIR Observation per value.
- Until the laboratory director signs off the reference ranges, the desk shows a
  reminder that the computed flags rest on starter ranges.

**Imaging** (RIS worklist):

- **Awaiting images** lists radiology orders with the accession number to key in at the modality.
- **Unmatched studies** lists studies that reached the PACS without a matching accession.
  Each can be matched to an open imaging order of the same patient only.
- **To report**, STAT first, opens the report panel. It shows the clinical question, who
  ordered the study, and the series and image counts. The radiologist signs findings plus
  a one-line impression, which the doctor sees on the order.
- **Reported (7 days)**: a signed report is corrected by an addendum that starts from the
  current text. The original stays in the record.
- Radiographers can match studies but not report them.
- **View images** (on the Imaging desk and on a doctor's imaging orders) opens the study in
  the OHIF viewer served by Orthanc's plugin at `/pacs/ohif/`. The browser first gets a
  viewer cookie (`POST /pacs/session`: HttpOnly, SameSite=Strict, `Path=/pacs`, at most
  12 h) that the gateway accepts only for reads under `/pacs/`; only doctors, nurses,
  radiographers and radiologists get one. OHIF is not a certified diagnostic viewer:
  primary reporting stays on the PACS workstation.

**Critical results.** A value reported as critical opens a call to make: the
laboratory's **Critical to call** list shows it until someone logs whom they told, how
(phone, in person, ward nurse) and that the value was read back (NABL / ISO 15189). The
treating doctor then sees a banner on the Doctor Desk and acknowledges it; the trail
shows on the order.

## Billing (Step 5)

`services/billing-service`: Spring Boot, JDBC only. Line totals and bill totals are
computed by the database, and issued bills and receipts can't be edited.

**OPD slip** (`POST /api/v1/billing/opd-slips` with the token's `visitId`, optionally
with payment). It is issued and numbered at the counter:

- The registration fee is charged only if the patient hasn't paid one within
  `SYNCRA_BILLING_REGISTRATION_VALIDITY_DAYS` (default 365).
- The consultation is priced by visit type: new or referral, follow-up, or emergency.
- Investigation orders already placed are added, plus any extras from the desk.
- A token can be billed only once, unless its slip is cancelled.

**IPD bill**, one per admission:

- **Interim:** `…/admissions/{id}/bill/refresh` recalculates the admission charge,
  bed-days and nursing. **Bed-days use the midnight census:** one day per midnight in
  a bed, at that bed's ward-class rate, so transfers split correctly; a same-day stay
  counts as one day. Services the desk adds (consultant visits, procedures) survive
  every refresh. Admission, bed and nursing lines can't be added or removed by hand.
- **Advances:** `…/admissions/{id}/advances` while the patient is admitted.
- **Final:** `…/bill/finalize`, only after discharge has been initiated. It recalculates
  up to the discharge time, sets the advances against the bill, rounds to the rupee,
  and the database issues the serial number.
- **Settle or refund:** `POST /bills/{id}/payments` with `SETTLEMENT` or `REFUND`.
  Overpaying, or refunding more than the credit on the bill, is refused.

**Numbers and documents:**

- Serials are gap-free per financial year and fit the 16-character GST limit:
  `OPB/26-27/000001` (OPD), `IPB/…` (IPD), `RCT/…` (receipts), `RFD/…` (refunds).
- A bill with no tax is a *Bill of Supply*, since clinical services are GST-exempt.
  One that also carries taxable lines is an *Invoice-cum-Bill of Supply*.
- `GET /bills/{id}/print` returns print-ready HTML with the hospital letterhead
  (`SYNCRA_HOSPITAL_NAME`, `_ADDRESS`, `_PHONE`, `_GSTIN` in `.env`), Indian digit
  grouping and the amount in words (lakh/crore). Draft and interim bills carry a watermark.

**Fixed-price packages** (e.g. normal delivery, laparoscopic cholecystectomy; seeded at
indicative prices). A package is a `PACKAGE` service priced in each tariff like any other.
`billing.package` holds how many days it covers and what it includes and excludes.
`billing.package_service` maps the services it covers, with an allowance where one applies
(e.g. 3 consultant visits). Applied to an IPD bill (`POST /bills/{id}/packages`), the package
is charged once. While it is valid, the services it covers are billed at nil
(`bill_item.covered_by`; the database refuses a covered line that costs anything). Bed and
nursing days are split at the edges of the package's window, the excess is charged as usual,
and removing the package charges everything again. `GET /packages?plan=&bedCategory=` lists
them priced under a tariff. Administrators create packages, edit what they cover and set new
prices from a date (`POST /packages/{code}/prices`), so bills already priced keep theirs.

**Schemes and insurance.**

- **Payers.** The CGHS and PM-JAY schemes are seeded, each with its own tariff (indicative
  rates: load the notified CGHS and PM-JAY HBP rates before go-live). Administrators add
  insurers, TPAs and corporates.
- **Cards and policies.** A patient's scheme cards and policies are captured at the counter.
  A bare 12-digit number is refused, so an Aadhaar number is never stored.
- **Claims** (`CLM/` numbers) follow the stay: DRAFT (pre-authorisation) → SUBMITTED (on the
  final bill, at most its amount) → APPROVED / PARTIAL / REJECTED (with the reason) → SETTLED.
  The payer's money is recorded as a receipt on the bill in mode `GOVT_SCHEME` or `INSURANCE`,
  so the bill's balance stays the one the database computes.
- **The patient's share.** While a claim is with the payer, the patient pays only their share
  (409/422 `PAYER_SHARE` otherwise). The bill view and the printed bill show the payer's
  share and the patient's.
- **Database rules.** Triggers enforce the lifecycle (no skipped steps, no edits after
  submission or decision, no deletes) and write every step to `audit.event_log`.

Endpoints: `GET/POST /payers`, `GET/POST /patients/{uhid}/policies`,
`GET /claims?status=&q=`, `POST /claims`, `PUT /claims/{id}` (If-Match),
`POST /claims/{id}/submit | /decision | /settlement`.

**Counter extras:** `GET /opd-visits?date=&q=` (the day's tokens, unbilled first);
`POST /opd-slips/preview` (what a slip will charge, with the registration fee's validity);
`POST /bills/{id}/lines/{lineId}/discount` (an administrator's discount, recorded with the
approver).

**Who can do what:**

- Reception: OPD slips, payments and patients' cards.
- Billing clerks: IPD bills, packages on bills, and claims.
- Administrators: discounts (recorded as the approver), cancellations (only when no
  money is held against the bill, and never once a claim was made on it), voiding
  receipts, and the package and payer masters.

Every action, including printing, is written to the audit trail.

**Billing counter desk** (receptionists, billing clerks, administrators; Alt+1..5):

- **OPD billing:** the day's tokens, with each slip previewed before it is issued and the
  money taken at once.
- **IPD billing:** the running bill, with system lines locked and package inclusions shown.
  Packages, desk services and advances are added here, and the claim is worked from the
  stay. Finalise is offered once discharge has started.
- **Bills & receipts:** settle, refund, void a receipt, cancel a bill, print preview and print.
- **Claims:** the worklist.
- **Packages & payers:** the two masters.

**Shared library** (`libs/hims-common`): JWT re-validation, RFC 7807 errors,
database-error translation that keeps patient data out of messages, request IDs,
audit and the hospital clock are shared by the Patient, Billing and ABDM services through
Spring Boot auto-configuration. Their Docker builds use the repository root as
context and install the library first.

## Sign-in and administration (IAM Service)

Staff sign in with a username and password on the web app; the IAM Service
(`services/iam-service`, port 8087, behind the gateway) issues the JWT every service checks.

- Passwords are bcrypt-hashed (cost 12) and need at least 10 characters, must not be a
  common password or contain the username. New and reset accounts get a 12-character
  temporary password that must be changed at first sign-in.
- Five wrong passwords lock the account for 15 minutes. Unknown usernames take as long
  to refuse as wrong passwords.
- Access tokens last 30 minutes and are renewed in the background. The refresh token is
  an HttpOnly, SameSite=Strict cookie limited to `/api/v1/auth`, replaced on every use; a
  reused (stolen) refresh token ends that whole sign-in. Sessions end after 12 hours.
- Every sign-in, failure, lockout, password change and sign-out goes to the append-only
  `iam.auth_event`.
- The **Administration** desk (`ADMINISTRATOR`) creates accounts for staff records,
  resets passwords, disables, enables and unlocks accounts, and sets roles. An
  administrator cannot disable their own account or remove their own administrator role.
- `SYNCRA_IAM_DEVELOPMENT_SIGN_IN=true` (set only in `docker-compose.override.yml`) adds a
  "development sign-in with a token" link to the sign-in page. In the `production` profile
  the IAM Service refuses to start with it on, or with a non-Secure refresh cookie, so
  production relies on IAM sign-in only (`scripts/dev-token.py` also refuses a production
  `.env`). `make check-prod` also looks for development (`dev.*`) accounts in the database.
- Roles: the eleven roles the database accepts for accounts and staff (`HEALTH_WORKER`
  for ASHAs, ANMs and CHOs at outreach centres included) are exactly those administrators
  can give, and each opens at least one desk; tests check both.

### Go-live readiness

The Administration desk's **Go-live readiness** tab (`GET /api/v1/emr/readiness`, also
readable by pharmacists, lab technicians and doctors) says whether the clinical knowledge
the system relies on has been signed off. Nothing is ever marked reviewed by the software.

1. **Drug-safety knowledge base** (CDSS): read from the AI service. It counts as reviewed
   only when the file in use says `"reviewed": true`. The pharmacist and the drug &
   therapeutics committee review `knowledge.json`, set the flag and version, and mount it
   with `SYNCRA_AI_CDSS_KNOWLEDGE_PATH`. If the AI service can't be reached, the item shows
   "cannot be checked" and go-live is not ready.
2. **Laboratory reference intervals and critical limits** (NABL / ISO 15189): an
   administrator records the laboratory director's sign-off (signatory, designation, the
   verification report or SOP it rests on, and an attestation that every interval was
   reviewed). It shows "changed since sign-off" as soon as any range or critical limit
   changes.

The Pharmacy desk shows a reminder while the knowledge base is not reviewed, and the
Laboratory while the ranges are not signed off.

## Front office

Receptionists, billing clerks and administrators get the **Front office** desk
(keyboard-first: Alt+1..3 switch tabs, ↑/↓ and Enter pick a search result, Alt+R registers,
Alt+E edits the open patient, Ctrl+Enter issues the token):

- **Patients & OPD**
  - Search by UHID (`SYNC-YYYYMMDD-XXXX`), mobile, ABHA number or address, or a fuzzy name;
    the desk shows which one it is matching.
  - Register with a duplicate check: possible matches are shown side by side with what is
    being entered (agreeing fields green, differing amber, full details on request). The
    receptionist uses the existing record or registers a different person
    (`?confirmNotDuplicate=true`).
  - Edit demographics with the record's ETag in `If-Match`. If someone else saved first, the
    desk says so and reloads their version. Fields the form doesn't show (blood group, email,
    emergency contact, the ABHA and its verification) are sent back unchanged, and an
    estimated date of birth stays an estimate (`dobEstimated`).
  - **ABHA (Milestone 1)**: verify an ABHA by OTP and attach it to the patient; create one
    with Aadhaar (patient consent read out and ticked; the number is typed into a masked
    field, cleared the moment it is sent, and only ever shown as `XXXX-XXXX-1234`); add an
    ABHA address; print the ABHA card. A verified ABHA can also start a registration.
  - **Scan & Share**: today's profiles shared from patients' ABHA apps. Register from the
    profile, or open the patient already on file; either way the ABHA is attached as verified.
  - Issue an OPD token: department, doctor, visit type (new, follow-up, emergency, referral)
    and priority (automatic from age, 60+ and under 5, and emergencies, shown before issuing);
    then the OPD slip and payment (cash, UPI, card, net banking, cheque).
- **OPD queue**: the day's tokens per department in calling order, refreshed every 15 s. Call
  next (Alt+N), call, hold, back to queue, no-show and cancel (the last two after
  confirming), by button or key (C, H, R, N, X). Billing clerks see it read-only.
- **Waiting-area display** (`/queue-display?department=GMED`, opened from the OPD queue): a
  full-screen, high-contrast board of the tokens being called and those waiting, refreshed
  every 10 s. It shows token numbers, the doctor and a star for priority, never names, UHIDs,
  ages or the reason for priority. Sign it in with a front-office or nursing account.
- **Admissions & beds**: the 50-bed board by ward (available, occupied, reserved,
  cleaning, maintenance); admit a patient to a free bed; move a patient between beds.
- **Bills** (on a patient) and **Open the bill** (on an admission) open the **Billing
  counter** desk on that patient's bills or that stay's bill. Bills print from
  `/print.html` (GST invoice or bill of supply).

## Nursing station

Nurses, doctors and administrators get the **Nursing station** desk (Alt+1 ward board,
Alt+2 ward indents). Administrators see the board, admissions, transfers, discharge and
housekeeping, but not the clinical record.

- **Ward board**: all 50 beds of the seven wards on one screen, with occupancy per ward
  and each bed's state (available, occupied, reserved, cleaning, maintenance, blocked).
  An occupied bed shows the patient's name, UHID, age and sex, admission number
  (`ADM/YY-YY/NNNNNN`), day of stay and admitting doctor. Filter by ward or search by
  bed, UHID, name or admission number (`/`).
- **Housekeeping**: a free bed offers only the moves the service allows (mark clean,
  maintenance, block, reserve, release). **Admit** into a free bed: find the patient,
  then department, doctor and type. The bed list holds the free beds suitable for the
  patient's sex in the chosen category, and the desk warns when the chosen bed isn't one.
- **Inpatient chart** (doctors and nurses): bedside vitals, nursing and progress notes,
  allergies; **transfer** to another bed, where a refusal (bed taken, ward gender rule)
  is shown with the server's reason; **discharge**, started and then completed with
  the outcome. `EXPIRED` needs the time of death and a confirmation.
- **MAR**: the day's inpatient medicines with every dose charted against them and how
  many of the day's doses are accounted for. Doctors order inpatient medicines here,
  through the same drug-safety (CDSS) check as the OPD.
- **Discharge summary** (doctors write, nurses read): starts from the stay's diagnoses
  and current medicines. Save as a draft (only its author edits it), sign, print, amend.
  Once discharged, the signed summary goes into the ABDM `DischargeSummary` bundle,
  with procedures, take-home medicines and the follow-up visit taken from the summary.
- **Ward indents**: a nurse raises a requisition of medicines (from the formulary, with
  the stock in the pharmacy and main store) and consumables for the ward or for a bed,
  routine, urgent or STAT, to the pharmacy or the main store. It is saved as a draft or
  sent, and its status followed: draft, sent, issued, cancelled.

In the database: `clinical.medication_administration` (append-only, entered-in-error
only), the `sections` of a `DISCHARGE_SUMMARY` note (immutable once signed), and
`pharmacy.ward_indent` / `ward_indent_line` (`IND/` numbers; the header and lines lock
once sent; issued and cancelled indents are final). Triggers enforce these rules and
write `audit.event_log` rows.

## Pharmacy

`services/pharmacy-service` (port 8084, behind the gateway) and the **Pharmacy** desk
for pharmacists (administrators see stock, indents and the H1 register, read-only).
Stock is kept by batch and expiry in two stores, the main store and the OPD pharmacy
counter; every movement is written to an append-only ledger. The database refuses to
dispense, issue, transfer or count in an expired batch (`SYN04`).

- **Receive goods**: a supplier invoice (supplier, number, date) with one line per batch:
  expiry month, quantity, free quantity, purchase rate and MRP per dispensing unit.
  Expired batches, a rate above MRP, a future invoice date and a repeated
  supplier invoice are refused. Goods go into the main store.
- **Requisitions**: the counter asks the main store; issuing takes batches earliest
  expiry first (FEFO) and issues part when stock is short.
- **Counter**: signed prescriptions waiting, with the formulary medicine and quantity
  suggested (dose × times a day × days for tablets and capsules). Dispensing takes the
  counter's batches earliest expiry first and never an expired one; Schedule X is
  refused (it needs the narcotics register). **Invoice and receive** issues a GST
  invoice at MRP through the Billing Service (`PHB/` numbers; taxable value = MRP ÷
  (1 + GST rate)), takes the payment and prints.
- **Inpatients**: a prescription for an admitted patient shows the admission and bed, and
  its medicines are charged to the IPD bill by default (`chargeToAdmission`): no counter
  invoice; the Billing Service adds them, at MRP with GST, when the IPD bill is refreshed.
- **Stock & alerts**: stock per medicine in each store, earliest expiry, and alerts for
  stock below the reorder level, batches expiring within 90 days and expired batches.
  Per batch: **write off** (all or part), **adjust** a physical count up or down
  (`POST /api/v1/pharmacy/adjustments`), **return to supplier** against the goods receipt it
  came on (`POST …/supplier-returns`, allowed for expired stock), and the **ledger**
  (`GET …/batches/{id}/ledger`): every movement with the GRN, requisition, dispense or
  indent it was against. Each needs a reason.
- **H1 register**: every Schedule H1 supply with prescriber, patient, drug, batch and
  quantity (Drugs and Cosmetics Rules 1945, rule 65(3)).
- **Ward indents**: indents sent by the wards, STAT and urgent first. Issue a quantity for
  each line, at most what was asked and 0 for an item that can't be supplied. Medicines
  leave the chosen store earliest expiry first as `WARD_ISSUE` movements against the
  indent. A shortage stops the issue and says how much is in date. An indent can also be
  declined with a reason. Unused medicines come back from the ward against the issued
  indent, batch by batch, at most what it issued, into the store that issued them
  (`RETURN` movements; expired ones are written off instead). Endpoints:
  `GET /api/v1/pharmacy/indents?ward=&status=`, `GET …/indents/items?q=`,
  `POST …/indents`, `PUT …/indents/{id}` (`If-Match`), `POST …/{id}/submit`,
  `…/{id}/cancel`, `…/{id}/issue`, `GET …/{id}/batches`, `POST …/{id}/returns`.

The formulary seeded in `init-schema.sql` (16 common OPD medicines with schedules, GST
rates and reorder levels) is a starter list for the hospital's pharmacist to review.

## Operation theatre

The **OT** desk (doctors, nurses, administrators; `/api/v1/ot/**` on the Patient Service)
runs the two theatre suites seeded in `ot.theatre` (`OT-1`, `OT-2`).

- **Day board**: every booking of the day by theatre, with patient, bed, procedure and
  side, surgeon and anaesthetist, PAC status and progress.
- **Book a slot** for an admitted patient (day care included): theatre, start and
  duration, procedure and side, priority, surgeon, assistant, anaesthetist, planned
  anaesthesia. The database refuses a slot that overlaps another in the same theatre,
  or the surgeon's or the patient's other surgery (`SYN03`, `409 SLOT_UNAVAILABLE`,
  naming the clash). A scheduled slot can be moved or cancelled with a reason.
- **Pre-anaesthesia check-up** (doctors): ASA class, Mallampati, comorbidities, the
  checklist (allergies, investigations, anaesthesia consent), planned anaesthesia,
  outcome (fit, fit with risk, unfit, deferred) and how long it stays valid (up to 30
  days). Append-only: the latest one decides. **Wheels in** is refused by the database
  without a valid clearance (`SYN04`).
- **During surgery** (OT floor): incision and closure times, consumables from the
  service master (logged or removed only while surgery is in progress), and **wheels
  out**, refused until the surgeon has signed the intra-operative record.
- **Anaesthesia record** (the anaesthetist) and **intra-operative record** (the surgeon,
  with the WHO Surgical Safety Checklist and the swab/needle/instrument count; a count
  discrepancy needs its explanation). Final once signed; corrections are amendments.
- **Charges**: once surgery is completed, the IPD bill picks up OT time (each started
  hour from wheels in to wheels out, `OT-HR`), the anaesthesia given (`ANS-GA`,
  `ANS-RA`, `ANS-LA`; local anaesthesia by the surgeon alone is not charged) and each
  consumable, once. A package that includes OT charges (laparoscopic cholecystectomy)
  covers them. Rates are **indicative** seed values.

## Emergency & casualty

The **Casualty** desk (doctors, nurses, receptionists, administrators;
`/api/v1/emergency/**`) works from one board, RED first, then YELLOW, untriaged and
GREEN, longest waiting first; it refreshes every 20 s.

- **Rapid registration**: an existing UHID, a new patient (name, gender, age), or an
  **unidentified** patient described for later identification ("male, about 35,
  tattoo on right forearm"). Each attendance is an EMERGENCY encounter with an `ERV/`
  number.
- **Triage** (doctors and nurses): RED, YELLOW or GREEN with the key findings, GCS (all
  three components or none) and the mechanism of injury; re-triage keeps the history.
  Vitals and signed **resuscitation notes** go on the casualty encounter like any
  other clinical record.
- **Medico-legal case register** (written and signed by the examining doctor): case
  type, incident time and place, who brought the patient, police station, when and to
  whom the police were informed, GD and FIR numbers, identification marks, history,
  injuries (type, site, size, weapon, nature), examination and opinion. Opening an MLC
  marks the encounter medico-legal. It is signed only once the police are informed and
  the examination and opinion are written; a signed MLC never changes (amendments
  only), is never deleted, and the database audits every step without copying its
  contents into the log. Reading one is audited too. The register is open to doctors,
  nurses, administrators and the MRD.
- **Identification**: an unidentified patient's real details are recorded on the same
  UHID; if they turn out to be registered already, the emergency record is merged
  into that UHID (the episode stays filed where it was written; care continues under
  the surviving record).
- **Disposition**, after triage: **admit to a bed** (one step: an EMERGENCY admission,
  medico-legal if an MLC is open), **to theatre** (admits, a bed optional, and books an
  emergency OT slot), or discharged, referred, LAMA, absconded or died (with a note).
  The visit and its encounter close; a closed visit never changes.

## MIS dashboards

The **MIS** desk (administrators and the MRD; `/api/v1/mis/**`) reads the `mis` views,
which carry dates, departments, wards, codes and amounts only. Each report is
audited with its name and period, never a patient.

- **OPD**: visits, new and follow-up, no-shows, median and 90th-percentile wait to
  consultation and average consultation time, by department and by day.
- **IPD & beds**: beds occupied now; occupancy over the period by ward (occupied
  bed-hours ÷ available bed-hours), bed-days, admissions, discharges, deaths, LAMA,
  average length of stay and bed turnover (discharges per bed).
- **Revenue**: collections and refunds by bill type (OPD, IPD, pharmacy) and payment
  mode, self-pay versus schemes and insurers, net collections by day, pending dues on
  final bills, and scheme/insurance claims by payer and status.
- **Surveillance**: coded diagnoses by ICD-10 category and chapter, a weekly trend of
  the commonest five, IDSP / IHIP **notifiable conditions** (dengue, malaria, typhoid,
  TB…; the list in `mis.notifiable_condition` is a starter to review with the district
  surveillance officer), critical lab values with the median time to the call, and
  casualty attendances by triage category with medico-legal cases.

## m-Consultation (teleconsultation)

The three e-Sushrut m-Consultation flows, inside the HIMS (`/api/v1/teleconsult/**`, Patient
Service; schema `teleconsult`).

1. **Intake** (**m-Consultation** desk; health workers (`HEALTH_WORKER`: ASHA, ANM or CHO at a
   health and wellness centre, PHC or sub-centre), and the hospital's tele-desk (receptionists,
   nurses) for patients who phone in):
   - The patient is found by mobile number or UHID, never by name, so intake staff cannot browse
     the patient index. A new patient is registered **provisionally** (name, gender, age, mobile,
     village); a likely duplicate (same mobile, first name and gender) is refused with its UHID. The
     front office sees "Provisional: complete the details", and saving the full record clears it.
   - Every pre-consultation screening question is answered (12 seeded; 7 are red flags such as
     breathlessness, chest pain, stroke signs or heavy bleeding). A red-flag "yes" makes ROUTINE
     impossible (`422 RED_FLAG_SEVERITY`, and `SYN04` in the database). While the complaint is typed,
     the AI service (`POST /api/v1/ai/triage/screen`) reads it in English, Hindi or Hinglish and points
     at red flags not yet ticked ("seene mein dard" → chest pain). It only advises; the answers decide.
   - Severity (routine, urgent, emergency), the health worker's centre (remembered on the computer),
     a call-back mobile and optional vitals (stored on the teleconsultation encounter) complete the
     request (`TCR/26-27/000001`). A patient has one open request at a time.
2. **The doctor** (Doctor Desk, **m-Consultation** queue beside the OPD queue): requests in order of
   severity, then waiting time, with red flags and the centre. Taking one opens the patient's
   workspace with the intake (complaint, screening, vitals) and the video. The consultation is written
   and signed as any other, with Shrutlekhan dictation and the drug-safety check. Schedule X drugs are
   refused for teleconsultations. The doctor can return the request to the queue (before anything is
   prescribed) or complete it as prescribed, advice only, visit the hospital or refer to emergency
   (the last two with a note).
3. **The prescription**: signing a teleconsultation files the signed prescription in the encounter
   as an A4 PDF (Apache PDFBox), in the same transaction. The PDF carries the doctor's name,
   qualification and council registration, the patient's name, UHID, age and gender, the complaints,
   diagnoses, medicines and advice, and the Telemedicine Practice Guidelines 2020 statement. The
   database keeps it write-once and checks its SHA-256 (`clinical.encounter_document`). The health
   worker downloads it for the patient (audited as an export).

**Video.** WebRTC between the doctor's desk and the computer with the patient, signalled through the
Patient Service. The offer, answer and network candidates are stored only while the call lasts. Audio and
video go directly between the two browsers, or through the hospital's TURN server
(`SYNCRA_TELECONSULT_ICE_SERVERS`), and nothing is recorded. With `SYNCRA_TELECONSULT_VIDEO_LINK_BASE` set
(a self-hosted Jitsi Meet, for example), each consultation also gets a room link for a patient joining
from their own phone. Browsers allow the camera only over HTTPS (the edge).

**Records and reports.** A teleconsultation is a `TELE` encounter: ABDM shares it as an OP
consultation (FHIR encounter class `VR`, virtual) with its prescription and vitals, and the MIS
reads `mis.v_teleconsult` (department, severity, outcome, waiting time; no identifiers). Every
request, start, release, completion, cancellation, read and download is audited without the
complaint or the screening answers.

**Not built:** billing for teleconsultations (they are not charged), and patients raising requests
from their own phone (a patient portal would need its own sign-in by mobile OTP).


## ABDM (Step 6)

`services/abdm-service`: the hospital's ABDM bridge, as a Health Information Provider
(HIP). Spring Boot, JDBC, HAPI FHIR 8 (R4 model) and BouncyCastle.

**Switching it on.** It is off by default (`SYNCRA_ABDM_ENABLED=false`): records can be
previewed, but every call to ABDM answers 503 `ABDM_DISABLED` and ABDM's callbacks are
refused. To connect to the sandbox:

1. Register at the ABDM sandbox and get a client id and secret.
2. Register the hospital in the Health Facility Registry; its HFR id is the HIP id.
3. Register this bridge's public HTTPS URL with ABDM. ABDM calls `<url>/api/v3/...`.
4. In `.env`: `SYNCRA_ABDM_ENABLED=true`, `SYNCRA_ABDM_HIP_ID`, `SYNCRA_ABDM_CLIENT_ID`,
   `SYNCRA_ABDM_CLIENT_SECRET`. The sandbox URLs are the defaults; production URLs are
   noted in `.env.example`.

**Milestone 1, at the registration desk:**

| Endpoint | Who | Purpose |
|---|---|---|
| `POST /api/v1/abdm/abha/otp` | reception, nurse, doctor, MRD, admin | Send an OTP for an ABHA number (Aadhaar-linked or ABHA mobile) |
| `POST /api/v1/abdm/abha/verify` | as above | Verify it. Returns the ABDM profile to register from, and any patient already holding that ABHA. With `patientId`, attaches it straight away |
| `POST /api/v1/abdm/patients/{id}/abha` | as above | Attach a verification to a newly registered patient |
| `GET /api/v1/abdm/scan-share?context=` | as above | Today's Scan & Share queue for a counter |
| `POST /api/v1/abdm/scan-share/{id}/register` | as above | Patient registered or found: attach the shared ABHA |

- The ABHA number and OTP are sent RSA-OAEP encrypted with ABHA's published key.
  Every attempt, failed or not, is recorded in `abdm.abha_verification`.
- An ABHA is attached only from a successful verification made in the last 30 minutes,
  by the same member of staff, and only if gender and year of birth match the patient.
  Names are not compared. The Patient Service clears the verified stamp if staff edit
  the ABHA by hand.
- **ABHA creation with Aadhaar**, for patients who have no ABHA (`/api/v1/abdm/abha/enrolments`):
  1. Read ABDM's consent text to the patient; with `patientConsent: true` and the Aadhaar
     number, an OTP goes to their Aadhaar-linked mobile.
  2. `…/{id}/verify` with the OTP and a mobile number creates the ABHA. If the Aadhaar
     already has one, ABHA returns it instead (`isNew: false`). With `patientId`, it is
     attached to the patient straight away, with the same demographic checks as above.
  3. Optional: `…/{id}/mobile/otp` and `/mobile/verify` make a mobile that isn't
     Aadhaar-linked the ABHA contact. `…/{id}/address-suggestions` and `/address` choose
     the ABHA address (8–18 letters or digits). `…/{id}/card` returns the ABHA card to print.

  **Aadhaar handling** (Aadhaar Act 2016 s.29):
  - The number is checked (12 digits, Verhoeff check digit) before anything is sent, then
    encrypted for ABHA and dropped. It is never stored, never logged and shown only as
    `XXXX-XXXX-1234`; the tests check every table and the log output for it.
  - An enrolment in progress lives 30 minutes in Redis, belongs to the member of staff who
    started it, and holds ABHA's short-lived token only for the card.
  - `abdm.abha_enrolment` records the outcome and the ABDM consent version (no Aadhaar).
- **Scan & Share:** the patient scans the counter's QR code in their ABHA app. ABDM
  delivers the verified profile, and the patient gets a queue number back in the app.
  Sharing again keeps the same number. Profiles are deleted after 24 hours.

**Milestone 2, sharing records (HIP):**

| Endpoint | Who | Purpose |
|---|---|---|
| `GET /api/v1/abdm/encounters/{id}/records` | reception, nurse, doctor, MRD, admin | Record types this encounter can share, and its care context |
| `GET /api/v1/abdm/encounters/{id}/records/{hiType}` | doctor, MRD, admin | The FHIR R4 document (`application/fhir+json`, audited as an export) |
| `POST /api/v1/abdm/encounters/{id}/care-context` | reception, nurse, doctor, MRD, admin | Create the care context and link it to the patient's verified ABHA |
| `GET /api/v1/abdm/patients/{id}/care-contexts` | as above | Link status per encounter |
| `GET /api/v1/abdm/patients/{id}/consents` | doctor, MRD, admin | Consents received and what was sent under each |

ABDM calls these on the bridge. Each one answers 202 straight away, and the real reply
(`on-*`) follows once the data is committed:

| Callback | What happens |
|---|---|
| `/api/v3/hip/token/on-generate-token` | Link token for a patient. It is cached in Redis (25 min) and the waiting care contexts are linked with it |
| `/api/v3/link/on_carecontext` | Result of a link call. The care contexts become `LINKED` or `FAILED` |
| `/api/v3/consent/request/hip/notify` | Consent `GRANTED` (stored verbatim with the care contexts it covers), or `REVOKED`/`EXPIRED`/`DENIED`. Acknowledged with `on-notify` |
| `/api/v3/hip/health-information/request` | An HIU's request. It is checked against its consent (status, expiry, date range, key material, push URL), acknowledged with `on-request`, then the records are encrypted, pushed to the HIU in pages, and reported with `health-information/notify` |
| `/api/v3/hip/patient/share` | Scan & Share profile; answered with `on-share` and a queue number |
| `/api/v3/hip/patient/care-context/discover` | Patient-initiated linking: the patient searched this hospital in their PHR app. `on-discover` lists their unlinked records, or says why not |
| `/api/v3/hip/link/care-context/init` | The patient picked records to link: an OTP goes by SMS to the mobile registered with the hospital. Answered with `on-init` |
| `/api/v3/hip/link/care-context/confirm` | The patient entered the OTP: the records are linked to their ABHA. Answered with `on-confirm` |

- **Matching.** Callbacks are matched to the call they answer by `REQUEST-ID`. A link
  token is accepted only for a token request this service made, never because of who
  the body names. A callback ABDM sends again is not processed twice.
- **Patient-initiated linking.**
  - **Matching.** A search is answered only when exactly one patient matches:
    - either a patient whose verified ABHA is the searcher's;
    - or, all at once: ABDM's verified mobile equals the registered mobile, and gender,
      year of birth (±2 years if the date of birth was estimated) and name (similarity ≥ 0.4) agree.
  - **Excluded:** patients holding a different verified ABHA. A UHID the patient typed in
    can narrow a family sharing one phone, but is never enough on its own. Ambiguous
    searches are refused rather than guessed.
  - **Linking:** only records offered in that search can be linked, after an OTP sent to the
    registered mobile. The OTP is valid 10 minutes, with 3 attempts, at most 5 per patient
    per hour. Only a salted hash of it is stored.
  - **SMS:** sent through the hospital's provider (`SYNCRA_SMS_*` in `.env`; DLT-registered
    sender and template). Without one, ABDM is told the hospital can't send OTPs yet.
- **Care contexts.** One per encounter; its reference is the encounter id. OPD and
  emergency encounters share `OPConsultation` and `Prescription`. Inpatient stays share
  `DischargeSummary` and `Prescription`, and only after discharge. Any encounter shares
  `DiagnosticReport` once one of its investigations has a result, and `ImmunizationRecord`
  once a vaccination is recorded in it.
  - Results often arrive after the visit was linked. Linking the encounter again
    (`POST …/care-context`) adds the new record type.

**FHIR R4 records.** Each record is a FHIR R4 document bundle, laid out as in the NRCES
implementation guide that ABDM uses (`https://nrces.in/ndhm/fhir/r4`).

- **Contents:**
  - The Composition (SNOMED type and section codes).
  - Patient (UHID, plus the ABHA number once verified), Practitioner (HPR id, council
    registration) and Organization (HFR id), and the Encounter with its diagnoses.
  - Clinical resources: complaints as Conditions, vitals as LOINC/UCUM Observations,
    AllergyIntolerance, investigation orders (ServiceRequest) and results (DiagnosticReport).
  - **Diagnostic Report record** (`DiagnosticReport`): one DiagnosticReport per finished
    investigation, grouped into lab and imaging sections.
    - Lab results carry the result summary and one Observation per reported value (LOINC,
      UCUM, the reference interval applied to the patient, the interpretation flag).
    - Radiology results carry the ImagingStudy (DICOM Study Instance UID, accession number,
      modality, series and image counts), the reporting radiologist and the signed report
      text. Images stay in the PACS.
    - Only final reports (or addenda, shared as "amended") with a signed report are shared;
      drafts and pending orders are left out.
  - **Immunization record** (`ImmunizationRecord`): an Immunization per vaccination recorded
    in the encounter, and an ImmunizationRecommendation with the next due doses.
    - **Doses given:** vaccine, dose in series, batch, expiry, manufacturer, site, route,
      volume and vaccinator.
    - **Doses transcribed from a card** (`primarySource: false` with its origin).
    - **Doses not given**, with the reason.
    - Entries marked in error are left out.
  - Medications as MedicationRequests, with structured timing (OD/BD/TDS…), route
    (SNOMED) and duration.
  - Advice (CarePlan), follow-up (Appointment), and signed notes (DocumentReference).
- **Properties:**
  - Records are generated from the EMR when needed, and never stored.
  - The same record always produces the same resource ids.
  - Each record passes HAPI's R4 validator with no errors.

**Encryption.** Uses Fidelius, ABDM's scheme: ECDH on Curve25519, then HKDF-SHA256 and
AES-GCM. The output is bit-for-bit what ABDM's reference tool (`fidelius-cli`) produces
for its published example. Each transfer uses a fresh key pair; the private key exists
only in memory.

**What is kept:**

- Only the SHA-256 and size of each record sent. The traffic log keeps paths and
  status codes, not message bodies.
- Every share and export is recorded in `audit.event_log`.
- Push URLs must be HTTPS and must not point at internal addresses.
- This HIP's gateway token is not sent to HIUs. Set
  `SYNCRA_ABDM_PUSH_SEND_SESSION_TOKEN=true` only if ABDM requires it.

**To confirm in the ABDM sandbox.** The simulated gateway follows the V3 documentation
available at the time. Some message details came from community guides because the
official pages couldn't be read. Each is a setting, so what the first sandbox run shows is
applied in `.env` without a code change. The Administration desk's **Go-live readiness** tab
lists them (`GET /api/v1/abdm/sandbox-checklist`) with their current values and whether each
was confirmed (`SYNCRA_ABDM_SANDBOX_CONFIRMED`):

| Detail | Setting (default) |
|---|---|
| Outbound paths (`AbdmPaths`, e.g. `consent/v3/fetch`, the ABHA enrolment paths) | `SYNCRA_ABDM_SANDBOX_PATH_OVERRIDES=HIU_CONSENT_FETCH=/…` (none); refused at startup for unknown names or inbound paths, which ABDM calls and stay in `AbdmPaths` |
| ABHA numbers in `generate-token` and link requests | `SYNCRA_ABDM_SANDBOX_ABHA_NUMBER_FORMAT` (`HYPHENATED`, or `DIGITS`) |
| The `checksum` of pushed records | `SYNCRA_ABDM_SANDBOX_CHECKSUM_ENCODING` (`MD5_HEX`, `MD5_BASE64`, `SHA256_HEX`); records received are accepted in any of these |
| HIP error codes in `on-*` replies | `SYNCRA_ABDM_SANDBOX_ERROR_FORMAT` (`NUMERIC` 1400, or `ABDM_STRING` "ABDM-1400") |
| The issuer of ABDM's callback tokens | `SYNCRA_ABDM_TOKEN_ISSUER` (not pinned; "action needed" with the production consent manager) |

Validation against the NRCES profiles themselves also happens there.

**Record types.** All eight ABDM health-information types are produced, each as an NRCES
document from the encounter's record:

| Type | Content |
|------|---------|
| `OPConsultation`, `Prescription`, `DischargeSummary`, `ImmunizationRecord` | as described above |
| `DiagnosticReport` | lab reports with one Observation per reported value: LOINC code (seeded for every lab test and parameter), UCUM unit, reference range, interpretation (N, L, H, A; critical as LL or HH), effective at sample collection; imaging reports with their ImagingStudy |
| `WellnessRecord` | every vitals reading of the encounter, in Vital Signs, Body Measurement and General Assessment sections (NRCES `ObservationVitalSigns`, `ObservationBodyMeasurement`, `ObservationGeneralAssessment`) |
| `HealthDocumentRecord` | an inpatient stay's signed case notes (progress, procedure, nursing…) that no other record carries |
| `Invoice` | the encounter's final bills: one Invoice each (`balanced` once paid in full), a ChargeItem per line (NRCES billing codes; lines included in a package say so), price components rate, MRP, discount, CGST and SGST, and for medicines the batch and expiry sold. A claimed bill names the payer (an Organization participant) and gives the payer's and the patient's share as its payment terms |

### Milestone 3: records from other hospitals (HIU)

From the Doctor Desk's **External Records** drawer (**Other hospitals (ABDM)**, or Alt+6, over the
consultation) a doctor asks for the patient's consent (`POST /api/v1/abdm/hiu/consents`, also
`/consent-requests`):
which kinds of record, from when to when, and until when they may be kept here (at most
30 days, `SYNCRA_ABDM_HIU_MAX_RETENTION_DAYS`). The patient must have a verified ABHA
address. Then:

1. The request goes to ABDM (`consent/v3/request/init`) with the doctor's name and
   council registration; the patient approves or declines in their ABHA app.
2. For each hospital that holds records, ABDM sends a consent artefact; it is
   acknowledged and its details fetched (which hospital, record types, dates). The
   patient can shorten the keep-until date, never lengthen it.
3. Records are requested from that hospital with a one-time Curve25519 key (kept in
   memory only, never in the database or Redis, which persists to disk) and a one-time
   push URL under `SYNCRA_ABDM_PUBLIC_URL` (no URL configured: nothing is requested).
4. The hospital pushes the encrypted documents. Each is decrypted (Fidelius, with the
   one-time key), its checksum verified, parsed as FHIR R4 and **validated with HAPI's R4
   validator**, then stored until the keep-until date with the validation result. A readable
   record that does not fully conform is accepted and flagged for the doctor ("2 FHIR issues",
   with the issues listed); one that cannot be decrypted, matched to its checksum or parsed is
   not. What could not be accepted is reported back to ABDM per care context
   (`health-information/notify`). The sending hospital's key material is used for the
   decryption only and never stored.
5. The doctor sees each request, the hospitals that answered, the transfer status, and
   the records (consultations, prescriptions, discharge summaries, lab reports and the
   rest), summarised for reading (a value with its unit and flag, a medicine with its
   dosage…) or downloaded as FHIR. The list, every read and every download are audited.
6. If the patient withdraws consent, or the keep-until date passes, the records are
   deleted. A failed transfer can be asked for again.

**Also to confirm in the sandbox:** the HIU paths (`/api/v3/hiu/...` callbacks,
`consent/v3/fetch`), the `requester.identifier` system for the council registration, and
the `hiStatus` values an HIU reports (`OK` / `ERRORED` here).

**Not built yet:** ABHA creation by Aadhaar biometrics or demographic authentication
(OTP only for now).

## Tests

```bash
make test           # all of the below except test-db (about 15 minutes)
make test-gateway   # 20 tests: auth, audience/expiry/signature, CB fallback, CORS, request id, dictation roles, routes (OT, casualty, MLC, MIS and m-Consultation by role), sign-in, PACS viewer cookie, PACS proxy against a stand-in Orthanc (service credentials only, no cookie forwarded, no credential prompt), ABDM callbacks and data push
make test-patient   # 71 tests: m-Consultation (provisional registration and duplicates, screening and red-flag severity, health workers see their own, queue and taking, video signalling by side, no Schedule X, prescription PDF archived and its checksum, release, outcomes, cancellation, audit without the complaint), domain rules, lab range flagging + API/EMR tests (registration and ETag edits, diagnoses, notes, orders, server-side result flags stored per value and final, critical-result call log, vaccinations, PACS index, CDSS at signing, MAR, structured discharge summary, bed released before discharge, go-live readiness and range sign-off, OT slots/PAC gate/theatre records/consumables, casualty registration/triage/MLC/identify and merge/admit and theatre transfer, MIS aggregates without identifiers) against a real Postgres 16
make test-iam       # 9 tests: password rules, sign-in, lockout, refresh rotation and reuse, administration, the role catalogue matches the database (health worker included), production refuses development sign-in and insecure cookies
make test-pharmacy  # 9 tests: goods receipt rules, FEFO requisition and dispensing, never expired stock, Schedule X, write-off, count adjustments, supplier returns, batch ledger, inpatient medicines on the IPD bill, H1 register, ward indents (FEFO issue, shortage, decline, audit, returns)
make test-billing   # 22 tests: bed-day census, package coverage, rounding, amount in words; OPD/IPD/payment/print API tests; OPD slip preview; packages (inclusions, allowances, split bed-days, discounts); PM-JAY claim lifecycle and payer/patient split; package and payer masters; pharmacy GST invoice at MRP; OT time, anaesthesia, consumables and ward medicines on the IPD bill once, covered by a package
make test-abdm      # 71 tests: Fidelius vs reference vectors, FHIR validation of all eight record types and their stable resource ids, teleconsultations as virtual encounters, sandbox settings (path overrides, ABHA number format, checksum encodings, error format, issuer pinning), coded lab values (one Observation per stored value, its interval), structured discharge summary, insured IPD invoice (payer, split, package inclusions; audited export), ABHA OTP and Aadhaar enrolment, Scan & Share, HIP- and patient-initiated linking, consent, encrypted transfer, HIU consent (also at /consents) and data push with HAPI validation of what is received (a non-conforming record flagged, Base64 checksums), audited record list, callback auth
make test-ai        # 91 tests: extraction (incl. diagnoses, ICD-10), CDSS rules, m-Consultation red flags in English, Hindi and Hinglish (negations ignored), pause segmentation, dictation protocol, health
make test-web       # 170 tests: m-Consultation (intake with provisional registration, AI red-flag hint, ROUTINE refused on red flags; the patient side joining the call, prescription PDF download, cancellation; the doctor's queue, intake header, External Records drawer, outcomes; WebRTC offer/answer/candidates, a late join ignoring an ended call), every role has a desk, ABDM sandbox checklist, FHIR validation badges, Doctor Desk flows, billing counter (OPD preview and slip, packages, advances, payer share, claim settlement, discounts, voids, cancellation refused, cards never Aadhaar, package master), nursing station (ward board, housekeeping, admit, transfer errors, vitals, MAR, discharge summary, death, indents), orders/notes/allergies/vaccinations (given here, from the card, not given, expired vial, entered in error), go-live readiness and sign-off, records from other hospitals, lab and imaging desks, critical calls, front office (search, duplicates side by side, ETag edits, ABHA OTP and Aadhaar enrolment, Scan & Share, OPD queue), waiting-area display, administration, pharmacy (incl. issuing ward indents, inpatient charging, count adjustment, supplier return, ledger, read-only for administrators), OT desk (board, PAC gate, roles, booking clash), casualty desk (unidentified registration, triage with GCS, MLC), MIS (OPD, IPD, surveillance), sign-in; + production build
make test-db        # 96 schema checks as the app role (postgres must be running; rolled back)
```

## Notes

- **No schema migrations yet.** `database/init-schema.sql` runs only when the database
  volume is first created. After a schema change, a development database is either reset
  (`make down`, `docker volume rm syncra-hims_pgdata`, `make up`, `make seed-dev`,
  `make seed-demo`) or upgraded by hand with the equivalent `ALTER`s. The nursing
  station's changes are in `database/upgrades/2026-12-ipd-nursing-station.sql` and the
  packages, payers and claims in `database/upgrades/2026-12-billing-packages-claims.sql`,
  and the per-value lab observations and range sign-off in
  `database/upgrades/2026-12-lab-observations-signoff.sql` (it moves stored values out of
  the old `result_values` column, then drops it), and the operation theatre, casualty,
  MIS and pharmacy ledger changes in `database/upgrades/2026-12-ot-emergency-mis.sql`, and
  m-Consultation, the health-worker role and HIU record validation in
  `database/upgrades/2026-12-teleconsult-hiu-validation.sql`;
  run each once, in that order, as the schema owner (instructions in the files). Adopt Flyway (or
  similar) before go-live so a hospital's data is upgraded in place.
- **Spring Boot 3.5.16** (Spring Cloud 2025.0.3 for the gateway, whose properties now live
  under `spring.cloud.gateway.server.webflux`). 3.5 is the last 3.x line and the only one
  still maintained: its open-source support ended on 30 June 2026 and commercial support
  runs to 2032, while 3.3 is out of all support and 3.4's commercial support ends on
  31 December 2026. Plan the move to Spring Boot 4 (Jakarta EE 11, Spring Framework 7)
  for continued open-source fixes.
- Redis 8 is licensed AGPLv3/RSALv2/SSPLv1. Running it unmodified as a separate
  server places no obligations on Syncra code. Valkey is a drop-in BSD alternative.
- `ORTHANC_STORAGE` can point to the imaging RAID (for example `/srv/syncra/dicom`)
  instead of a Docker volume. Restrict `ORTHANC_DICOM_BIND` to the imaging VLAN.
