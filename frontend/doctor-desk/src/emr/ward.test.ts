import { describe, expect, it } from 'vitest';
import type { BoardEntry } from '../api/frontoffice';
import type { MarItem, Sections } from '../api/ward';
import {
  BED_ACTIONS, cleanSections, doseProblems, doseState, dosesPerDay, indentProblems, issueProblems, matchesBed, missingForSign,
  regimen, sectionProblems, startingSections, totals, vitalsPayload, wardGroups,
} from './ward';

const bed = (code: string, status: BoardEntry['bedStatus'], occupant?: Partial<NonNullable<BoardEntry['occupant']>>): BoardEntry => ({
  wardCode: code.slice(0, 3), wardName: `${code.slice(0, 3)} ward`, wardType: 'GENERAL', bedCode: code, bedCategory: 'GENERAL', bedStatus: status,
  occupant: occupant ? {
    admissionId: 'a', admissionNumber: 'ADM/26-27/000011', uhid: 'SYNC-20261201-0001', patientName: 'Ravi Kumar', gender: 'M',
    admittedAt: '2026-12-10T05:00:00Z', admittingDoctor: 'Dr Anil Mehta', ...occupant,
  } : undefined,
});

const item = (patch: Partial<MarItem>): MarItem => ({
  prescriptionItemId: 'pi', prescriptionId: 'rx', lineNo: 1, drugText: 'Inj Ceftriaxone 1 g', dose: '1 g', route: 'IV', frequency: 'BD',
  prescribedBy: 'Dr Anil Mehta', issuedAt: '2026-12-10T05:00:00Z', active: true, administrations: [], ...patch,
});
const dose = (status: 'GIVEN' | 'HELD', enteredInError = false) => ({
  id: Math.random().toString(), prescriptionItemId: 'pi', status, administeredAt: '2026-12-12T02:30:00Z', administeredBy: 'Asha',
  recordedBy: 'Asha', recordedAt: '2026-12-12T02:31:00Z', enteredInError,
});

describe('bed board', () => {
  it('offers only the housekeeping moves the service allows', () => {
    expect(BED_ACTIONS.CLEANING.map((a) => a.to)).toEqual(['AVAILABLE', 'MAINTENANCE', 'BLOCKED']);
    expect(BED_ACTIONS.RESERVED.map((a) => a.to)).toEqual(['AVAILABLE']);
    expect(BED_ACTIONS.AVAILABLE.map((a) => a.to)).not.toContain('CLEANING');
    expect(BED_ACTIONS.OCCUPIED).toEqual([]);
  });

  it('groups beds by ward with counts, and searches beds and patients', () => {
    const board = [bed('GMW-01', 'OCCUPIED', {}), bed('GMW-02', 'CLEANING'), bed('GFW-01', 'AVAILABLE'), bed('GFW-02', 'AVAILABLE')];
    const groups = wardGroups(board);
    expect(groups.map((g) => g.wardCode)).toEqual(['GMW', 'GFW']);
    expect(groups[0]!.counts).toMatchObject({ OCCUPIED: 1, CLEANING: 1, AVAILABLE: 0 });
    expect(totals(board)).toMatchObject({ OCCUPIED: 1, AVAILABLE: 2, CLEANING: 1 });
    expect(matchesBed(board[0]!, 'ravi')).toBe(true);
    expect(matchesBed(board[0]!, '000011')).toBe(true);
    expect(matchesBed(board[1]!, 'ravi')).toBe(false);
    expect(matchesBed(board[1]!, 'gmw-02')).toBe(true);
  });
});

describe('MAR', () => {
  it('knows how many doses a day each frequency schedules', () => {
    expect([dosesPerDay('OD'), dosesPerDay('BD'), dosesPerDay('TDS'), dosesPerDay('Q6H'), dosesPerDay('Q4H')]).toEqual([1, 2, 3, 4, 6]);
    expect(dosesPerDay('SOS')).toBeNull();
    expect(dosesPerDay('STAT')).toBeNull();
  });

  it('counts charted doses against the schedule, ignoring entries in error', () => {
    expect(doseState(item({ administrations: [dose('GIVEN')] }))).toEqual({ state: 'DUE', given: 1, scheduled: 2 });
    expect(doseState(item({ administrations: [dose('GIVEN'), dose('HELD')] })).state).toBe('DONE');
    expect(doseState(item({ administrations: [dose('GIVEN'), dose('GIVEN', true)] })).state).toBe('DUE');
    expect(doseState(item({ frequency: 'SOS', administrations: [dose('GIVEN')] }))).toEqual({ state: 'PRN', given: 1, scheduled: null });
    expect(doseState(item({ active: false })).state).toBe('STOPPED');
    expect(regimen(item({ timing: 'AFTER_FOOD' }))).toBe('1 g · iv · BD · after food');
  });

  it('needs a reason for a dose not given, and no doses in the future', () => {
    const now = new Date('2026-12-12T10:00:00Z');
    expect(doseProblems('GIVEN', '', '2026-12-12T09:55:00Z', now)).toEqual([]);
    expect(doseProblems('HELD', ' ', '2026-12-12T09:55:00Z', now)).toEqual(['Say why the dose was not given']);
    expect(doseProblems('GIVEN', '', '2026-12-12T10:30:00Z', now)).toEqual(['A dose cannot be charted in the future']);
  });
});

