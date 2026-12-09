import { createClientInitializationCheck } from './client';
import { STATELESS_PROTOCOL_VERSIONS } from '../connection/select';

describe('createClientInitializationCheck', () => {
  it('should return SUCCESS for a valid initialize request', () => {
    const validRequest = {
      protocolVersion: '2025-06-18',
      clientInfo: {
        name: 'TestClient',
        version: '1.0.0'
      }
    };

    const check = createClientInitializationCheck(validRequest);
    expect(check.status).toBe('SUCCESS');
    expect(check.errorMessage).toBeUndefined();
  });

  it('should return FAILURE when protocol version is missing', () => {
    const invalidRequest = {
      clientInfo: {
        name: 'TestClient',
        version: '1.0.0'
      }
    };

    const check = createClientInitializationCheck(invalidRequest);
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Protocol version not provided');
  });

  it('should return FAILURE when protocol version does not match', () => {
    const invalidRequest = {
      protocolVersion: '2024-11-05',
      clientInfo: {
        name: 'TestClient',
        version: '1.0.0'
      }
    };

    const check = createClientInitializationCheck(invalidRequest);
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Version mismatch');
  });

  it('should return FAILURE when client name is missing', () => {
    const invalidRequest = {
      protocolVersion: '2025-06-18',
      clientInfo: {
        version: '1.0.0'
      }
    };

    const check = createClientInitializationCheck(invalidRequest);
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Client name missing');
  });

  it('should return FAILURE when client version is missing', () => {
    const invalidRequest = {
      protocolVersion: '2025-06-18',
      clientInfo: {
        name: 'TestClient'
      }
    };

    const check = createClientInitializationCheck(invalidRequest);
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain('Client version missing');
  });

  it('should accept every negotiable protocol version', () => {
    for (const protocolVersion of ['2025-06-18', '2025-11-25']) {
      const check = createClientInitializationCheck({
        protocolVersion,
        clientInfo: { name: 'TestClient', version: '1.0.0' }
      });
      expect(check.status, protocolVersion).toBe('SUCCESS');
    }
  });

  // A client MUST send a version it supports, which may be a stateless
  // revision: the server answers with a stateful one. Offering it is not a
  // violation, so the check accepts it.
  it.each(STATELESS_PROTOCOL_VERSIONS)(
    'should accept stateless version %s as the offered version',
    (protocolVersion) => {
      const request = {
        protocolVersion,
        clientInfo: { name: 'TestClient', version: '1.0.0' }
      };

      const check = createClientInitializationCheck(request);
      expect(check.status).toBe('SUCCESS');
      expect(check.errorMessage).toBeUndefined();
    }
  );

  it('names the newest negotiable version when the offer is unknown', () => {
    const check = createClientInitializationCheck({
      protocolVersion: 'bogus',
      clientInfo: { name: 'TestClient', version: '1.0.0' }
    });
    expect(check.status).toBe('FAILURE');
    expect(check.errorMessage).toContain(
      'Version mismatch: expected 2025-11-25, got bogus'
    );
  });

  it.each(['DRAFT-2025-v1', 'draft'])(
    'should reject stale or non-canonical draft version %s',
    (protocolVersion) => {
      const request = {
        protocolVersion,
        clientInfo: { name: 'TestClient', version: '1.0.0' }
      };

      const check = createClientInitializationCheck(request);
      expect(check.status).toBe('FAILURE');
      expect(check.errorMessage).toContain('Version mismatch');
    }
  );

  it('should support custom expected spec version', () => {
    const request = {
      protocolVersion: '2024-11-05',
      clientInfo: {
        name: 'TestClient',
        version: '1.0.0'
      }
    };

    const check = createClientInitializationCheck(request, '2024-11-05');
    expect(check.status).toBe('SUCCESS');
    expect(check.errorMessage).toBeUndefined();
  });
});
