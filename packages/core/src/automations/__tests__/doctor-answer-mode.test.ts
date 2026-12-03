import { describe, expect, test } from 'bun:test';
import { doctorApprovalLink } from '../doctor-answer-mode';

const link = 'https://arca.automagik.si/ap/Approval_19-1';

describe('Doctor approval links', () => {
  test('builds the canonical URL from a validated ID or canonical URL', () => {
    expect(doctorApprovalLink({ approvalId: 'Approval_19-1' })).toBe(link);
    expect(doctorApprovalLink({ apUrl: link })).toBe(link);
    expect(doctorApprovalLink({ approvalId: 'Approval_19-1', apUrl: link, url: link })).toBe(link);
  });

  test('rejects an approval ID longer than 256 characters', () => {
    expect(doctorApprovalLink({ approvalId: 'a'.repeat(300) })).toBeUndefined();
  });

  test.each(['', '.', '..', 'x/y', 'x%2fy', 'x?y', 'x#y', 'x\n', '☃', 'https://example.test/ap/x'])(
    'rejects an invalid ID %j even when a canonical URL is also present',
    (approvalId) => {
      expect(doctorApprovalLink({ approvalId, apUrl: link })).toBeUndefined();
    },
  );

  test.each([
    'http://arca.automagik.si/ap/Approval_19-1',
    'https://arca.automagik.si.example.test/ap/Approval_19-1',
    'https://arca.automagik.si@example.test/ap/Approval_19-1',
    'https://other@arca.automagik.si/ap/Approval_19-1',
    'https://arca.automagik.si:443/ap/Approval_19-1',
    'https://arca.automagik.si/ap/Approval_19-1?next=https://example.test',
    'https://arca.automagik.si/ap/Approval_19-1#fragment',
    'https://arca.automagik.si/ap/Approval_19-1\n',
    'https://arca.automagik.si/ap/other-id',
    '//arca.automagik.si/ap/Approval_19-1',
  ])('rejects a spoofed or mismatched URL %s', (apUrl) => {
    expect(doctorApprovalLink({ approvalId: 'Approval_19-1', apUrl })).toBeUndefined();
  });
});
