// SPDX-License-Identifier: Apache-2.0

import {ReleaseRevision} from './release-revision.js';

/** One revision of a release as `helm history` reports it. */
export class ReleaseHistoryItem extends ReleaseRevision {
  public constructor(
    public readonly revision: number,
    public readonly updated: string,
    public readonly status: string,
    public readonly chart: string,
    public readonly app_version: string,
    public readonly description: string,
  ) {
    super();
  }
}