describe('vitals', () => {
  it('sends what was typed, within the ranges the service accepts', () => {
    expect(vitalsPayload({ temperatureC: '38.4', pulseBpm: '104', bpSystolic: '' })).toEqual({ vitals: { temperatureC: 38.4, pulseBpm: 104 }, problems: [] });
    expect(vitalsPayload({ pulseBpm: '300' }).problems).toEqual(['Pulse must be between 20 and 250']);
    expect(vitalsPayload({ spo2Percent: '97.5' }).problems).toEqual(['SpO₂: enter a whole number']);
    expect(vitalsPayload({ bpSystolic: '80', bpDiastolic: '90' }).problems).toEqual(['Systolic pressure must be higher than diastolic']);
    expect(vitalsPayload({}).problems).toEqual(['Enter at least one reading']);
  });
});

describe('discharge summary', () => {
  const sections = (patch: Partial<Sections>): Sections => ({ finalDiagnoses: [], procedures: [], dischargeMedications: [], ...patch });

  it('starts from the stay, with one primary diagnosis', () => {
    const start = startingSections({
      diagnoses: [{ description: 'Pneumonia', icd10Code: 'J18.9', primary: false }, { description: 'Type 2 diabetes', primary: false }],
      medications: [{ drugText: 'Tab Amoxiclav 625 mg', dose: '1 tab', route: 'ORAL', frequency: 'BD', durationDays: 5 }],
    });
    expect(start.finalDiagnoses.map((d) => d.primary)).toEqual([true, false]);
    expect(start.dischargeMedications).toHaveLength(1);
  });

  it('lists what stops saving and what is still needed to sign', () => {
    expect(sectionProblems(sections({ finalDiagnoses: [{ description: 'x', icd10Code: 'pneumonia', primary: true }] })))
      .toEqual(['Diagnosis 1: ICD-10 code like J18.9']);
    expect(sectionProblems(sections({ dischargeMedications: [{ drugText: '', durationDays: 400 }] })))
      .toEqual(['Medicine 1: name it or remove the row', 'Medicine 1: days between 1 and 365']);
    expect(missingForSign(sections({}))).toEqual(['finalDiagnoses', 'hospitalCourse', 'followUpAdvice']);
    expect(missingForSign(sections({
      finalDiagnoses: [{ description: 'a', primary: true }, { description: 'b', primary: true }], hospitalCourse: 'x', followUpAdvice: 'y',
    }))).toEqual(['onePrimaryDiagnosis']);
  });

  it('sends blank optional text as absent and ICD-10 upper-cased', () => {
    const clean = cleanSections(sections({
      finalDiagnoses: [{ description: ' Pneumonia ', icd10Code: 'j18.9', primary: true }, { description: 'Anaemia', icd10Code: ' ', primary: false }],
      hospitalCourse: '  ', followUpDate: '',
    }));
    expect(clean.finalDiagnoses).toEqual([
      { description: 'Pneumonia', icd10Code: 'J18.9', primary: true }, { description: 'Anaemia', icd10Code: undefined, primary: false },
    ]);
    expect(clean.hospitalCourse).toBeUndefined();
    expect(clean.followUpDate).toBeUndefined();
  });
});

describe('ward indents', () => {
  it('needs a named item and a quantity on every line, each medicine once', () => {
    expect(indentProblems([])).toEqual(['Add at least one item']);
    expect(indentProblems([
      { key: '1', itemType: 'DRUG', drugId: 'pcm', itemText: 'Dolo 650', quantity: '10' },
      { key: '2', itemType: 'DRUG', drugId: 'pcm', itemText: 'Dolo 650', quantity: '0' },
      { key: '3', itemType: 'CONSUMABLE', itemText: ' ', quantity: '2' },
    ])).toEqual(['Line 2: quantity between 1 and 10000', 'Line 2: Dolo 650 is already on the indent', 'Line 3: name the item']);
  });

  it('issues at most what was asked, and not nothing at all', () => {
    const lines = [{ itemText: 'Dolo 650', requested: 10 }, { itemText: 'IV cannula 22G', requested: 2 }];
    expect(issueProblems(lines, ['10', '0'])).toEqual([]);
    expect(issueProblems(lines, ['12', '2'])).toEqual(['Dolo 650: the ward asked for 10']);
    expect(issueProblems(lines, ['', '2'])).toEqual(['Dolo 650: enter the quantity issued (0 if none)']);
    expect(issueProblems(lines, ['0', '0'])).toEqual(['Nothing would be issued: cancel the indent with the reason instead']);
  });
});
