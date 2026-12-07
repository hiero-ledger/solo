// SPDX-License-Identifier: Apache-2.0

import {expect} from 'chai';
import {beforeEach, describe, it} from 'mocha';
import {container} from 'tsyringe-neo';
import {SoloConfigSchema} from '../../../../src/data/schema/model/solo/solo-config-schema.js';
import {WrapsSchema} from '../../../../src/data/schema/model/solo/wraps-schema.js';
import {SoloConfig} from '../../../../src/business/runtime-state/config/solo/solo-config.js';
import {type ConfigProvider} from '../../../../src/data/configuration/api/config-provider.js';
import {type ConfigSource} from '../../../../src/data/configuration/spi/config-source.js';
import {type ObjectMapper} from '../../../../src/data/mapper/api/object-mapper.js';
import {AnnotatedConfigSourceProvider} from '../../../../src/data/configuration/impl/annotated-config-source-provider.js';
import {InjectTokens} from '../../../../src/core/dependency-injection/inject-tokens.js';
import {resetForTest} from '../../../test-container.js';

describe('config source loading', (): void => {
  let configProvider: ConfigProvider;

  beforeEach((): void => {
    resetForTest();
    configProvider = container.resolve<ConfigProvider>(InjectTokens.ConfigProvider);
  });

  it('returns no config until refresh()', (): void => {
    expect(configProvider.config().asObject(SoloConfigSchema)).to.not.exist;
  });

  it('loads per-module Helm chart defaults into the Solo configuration', async (): Promise<void> => {
    await configProvider.config().refresh();

    const config: SoloConfig = SoloConfig.getConfig(configProvider);
    expect(config.helmChart.name).to.equal('solo-deployment');
    expect(config.ingressControllerHelmChart.repository).to.equal('https://haproxy-ingress.github.io/charts');
    expect(config.clusterSetupHelmChart.ingressControllerPrefix).to.equal('haproxy-ingress.github.io/controller/');
    expect(config.certManagerHelmChart.namespace).to.equal('cert-manager');
  });

  it('creates fresh sources for each provider from the registered module annotations', (): void => {
    const mapper: ObjectMapper = container.resolve(InjectTokens.ObjectMapper);
    const first: ConfigSource[] = AnnotatedConfigSourceProvider.createSources(mapper);
    const second: ConfigSource[] = AnnotatedConfigSourceProvider.createSources(mapper);

    expect(first.map((source: ConfigSource): string => source.name)).to.include.members([
      'HelmChartDefaultConfigSource',
      'TssDefaultConfigSource',
    ]);
    expect(first.some((source: ConfigSource): boolean => second.includes(source))).to.equal(false);
  });

  it('loads WRAPS defaults from the TSS schema', async (): Promise<void> => {
    await configProvider.config().refresh();

    const defaults: WrapsSchema = new WrapsSchema();
    const config: SoloConfig = SoloConfig.getConfig(configProvider);

    expect(config.tss.wraps.directoryName).to.equal(defaults.directoryName);
    expect(config.tss.wraps.artifactsFolderName).to.equal(defaults.artifactsFolderName);
    expect(config.tss.wraps.libraryDownloadUrl).to.equal(defaults.libraryDownloadUrl);
    expect(config.tss.wraps.allowedKeyFiles).to.equal(defaults.allowedKeyFiles);
  });
});
