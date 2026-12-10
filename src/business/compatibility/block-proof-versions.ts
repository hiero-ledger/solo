// SPDX-License-Identifier: Apache-2.0

import * as versions from '../../../version.js';
import {type SemanticVersion} from '../utils/semantic-version.js';

/** The release lines where consensus changed its block format and Block Node adopted the Nova verifier. */
export class BlockProofVersions {
  // Consensus shipped SHA-256 and embedded WRAPS together: the 0.79 cherry-pick landed in rc.2,
  // while the parallel 0.80 line first included both changes in alpha.4.
  public static consensusUsesNova(version: SemanticVersion<string>): boolean {
    if (version.major === 0 && version.minor === 80 && version.patch === 0) {
      return version.greaterThanOrEqual(versions.MINIMUM_CN_080_VERSION_FOR_TSS_NOVA);
    }
    return version.greaterThanOrEqual(versions.CN_VERSION_REQUIRING_REDEPLOY);
  }

  public static blockNodeVerifiesNova(version: SemanticVersion<string>): boolean {
    if (version.major === 0 && version.minor === 45 && version.patch === 0 && version.preRelease) {
      // rc1/rc2 and sha256.* have the old verifier. rc3+, and the dedicated tssupdate build, have Nova.
      // Block Node tags use rc3 rather than rc.3, so compare the suffix as a number (rc10 follows rc3).
      const releaseCandidate: RegExpExecArray | null = /^rc(\d+)$/.exec(version.preRelease);
      return version.preRelease === 'tssupdate' || (releaseCandidate !== null && Number(releaseCandidate[1]) >= 3);
    }
    return version.greaterThanOrEqual(versions.MINIMUM_BLOCK_NODE_VERSION_FOR_TSS_NOVA);
  }
}
