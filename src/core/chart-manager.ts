// SPDX-License-Identifier: Apache-2.0

import * as constants from './constants.js';
import chalk from 'chalk';
import {SoloErrors} from './errors/solo-errors.js';
import {type SoloLogger} from './logging/solo-logger.js';
import {inject, injectable} from 'tsyringe-neo';
import {patchInject} from './dependency-injection/container-helper.js';
import {type NamespaceName} from '../types/namespace/namespace-name.js';
import {InjectTokens} from './dependency-injection/inject-tokens.js';
import {Repository} from '../integration/helm/model/repository.js';
import {type ReleaseItem} from '../integration/helm/model/release/release-item.js';
import {UpgradeChartOptions} from '../integration/helm/model/upgrade/upgrade-chart-options.js';
import {UpgradeChartOptionsBuilder} from '../integration/helm/model/upgrade/upgrade-chart-options-builder.js';
import {Chart} from '../integration/helm/model/chart.js';
import {type InstallChartOptions} from '../integration/helm/model/install/install-chart-options.js';
import {InstallChartOptionsBuilder} from '../integration/helm/model/install/install-chart-options-builder.js';
import {type HelmClient} from '../integration/helm/helm-client.js';
import {UnInstallChartOptionsBuilder} from '../integration/helm/model/install/un-install-chart-options-builder.js';
import {AddRepoOptionsBuilder} from '../integration/helm/model/add/add-repo-options-builder.js';
import {AddRepoOptions} from '../integration/helm/model/add/add-repo-options.js';
import {UnInstallChartOptions} from '../integration/helm/model/install/un-install-chart-options.js';
import {HelmChartValues} from '../integration/helm/model/values.js';
import {HelmExecutionException} from '../integration/helm/helm-execution-exception.js';
import fs from 'node:fs/promises';
import {type Stats} from 'node:fs';
import {CacheTarget} from '../integration/cache/models/impl/cache-target.js';
import {CacheArtifactEnum} from '../integration/cache/enums/cache-artifact-enum.js';
import {type CacheCatalogStore} from '../integration/cache/api/cache-catalog-store.js';
import {type CacheHealthInspector} from '../integration/cache/api/cache-health-inspector.js';
import {type Release} from '../integration/helm/model/chart/release.js';
import {Helpers} from './helpers.js';
import {Duration} from './time/duration.js';
import {type ChartMigrator} from '../business/chart-migration/chart-migrator.js';
import {type ChartUpgradeValues} from '../business/chart-migration/chart-upgrade-values.js';

@injectable()
export class ChartManager {
  /** Log-message fragment emitted when a chart is installed or upgraded from the local chart cache. */
  public static readonly INSTALLED_FROM_CACHE_MESSAGE_FRAGMENT: string = 'from cached chart archive';

  private static readonly DEFAULT_CHART_REPO: Map<string, string> = new Map<string, string>()
    .set(constants.JSON_RPC_RELAY_CHART, constants.JSON_RPC_RELAY_CHART_URL)
    .set(constants.MIRROR_NODE_RELEASE_NAME, constants.MIRROR_NODE_CHART_URL)
    .set(constants.PROMETHEUS_RELEASE_NAME, constants.PROMETHEUS_STACK_CHART_URL)
    .set(constants.MINIO_OPERATOR_RELEASE_NAME, constants.MINIO_OPERATOR_CHART_URL)
    .set(constants.METRICS_SERVER_RELEASE_NAME, constants.METRICS_SERVER_CHART_URL)
    .set(constants.INGRESS_CONTROLLER_RELEASE_NAME, constants.INGRESS_CONTROLLER_CHART_URL)
    .set(constants.GRAFANA_CHART_REPO, constants.GRAFANA_CHART_URL);

  /** Attempts for a Helm command that downloads a repository index or a chart, counting the first one. */
  private static readonly DOWNLOAD_ATTEMPTS: number = 4;

  /** Wait before the first retry of a download; it doubles on each later retry. */
  private static readonly DOWNLOAD_RETRY_BASE_DELAY: Duration = Duration.ofSeconds(2);

  /** Helm errors for a repository index or chart download whose server answered HTTP 429/5xx. */
  private static readonly SERVER_UNAVAILABLE_ERRORS: readonly RegExp[] = [
    /failed to fetch \S+ : (?:429|5\d\d)\b/,
    /unexpected status from (?:HEAD|GET) request to \S+: (?:429|5\d\d)\b/,
  ];

