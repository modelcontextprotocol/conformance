import { Scenario } from '../../../types';
import { metadataScenarios } from './discovery-metadata';
import { AuthBasicCIMDScenario } from './basic-cimd';
import {
  Auth20250326OAuthMetadataBackcompatScenario,
  Auth20250326OEndpointFallbackScenario
} from './march-spec-backcompat';
import {
  ScopeFromWwwAuthenticateScenario,
  ScopeFromScopesSupportedScenario,
  ScopeOmittedWhenUndefinedScenario,
  ScopeStepUpAuthScenario,
  ScopeRetryLimitScenario
} from './scope-handling';
import {
  ClientSecretBasicAuthScenario,
  ClientSecretPostAuthScenario,
  PublicClientAuthScenario
} from './token-endpoint-auth';
import {
  ClientCredentialsJwtScenario,
  ClientCredentialsBasicScenario
} from './client-credentials';
import { ResourceMismatchScenario } from './resource-mismatch';
import { PreRegistrationScenario } from './pre-registration';
import { EnterpriseManagedAuthorizationScenario } from './enterprise-managed-authorization';
import { WifJwtBearerScenario } from './wif-jwt-bearer';
import { DPoPClientScenario } from './dpop';
import {
  OfflineAccessScopeScenario,
  OfflineAccessNotSupportedScenario
} from './offline-access';
import { AuthorizationServerMigrationScenario } from './authorization-server-migration';
import {
  IssParameterSupportedScenario,
  IssParameterNotAdvertisedScenario,
  IssParameterSupportedMissingScenario,
  IssParameterWrongIssuerScenario,
  IssParameterUnexpectedScenario,
  IssParameterNormalizedVariantScenario,
  MetadataIssuerMismatchScenario
} from './issuer-parameter';

// Auth scenarios on the dated spec timeline (required for tier 1 at the
// revisions they apply to; `--spec-version` narrows the set per revision).
export const authScenariosList: Scenario[] = [
  ...metadataScenarios,
  new AuthBasicCIMDScenario(),
  new ScopeFromWwwAuthenticateScenario(),
  new ScopeFromScopesSupportedScenario(),
  new ScopeOmittedWhenUndefinedScenario(),
  new ScopeStepUpAuthScenario(),
  new ScopeRetryLimitScenario(),
  new ClientSecretBasicAuthScenario(),
  new ClientSecretPostAuthScenario(),
  new PublicClientAuthScenario(),
  new PreRegistrationScenario(),
  // Introduced in 2026-07-28
  new ResourceMismatchScenario(),
  new OfflineAccessScopeScenario(),
  new OfflineAccessNotSupportedScenario(),
  new AuthorizationServerMigrationScenario(),
  new IssParameterSupportedScenario(),
  new IssParameterNotAdvertisedScenario(),
  new IssParameterSupportedMissingScenario(),
  new IssParameterWrongIssuerScenario(),
  new IssParameterUnexpectedScenario(),
  new IssParameterNormalizedVariantScenario(),
  new MetadataIssuerMismatchScenario()
];

// Back-compat scenarios (optional - backward compatibility with older spec versions)
export const backcompatScenariosList: Scenario[] = [
  new Auth20250326OAuthMetadataBackcompatScenario(),
  new Auth20250326OEndpointFallbackScenario()
];

// Extension scenarios (optional for tier 1 - protocol extensions)
export const extensionScenariosList: Scenario[] = [
  new ClientCredentialsJwtScenario(),
  new ClientCredentialsBasicScenario(),
  new EnterpriseManagedAuthorizationScenario(),
  new EnterpriseManagedAuthorizationScenario('refresh_token'),
  new DPoPClientScenario(false), // auth/dpop — nonce-less baseline (common case)
  new DPoPClientScenario(true), // auth/dpop-nonce — server-required nonce (§8/§9)
  new WifJwtBearerScenario()
];
