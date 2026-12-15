// SPDX-License-Identifier: Apache-2.0

import {KubeContainerOperationFailedError} from './kube-container-operation-failed-error.js';

/** The local kubectl process timed out after starting and the remote command may have run. */
export class KubeContainerExecTimeoutError extends KubeContainerOperationFailedError {}