  /** Helm errors for a repository index or chart download that could not reach the server at all. */
  private static readonly NETWORK_UNREACHABLE_ERRORS: readonly RegExp[] = [
    /(?:Get "[^"]*(?:\.tgz|\/index\.yaml)[^"]*"|failed to do request: (?:Head|Get) "[^"]+"): [^\n]*?(?:no such host|i\/o timeout|connection reset by peer|TLS handshake timeout|server misbehaving)/,
  ];

  private static readonly TRANSIENT_DOWNLOAD_ERRORS: readonly RegExp[] = [
    ...ChartManager.SERVER_UNAVAILABLE_ERRORS,
    ...ChartManager.NETWORK_UNREACHABLE_ERRORS,
  ];

  public constructor(
    @inject(InjectTokens.Helm) private readonly helm?: HelmClient,
    @inject(InjectTokens.SoloLogger) private readonly logger?: SoloLogger,
    @inject(InjectTokens.CacheCatalogStore) private readonly cacheCatalogStore?: CacheCatalogStore,
    @inject(InjectTokens.CacheHealthInspector) private readonly cacheHealthInspector?: CacheHealthInspector,
    @inject(InjectTokens.ChartMigrator) private readonly chartMigrator?: ChartMigrator,
  ) {
    this.helm = patchInject(helm, InjectTokens.Helm, this.constructor.name);
    this.logger = patchInject(logger, InjectTokens.SoloLogger, this.constructor.name);
    this.cacheCatalogStore = patchInject(cacheCatalogStore, InjectTokens.CacheCatalogStore, this.constructor.name);
    this.cacheHealthInspector = patchInject(
      cacheHealthInspector,
      InjectTokens.CacheHealthInspector,
      this.constructor.name,
    );
    this.chartMigrator = patchInject(chartMigrator, InjectTokens.ChartMigrator, this.constructor.name);
  }

  /**
   * Resolves the local path to a cached chart tarball for the given chart, when one is available.
   *
   * Returns undefined (so callers fall back to a normal network install) when the version is empty,
   * when {@link repoName} is a local chart path, even a missing one (dev mode must not be overridden),
   * or when no matching tarball has been pulled into the cache via `solo cache chart pull`.
   */
  private async resolveCachedChartPath(
    chartName: string,
    version: string,
    repoName: string,
  ): Promise<string | undefined> {
    // A wrong local chart path must fail in helm instead of silently installing the cached published chart.
    if (!version || ChartManager.isLocalChartPath(repoName)) {
      return undefined;
    }

    try {
      const stats: Stats = await fs.stat(repoName);
      if (stats.isDirectory()) {
        // An explicit local chart directory was provided; honor it over the cache.
        return undefined;
      }
    } catch {
      // repoName is a remote reference (repository URL, OCI reference, or alias), not a local path — continue.
    }

    const target: CacheTarget = new CacheTarget(CacheArtifactEnum.HELM_CHART, chartName, version);
    const archivePath: string = this.cacheCatalogStore.resolvePath(target, CacheArtifactEnum.HELM_CHART);

    return (await this.cacheHealthInspector.exists(archivePath)) ? archivePath : undefined;
  }

  /** A chart reference with a path separator and no URL scheme (oci://, https://) is a local path. */
  private static isLocalChartPath(repoName: string): boolean {
    return !/^[a-z][\d+.a-z-]*:\/\//i.test(repoName) && /[/\\]/.test(repoName);
  }

  /**
   * Setup chart repositories
   *
   * This must be invoked before calling other methods
   *
   * @param repoURLs - a map of name and chart repository URLs
   * @param force - whether or not to update the repo
   * @returns the urls
   */
  public async setup(
    repoURLs: Map<string, string> = ChartManager.DEFAULT_CHART_REPO,
    force: boolean = true,
  ): Promise<string[]> {
    try {
      const promises: Promise<string>[] = [];
      for (const [name, url] of repoURLs.entries()) {
        this.logger.debug(`pushing promise for: add repo ${name} -> ${url}`);
        promises.push(this.addRepo(name, url, force));
      }

      const urls: string[] = await Promise.all(promises); // urls
      await this.updateManagedRepositories(repoURLs);
      return urls;
    } catch (error) {
      throw new SoloErrors.system.helmRepoSetupFailed(error);
    }
  }

