import { describe, expect, it } from 'vitest';
import type { Patient } from '../api/frontoffice';
import { aadhaarProblem, abhaAddressProblem, abhaNumberProblem, formatAbhaNumber, maskAadhaar, otpProblem } from './abha';
import { autoPriority, draftAge, emptyRegistration, fromAbhaProfile, fromPatient, fromShare, searchKind, toUpdateDetails } from './frontoffice';

// 234567890124 passes the Verhoeff check; changing its last digit makes a typing mistake.
const AADHAAR = '234567890124';

const SENIOR: Patient = {
  id: 'p9', uhid: 'SYNC-20261121-0009', fullName: 'Lakshmi Iyer', firstName: 'Lakshmi', lastName: 'Iyer', gender: 'F',
  dateOfBirth: '1962-12-12', dobEstimated: true, ageYears: 64, bloodGroup: 'B+', email: 'lakshmi@example.in',
  mobile: '9845012345', alternateMobile: '9845099999', emergencyContact: { name: 'Suresh Iyer', mobile: '9845012399' },
  address: { line: '4 Temple Road', cityVillage: 'Mysuru', pincode: '570001' }, abhaNumber: '91-1111-2222-3333', abhaAddress: 'lakshmi.iyer@sbx',
  abhaVerified: true, confidential: false, deceased: false, registeredAt: '2026-11-21T04:00:00Z', version: 3,
};

describe('search', () => {
  it('reads a query the way the Patient Service does', () => {
    expect(searchKind('ab')).toBeNull();
    expect(searchKind('SYNC-20261121-0009')).toBe('UHID');
    expect(searchKind('sync-20261121-0009')).toBe('UHID');
    expect(searchKind('98450 12345')).toBe('MOBILE');
    expect(searchKind('91-1111-2222-3333')).toBe('ABHA_NUMBER');
    expect(searchKind('lakshmi.iyer@sbx')).toBe('ABHA_ADDRESS');
    expect(searchKind('laksh')).toBe('NAME');
  });
});

describe('OPD priority', () => {
  it('previews the priority the server will give (emergency, 60+, under 5)', () => {
    expect(autoPriority('NEW', 64)).toBe('SENIOR_CITIZEN');
    expect(autoPriority('FOLLOW_UP', 60)).toBe('SENIOR_CITIZEN');
    expect(autoPriority('NEW', 59)).toBe('NORMAL');
    expect(autoPriority('NEW', 4)).toBe('CHILD_UNDER_5');
    expect(autoPriority('NEW', 5)).toBe('NORMAL');
    expect(autoPriority('EMERGENCY', 30)).toBe('EMERGENCY');
    expect(autoPriority('NEW', undefined)).toBe('NORMAL');
  });
});

describe('editing a record', () => {
  it('edits an estimated date of birth as an age, and keeps it an estimate when untouched', () => {
    const draft = fromPatient(SENIOR);
    expect(draft).toMatchObject({ ageBy: 'AGE', ageYears: '64', dateOfBirth: '', abhaNumber: '91-1111-2222-3333' });
    const sent = toUpdateDetails(SENIOR, { ...draft, relationType: 'W/O', relationName: 'Suresh Iyer' });
    expect(sent).toMatchObject({ dateOfBirth: '1962-12-12', dobEstimated: true, relationType: 'W/O', relationName: 'Suresh Iyer' });
    expect(sent.ageYears).toBeUndefined();
  });

  it('sends back everything the form does not show, so an edit never erases it', () => {
    const sent = toUpdateDetails(SENIOR, { ...fromPatient(SENIOR), abhaNumber: '00-0000-0000-0000', mobile: '9845012346' });
    expect(sent).toMatchObject({
      bloodGroup: 'B+', email: 'lakshmi@example.in', alternateMobile: '9845099999', confidential: false,
      emergencyContact: { name: 'Suresh Iyer', mobile: '9845012399' },
      abhaNumber: '91-1111-2222-3333', abhaAddress: 'lakshmi.iyer@sbx', mobile: '9845012346',
    });
  });

  it('sends a new age, or an exact date of birth, when the receptionist changes it', () => {
    expect(toUpdateDetails(SENIOR, { ...fromPatient(SENIOR), ageYears: '65' })).toMatchObject({ ageYears: 65, dobEstimated: undefined, dateOfBirth: undefined });
    expect(toUpdateDetails(SENIOR, { ...fromPatient(SENIOR), ageBy: 'DOB', dateOfBirth: '1962-03-01' }))
      .toMatchObject({ dateOfBirth: '1962-03-01', dobEstimated: undefined, ageYears: undefined });
  });
});

