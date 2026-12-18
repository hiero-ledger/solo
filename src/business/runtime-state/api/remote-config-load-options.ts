// SPDX-License-Identifier: Apache-2.0

import {type Context, type DeploymentName} from '../../../types/index.js';
import {type NamespaceName} from '../../../types/namespace/namespace-name.js';

export interface RemoteConfigLoadOptions {
  readonly namespace: NamespaceName | string;
  readonly context: Context;
  readonly deployment: DeploymentName;
  readonly commandHistory: string;
  readonly chartVersion?: string;
  readonly validate?: boolean;
  readonly skipConsensusNodesValidation?: boolean;
}