  /**
   * Updates only the repositories Solo manages, so a broken third-party repository in the user's Helm
   * configuration cannot fail a Solo command. A managed repository that fails to update is removed and
   * re-added once before the failure is surfaced — unless the repositories are unreachable over the network,
   * in which case the existing configuration is kept and the command continues with the current chart indexes.
   */
  private async updateManagedRepositories(repoURLs: Map<string, string>): Promise<void> {
    const names: string[] = [...repoURLs.keys()];
    if (names.length === 0) {
      return;
    }
    try {
      await this.helm.updateRepositories(...names);
      return;
    } catch (error) {
      // The remove-and-re-add repair needs the network too: when its re-add fails it leaves the
      // repository it just removed missing from the Helm configuration. An unreachable network says
      // nothing about the configuration, so keep it and continue with the current chart indexes.
      if (ChartManager.isNetworkUnreachableError(error)) {
        this.logger.warn(
          `Helm repo update failed for [${names.join(', ')}] (network unreachable); keeping the existing ` +
            `repository configuration and continuing with the current chart indexes: ${error.message}`,
        );
        return;
      }
      this.logger.warn(
        `Helm repo update failed for [${names.join(', ')}], re-adding the repositories: ${error.message}`,
      );
    }

    try {
      for (const [name, url] of repoURLs.entries()) {
        await this.helm.removeRepository(new Repository(name, url));
        await this.retryTransientDownload((): Promise<void> =>
          this.helm.addRepository(new Repository(name, url), new AddRepoOptionsBuilder().forceUpdate(true).build()),
        );
      }
      await this.retryTransientDownload((): Promise<void> => this.helm.updateRepositories(...names));
    } catch (error) {
      throw new SoloErrors.system.helmRepoSetupFailed(error, names);
    }
  }

  public async addRepo(name: string, url: string, force: boolean): Promise<string> {
    // detect if repo already exists for name provided and the url matches, if so, exit, otherwise force update
    const repositories: Repository[] = await this.helm.listRepositories();
    const existingRepo: Repository | undefined = repositories.find((repo): boolean => repo.name === name);
    if (existingRepo) {
      if (existingRepo.url === url) {
        this.logger.debug(`Repo already exists: ${name} -> ${url}`);
        return url;
      }
      this.logger.debug(`Repo URL mismatch for ${name}: existing URL is ${existingRepo.url}, new URL is ${url}`);
    }
    this.logger.debug(`Adding repo ${name} -> ${url}`, {repoName: name, repoURL: url});
    const options: AddRepoOptions = new AddRepoOptionsBuilder().forceUpdate(force).build();
    await this.retryTransientDownload((): Promise<void> => this.helm.addRepository(new Repository(name, url), options));
    return url;
  }

  /** Runs a Helm command that downloads a repository index or a chart, retrying it on a transient download error. */
  private async retryTransientDownload<T>(command: () => Promise<T>): Promise<T> {
    for (let attempt: number = 1; attempt < ChartManager.DOWNLOAD_ATTEMPTS; attempt++) {
      try {
        return await command();
      } catch (error) {
        if (!ChartManager.isTransientDownloadError(error)) {
          throw error;
        }
        // transient: wait and run the command again; the last attempt below lets its error through
        const delay: Duration = Duration.ofMillis(
          ChartManager.DOWNLOAD_RETRY_BASE_DELAY.toMillis() * 2 ** (attempt - 1),
        );
        this.logger.warn(
          `Helm download failed (attempt ${attempt} of ${ChartManager.DOWNLOAD_ATTEMPTS}), retrying in ${delay.toMillis()} ms: ${error.message}`,
        );
        await Helpers.sleep(delay);
      }
    }
    return await command();
  }

  private static isTransientDownloadError(error: unknown): boolean {
    return ChartManager.matchesAny(ChartManager.TRANSIENT_DOWNLOAD_ERRORS, ChartManager.errorMessage(error));
  }

  /**
   * True when a repository update failure is caused by a DNS or TCP failure rather than by the repository
   * configuration. Such failures must not trigger the remove-and-re-add repair, which needs the network and
   * corrupts the Helm configuration when its re-add fails. A server answering 429/5xx is reachable, so it
   * still takes the repair, whose downloads retry transient errors.
   *
   * `helm repo update` reports only the aggregate failure on stderr ("failed to update the following
   * repositories: [...]"), which becomes the exception message; helm prints the per-repository cause
   * (`Get ".../index.yaml": dial tcp: lookup ...: no such host`) to stdout, which
   * {@link HelmExecutionException} captures separately.
   */
  private static isNetworkUnreachableError(error: unknown): boolean {
    const patterns: readonly RegExp[] = ChartManager.NETWORK_UNREACHABLE_ERRORS;
    return (
      ChartManager.matchesAny(patterns, ChartManager.errorMessage(error)) ||
      (error instanceof HelmExecutionException && ChartManager.matchesAny(patterns, error.getStdOut()))
    );
  }

