import { describe, it, expect } from 'vitest';
import { Octokit } from '@octokit/rest';
import { checkSpecTracking } from './spec-tracking';

type Release = {
  tag_name: string;
  draft?: boolean;
  prerelease?: boolean;
  published_at?: string;
};

const SPEC_RELEASES: Release[] = [
  { tag_name: '2026-01-01', published_at: '2026-01-01T00:00:00Z' }
];

function octokitWith(sdkReleases: Release[]): Octokit {
  return {
    repos: {
      listReleases: async (params: { owner: string; repo: string }) => ({
        data:
          params.owner === 'modelcontextprotocol' &&
          params.repo === 'modelcontextprotocol'
            ? SPEC_RELEASES
            : sdkReleases.map((r) => ({
                draft: false,
                prerelease: false,
                ...r
              }))
      })
    }
  } as unknown as Octokit;
}

async function check(sdkReleases: Release[], tagPrefix?: string) {
  return checkSpecTracking(
    octokitWith(sdkReleases),
    'modelcontextprotocol',
    'sdk',
    tagPrefix
  );
}

describe('checkSpecTracking', () => {
  it('measures the gap to the first SDK release after the spec release', async () => {
    expect(
      await check([
        { tag_name: 'v2.0.0', published_at: '2026-01-11T00:00:00Z' }
      ])
    ).toMatchObject({
      status: 'pass',
      latest_sdk_release: '2026-01-11T00:00:00Z',
      days_gap: 10
    });
  });

  it('ignores sibling packages when a tag prefix is given', async () => {
    // Unscoped, the timely sibling release would be picked; the scoped check
    // must measure the SDK's release instead.
    expect(
      await check(
        [
          {
            tag_name: 'sdk-v2.2.0',
            published_at: '2026-02-15T00:00:00Z'
          },
          {
            tag_name: 'adapter-v0.1.0',
            published_at: '2026-01-11T00:00:00Z'
          }
        ],
        'sdk-v'
      )
    ).toMatchObject({
      status: 'fail',
      latest_sdk_release: '2026-02-15T00:00:00Z',
      days_gap: 45
    });
  });

  it('skips when no release matches the tag prefix', async () => {
    expect(
      await check(
        [
          {
            tag_name: 'adapter-v0.1.0',
            published_at: '2026-01-11T00:00:00Z'
          }
        ],
        'sdk-v'
      )
    ).toMatchObject({
      status: 'skipped',
      latest_sdk_release: null,
      days_gap: null
    });
  });
});
