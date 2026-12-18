// SPDX-License-Identifier: Apache-2.0

import {ConfigSource} from '../decorators/config-source.js';
import {DefaultConfigSource} from './default-config-source.js';
import {type HelmChartSchema} from '../../schema/model/common/helm-chart-schema.js';
import {type SoloConfigSchema} from '../../schema/model/solo/solo-config-schema.js';

type HelmChartDefaults = Partial<
  Pick<HelmChartSchema, 'name' | 'namespace' | 'release' | 'repository' | 'ingressControllerPrefix'>
>;
type HelmChartConfigurations = Record<
  keyof Pick<
    SoloConfigSchema,
    'helmChart' | 'ingressControllerHelmChart' | 'clusterSetupHelmChart' | 'certManagerHelmChart'
  >,
  HelmChartDefaults
>;

/** Repository and release defaults for the charts managed by Solo's core deployment. */
@ConfigSource.register
export class HelmChartDefaultConfigSource extends DefaultConfigSource {
  protected defaults(): HelmChartConfigurations {
    // SoloChartRepository falls back to the old hashgraph organization for earlier chart releases.
    const soloChartsRepository: string = 'oci://ghcr.io/hiero-ledger/solo-charts';
    return {
      helmChart: {
        name: 'solo-deployment',
        release: 'solo-deployment',
        repository: soloChartsRepository,
      },
      ingressControllerHelmChart: {
        name: 'haproxy-ingress',
        release: 'haproxy-ingress',
        repository: 'https://haproxy-ingress.github.io/charts',
      },
      clusterSetupHelmChart: {
        name: 'solo-cluster-setup',
        release: 'solo-cluster-setup',
        repository: soloChartsRepository,
        ingressControllerPrefix: 'haproxy-ingress.github.io/controller/',
      },
      certManagerHelmChart: {
        name: 'solo-cert-manager',
        namespace: 'cert-manager',
        release: 'solo-cert-manager',
        repository: soloChartsRepository,
      },
    };
  }
}
