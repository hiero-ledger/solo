// SPDX-License-Identifier: Apache-2.0

import {type HelmExecutionBuilder} from '../../execution/helm-execution-builder.js';
import {type HelmRequest} from '../helm-request.js';

/**
 * A request to list the revisions of a Helm release (`helm history`).
 */
export class ReleaseHistoryRequest implements HelmRequest {
  public constructor(
    private readonly releaseName: string,
    private readonly namespace: string,
    private readonly kubeContext?: string,
  ) {}

  public apply(builder: HelmExecutionBuilder): void {
    builder.argument('output', 'json');
    builder.argument('namespace', this.namespace);

    if (this.kubeContext) {
      builder.argument('kube-context', this.kubeContext);
    }

    builder.subcommands('history');
    builder.positional(this.releaseName);
  }
}
