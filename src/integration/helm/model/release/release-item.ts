// SPDX-License-Identifier: Apache-2.0

import {ReleaseRevision} from './release-revision.js';

/** A release as `helm list` reports it, which describes the release's latest revision. */
export class ReleaseItem extends ReleaseRevision {
  public constructor(
    public readonly name: string,
    public readonly namespace: string,
    public readonly revision: string,
    public readonly updated: string,
    public readonly status: string,
    public readonly chart: string,
    public readonly app_version: string,
  ) {
    super();
  }
}