  private static matchesAny(patterns: readonly RegExp[], text: string): boolean {
    return patterns.some((pattern: RegExp): boolean => pattern.test(text));
  }

  private static errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
  }

  /** List available clusters
   *
   * @param namespaceName - the namespace name
   * @param kubeContext - the kube context
   */
  public async getInstalledCharts(namespaceName: NamespaceName, kubeContext?: string): Promise<string[]> {
    try {
      const result: ReleaseItem[] = await this.helm.listReleases(!namespaceName, namespaceName?.name, kubeContext);
      // convert to string[]
      return result.map((release): string => `${release.name} [${release.chart}]`);
    } catch (error) {
      this.logger.showUserError(error);
      throw new SoloErrors.system.helmChartListFailed(error);
    }
  }

  /**
   * Reads the user-supplied values of a deployed release.
   *
   * @returns the release values
   * @throws HelmReleaseValuesReadFailedSoloError when they cannot be read: continuing would silently drop them
   */
  public async getReleaseValues(
    namespaceName: NamespaceName,
    chartReleaseName: string,
    kubeContext: string,
  ): Promise<Record<string, unknown>> {
    try {
      return {...(await this.helm.getValues(chartReleaseName, namespaceName.name, kubeContext))};
    } catch (error) {
      throw new SoloErrors.system.helmReleaseValuesReadFailed(chartReleaseName, error);
    }
  }

  public async install(
    namespaceName: NamespaceName,
    chartReleaseName: string,
    chartName: string,
    repoName: string,
    version: string,
    chartValues: HelmChartValues,
    kubeContext: string,
    atomic: boolean = false,
    waitFor: boolean = false,
    dependencyUpdate: boolean = false,
    skipCrds: boolean = false,
  ): Promise<boolean> {
    try {
      const isInstalled: boolean = await this.isChartInstalled(namespaceName, chartReleaseName, kubeContext);
      if (isInstalled) {
        this.logger.debug(`OK: chart is already installed:${chartReleaseName} (${chartName}) (${repoName})`);
      } else {
        this.logger.debug(`> installing chart:${chartName}`);

        const cachedChartPath: string | undefined = await this.resolveCachedChartPath(chartName, version, repoName);

        const builder: InstallChartOptionsBuilder = InstallChartOptionsBuilder.builder()
          .kubeContext(kubeContext)
          .atomic(atomic)
          .waitFor(waitFor)
          .valueArguments(chartValues.toArguments())
          .environmentVariables(chartValues.toEnvironment())
          .dependencyUpdate(dependencyUpdate)
          .skipCrds(skipCrds);

        // A local chart tarball is self-describing; `helm install` rejects `--version` for a local chart.
        if (version && !cachedChartPath) {
          builder.version(version);
        }

        if (namespaceName) {
          builder.createNamespace(true);
          builder.namespace(namespaceName.name);
        }

        const options: InstallChartOptions = builder.build();
        const chart: Chart = cachedChartPath ? new Chart(cachedChartPath) : new Chart(chartName, repoName);

        if (cachedChartPath) {
          this.logger.debug(
            `Installing ${chartName} ${ChartManager.INSTALLED_FROM_CACHE_MESSAGE_FRAGMENT}: ${cachedChartPath}`,
          );
        }

        await this.retryTransientDownload((): Promise<Release> =>
          this.helm.installChart(chartReleaseName, chart, options),
        );
        this.logger.debug(`OK: chart is installed: ${chartReleaseName} (${chartName}) (${repoName})`);
      }
    } catch (error) {
      throw new SoloErrors.system.helmChartGenericInstallFailed(chartReleaseName, error);
    }

    return true;
  }

  public async isChartInstalled(
    namespaceName: NamespaceName,
    chartReleaseName: string,
    kubeContext?: string,
  ): Promise<boolean> {
    return (await this.getInstalledRelease(namespaceName, chartReleaseName, kubeContext)) !== undefined;
  }

  /**
   * Returns every installed Helm release. Pass `undefined` for `namespaceName` to search across all namespaces.
   */
  public async getInstalledReleases(
    namespaceName: NamespaceName | undefined,
    kubeContext?: string,
  ): Promise<ReleaseItem[]> {
    try {
      return await this.helm.listReleases(!namespaceName, namespaceName?.name, kubeContext);
    } catch (error) {
      this.logger.showUserError(error);
      throw new SoloErrors.system.helmChartListFailed(error);
    }
  }

  /**
   * Returns the installed Helm release matching the given release name, or undefined when it is not installed.
   * Pass `undefined` for `namespaceName` to search across all namespaces.
   */
  public async getInstalledRelease(
    namespaceName: NamespaceName | undefined,
    chartReleaseName: string,
    kubeContext?: string,
  ): Promise<ReleaseItem | undefined> {
    this.logger.debug(
      `> checking if chart is installed [ chart: ${chartReleaseName}, namespace: ${namespaceName}, kubeContext: ${kubeContext} ]`,
    );
    const releases: ReleaseItem[] = await this.getInstalledReleases(namespaceName, kubeContext);
    return releases.find((release: ReleaseItem): boolean => release.name === chartReleaseName);
  }

  public async uninstall(
    namespaceName: NamespaceName,
    chartReleaseName: string,
    kubeContext?: string,
  ): Promise<boolean> {
    try {
      const isInstalled: boolean = await this.isChartInstalled(namespaceName, chartReleaseName, kubeContext);
      if (isInstalled) {
        this.logger.debug(`uninstalling chart release: ${chartReleaseName}`);
        const options: UnInstallChartOptions = UnInstallChartOptionsBuilder.builder()
          .namespace(namespaceName.name)
          .kubeContext(kubeContext)
          .build();
        await this.helm.uninstallChart(chartReleaseName, options);
        this.logger.debug(`OK: chart release is uninstalled: ${chartReleaseName}`);
      } else {
        this.logger.debug(`OK: chart release is already uninstalled: ${chartReleaseName}`);
      }
    } catch (error) {
      throw new SoloErrors.system.helmChartUninstallFailed(chartReleaseName, error);
    }

    return true;
  }

  /**
   * Upgrades a release, running the chart migrations that apply to the deployed and target chart versions around the
   * `helm upgrade` (see `ChartMigration`).
   *
   * @throws HelmChartMigrationFailedSoloError when a chart migration fails
   * @throws HelmChartUpgradeFailedSoloError when the upgrade itself fails
   */
  public async upgrade(
    namespaceName: NamespaceName,
    chartReleaseName: string,
    chartName: string,
    repoName: string,
    version: string = '',
    chartValues: HelmChartValues,
    kubeContext: string,
    reuseValues: boolean = false,
    install: boolean = false,
    createNamespace: boolean = false,
    dependencyUpdate: boolean = false,
  ): Promise<boolean> {
    try {
      this.logger.debug(chalk.cyan('> upgrading chart:'), chalk.yellow(`${chartReleaseName}`));

      const cachedChartPath: string | undefined = await this.resolveCachedChartPath(chartName, version, repoName);
      const chart: Chart = cachedChartPath ? new Chart(cachedChartPath) : new Chart(chartName, repoName);

      if (cachedChartPath) {
        this.logger.debug(
          `Upgrading ${chartReleaseName} ${ChartManager.INSTALLED_FROM_CACHE_MESSAGE_FRAGMENT}: ${cachedChartPath}`,
        );
      }

      await this.chartMigrator.upgrade(
        {
          namespace: namespaceName,
          releaseName: chartReleaseName,
          kubeContext,
          targetVersion: version,
          chartValues,
          reuseValues,
        },
        async (values: ChartUpgradeValues): Promise<void> => {
          const builder: UpgradeChartOptionsBuilder = UpgradeChartOptionsBuilder.builder()
            .reuseValues(values.reuseValues)
            .install(install)
            .createNamespace(createNamespace)
            .namespace(namespaceName.name)
            .kubeContext(kubeContext)
            .valueArguments(values.valueArguments)
            .environmentVariables(chartValues.toEnvironment())
            .dependencyUpdate(dependencyUpdate);

          // A local chart tarball is self-describing; `helm upgrade` rejects `--version` for a local chart.
          if (version && !cachedChartPath) {
            builder.version(version);
          }

          const options: UpgradeChartOptions = builder.build();
          await this.retryTransientDownload((): Promise<Release> =>
            this.helm.upgradeChart(chartReleaseName, chart, options),
          );
        },
      );
      this.logger.debug(chalk.green('OK'), `chart '${chartReleaseName}' is upgraded`);
    } catch (error) {
      if (error instanceof SoloErrors.system.helmChartMigrationFailed) {
        throw error;
      }
      throw new SoloErrors.system.helmChartUpgradeFailed(chartReleaseName, error);
    }

    return true;
  }
}
