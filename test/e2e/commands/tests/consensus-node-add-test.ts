// SPDX-License-Identifier: Apache-2.0

import {BaseCommandTest} from './base-command-test.js';
import {ConsensusCommandDefinition} from '../../../../src/commands/command-definitions/consensus-command-definition.js';
import {Flags} from '../../../../src/commands/flags.js';

export class ConsensusNodeAddTest extends BaseCommandTest {
  public static soloConsensusNodeAddArgv(
    deployment: string,
    cacheDirectory: string,
    options: {
      persistentVolumeClaims?: boolean;
      generateGossipKeys?: boolean;
      generateTlsKeys?: boolean;
    },
  ): string[] {
    const {newArgv, optionFromFlag} = ConsensusNodeAddTest;

    const argv: string[] = newArgv();
    argv.push(
      ConsensusCommandDefinition.COMMAND_NAME,
      ConsensusCommandDefinition.NODE_SUBCOMMAND_NAME,
      ConsensusCommandDefinition.NODE_ADD,
      optionFromFlag(Flags.deployment),
      deployment,
    );

    if (options.persistentVolumeClaims) {
      argv.push(optionFromFlag(Flags.persistentVolumeClaims));
    }

    if (options.generateGossipKeys) {
      argv.push(optionFromFlag(Flags.generateGossipKeys));
    }

    if (options.generateTlsKeys) {
      argv.push(optionFromFlag(Flags.generateTlsKeys));
    }

    argv.push(optionFromFlag(Flags.cacheDir), cacheDirectory);

    return argv;
  }
}
