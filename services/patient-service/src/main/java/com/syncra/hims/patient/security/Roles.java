package com.syncra.hims.patient.security;

/**
 * Role-based access matrix, as {@code @PreAuthorize} expressions. Role names
 * match {@code core.staff.staff_role} and the JWT {@code roles} claim.
 */
public final class Roles {

    /** Any member of hospital staff. */
    public static final String ANY_STAFF = "hasAnyRole('DOCTOR','NURSE','RECEPTIONIST','BILLING_CLERK',"
            + "'PHARMACIST','LAB_TECHNICIAN','RADIOGRAPHER','RADIOLOGIST','MRD_OFFICER','ADMINISTRATOR')";

    /** Register patients and edit demographics. */
    public static final String REGISTRATION =
            "hasAnyRole('RECEPTIONIST','NURSE','DOCTOR','MRD_OFFICER','ADMINISTRATOR')";

    /** Issue OPD tokens and manage the waiting queue. */
    public static final String OPD_DESK = "hasAnyRole('RECEPTIONIST','NURSE','DOCTOR','ADMINISTRATOR')";

    /** Start and complete consultations; sign complaints and prescriptions. */
    public static final String CONSULTATION = "hasRole('DOCTOR')";

    /** Read the clinical record and record vital signs. */
    public static final String CLINICAL = "hasAnyRole('DOCTOR','NURSE')";

    /** View the OPD queue. */
    public static final String OPD_VIEW =
            "hasAnyRole('RECEPTIONIST','NURSE','DOCTOR','BILLING_CLERK','ADMINISTRATOR')";

    /** Admit patients. */
    public static final String ADMISSION = "hasAnyRole('RECEPTIONIST','NURSE','DOCTOR','ADMINISTRATOR')";

    /** Transfer and discharge inpatients. */
    public static final String INPATIENT_CARE = "hasAnyRole('NURSE','DOCTOR','ADMINISTRATOR')";

    /** Change bed housekeeping state. */
    public static final String HOUSEKEEPING = "hasAnyRole('NURSE','ADMINISTRATOR')";

    /** View wards, beds and admissions. */
    public static final String IPD_VIEW =
            "hasAnyRole('RECEPTIONIST','NURSE','DOCTOR','BILLING_CLERK','MRD_OFFICER','ADMINISTRATOR')";

    /** Collect samples for laboratory orders. */
    public static final String SAMPLE_COLLECTION = "hasAnyRole('NURSE','LAB_TECHNICIAN')";

    /** Log that a critical result reached the treating team (who, how, read back). */
    public static final String CRITICAL_COMMUNICATION = "hasAnyRole('LAB_TECHNICIAN','NURSE')";

    /** Enter laboratory (and procedure) results. */
    public static final String RESULT_ENTRY = "hasAnyRole('LAB_TECHNICIAN','DOCTOR')";

    /** LIS / RIS worklists. */
    public static final String WORKLIST =
            "hasAnyRole('LAB_TECHNICIAN','RADIOGRAPHER','RADIOLOGIST','NURSE','DOCTOR')";

    /** Report imaging studies. */
    public static final String RADIOLOGY_REPORTING = "hasRole('RADIOLOGIST')";

    /** Match a PACS study to its order. */
    public static final String IMAGING_DESK = "hasAnyRole('RADIOGRAPHER','RADIOLOGIST')";

    /** See whether the clinical knowledge the system relies on has been signed off for go-live. */
    public static final String READINESS_VIEW = "hasAnyRole('ADMINISTRATOR','PHARMACIST','LAB_TECHNICIAN','DOCTOR')";

    /** Record the laboratory director's sign-off of the reference intervals. */
    public static final String READINESS_SIGN_OFF = "hasRole('ADMINISTRATOR')";

    /** Operation theatre: the board and bookings (doctors, OT nurses, administrators). */
    public static final String OT_DESK = "hasAnyRole('DOCTOR','NURSE','ADMINISTRATOR')";
    /** Surgery itself: wheels in/out, times, consumables (doctors and OT nurses). */
    public static final String OT_FLOOR = "hasAnyRole('DOCTOR','NURSE')";
    /** PAC, anaesthesia and intra-operative records, amendments: doctors only. */
    public static final String OT_CLINICAL = "hasRole('DOCTOR')";

    /** Emergency department: registration and the board (front desk included). */
    public static final String EMERGENCY_DESK = "hasAnyRole('DOCTOR','NURSE','RECEPTIONIST','ADMINISTRATOR')";
    /** Triage, transfers and disposition: clinical staff. */
    public static final String EMERGENCY_CLINICAL = "hasAnyRole('DOCTOR','NURSE')";
    /** The medico-legal case register: written and signed by the examining doctor. */
    public static final String MLC_WRITE = "hasRole('DOCTOR')";
    /** Reading the MLC register (police requests go through the hospital administration). */
    public static final String MLC_VIEW = "hasAnyRole('DOCTOR','NURSE','ADMINISTRATOR','MRD_OFFICER')";

    /** m-Consultation intake: health workers at outreach centres and the hospital's tele-desk. */
    public static final String TELE_INTAKE = "hasAnyRole('HEALTH_WORKER','RECEPTIONIST','NURSE')";
    /** m-Consultation requests and their archived prescriptions (a health worker sees their own). */
    public static final String TELE_VIEW =
            "hasAnyRole('HEALTH_WORKER','RECEPTIONIST','NURSE','DOCTOR','ADMINISTRATOR','MRD_OFFICER')";
    /** Withdrawing a request: its side, the tele-desk, the doctor in the call, administrators. */
    public static final String TELE_CANCEL = "hasAnyRole('HEALTH_WORKER','RECEPTIONIST','NURSE','DOCTOR','ADMINISTRATOR')";
    /** Taking, releasing and completing teleconsultations: doctors. */
    public static final String TELE_DOCTOR = "hasRole('DOCTOR')";
    /** The video call: the doctor and whoever is with the patient. */
    public static final String TELE_VIDEO = "hasAnyRole('DOCTOR','HEALTH_WORKER','RECEPTIONIST','NURSE')";

    /** MIS dashboards: aggregates only. */
    public static final String MIS = "hasAnyRole('ADMINISTRATOR','MRD_OFFICER')";

    private Roles() {
    }
}