describe('registering from ABDM', () => {
  it('fills the form from a verified ABHA profile', () => {
    const draft = fromAbhaProfile({
      name: 'Ravi Kumar Sharma', gender: 'M', yearOfBirth: 1980, monthOfBirth: 3, dayOfBirth: 7, mobile: '9876500000',
      address: '12 MG Road', districtName: 'Bengaluru Urban', stateName: 'Karnataka', pincode: '560001', abhaNumber: '91-2222-3333-4444',
    }, '2026-12-12');
    expect(draft).toMatchObject({
      firstName: 'Ravi', middleName: 'Kumar', lastName: 'Sharma', gender: 'M', ageBy: 'DOB', dateOfBirth: '1980-03-07',
      mobile: '9876500000', line: '12 MG Road', district: 'Bengaluru Urban', state: 'Karnataka', pincode: '560001', abhaNumber: '',
    });
  });

  it('uses the year of birth as an age when the day is not shared', () => {
    expect(fromShare({
      id: 's1', shareDate: '2026-12-12', context: 'OPD-1', tokenNumber: 7, name: 'Meera Pillai', gender: 'F', yearOfBirth: 1996,
      status: 'PENDING', expiresAt: '2026-12-12T08:00:00Z', receivedAt: '2026-12-12T05:00:00Z',
    }, '2026-12-12')).toMatchObject({ firstName: 'Meera', lastName: 'Pillai', gender: 'F', ageBy: 'AGE', ageYears: '30' });
  });

  it('works out the age of a draft for comparison', () => {
    expect(draftAge({ ...emptyRegistration(), dateOfBirth: '1992-12-13' }, '2026-12-12')).toBe(33);
    expect(draftAge({ ...emptyRegistration(), dateOfBirth: '1992-12-12' }, '2026-12-12')).toBe(34);
    expect(draftAge({ ...emptyRegistration(), ageBy: 'AGE', ageYears: '41' }, '2026-12-12')).toBe(41);
  });
});

describe('ABHA desk checks', () => {
  it('catches Aadhaar typing mistakes before anything is sent, and only ever shows it masked', () => {
    expect(aadhaarProblem(AADHAAR)).toBeNull();
    expect(aadhaarProblem('2345 6789 0124')).toBeNull();
    expect(aadhaarProblem('234567890125')).toMatch(/typing mistake/);
    expect(aadhaarProblem('12345678901')).toMatch(/12 digits/);
    expect(aadhaarProblem('134567890124')).toMatch(/start with 0 or 1/);
    expect(maskAadhaar('2345-6789-0124')).toBe('XXXX-XXXX-0124');
  });

  it('checks ABHA numbers, addresses and OTPs', () => {
    expect(abhaNumberProblem('91-1111-2222-3333')).toBeNull();
    expect(abhaNumberProblem('9111112222333')).toMatch(/14 digits/);
    expect(formatAbhaNumber('91111122223333')).toBe('91-1111-2222-3333');
    expect(abhaAddressProblem('ramesh.k1975')).toBeNull();
    expect(abhaAddressProblem('rk')).not.toBeNull();
    expect(abhaAddressProblem('ramesh..k1975')).not.toBeNull();
    expect(otpProblem('123456')).toBeNull();
    expect(otpProblem('12345')).not.toBeNull();
  });
});
