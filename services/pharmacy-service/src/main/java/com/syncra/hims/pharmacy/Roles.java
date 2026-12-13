package com.syncra.hims.pharmacy;

/** Who may do what in the pharmacy ({@code @PreAuthorize} expressions). */
public final class Roles {

    private Roles() {
    }

    /** Receive, transfer, dispense and write off stock. */
    public static final String PHARMACIST = "hasRole('PHARMACIST')";

    /** See stock, alerts and the registers. */
    public static final String VIEW = "hasAnyRole('PHARMACIST','ADMINISTRATOR')";

    /** See ward indents and the medicines that can be indented. */
    public static final String INDENT_VIEW = "hasAnyRole('NURSE','DOCTOR','PHARMACIST','ADMINISTRATOR')";

    /** Raise, edit and send ward indents. */
    public static final String INDENT_RAISE = "hasAnyRole('NURSE','ADMINISTRATOR')";

    /** Cancel an indent: the ward (draft or sent) or the pharmacy (sent, declining it). */
    public static final String INDENT_CANCEL = "hasAnyRole('NURSE','PHARMACIST','ADMINISTRATOR')";
}
